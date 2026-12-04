use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::{
    agent_work_dispatch::dispatch_agent_restart_backlog,
    app::{to_string, CommandResult},
    events::activity::record_agent_activity,
    runtime::{lifecycle::mark_agent_queued_in_tx, warm::request_restart_in_tx},
    ui_notifications::{enqueue_ui_event_in_tx, notify_supervisor_wake, UiEvent},
};

pub(crate) async fn start_agent_in_pool(pool: &SqlitePool, agent_id: Uuid) -> CommandResult<()> {
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let active_run: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from agent_runs
        where agent_id = $1
          and stopped_at is null
          and status in ('starting', 'running', 'stopping')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;

    if active_run.is_some() {
        transaction.rollback().await.map_err(to_string)?;
        return Err("agent already has an active run".to_owned());
    }

    let pending_start: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from supervisor_commands
        where command_type = 'start_agent'
          and agent_id = $1
          and status in ('pending', 'running')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;

    if pending_start.is_some() {
        transaction.rollback().await.map_err(to_string)?;
        return Err("agent already has a pending start command".to_owned());
    }

    mark_agent_queued_in_tx(&mut transaction, agent_id, false).await?;
    request_restart_in_tx(&mut transaction, agent_id).await?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "agent_queued",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    let (redispatched_tasks, inbox_wake_available) =
        dispatch_agent_restart_backlog(pool, agent_id).await?;

    let mut fallback_tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let active_or_pending_after_backlog: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from agent_runs
        where agent_id = $1
          and stopped_at is null
          and status in ('starting', 'running', 'stopping')
        union all
        select id
        from supervisor_commands
        where command_type = 'start_agent'
          and agent_id = $1
          and status in ('pending', 'running')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *fallback_tx)
    .await
    .map_err(to_string)?;
    if active_or_pending_after_backlog.is_none() {
        sqlx::query(
            r#"
            insert into supervisor_commands (command_type, agent_id)
            values ('start_agent', $1)
            "#,
        )
        .bind(agent_id)
        .execute(&mut *fallback_tx)
        .await
        .map_err(to_string)?;
        enqueue_ui_event_in_tx(
            &mut fallback_tx,
            &UiEvent::Refresh {
                reason: "supervisor_command",
            },
        )
        .await?;
        fallback_tx.commit().await.map_err(to_string)?;
        let _ = notify_supervisor_wake(pool).await;
    } else {
        fallback_tx.rollback().await.map_err(to_string)?;
    }
    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "run",
        "Start queued",
        if redispatched_tasks > 0 || inbox_wake_available {
            format!(
                "Waiting for supervisor to launch the agent; redispatched {redispatched_tasks} unfinished task(s)"
            )
        } else {
            "Waiting for supervisor to launch the agent".to_owned()
        },
    )
    .await?;

    Ok(())
}

