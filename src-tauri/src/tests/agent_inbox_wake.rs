use super::{
    build_steer_followup_prompt, create_agent_inbox_item, enqueue_agent_work_if_available,
    ensure_agent_inbox_wake_work_item, inbox_wake_context, inbox_wake_context_with_wiki,
    AgentInboxItemInput, InboxWakeItem,
};
use crate::channels::open_dm_with_agent_in_pool;
use crate::context_tool::short_id;
use crate::message_store::send_owner_message_in_pool;
use crate::models::AttachmentUpload;
use crate::prompts::WORK_ITEM_FINISH_PROMPT;
use crate::runtime::surface::render_surface_context;
use crate::test_support::{
    drop_test_schema, insert_test_agent, insert_test_channel, test_pool, test_pool_with_connections,
};
use crate::ui_notifications::reconcile_work_item_change;
use chrono::Utc;
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

#[test]
fn inbox_wake_context_keeps_selected_message_without_unrelated_summary() {
    let channel_id = Uuid::new_v4();
    let thread_root_id = Uuid::new_v4();
    let source_message_id = Uuid::new_v4();
    let inbox_id = Uuid::new_v4();
    let context = inbox_wake_context(&[InboxWakeItem {
        id: inbox_id,
        channel_id: Some(channel_id),
        channel_name: Some("support".to_owned()),
        channel_kind: Some("channel".to_owned()),
        thread_root_id: Some(thread_root_id),
        source_message_id: Some(source_message_id),
        task_id: None,
        kind: "owner_thread_followup".to_owned(),
        priority: 90,
        title: "Handle follow-up".to_owned(),
        body_preview: "please use the latest numbers\nand reply directly".to_owned(),
        attachment_summary: String::new(),
        message_seq: None,
        message_created_at: Some(Utc::now()),
        sender_name: Some("Dylan".to_owned()),
        sender_role: Some("owner".to_owned()),
    }]);

    assert!(context.contains("[target=#support:"));
    assert!(context.contains(&format!("msg={}", short_id(source_message_id))));
    assert!(context.contains("type=owner"));
    assert!(context.contains("Dylan: please use the latest numbers and reply directly"));
    // How to handle the selected item is in the system prompt, not repeated
    // in every wake.
    assert!(!context.contains("inbox-read"));
    assert!(context.contains("Default inbox item:"));
    assert!(context.contains(&format!("inbox_id: {inbox_id}")));
    assert!(!context.contains("Other active inbox targets:"));
    assert!(!context.contains("Warm-runtime guard"));
}

#[test]
fn inbox_wake_context_announces_the_channel_wiki_without_repeating_policy() {
    let thread_root_id = Uuid::new_v4();
    let source_message_id = Uuid::new_v4();
    let context = inbox_wake_context_with_wiki(
        &[InboxWakeItem {
            id: Uuid::new_v4(),
            channel_id: Some(Uuid::new_v4()),
            channel_name: Some("support".to_owned()),
            channel_kind: Some("channel".to_owned()),
            thread_root_id: Some(thread_root_id),
            source_message_id: Some(source_message_id),
            task_id: None,
            kind: "mention".to_owned(),
            priority: 90,
            title: "@worker continue".to_owned(),
            body_preview: "@worker continue".to_owned(),
            attachment_summary: String::new(),
            message_seq: None,
            message_created_at: Some(Utc::now()),
            sender_name: Some("Dylan".to_owned()),
            sender_role: Some("owner".to_owned()),
        }],
        Some("Channel wiki for #support (rev abcd1234, updated 2026-01-01T00:00:00Z by @worker) — required reading before substantive work; skip if you already read this revision:\n# Support playbook"),
    );

    assert!(context.contains("# Support playbook"));
    assert!(context.contains("@worker continue"));
    assert!(!context.contains("Recent same-thread context"));
    assert!(!context.contains("Existing-thread context rule"));
}

