use super::{
    adopt_streaming_agent_message_key, append_streaming_agent_message,
    append_streaming_agent_message_batched, append_streaming_agent_message_deferred_completion,
    consume_streaming_agent_control_lines, dispatch_streaming_agent_message_mentions,
    ensure_streaming_agent_message, finish_streaming_agent_message,
    finish_streaming_agent_message_deferred_mentions, maybe_hide_silent_streaming_reply,
    reconcile_streaming_agent_message, settle_orphaned_streaming_messages,
    start_streaming_agent_text_block, streaming_message_body_is_empty,
};
use crate::domain::reminders::load_reminders;
use crate::message_store::load_messages;
use crate::runtime::process::{load_runtime_thread_id, upsert_runtime_thread_id};
use crate::test_support::{drop_test_schema, insert_test_agent, insert_test_channel, test_pool};
use chrono::{Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

#[tokio::test]
async fn terminal_empty_placeholders_preserve_attached_content_and_threads() {
    let (pool, database) = test_pool().await.expect("isolated database");
    let agent = insert_test_agent(&pool, "empty-streamer").await.unwrap();
    let channel = insert_test_channel(&pool, "empty-streaming").await.unwrap();
    for terminal_state in ["complete", "error"] {
        for content in ["none", "reply", "attachment", "task"] {
            let key = format!("empty-{terminal_state}-{content}");
            let id = ensure_streaming_agent_message(&pool, agent, channel, None, &key)
                .await
                .unwrap();
            match content {
                "reply" => {
                    sqlx::query("insert into messages (channel_id, thread_root_id, sender_name, body) values ($1, $2, 'owner', 'Keep this reply')")
                        .bind(channel).bind(id).execute(&pool).await.unwrap();
                }
                "attachment" => {
                    sqlx::query("insert into message_attachments (message_id, original_name, mime_type, size_bytes, storage_path) values ($1, 'result.txt', 'text/plain', 3, '/fixture/result.txt')")
                        .bind(id).execute(&pool).await.unwrap();
                }
                "task" => {
                    sqlx::query("update messages set is_task=true where id=$1")
                        .bind(id)
                        .execute(&pool)
                        .await
                        .unwrap();
                }
                _ => {}
            }
            finish_streaming_agent_message(&pool, &key, terminal_state)
                .await
                .unwrap();
            let state: Option<String> =
                sqlx::query_scalar("select delivery_state from messages where id=$1")
                    .bind(id)
                    .fetch_optional(&pool)
                    .await
                    .unwrap();
            if content == "none" {
                assert_eq!(state, None);
            } else {
                assert_eq!(state.as_deref(), Some(terminal_state));
            }
        }
    }
    let replies: i64 =
        sqlx::query_scalar("select count(*) from messages where body='Keep this reply'")
            .fetch_one(&pool)
            .await
            .unwrap();
    let attachments: i64 = sqlx::query_scalar("select count(*) from message_attachments")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!((replies, attachments), (2, 2));
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn orphaned_streaming_replies_settle_after_their_run_stops() {
    let (pool, database) = test_pool().await.expect("isolated database");
    let agent = insert_test_agent(&pool, "orphan-streamer").await.unwrap();
    let channel = insert_test_channel(&pool, "orphan-streaming")
        .await
        .unwrap();
    let timestamp = |age: ChronoDuration| {
        (Utc::now() - age)
            .format("%Y-%m-%dT%H:%M:%S%.3f+00:00")
            .to_string()
    };
    let long_ago = timestamp(ChronoDuration::minutes(10));
    let just_now = timestamp(ChronoDuration::seconds(5));

    let mut ids = Vec::new();
    for (stopped_at, body, replied) in [
        (Some(long_ago.as_str()), "Half a reply", false),
        (Some(long_ago.as_str()), "", false),
        (Some(long_ago.as_str()), "", true),
        (Some(just_now.as_str()), "Still finishing", false),
        (None, "Still streaming", false),
    ] {
        let run_id: Uuid = sqlx::query_scalar(
            "insert into agent_runs (agent_id, command, status, stopped_at) values ($1, 'claude', $2, $3) returning id",
        )
        .bind(agent)
        .bind(if stopped_at.is_some() { "unknown" } else { "running" })
        .bind(stopped_at)
        .fetch_one(&pool)
        .await
        .unwrap();
        let key = format!("{run_id}:claude-assistant");
        let id = ensure_streaming_agent_message(&pool, agent, channel, None, &key)
            .await
            .unwrap();
        sqlx::query("update messages set body = $2, created_at = $3 where id = $1")
            .bind(id)
            .bind(body)
            .bind(&long_ago)
            .execute(&pool)
            .await
            .unwrap();
        if replied {
            sqlx::query("insert into messages (channel_id, thread_root_id, sender_name, body) values ($1, $2, 'owner', 'Keep this reply')")
                .bind(channel).bind(id).execute(&pool).await.unwrap();
        }
        ids.push(id);
    }

    assert_eq!(settle_orphaned_streaming_messages(&pool).await.unwrap(), 3);
    let mut states = Vec::new();
    for id in &ids {
        let state: Option<String> =
            sqlx::query_scalar("select delivery_state from messages where id = $1")
                .bind(id)
                .fetch_optional(&pool)
                .await
                .unwrap();
        states.push(state);
    }
    assert_eq!(
        states,
        vec![
            Some("error".to_owned()),
            None,
            Some("error".to_owned()),
            Some("streaming".to_owned()),
            Some("streaming".to_owned()),
        ]
    );

    let events: Vec<(String, String)> = sqlx::query(
        r#"
        select json_extract(event_json, '$.type') as kind,
               coalesce(json_extract(event_json, '$.message_id'),
                        json_extract(event_json, '$.message.id')) as message_id
        from ui_events
        where json_extract(event_json, '$.reason') = 'orphaned_stream_settled'
        order by id
        "#,
    )
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .map(|row| (row.get("kind"), row.get("message_id")))
    .collect();
    assert_eq!(
        events,
        vec![
            ("message_upsert".to_owned(), ids[0].to_string()),
            ("message_delete".to_owned(), ids[1].to_string()),
            ("message_upsert".to_owned(), ids[2].to_string()),
        ]
    );

    assert_eq!(settle_orphaned_streaming_messages(&pool).await.unwrap(), 0);
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn streaming_placeholders_handle_concurrent_starts() {
    let (pool, schema) = crate::test_support::test_pool_with_connections(8)
        .await
        .expect("create concurrent streaming test database");
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "concurrent-streamer").await?;
        let channel_id = insert_test_channel(&pool, "concurrent-streaming").await?;
        let mut pending = tokio::task::JoinSet::new();
        for index in 0..64 {
            let pool = pool.clone();
            pending.spawn(async move {
                ensure_streaming_agent_message(
                    &pool,
                    agent_id,
                    channel_id,
                    None,
                    &format!("concurrent-start-{index}"),
                )
                .await
            });
        }
        let mut failures = Vec::new();
        while let Some(outcome) = pending.join_next().await {
            if let Err(error) = outcome.map_err(|error| error.to_string())? {
                failures.push(error);
            }
        }
        if !failures.is_empty() {
            return Err(format!("concurrent placeholder failures: {failures:?}"));
        }
        let count: i64 = sqlx::query_scalar("select count(*) from messages where channel_id = $1")
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|error| error.to_string())?;
        assert_eq!(count, 64);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn streaming_agent_messages_append_and_finish() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "streamer").await?;
        let channel_id = insert_test_channel(&pool, "streaming").await?;
        let stream_key = "run-1:item-1";

        let message_id =
            append_streaming_agent_message(&pool, agent_id, channel_id, None, stream_key, "Hel")
                .await?;
        let same_message_id =
            append_streaming_agent_message(&pool, agent_id, channel_id, None, stream_key, "lo")
                .await?;
        assert_eq!(message_id, same_message_id);
        let delta_event: String = sqlx::query_scalar(
            r#"
            select event_json
            from ui_events
            where json_extract(event_json, '$.type') = 'message_delta'
            order by id desc
            limit 1
            "#,
        )
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let delta_event =
            serde_json::from_str::<Value>(&delta_event).map_err(|err| err.to_string())?;
        assert_eq!(delta_event["append"], "lo");
        assert_eq!(delta_event["body_length"], 5);
        finish_streaming_agent_message(&pool, stream_key, "complete").await?;

        let messages = load_messages(&pool).await?;
        let message = messages
            .iter()
            .find(|message| message.id == message_id)
            .expect("streaming message should be visible in bootstrap payload");
        assert_eq!(message.body, "Hello");
        assert_eq!(message.delivery_state, "complete");
        assert_eq!(message.stream_key, stream_key);

        upsert_runtime_thread_id(&pool, agent_id, "codex", "thread-1", "idle").await?;
        assert_eq!(
            load_runtime_thread_id(&pool, agent_id, "codex").await?,
            Some("thread-1".to_owned())
        );
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn stale_streaming_reply_is_held_instead_of_completed() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "stale-streamer").await?;
        let other_agent_id = insert_test_agent(&pool, "stale-other").await?;
        let channel_id = insert_test_channel(&pool, "stale-streaming").await?;
        let thread_root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'count from zero', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let root_seq: i64 = sqlx::query_scalar("select seq from messages where id = $1")
            .bind(thread_root_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (
                agent_id, channel_id, thread_root_id, source_message_id,
                source_kind, title, context, context_max_seq, status
            )
            values ($1, $2, $3, $3, 'inbox_wake', 'count', 'context', $4, 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(thread_root_id)
        .bind(root_seq)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:final");
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            Some(thread_root_id),
            &stream_key,
            "1",
        )
        .await?;
        sqlx::query(
            r#"
            insert into messages (
                channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body
            )
            values ($1, $2, $3, 'stale-other', 'agent', '1')
            "#,
        )
        .bind(channel_id)
        .bind(thread_root_id)
        .bind(other_agent_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        finish_streaming_agent_message(&pool, &stream_key, "complete").await?;

        let remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);
        let old_status: String =
            sqlx::query_scalar("select status from agent_work_items where id = $1")
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(old_status, "held");
        let retry_count: i64 = sqlx::query_scalar(
            "select count(*) from agent_work_items where source_kind = 'freshness_retry'",
        )
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(retry_count, 1);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn streaming_placeholder_is_reused_for_visible_reply() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "placeholder-agent").await?;
        let channel_id = insert_test_channel(&pool, "placeholder-channel").await?;
        let run_id = Uuid::new_v4();
        let pending_stream_key = format!("{run_id}:pending");
        let final_stream_key = format!("{run_id}:item-1");

        let placeholder_id =
            ensure_streaming_agent_message(&pool, agent_id, channel_id, None, &pending_stream_key)
                .await?;
        let messages = load_messages(&pool).await?;
        let placeholder = messages
            .iter()
            .find(|message| message.id == placeholder_id)
            .expect("placeholder should be visible in bootstrap payload");
        assert_eq!(placeholder.body, "");
        assert_eq!(placeholder.delivery_state, "streaming");
        assert_eq!(placeholder.stream_key, pending_stream_key);

        let adopted_id =
            adopt_streaming_agent_message_key(&pool, &pending_stream_key, &final_stream_key)
                .await?;
        assert_eq!(adopted_id, Some(placeholder_id));
        assert!(streaming_message_body_is_empty(&pool, &final_stream_key).await?);

        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &final_stream_key,
            "Done",
        )
        .await?;
        assert_eq!(message_id, placeholder_id);
        finish_streaming_agent_message(&pool, &final_stream_key, "complete").await?;

        let messages = load_messages(&pool).await?;
        let message = messages
            .iter()
            .find(|message| message.id == placeholder_id)
            .expect("final reply should reuse placeholder message");
        assert_eq!(message.body, "Done");
        assert_eq!(message.delivery_state, "complete");
        assert_eq!(message.stream_key, final_stream_key);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn completed_deferred_final_reply_survives_later_turn_error() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "final-agent").await?;
        let target_agent_id = insert_test_agent(&pool, "final-target-agent").await?;
        let channel_id = insert_test_channel(&pool, "final-mention-channel").await?;
        sqlx::query("insert into channel_members (channel_id, agent_id) values ($1, $2), ($1, $3)")
            .bind(channel_id)
            .bind(agent_id)
            .bind(target_agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        let run_id = Uuid::new_v4();
        let stream_key = format!("{run_id}:final-message");

        let message_id = append_streaming_agent_message_deferred_completion(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "Done, @final-target-agent should see this.",
        )
        .await?;
        finish_streaming_agent_message_deferred_mentions(&pool, &stream_key, "complete").await?;

        let work_items_before: i64 =
            sqlx::query_scalar("select count(*) from agent_work_items where agent_id = $1")
                .bind(target_agent_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(work_items_before, 0);

        finish_streaming_agent_message(&pool, &stream_key, "error").await?;
        dispatch_streaming_agent_message_mentions(&pool, &stream_key).await?;

        let delivery_state: String =
            sqlx::query_scalar("select delivery_state from messages where id = $1")
                .bind(message_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        let work_items_after: i64 =
            sqlx::query_scalar("select count(*) from agent_work_items where agent_id = $1")
                .bind(target_agent_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        let inbox_items_after: i64 =
            sqlx::query_scalar("select count(*) from agent_inbox_items where agent_id = $1")
                .bind(target_agent_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(delivery_state, "complete");
        assert_eq!(work_items_after, 1);
        assert_eq!(inbox_items_after, 1);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn activity_only_streaming_reply_removes_empty_terminal_message() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "activity-only-agent").await?;
        let channel_id = insert_test_channel(&pool, "activity-only-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:item-activity");
        let event = json!({
            "type": "activity",
            "kind": "thinking",
            "title": "Checking source",
            "detail": "Tracing the code path"
        });

        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            &format!("LANTOR_EVENT {event}\n"),
        )
        .await?;
        finish_streaming_agent_message(&pool, &stream_key, "complete").await?;

        let remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);

        let activity_count: i64 = sqlx::query_scalar(
            "select count(*) from agent_activities where run_id = $1 and title = 'Checking source'",
        )
        .bind(run_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(activity_count, 1);

        let leaked_messages: i64 =
            sqlx::query_scalar("select count(*) from messages where body like '%LANTOR_EVENT%'")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(leaked_messages, 0);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn streaming_control_event_split_after_marker_is_consumed() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "split-control-agent").await?;
        let channel_id = insert_test_channel(&pool, "split-control-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:split-control");
        let event = json!({
            "type": "activity",
            "kind": "thinking",
            "title": "Split marker",
            "detail": "The marker and JSON arrived separately"
        });

        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "LANTOR_EVENT\n",
        )
        .await?;
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            &event.to_string(),
        )
        .await?;
        finish_streaming_agent_message(&pool, &stream_key, "complete").await?;

        let remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);

        let activity_count: i64 = sqlx::query_scalar(
            "select count(*) from agent_activities where run_id = $1 and title = 'Split marker'",
        )
        .bind(run_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(activity_count, 1);

        let leaked_messages: i64 =
            sqlx::query_scalar("select count(*) from messages where body like '%LANTOR_EVENT%'")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(leaked_messages, 0);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn streaming_error_finish_drops_incomplete_control_fragment() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "partial-control-agent").await?;
        let channel_id = insert_test_channel(&pool, "partial-control-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:partial-control");
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "Visible update\nLANTOR_EVENT {\"type\":\"activity\"",
        )
        .await?;

        finish_streaming_agent_message(&pool, &stream_key, "error").await?;

        let row = sqlx::query("select body, delivery_state from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(row.get::<String, _>("body"), "Visible update");
        assert_eq!(row.get::<String, _>("delivery_state"), "error");

        let leaked_messages: i64 =
            sqlx::query_scalar("select count(*) from messages where body like '%LANTOR_EVENT%'")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(leaked_messages, 0);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn visible_reply_replaces_prior_activity_only_status_message() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "visible-after-progress-agent").await?;
        let channel_id = insert_test_channel(&pool, "visible-after-progress-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let progress_stream_key = format!("{run_id}:item-progress");
        let final_stream_key = format!("{run_id}:item-final");
        let event = json!({
            "type": "activity",
            "kind": "thinking",
            "title": "Checking source",
            "detail": "Tracing the code path"
        });

        let progress_message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &progress_stream_key,
            &format!("LANTOR_EVENT {event}\n"),
        )
        .await?;
        finish_streaming_agent_message(&pool, &progress_stream_key, "complete").await?;

        let final_message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &final_stream_key,
            "Done",
        )
        .await?;
        finish_streaming_agent_message(&pool, &final_stream_key, "complete").await?;

        assert_ne!(progress_message_id, final_message_id);
        let progress_message_count: i64 =
            sqlx::query_scalar("select count(*) from messages where id = $1")
                .bind(progress_message_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(progress_message_count, 0);

        let messages = load_messages(&pool).await?;
        let final_message = messages
            .iter()
            .find(|message| message.id == final_message_id)
            .expect("final reply should remain visible");
        assert_eq!(final_message.body, "Done");
        assert_eq!(final_message.delivery_state, "complete");
        assert_eq!(final_message.stream_key, final_stream_key);
        assert_eq!(
            messages
                .iter()
                .filter(|message| message.stream_key.starts_with(&run_id.to_string()))
                .count(),
            1
        );
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn multiline_control_event_is_consumed_during_streaming() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "multiline-stream-control").await?;
        let channel_id = insert_test_channel(&pool, "multiline-stream-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:item-multiline");
        let event = json!({
            "type": "activity",
            "kind": "thinking",
            "title": "Streaming control",
            "detail": "json starts on the next line"
        });

        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            &format!("LANTOR_EVENT\n{event}\n"),
        )
        .await?;

        let body: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(body, "");

        let activity_count: i64 = sqlx::query_scalar(
            "select count(*) from agent_activities where run_id = $1 and title = 'Streaming control'",
        )
        .bind(run_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(activity_count, 1);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn failed_streaming_message_strips_incomplete_control_tail() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "failed-stream-control").await?;
        let channel_id = insert_test_channel(&pool, "failed-stream-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:item-error");

        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "Working patch.\nLANTOR_EVENT\n{\"type\":\"activity\",\"title\":\"Step\"",
        )
        .await?;
        finish_streaming_agent_message(&pool, &stream_key, "error").await?;

        let row = sqlx::query("select body, delivery_state from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(row.get::<String, _>("body"), "Working patch.");
        assert_eq!(row.get::<String, _>("delivery_state"), "error");

        let leaked_messages: i64 =
            sqlx::query_scalar("select count(*) from messages where body like '%LANTOR_EVENT%'")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(leaked_messages, 0);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn silent_streaming_reply_hides_message_and_marks_work_item() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "silent-agent").await?;
        let channel_id = insert_test_channel(&pool, "silent-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status, run_id)
            values ($1, $2, 'hello', 'hi', 'running', $3)
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(run_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let inbox_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_inbox_items (
                agent_id, channel_id, kind, state, title, body_preview, work_item_id
            )
            values ($1, $2, 'dm', 'processing', 'hello', 'hi', $3)
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = "silent-run:item-1";
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            stream_key,
            "LANTOR_SILENT_REPLY: greeting only",
        )
        .await?;
        assert!(
            maybe_hide_silent_streaming_reply(
                &pool,
                agent_id,
                run_id,
                Some(work_item_id),
                stream_key,
            )
            .await?
        );

        let remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);
        let status: String =
            sqlx::query_scalar("select status from agent_work_items where id = $1")
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(status, "silent");
        let inbox_state: String =
            sqlx::query_scalar("select state from agent_inbox_items where id = $1")
                .bind(inbox_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(inbox_state, "archived");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn streaming_reminder_control_line_is_consumed() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "reminder-agent").await?;
        let channel_id = insert_test_channel(&pool, "reminder-control").await?;
        let root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'remind me later', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (
                agent_id, channel_id, thread_root_id, source_message_id, title, context, status
            )
            values ($1, $2, $3, $3, 'set reminder', 'remind me later', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(root_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let due_at = (Utc::now() + ChronoDuration::minutes(30)).to_rfc3339();
        let event = json!({
            "type": "reminder_create",
            "when": due_at,
            "title": "Check PR",
            "note": "Look at CI"
        });
        let stream_key = "reminder-run:item-1";
        let body = format!("I'll remind you.\nLANTOR_EVENT {event}");
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            Some(root_id),
            stream_key,
            &body,
        )
        .await?;

        let hidden = consume_streaming_agent_control_lines(
            &pool,
            agent_id,
            run_id,
            Some(work_item_id),
            stream_key,
        )
        .await?;
        assert!(!hidden);

        let visible_body: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(visible_body, "I'll remind you.");

        let reminders = load_reminders(&pool).await?;
        assert_eq!(reminders.len(), 1);
        assert_eq!(reminders[0].title, "Check PR");
        assert_eq!(reminders[0].note, "Look at CI");
        assert_eq!(reminders[0].creator_agent_id, Some(agent_id));
        assert_eq!(reminders[0].channel_id, Some(channel_id));
        assert_eq!(reminders[0].thread_root_id, Some(root_id));
        assert_eq!(reminders[0].message_id, Some(root_id));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn streaming_artifact_control_line_is_consumed_and_hidden() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "artifact-stream-agent").await?;
        let channel_id = insert_test_channel(&pool, "artifact-stream-control").await?;
        let root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'make an architecture artifact', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (
                agent_id, channel_id, thread_root_id, source_message_id, title, context, status
            )
            values ($1, $2, $3, $3, 'create artifact', 'make an architecture artifact', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(root_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let event = json!({
            "type": "artifact_create",
            "channel_id": channel_id,
            "thread_root_id": root_id,
            "kind": "markdown",
            "title": "Architecture report",
            "summary": "Markdown architecture summary.",
            "content": "# Architecture\n\n- UI\n- Backend\n- Postgres"
        });
        let stream_key = "artifact-run:item-1";
        let raw_control_message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            Some(root_id),
            stream_key,
            &format!("LANTOR_EVENT {event}"),
        )
        .await?;

        let hidden = consume_streaming_agent_control_lines(
            &pool,
            agent_id,
            run_id,
            Some(work_item_id),
            stream_key,
        )
        .await?;
        assert!(hidden);

        let raw_remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(raw_control_message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(raw_remaining, 0);

        let artifact = sqlx::query(
            r#"
            select kind, title, content
            from artifacts
            where channel_id = $1 and thread_root_id = $2
            "#,
        )
        .bind(channel_id)
        .bind(root_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(artifact.get::<String, _>("kind"), "markdown");
        assert_eq!(artifact.get::<String, _>("title"), "Architecture report");
        assert!(artifact
            .get::<String, _>("content")
            .contains("# Architecture"));

        let visible_messages = load_messages(&pool).await?;
        assert!(!visible_messages
            .iter()
            .any(|message| message.body.contains("LANTOR_EVENT")));
        assert!(visible_messages.iter().any(|message| message
            .body
            .contains("Created artifact: Architecture report")));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn streaming_finish_consumes_channel_create_control_line() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "creator-agent").await?;
        let reviewer_id = insert_test_agent(&pool, "Hancock").await?;
        let source_channel_id = insert_test_channel(&pool, "source-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'claude stream-json', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let event = json!({
            "type": "channel_create",
            "name": "lantor-ui-design",
            "description": "讨论 Lantor UI 设计后续工作",
            "agent_handles": ["hancock"]
        });
        let stream_key = format!("{run_id}:claude-assistant");
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            source_channel_id,
            None,
            &stream_key,
            &format!("好的，我来创建。\n\nLANTOR_EVENT {event}"),
        )
        .await?;

        finish_streaming_agent_message(&pool, &stream_key, "complete").await?;

        let visible_body: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(visible_body, "好的，我来创建。");

        let channel_id: Uuid =
            sqlx::query_scalar("select id from channels where name = 'lantor-ui-design'")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        let member_count: i64 = sqlx::query_scalar(
            r#"
            select count(*)
            from channel_members
            where channel_id = $1 and agent_id in ($2, $3)
            "#,
        )
        .bind(channel_id)
        .bind(agent_id)
        .bind(reviewer_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(member_count, 2);

        let leaked_messages: i64 =
            sqlx::query_scalar("select count(*) from messages where body like '%LANTOR_EVENT%'")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(leaked_messages, 0);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn streaming_unsupported_artifact_control_line_removes_empty_terminal_message() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "unsupported-artifact-agent").await?;
        let channel_id = insert_test_channel(&pool, "unsupported-artifact-control").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'codex app-server', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let event = json!({
            "type": "artifact_create",
            "channel_id": channel_id,
            "kind": "html",
            "title": "Unsupported HTML",
            "content": "<main>not supported</main>"
        });
        let stream_key = "unsupported-artifact-run:item-1";
        let raw_control_message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            stream_key,
            &format!("LANTOR_EVENT {event}"),
        )
        .await?;

        let hidden =
            consume_streaming_agent_control_lines(&pool, agent_id, run_id, None, stream_key)
                .await?;
        assert!(!hidden);

        let raw_remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(raw_control_message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(raw_remaining, 1);

        finish_streaming_agent_message(&pool, stream_key, "complete").await?;
        let remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(raw_control_message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);

        let artifact_count: i64 =
            sqlx::query_scalar("select count(*) from artifacts where channel_id = $1")
                .bind(channel_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(artifact_count, 0);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn split_control_payload_never_enters_message_body_or_outbox() {
    let (pool, database) = test_pool().await.expect("isolated database");
    let agent = insert_test_agent(&pool, "gate-agent").await.unwrap();
    let channel = insert_test_channel(&pool, "gate-channel").await.unwrap();
    let run: Uuid = sqlx::query_scalar("insert into agent_runs (agent_id, command, status) values ($1, 'fixture', 'running') returning id")
        .bind(agent).fetch_one(&pool).await.unwrap();
    let key = format!("{run}:gate-regression");
    let message_id =
        append_streaming_agent_message(&pool, agent, channel, None, &key, "Visible before.\n\n")
            .await
            .unwrap();
    let content = "中文🦊 with \"quoted braces }\" and a new line\n".repeat(160);
    let control = json!({"type":"artifact_create", "channel_id":channel, "kind":"markdown", "title":"Gated artifact", "content":content});
    let rest = format!("LANTOR_EVENT {control}\n\nVisible after.");
    let expected = "Visible before.\n\n\n\nVisible after.";
    let mut cursor = 0_i64;
    let mut deliveries = 0;
    for chunk in rest.chars().collect::<Vec<_>>().chunks(47) {
        append_streaming_agent_message(
            &pool,
            agent,
            channel,
            None,
            &key,
            &chunk.iter().collect::<String>(),
        )
        .await
        .unwrap();
        let body: String = sqlx::query_scalar("select body from messages where id=$1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(
            expected.starts_with(&body),
            "raw control entered messages.body: {body}"
        );
        let rows = sqlx::query("select id,event_json from ui_events where id>$1 order by id")
            .bind(cursor)
            .fetch_all(&pool)
            .await
            .unwrap();
        for row in rows {
            cursor = row.get("id");
            let event: Value = serde_json::from_str(row.get::<&str, _>("event_json")).unwrap();
            let visible = if event["type"] == "message_delta"
                && event["message_id"] == message_id.to_string()
            {
                event["append"].as_str()
            } else if event["type"] == "message_upsert"
                && event["message"]["id"] == message_id.to_string()
            {
                event["message"]["body"].as_str()
            } else {
                None
            };
            if let Some(visible) = visible {
                deliveries += 1;
                assert!(!visible.contains("LANT"));
                assert!(!visible.contains("artifact_create"));
                assert!(!visible.contains("quoted braces"));
            }
        }
    }
    finish_streaming_agent_message(&pool, &key, "complete")
        .await
        .unwrap();
    let body: String = sqlx::query_scalar("select body from messages where id=$1")
        .bind(message_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(body, expected);
    let artifacts: i64 = sqlx::query_scalar(
        "select count(*) from artifacts where title='Gated artifact' and content=$1",
    )
    .bind(content.trim())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(artifacts, 1);
    assert!(deliveries > 0);
    assert!(!super::stream_buffers()
        .lock()
        .unwrap()
        .contains_key(&super::stream_buffer_key(&pool, &key)));
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn literal_control_reference_survives_finalization_and_cancel_discards_pending() {
    let (pool, database) = test_pool().await.expect("isolated database");
    let agent = insert_test_agent(&pool, "literal-agent").await.unwrap();
    let channel = insert_test_channel(&pool, "literal-channel").await.unwrap();
    let run: Uuid = sqlx::query_scalar("insert into agent_runs (agent_id, command, status) values ($1, 'fixture', 'running') returning id")
        .bind(agent).fetch_one(&pool).await.unwrap();
    let key = format!("{run}:literal-regression");
    let expected = format!("正文引用 `LANTOR_EVENT {{`，{}\n```json\nLANTOR_EVENT {{\"type\":\"activity\",\"title\":\"Example only\"}}\n```", "后续说明必须完整保留。".repeat(120));
    let message = append_streaming_agent_message(&pool, agent, channel, None, &key, &expected)
        .await
        .unwrap();
    finish_streaming_agent_message(&pool, &key, "complete")
        .await
        .unwrap();
    let body: String = sqlx::query_scalar("select body from messages where id=$1")
        .bind(message)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(body, expected);
    let receipts: i64 =
        sqlx::query_scalar("select count(*) from agent_event_receipts where run_id=$1")
            .bind(run)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(receipts, 0, "quoted examples are never executed");
    let key = format!("{run}:cancel-regression");
    append_streaming_agent_message(
        &pool,
        agent,
        channel,
        None,
        &key,
        "Before cancel\nLANTOR_EVENT {\"type\":\"activity\"",
    )
    .await
    .unwrap();
    assert!(!streaming_message_body_is_empty(&pool, &key).await.unwrap());
    finish_streaming_agent_message(&pool, &key, "error")
        .await
        .unwrap();
    let body: String = sqlx::query_scalar("select body from messages where stream_key=$1")
        .bind(&key)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(body, "Before cancel");
    assert!(!super::stream_buffers()
        .lock()
        .unwrap()
        .contains_key(&super::stream_buffer_key(&pool, &key)));
    let key = format!("{run}:superseded-regression");
    append_streaming_agent_message(&pool, agent, channel, None, &key, "LANTOR_EVENT {")
        .await
        .unwrap();
    assert!(
        !streaming_message_body_is_empty(&pool, &key).await.unwrap(),
        "item/completed must not append its full text again"
    );
    super::delete_streaming_agent_message_by_key(&pool, &key, "superseded_intermediate_reply")
        .await
        .unwrap();
    assert!(!super::stream_buffers()
        .lock()
        .unwrap()
        .contains_key(&super::stream_buffer_key(&pool, &key)));
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn text_block_boundary_keeps_next_control_out_of_prior_prose() {
    let (pool, database) = test_pool().await.expect("isolated database");
    let agent = insert_test_agent(&pool, "block-agent").await.unwrap();
    let channel = insert_test_channel(&pool, "block-channel").await.unwrap();
    let run: Uuid = sqlx::query_scalar("insert into agent_runs (agent_id, command, status) values ($1, 'fixture', 'running') returning id")
        .bind(agent).fetch_one(&pool).await.unwrap();
    let key = format!("{run}:claude-assistant");
    append_streaming_agent_message(&pool, agent, channel, None, &key, "移动端。")
        .await
        .unwrap();
    super::start_streaming_agent_text_block(&pool, agent, channel, None, &key)
        .await
        .unwrap();
    append_streaming_agent_message(
        &pool,
        agent,
        channel,
        None,
        &key,
        "LANTOR_EVENT {\"type\":\"activity\",\"title\":\"Separate block\"}",
    )
    .await
    .unwrap();
    super::start_streaming_agent_text_block(&pool, agent, channel, None, &key)
        .await
        .unwrap();
    append_streaming_agent_message(&pool, agent, channel, None, &key, "审计完成。")
        .await
        .unwrap();
    finish_streaming_agent_message(&pool, &key, "complete")
        .await
        .unwrap();
    let body: String = sqlx::query_scalar("select body from messages where stream_key=$1")
        .bind(&key)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(body, "移动端。\n\n\n\n审计完成。");
    let accepted: i64 =
        sqlx::query_scalar("select count(*) from agent_event_receipts where run_id=$1")
            .bind(run)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(accepted, 1);
    drop_test_schema(pool, database).await;
}

async fn message_seq(pool: &sqlx::SqlitePool, message_id: Uuid) -> i64 {
    sqlx::query_scalar("select seq from messages where id = $1")
        .bind(message_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn insert_owner_message(pool: &sqlx::SqlitePool, channel_id: Uuid, body: &str) -> Uuid {
    sqlx::query_scalar(
        "insert into messages (channel_id, sender_name, sender_role, body) values ($1, 'Dylan', 'owner', $2) returning id",
    )
    .bind(channel_id)
    .bind(body)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn latest_ui_event(pool: &sqlx::SqlitePool) -> Value {
    let event_json: String =
        sqlx::query_scalar("select event_json from ui_events order by id desc limit 1")
            .fetch_one(pool)
            .await
            .unwrap();
    serde_json::from_str(&event_json).unwrap()
}

#[tokio::test]
async fn first_visible_text_orders_reply_after_messages_posted_meanwhile() {
    let Some((pool, database)) = test_pool().await else {
        return;
    };
    let agent_id = insert_test_agent(&pool, "late-replier").await.unwrap();
    let channel_id = insert_test_channel(&pool, "reply-order").await.unwrap();
    let stream_key = "run-order:item-1";

    let placeholder_id =
        ensure_streaming_agent_message(&pool, agent_id, channel_id, None, stream_key)
            .await
            .unwrap();
    let owner_id = insert_owner_message(&pool, channel_id, "done yet?").await;
    let owner_seq = message_seq(&pool, owner_id).await;
    assert!(message_seq(&pool, placeholder_id).await < owner_seq);

    let reply_id =
        append_streaming_agent_message(&pool, agent_id, channel_id, None, stream_key, "Hel")
            .await
            .unwrap();
    assert_eq!(reply_id, placeholder_id);
    let reply_seq = message_seq(&pool, reply_id).await;
    assert!(
        reply_seq > owner_seq,
        "reply should sort after the owner message posted meanwhile"
    );
    let event = latest_ui_event(&pool).await;
    assert_eq!(event["type"], "message_upsert");
    assert_eq!(event["reason"], "stream_first_text");
    assert_eq!(event["message"]["body"], "Hel");
    assert_eq!(event["message"]["seq"], reply_seq);

    append_streaming_agent_message(&pool, agent_id, channel_id, None, stream_key, "lo")
        .await
        .unwrap();
    assert_eq!(
        message_seq(&pool, reply_id).await,
        reply_seq,
        "later deltas keep the order"
    );
    let event = latest_ui_event(&pool).await;
    assert_eq!(event["type"], "message_delta");
    assert_eq!(event["append"], "lo");

    finish_streaming_agent_message(&pool, stream_key, "complete")
        .await
        .unwrap();
    assert_eq!(message_seq(&pool, reply_id).await, reply_seq);
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn reconciled_first_visible_text_orders_reply_after_messages_posted_meanwhile() {
    let Some((pool, database)) = test_pool().await else {
        return;
    };
    let agent_id = insert_test_agent(&pool, "reconciled-replier")
        .await
        .unwrap();
    let channel_id = insert_test_channel(&pool, "reconciled-order")
        .await
        .unwrap();
    let stream_key = "run-reconcile:item-1";

    let placeholder_id =
        ensure_streaming_agent_message(&pool, agent_id, channel_id, None, stream_key)
            .await
            .unwrap();
    let owner_id = insert_owner_message(&pool, channel_id, "still there?").await;
    let owner_seq = message_seq(&pool, owner_id).await;

    reconcile_streaming_agent_message(
        &pool,
        agent_id,
        channel_id,
        None,
        stream_key,
        &["Hello".to_owned()],
    )
    .await
    .unwrap();
    let reply_seq = message_seq(&pool, placeholder_id).await;
    assert!(reply_seq > owner_seq);
    let event = latest_ui_event(&pool).await;
    assert_eq!(event["type"], "message_upsert");
    assert_eq!(event["reason"], "stream_reconciled");
    assert_eq!(event["message"]["body"], "Hello");

    reconcile_streaming_agent_message(
        &pool,
        agent_id,
        channel_id,
        None,
        stream_key,
        &["Hello again".to_owned()],
    )
    .await
    .unwrap();
    assert_eq!(
        message_seq(&pool, placeholder_id).await,
        reply_seq,
        "rebuilding a non-empty body keeps the order"
    );
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn completed_streaming_reply_attaches_linked_workspace_files() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let workspace = std::env::temp_dir().join(format!("lantor-stream-links-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&workspace).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    std::fs::write(workspace.join("chart.png"), b"png").unwrap();
    let result: Result<Vec<String>, String> = async {
        let agent_id = insert_test_agent(&pool, "stream-linker").await?;
        sqlx::query("update agents set working_directory = $1 where id = $2")
            .bind(workspace.to_string_lossy().as_ref())
            .bind(agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        let channel_id = insert_test_channel(&pool, "stream-links").await?;
        let chart = workspace.join("chart.png").to_string_lossy().into_owned();
        let stream_key = "stream-links:item";
        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            stream_key,
            "Chart: [chart](",
        )
        .await?;
        let count = || async {
            sqlx::query_scalar::<_, i64>(
                "select count(*) from message_attachments where message_id = $1",
            )
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())
        };
        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            stream_key,
            &format!("{chart})"),
        )
        .await?;
        assert_eq!(count().await?, 0, "nothing is snapshotted while streaming");
        finish_streaming_agent_message(&pool, stream_key, "complete").await?;

        let rows = sqlx::query(
            "select storage_path, source_path from message_attachments where message_id = $1",
        )
        .bind(message_id)
        .fetch_all(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let storage_paths = rows
            .iter()
            .map(|row| row.get::<String, _>("storage_path"))
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].get::<Option<String>, _>("source_path").as_deref(),
            Some(chart.as_str())
        );
        Ok(storage_paths)
    }
    .await;
    drop_test_schema(pool, schema).await;
    let _ = std::fs::remove_dir_all(&workspace);
    // Completion uses the configured attachment root; remove what it wrote.
    crate::attachments::remove_attachment_files(&result.clone().unwrap_or_default());
    result.unwrap();
}

#[tokio::test]
async fn batched_streaming_deltas_flush_first_token_and_coalesce_follow_ups() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "stream-batch").await?;
        let channel_id = insert_test_channel(&pool, "stream-batch").await?;
        let stream_key = "stream-batch:item";

        // First visible chunk persists immediately so time-to-first-token is unchanged.
        let message_id = append_streaming_agent_message_batched(
            &pool, agent_id, channel_id, None, stream_key, "Hello",
        )
        .await?;
        let first_body: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(first_body, "Hello");

        // Rapid follow-up deltas coalesce in memory rather than committing once per token.
        for chunk in [" ", "w", "o", "r", "l", "d", "!"] {
            append_streaming_agent_message_batched(
                &pool, agent_id, channel_id, None, stream_key, chunk,
            )
            .await?;
        }
        let delta_events_before_flush: i64 = sqlx::query_scalar(
            "select count(*) from ui_events where json_extract(event_json, '$.type') = 'message_delta'",
        )
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(
            delta_events_before_flush, 0,
            "rapid deltas within the coalescing window should buffer before DB commit"
        );

        // Finishing the stream flushes all buffered text in a single write before completion.
        finish_streaming_agent_message(&pool, stream_key, "complete").await?;
        let (final_body, state): (String, String) =
            sqlx::query_as("select body, delivery_state from messages where id = $1")
                .bind(message_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(final_body, "Hello world!");
        assert_eq!(state, "complete");

        let delta_events_after_finish: i64 = sqlx::query_scalar(
            "select count(*) from ui_events where json_extract(event_json, '$.type') = 'message_delta'",
        )
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(
            delta_events_after_finish, 1,
            "all 7 rapid deltas should coalesce into one SQLite delta event"
        );
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn silent_reply_retracts_preceding_stray_streaming_text() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "silent-retract-agent").await?;
        let channel_id = insert_test_channel(&pool, "silent-retract-channel").await?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'freshness retry', 'retry', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'claude stream-json', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:claude-assistant");

        let message_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "LANTOR_EVENT_SILENT_PLACEHOLDER\n",
        )
        .await?;
        let drafted: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(drafted, "LANTOR_EVENT_SILENT_PLACEHOLDER\n");

        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "LANTOR_SILENT_REPLY: already covered",
        )
        .await?;

        let hidden = consume_streaming_agent_control_lines(
            &pool,
            agent_id,
            run_id,
            Some(work_item_id),
            &stream_key,
        )
        .await?;
        assert!(hidden);

        let remaining: i64 = sqlx::query_scalar("select count(*) from messages where id = $1")
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);

        let status: String =
            sqlx::query_scalar("select status from agent_work_items where id = $1")
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(status, "silent");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn silent_reply_across_blocks_and_trailing_stray_text_stays_hidden() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "silent-blocks-agent").await?;
        let channel_id = insert_test_channel(&pool, "silent-blocks-channel").await?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'freshness retry', 'retry', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'claude stream-json', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:claude-assistant");

        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "LANTOR_EVENT_SILENT_PLACEHOLDER",
        )
        .await?;
        start_streaming_agent_text_block(&pool, agent_id, channel_id, None, &stream_key).await?;
        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "LANTOR_SILENT_REPLY: already covered\n",
        )
        .await?;
        start_streaming_agent_text_block(&pool, agent_id, channel_id, None, &stream_key).await?;
        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "trailing stray text",
        )
        .await?;

        let hidden = consume_streaming_agent_control_lines(
            &pool,
            agent_id,
            run_id,
            Some(work_item_id),
            &stream_key,
        )
        .await?;
        assert!(hidden);

        let remaining: i64 =
            sqlx::query_scalar("select count(*) from messages where stream_key = $1")
                .bind(&stream_key)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(remaining, 0);

        let status: String =
            sqlx::query_scalar("select status from agent_work_items where id = $1")
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(status, "silent");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn reconciled_silent_reply_retracts_stray_visible_text() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "silent-reconcile-agent").await?;
        let channel_id = insert_test_channel(&pool, "silent-reconcile-channel").await?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'freshness retry', 'retry', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'claude stream-json', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let stream_key = format!("{run_id}:claude-assistant");

        append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            "LANTOR_EVENT_SILENT_PLACEHOLDER",
        )
        .await?;
        reconcile_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &stream_key,
            &[
                "LANTOR_EVENT_SILENT_PLACEHOLDER".to_owned(),
                "LANTOR_SILENT_REPLY: already covered\n".to_owned(),
            ],
        )
        .await?;

        let remaining_after_reconcile: i64 =
            sqlx::query_scalar("select count(*) from messages where stream_key = $1")
                .bind(&stream_key)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(remaining_after_reconcile, 0);

        let hidden = consume_streaming_agent_control_lines(
            &pool,
            agent_id,
            run_id,
            Some(work_item_id),
            &stream_key,
        )
        .await?;
        assert!(hidden);

        let status: String =
            sqlx::query_scalar("select status from agent_work_items where id = $1")
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        assert_eq!(status, "silent");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn non_silent_hide_empty_event_still_preserves_visible_text_and_fenced_silent_is_literal() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "artifact-prose-agent").await?;
        let channel_id = insert_test_channel(&pool, "artifact-prose-channel").await?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'claude stream-json', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        // 1. Artifact control event + visible prose must keep the visible prose.
        let artifact_key = format!("{run_id}:artifact-with-prose");
        let artifact_event = json!({
            "type": "artifact_create",
            "channel_id": channel_id,
            "kind": "markdown",
            "title": "Report",
            "content": "# Summary"
        });
        let artifact_msg_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &artifact_key,
            &format!("Here is the report.\nLANTOR_EVENT {artifact_event}"),
        )
        .await?;
        let hidden =
            consume_streaming_agent_control_lines(&pool, agent_id, run_id, None, &artifact_key)
                .await?;
        assert!(!hidden);
        finish_streaming_agent_message(&pool, &artifact_key, "complete").await?;
        let body: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(artifact_msg_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(body.trim(), "Here is the report.");

        // 2. A fenced code block showing LANTOR_SILENT_REPLY must stay literal.
        let run_id_2: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (agent_id, command, status)
            values ($1, 'claude stream-json', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let fenced_key = format!("{run_id_2}:fenced-silent");
        let fenced_body = "Use this marker:\n```\nLANTOR_SILENT_REPLY: reason\n```";
        let fenced_msg_id = append_streaming_agent_message(
            &pool,
            agent_id,
            channel_id,
            None,
            &fenced_key,
            fenced_body,
        )
        .await?;
        let hidden =
            consume_streaming_agent_control_lines(&pool, agent_id, run_id_2, None, &fenced_key)
                .await?;
        assert!(!hidden);
        finish_streaming_agent_message(&pool, &fenced_key, "complete").await?;
        let saved_fenced: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(fenced_msg_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(saved_fenced, fenced_body);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}