/// Clears the agent's persisted provider session and surface context watermarks
/// so the next turn retires any idle warm process and starts a fresh session
/// without losing `MEMORY.md`, workspace files, or chat history.
pub(crate) async fn reset_agent_session_in_pool(
    pool: &SqlitePool,
    agent_id: Uuid,
) -> CommandResult<()> {
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;

    let agent_exists: Option<Uuid> = sqlx::query_scalar("select id from agents where id = $1")
        .bind(agent_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(to_string)?;
    if agent_exists.is_none() {
        transaction.rollback().await.map_err(to_string)?;
        return Err("agent does not exist".to_owned());
    }

    let active_run: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from agent_runs
        where agent_id = $1
          and stopped_at is null
          and status in ('starting', 'running', 'stopping')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;
    if active_run.is_some() {
        transaction.rollback().await.map_err(to_string)?;
        return Err("stop the agent's current work before resetting its context".to_owned());
    }

    let pending_start: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from supervisor_commands
        where command_type = 'start_agent'
          and agent_id = $1
          and status in ('pending', 'running')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;
    if pending_start.is_some() {
        transaction.rollback().await.map_err(to_string)?;
        return Err("agent already has a pending start command".to_owned());
    }

    sqlx::query("delete from runtime_sessions where agent_id = $1")
        .bind(agent_id)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    sqlx::query(
        "update agent_target_watermarks set context_seq = 0, context_thread_id = '' where agent_id = $1",
    )
    .bind(agent_id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    request_restart_in_tx(&mut transaction, agent_id).await?;
    sqlx::query(
        "update agents set session_reset_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now') where id = $1",
    )
    .bind(agent_id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "agent_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;

    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "run",
        "Context reset",
        "Cleared saved provider session; the next turn starts a fresh session".to_owned(),
    )
    .await?;

    Ok(())
}

/// Rotates an agent's persisted provider session after a successful turn when
/// its latest reported context size reached or exceeded `context_limit_tokens`.
/// Skips rotation if another run is still live for the agent.
pub(crate) async fn maybe_rotate_agent_session_for_context_limit(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
) -> CommandResult<bool> {
    let Some(row) = sqlx::query(
        r#"
        select a.context_limit_tokens, r.current_input_tokens
        from agents a
        join agent_runs r on r.id = $2 and r.agent_id = a.id
        where a.id = $1
        "#,
    )
    .bind(agent_id)
    .bind(run_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?
    else {
        return Ok(false);
    };
    let limit: i64 = row.get("context_limit_tokens");
    let context_tokens: i64 = row.get("current_input_tokens");
    if limit <= 0 || context_tokens < limit {
        return Ok(false);
    }

    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let active_run: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from agent_runs
        where agent_id = $1
          and stopped_at is null
          and status in ('starting', 'running', 'stopping')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;
    if active_run.is_some() {
        transaction.rollback().await.map_err(to_string)?;
        return Ok(false);
    }

    sqlx::query("delete from runtime_sessions where agent_id = $1")
        .bind(agent_id)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    sqlx::query(
        "update agent_target_watermarks set context_seq = 0, context_thread_id = '' where agent_id = $1",
    )
    .bind(agent_id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    request_restart_in_tx(&mut transaction, agent_id).await?;
    sqlx::query(
        "update agents set session_reset_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now') where id = $1",
    )
    .bind(agent_id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "agent_context_rotated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;

    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "run",
        "Context limit reached; rotated session",
        format!(
            "Context reached {context_tokens} tokens (limit {limit}); next turn starts a fresh session"
        ),
    )
    .await?;

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{maybe_rotate_agent_session_for_context_limit, reset_agent_session_in_pool};
    use crate::agent_profile::load_agent_detail_in_pool;
    use crate::runtime::process::{load_runtime_thread_id, upsert_runtime_thread_id};
    use crate::runtime::session_context::{load_surface_delivery, store_surface_delivery};
    use crate::test_support::{
        drop_test_schema, insert_test_agent, insert_test_channel, test_pool,
    };
    use sqlx::Row;

    #[tokio::test]
    async fn reset_agent_session_clears_session_watermarks_and_context_tokens() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "reset-ctx").await?;
            let channel_id = insert_test_channel(&pool, "reset-ctx-ch").await?;
            upsert_runtime_thread_id(&pool, agent_id, "codex", "thread-old-1", "idle").await?;
            sqlx::query(
                r#"
                insert into agent_target_watermarks (agent_id, channel_id, thread_root_id, last_seen_seq)
                values ($1, $2, null, 42)
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            store_surface_delivery(&pool, agent_id, channel_id, None, "thread-old-1", 42).await?;
            sqlx::query(
                r#"
                insert into agent_runs (agent_id, command, status, started_at, stopped_at, current_input_tokens)
                values (
                    $1,
                    'codex',
                    'completed',
                    strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-5 minutes'),
                    strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-4 minutes'),
                    185000
                )
                "#,
            )
            .bind(agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let before = load_agent_detail_in_pool(&pool, agent_id).await?;
            assert_eq!(before.context_tokens, 185_000);
            assert!(before.session_reset_at.is_none());

            reset_agent_session_in_pool(&pool, agent_id).await?;

            assert_eq!(load_runtime_thread_id(&pool, agent_id, "codex").await?, None);
            assert_eq!(
                load_surface_delivery(&pool, agent_id, channel_id, None).await?,
                None
            );
            let restart_row = sqlx::query(
                "select runtime_restart_requested_at, session_reset_at from agents where id = $1",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert!(restart_row
                .get::<Option<String>, _>("runtime_restart_requested_at")
                .is_some());
            assert!(restart_row
                .get::<Option<String>, _>("session_reset_at")
                .is_some());

            let after = load_agent_detail_in_pool(&pool, agent_id).await?;
            assert_eq!(after.context_tokens, 0);
            assert!(after.session_reset_at.is_some());

            // A subsequent run after the reset reports its fresh context size.
            sqlx::query(
                r#"
                insert into agent_runs (agent_id, command, status, started_at, stopped_at, current_input_tokens)
                values (
                    $1,
                    'codex',
                    'completed',
                    strftime('%Y-%m-%dT%H:%M:%f+00:00','now','+1 minutes'),
                    strftime('%Y-%m-%dT%H:%M:%f+00:00','now','+2 minutes'),
                    12400
                )
                "#,
            )
            .bind(agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let next = load_agent_detail_in_pool(&pool, agent_id).await?;
            assert_eq!(next.context_tokens, 12_400);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn reset_agent_session_rejects_active_run() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "reset-busy").await?;
            upsert_runtime_thread_id(&pool, agent_id, "codex", "thread-busy", "running").await?;
            sqlx::query(
                "insert into agent_runs (agent_id, command, status) values ($1, 'codex', 'running')",
            )
            .bind(agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let err = reset_agent_session_in_pool(&pool, agent_id)
                .await
                .expect_err("active run must block session reset");
            assert!(err.contains("active run") || err.contains("current work"));
            assert_eq!(
                load_runtime_thread_id(&pool, agent_id, "codex").await?,
                Some("thread-busy".to_owned())
            );
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn context_limit_rotates_idle_session_only_when_threshold_reached() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "rotate-ctx").await?;
            let channel_id = insert_test_channel(&pool, "rotate-ch").await?;
            upsert_runtime_thread_id(&pool, agent_id, "codex", "thread-old", "idle").await?;
            sqlx::query(
                "insert into agent_target_watermarks (agent_id, channel_id, thread_root_id, last_seen_seq) values ($1, $2, null, 1)",
            )
            .bind(agent_id)
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            store_surface_delivery(&pool, agent_id, channel_id, None, "thread-old", 1).await?;
            sqlx::query("update agents set context_limit_tokens = 300000 where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;

            // Below limit: no rotation.
            let below_run: uuid::Uuid = sqlx::query_scalar(
                "insert into agent_runs (agent_id, command, status, current_input_tokens, started_at, stopped_at) values ($1, 'codex', 'exited', 250000, strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-5 minutes'), strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-4 minutes')) returning id",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert!(!maybe_rotate_agent_session_for_context_limit(&pool, agent_id, below_run).await?);
            assert_eq!(
                load_runtime_thread_id(&pool, agent_id, "codex").await?,
                Some("thread-old".to_owned())
            );

            // At/above limit while idle: rotates session and clears context/watermarks.
            let over_run: uuid::Uuid = sqlx::query_scalar(
                "insert into agent_runs (agent_id, command, status, current_input_tokens, started_at, stopped_at) values ($1, 'codex', 'exited', 310000, strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-2 minutes'), strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-1 minutes')) returning id",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert!(maybe_rotate_agent_session_for_context_limit(&pool, agent_id, over_run).await?);
            assert_eq!(load_runtime_thread_id(&pool, agent_id, "codex").await?, None);
            assert_eq!(load_surface_delivery(&pool, agent_id, channel_id, None).await?, None);
            let detail = load_agent_detail_in_pool(&pool, agent_id).await?;
            assert_eq!(detail.context_limit_tokens, 300_000);
            assert!(detail.session_reset_at.is_some());
            assert_eq!(detail.context_tokens, 0);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }
}