#[test]
fn inbox_wake_context_tells_task_available_agents_to_claim_silently() {
    let context = inbox_wake_context(&[InboxWakeItem {
        id: Uuid::new_v4(),
        channel_id: Some(Uuid::new_v4()),
        channel_name: Some("builders".to_owned()),
        channel_kind: Some("channel".to_owned()),
        thread_root_id: Some(Uuid::new_v4()),
        source_message_id: Some(Uuid::new_v4()),
        task_id: Some(Uuid::new_v4()),
        kind: "task_available".to_owned(),
        priority: 70,
        title: "Implement queue behavior".to_owned(),
        body_preview: "Implement queue behavior".to_owned(),
        attachment_summary: String::new(),
        message_seq: None,
        message_created_at: Some(Utc::now()),
        sender_name: Some("Dylan".to_owned()),
        sender_role: Some("owner".to_owned()),
    }]);

    assert!(context.contains("Task claim opportunity mode:"));
    assert!(context.contains("competitive, unassigned task opportunity"));
    assert!(context.contains(r#"LANTOR_EVENT {"type":"task_claim","task_number":...}"#));
    assert!(context.contains("LANTOR_SILENT_REPLY: claim attempted"));
    assert!(context.contains("do not emit activity events"));
    assert!(context.contains("task_assigned inbox turn"));
}

#[test]
fn steer_followup_prompt_uses_compact_inbox_headers() {
    let thread_root_id = Uuid::new_v4();
    let source_message_id = Uuid::new_v4();
    let inbox_id = Uuid::new_v4();
    let prompt = build_steer_followup_prompt(&[InboxWakeItem {
        id: inbox_id,
        channel_id: Some(Uuid::new_v4()),
        channel_name: Some("support".to_owned()),
        channel_kind: Some("channel".to_owned()),
        thread_root_id: Some(thread_root_id),
        source_message_id: Some(source_message_id),
        task_id: None,
        kind: "owner_thread_followup".to_owned(),
        priority: 90,
        title: "Handle follow-up".to_owned(),
        body_preview: "please use the latest numbers\nand reply directly".to_owned(),
        attachment_summary:
            "attachment_id=00000000-0000-0000-0000-000000000001 name='metrics.csv' mime=text/csv size=123 local_path='/tmp/metrics.csv'"
                .to_owned(),
        message_seq: None,
        message_created_at: Some(Utc::now()),
        sender_name: Some("Dylan".to_owned()),
        sender_role: Some("owner".to_owned()),
    }]);

    assert!(prompt.contains("Same-channel/thread live inbox follow-up."));
    assert!(prompt.contains("Default reply target for normal assistant text: #support:"));
    assert!(prompt.contains("newest input for the active turn"));
    assert!(prompt.contains(&format!("msg={}", short_id(source_message_id))));
    assert!(prompt.contains("attachments:"));
    assert!(prompt.contains("attachment_id=00000000-0000-0000-0000-000000000001"));
    assert!(prompt.contains("attachment-info"));
    assert!(prompt.contains(&format!("inbox_id: {inbox_id}")));
    assert!(!prompt.contains("archived automatically"));
    assert!(!prompt.contains("inbox-archive --inbox-id <id>"));
    assert!(!prompt.contains("Current Lantor inbox processing turn:"));
    assert!(!prompt.contains("title: Handle follow-up"));
    assert!(!prompt.contains("kind: owner_thread_followup"));
    assert!(!prompt.contains(WORK_ITEM_FINISH_PROMPT));
}

#[tokio::test]
async fn inbox_wake_thread_context_is_read_once_at_turn_start() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "resume-agent").await?;
        let channel_id = insert_test_channel(&pool, "resume-thread").await?;
        sqlx::query(
            r#"
            insert into channel_members (channel_id, agent_id)
            values ($1, $2)
            "#,
        )
        .bind(channel_id)
        .bind(agent_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let thread_root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'please debug the network failure', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let attachment_id: Uuid = sqlx::query_scalar(
            r#"
            insert into message_attachments (
                message_id, original_name, mime_type, size_bytes, storage_path
            )
            values ($1, 'debug.log', 'text/plain', 12, '/tmp/debug.log')
            returning id
            "#,
        )
        .bind(thread_root_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        sqlx::query(
            r#"
            insert into messages (
                channel_id, thread_root_id, sender_agent_id, sender_name, sender_role,
                body, delivery_state, is_task
            )
            values ($1, $2, $3, 'Air-resume-agent', 'agent',
                    'partial investigation before network error', 'error', false)
            "#,
        )
        .bind(channel_id)
        .bind(thread_root_id)
        .bind(agent_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let source_message_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, thread_root_id, sender_name, sender_role, body, is_task)
            values ($1, $2, 'Dylan', 'owner', '@resume-agent resume this thread', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .bind(thread_root_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        create_agent_inbox_item(
            &pool,
            AgentInboxItemInput {
                agent_id,
                channel_id: Some(channel_id),
                thread_root_id: Some(thread_root_id),
                source_message_id: Some(source_message_id),
                task_id: None,
                kind: "mention",
                priority: 80,
                title: "@resume-agent resume this thread",
                body_preview: "@resume-agent resume this thread",
                payload: json!({}),
            },
        )
        .await?;

        ensure_agent_inbox_wake_work_item(&pool, agent_id).await?;
        let context: String = sqlx::query_scalar(
            r#"
            select context
            from agent_work_items
            where agent_id = $1 and source_kind = 'inbox_wake'
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        // Queued work stores only what woke the agent; the thread is read
        // when the turn starts, so it appears once and is current.
        assert!(context.contains("@resume-agent resume this thread"));
        assert!(!context.contains("please debug the network failure"));
        assert!(!context.contains("partial investigation before network error"));

        let prompt_context = render_surface_context(
            &pool,
            &context,
            None,
            Some(channel_id),
            Some("resume-thread"),
            Some(thread_root_id),
        )
        .await?
        .context;
        assert!(!prompt_context.contains("Existing-thread context rule"));
        assert!(prompt_context.contains("Default inbox item:"));
        assert!(prompt_context.contains("Same-thread recent context"));
        assert_eq!(prompt_context.matches("please debug the network failure").count(), 1);
        assert_eq!(
            prompt_context.matches("partial investigation before network error").count(),
            1
        );
        assert_eq!(prompt_context.matches(&attachment_id.to_string()).count(), 1);
        assert!(prompt_context.contains("debug.log"));
        assert!(prompt_context.contains("attachment-info"));
        assert!(prompt_context.contains("delivery=error"));
        assert!(prompt_context.contains(" time="));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn inbox_wake_context_exposes_root_message_attachments() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "file-agent").await?;
        let channel_id = insert_test_channel(&pool, "file-root").await?;

        let message = send_owner_message_in_pool(
            &pool,
            None,
            channel_id,
            None,
            "@file-agent please inspect the attached plan",
            false,
            vec![AttachmentUpload {
                original_name: "plan.md".to_owned(),
                mime_type: "text/markdown".to_owned(),
                bytes: b"# plan\n".to_vec(),
                staged: None,
                source_path: None,
            }],
        )
        .await?;
        let attachment_id = message
            .attachments
            .first()
            .ok_or_else(|| "expected attachment on message".to_owned())?
            .id;

        let context: String = sqlx::query_scalar(
            r#"
            select context
            from agent_work_items
            where agent_id = $1 and source_kind = 'inbox_wake'
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        assert!(context.contains("@file-agent please inspect the attached plan"));
        assert!(context.contains("attachments:"));
        assert!(context.contains(&attachment_id.to_string()));
        assert!(context.contains("plan.md"));
        assert!(context.contains("text/markdown"));
        assert!(context.contains("attachment-info"));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn inbox_wake_creates_work_items_without_serializing_unread_items() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "inbox-reschedule").await?;
        let dm_channel_id = Uuid::parse_str(&open_dm_with_agent_in_pool(&pool, agent_id).await?)
            .map_err(|err| err.to_string())?;

        send_owner_message_in_pool(
            &pool,
            None,
            dm_channel_id,
            None,
            "first inbox item",
            false,
            vec![],
        )
        .await?;
        send_owner_message_in_pool(
            &pool,
            None,
            dm_channel_id,
            None,
            "second inbox item",
            false,
            vec![],
        )
        .await?;

        let initial_work_items: Vec<Uuid> = sqlx::query_scalar(
            "select id from agent_work_items where agent_id = $1 order by created_at asc",
        )
        .bind(agent_id)
        .fetch_all(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(initial_work_items.len(), 2);

        let state_counts = sqlx::query(
            r#"
            select
                count(*) filter (where state = 'processing') as processing,
                count(*) filter (where state = 'unread') as unread
            from agent_inbox_items
            where agent_id = $1
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(state_counts.get::<Option<i64>, _>("processing"), Some(2));
        assert_eq!(state_counts.get::<Option<i64>, _>("unread"), Some(0));

        sqlx::query("update agent_work_items set status = 'done' where id = $1")
            .bind(initial_work_items[0])
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        reconcile_work_item_change(&pool, initial_work_items[0], "test_done").await?;

        let final_work_items: Vec<Uuid> = sqlx::query_scalar(
            "select id from agent_work_items where agent_id = $1 order by created_at asc",
        )
        .bind(agent_id)
        .fetch_all(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(final_work_items.len(), 2);
        let state_counts = sqlx::query(
            r#"
            select
                count(*) filter (where state = 'archived') as archived,
                count(*) filter (where state = 'processing') as processing,
                count(*) filter (where state = 'unread') as unread
            from agent_inbox_items
            where agent_id = $1
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(state_counts.get::<Option<i64>, _>("archived"), Some(1));
        assert_eq!(state_counts.get::<Option<i64>, _>("processing"), Some(1));
        assert_eq!(state_counts.get::<Option<i64>, _>("unread"), Some(0));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn inbox_wake_batches_unread_items_for_same_thread() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "inbox-batch").await?;
        let channel_id = insert_test_channel(&pool, "batch-thread").await?;
        sqlx::query(
            r#"
            insert into channel_members (channel_id, agent_id)
            values ($1, $2)
            "#,
        )
        .bind(channel_id)
        .bind(agent_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', '@inbox-batch please investigate', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            r#"
            insert into agent_work_items (
                agent_id, channel_id, thread_root_id, source_message_id, title, context, status
            )
            values ($1, $2, $3, $3, 'Initial dispatch', 'Initial dispatch', 'done')
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(root_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        send_owner_message_in_pool(
            &pool,
            None,
            channel_id,
            Some(root_id),
            "first pending follow-up",
            false,
            vec![],
        )
        .await?;
        send_owner_message_in_pool(
            &pool,
            None,
            channel_id,
            Some(root_id),
            "second pending follow-up",
            false,
            vec![],
        )
        .await?;

        let rows = sqlx::query(
            r#"
            select
                w.id,
                w.title,
                w.context,
                count(i.id) as inbox_count,
                count(*) filter (where i.state = 'processing') as processing_count
            from agent_work_items w
            join agent_inbox_items i on i.work_item_id = w.id
            where w.agent_id = $1
              and w.channel_id = $2
              and w.thread_root_id = $3
              and w.source_kind = 'inbox_wake'
            group by w.id, w.title, w.context
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(root_id)
        .fetch_all(&pool)
        .await
        .map_err(|err| err.to_string())?;

        assert_eq!(rows.len(), 1);
        let work_item_id: Uuid = rows[0].get("id");
        assert_eq!(rows[0].get::<i64, _>("inbox_count"), 2);
        assert_eq!(rows[0].get::<i64, _>("processing_count"), 2);
        assert_eq!(
            rows[0].get::<String, _>("title"),
            "Process inbox: first pending follow-up (+1 more)"
        );
        let context: String = rows[0].get("context");
        assert!(context.contains("batches 2 inbox items"));
        assert!(context.contains("first pending follow-up"));
        assert!(context.contains("second pending follow-up"));

        let start_commands: i64 = sqlx::query_scalar(
            r#"
            select count(*)
            from supervisor_commands
            where agent_id = $1 and command_type = 'start_agent'
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(start_commands, 1);

        sqlx::query("update agent_work_items set status = 'done' where id = $1")
            .bind(work_item_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        reconcile_work_item_change(&pool, work_item_id, "test_done").await?;
        let archived: i64 = sqlx::query_scalar(
            r#"
            select count(*)
            from agent_inbox_items
            where agent_id = $1 and work_item_id = $2 and state = 'archived'
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(archived, 2);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn concurrent_enqueue_for_idle_codex_agent_schedules_only_one_start() {
    let Some((pool, schema)) = test_pool_with_connections(4).await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "codex-idle-race").await?;
        let channel_a = insert_test_channel(&pool, "codex-race-a").await?;
        let channel_b = insert_test_channel(&pool, "codex-race-b").await?;
        let item_a: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'item A', 'item A', 'queued')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_a)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let item_b: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'item B', 'item B', 'queued')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_b)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let (res_a, res_b) = tokio::join!(
            enqueue_agent_work_if_available(&pool, agent_id, item_a),
            enqueue_agent_work_if_available(&pool, agent_id, item_b),
        );
        let scheduled_count = usize::from(res_a?) + usize::from(res_b?);
        assert_eq!(scheduled_count, 1);

        let start_commands: i64 = sqlx::query_scalar(
            r#"
            select count(*)
            from supervisor_commands
            where agent_id = $1
              and command_type = 'start_agent'
              and status in ('pending', 'running')
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(start_commands, 1);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn enqueue_still_allows_codex_steer_while_run_is_active() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "codex-active-steer").await?;
        let channel_id = insert_test_channel(&pool, "codex-steer-ch").await?;
        let first_item: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'running item', 'running item', 'running')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            r#"
            insert into agent_runs (agent_id, work_item_id, command, status)
            values ($1, $2, 'codex', 'running')
            "#,
        )
        .bind(agent_id)
        .bind(first_item)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let second_item: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status)
            values ($1, $2, 'followup item', 'followup item', 'queued')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        assert!(enqueue_agent_work_if_available(&pool, agent_id, second_item).await?);
        let start_commands: i64 = sqlx::query_scalar(
            r#"
            select count(*)
            from supervisor_commands
            where agent_id = $1
              and command_type = 'start_agent'
              and work_item_id = $2
              and status = 'pending'
            "#,
        )
        .bind(agent_id)
        .bind(second_item)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(start_commands, 1);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}
