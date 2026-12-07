use std::{sync::Arc, time::Duration};

use sqlx::SqlitePool;
use tokio::time::sleep;
use uuid::Uuid;

use super::{WarmClaudeRegistry, WarmClaudeRuntime};
use crate::runtime::warm::{
    recover_stalled_warm_process, stop_idle_process, WARM_TURN_STALL_TIMEOUT,
};

const CLAUDE_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CLAUDE_IDLE_REAPER_INTERVAL: Duration = Duration::from_secs(30);

enum ClaudeReaperAction {
    Continue,
    Exit,
    StopIdle,
    RecoverStalled(u128),
}

async fn next_claude_reaper_action(
    runtime: &Arc<WarmClaudeRuntime>,
    idle_timeout: Duration,
    stall_timeout: Duration,
) -> ClaudeReaperAction {
    let mut state = runtime.state.lock().await;
    if !state.alive {
        return ClaudeReaperAction::Exit;
    }
    if let Some(active) = state.active.as_ref() {
        let elapsed = active.last_event_at.elapsed();
        if elapsed >= stall_timeout {
            state.alive = false;
            return ClaudeReaperAction::RecoverStalled(elapsed.as_millis());
        }
        return ClaudeReaperAction::Continue;
    }
    if !state.is_busy() && state.last_activity.elapsed() >= idle_timeout {
        state.alive = false;
        return ClaudeReaperAction::StopIdle;
    }
    ClaudeReaperAction::Continue
}

async fn reap_stalled_claude_turn(
    pool: &SqlitePool,
    registry: &WarmClaudeRegistry,
    agent_id: Uuid,
    runtime: &Arc<WarmClaudeRuntime>,
    stalled_ms: u128,
) {
    let detail = format!(
        "active turn produced no claude events for {stalled_ms} ms; source=idle_reaper; process_group={}",
        runtime
            .pid
            .map(|pid| pid.to_string())
            .unwrap_or_else(|| "unavailable".to_owned())
    );
    let _ = recover_stalled_warm_process(pool, registry, agent_id, runtime, detail).await;
}

pub(super) async fn claude_warm_idle_reaper(
    pool: SqlitePool,
    registry: WarmClaudeRegistry,
    agent_id: Uuid,
    runtime: Arc<WarmClaudeRuntime>,
) {
    loop {
        sleep(CLAUDE_IDLE_REAPER_INTERVAL).await;
        match next_claude_reaper_action(&runtime, CLAUDE_IDLE_TIMEOUT, WARM_TURN_STALL_TIMEOUT)
            .await
        {
            ClaudeReaperAction::Continue => continue,
            ClaudeReaperAction::Exit => return,
            ClaudeReaperAction::StopIdle => {
                stop_idle_process(&pool, agent_id, &runtime, "idle timeout").await;
                return;
            }
            ClaudeReaperAction::RecoverStalled(stalled_ms) => {
                reap_stalled_claude_turn(&pool, &registry, agent_id, &runtime, stalled_ms).await;
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        process::Stdio,
        sync::Arc,
        time::{Duration, Instant},
    };

    use tokio::{process::Command, sync::Mutex as AsyncMutex};
    use uuid::Uuid;

    use super::{
        next_claude_reaper_action, reap_stalled_claude_turn, ClaudeReaperAction,
        CLAUDE_IDLE_TIMEOUT,
    };
    use crate::runtime::claude::{
        claude_stream_key, ClaudeActiveTurn, ClaudeCli, ClaudeTextState, WarmClaudeRegistry,
        WarmClaudeRuntime, WarmClaudeState,
    };
    use crate::runtime::warm::WARM_TURN_STALL_TIMEOUT;
    use crate::test_support::{
        drop_test_schema, insert_test_agent, insert_test_channel, test_pool,
    };
    use crate::usage::RunUsage;

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_claude_turn_is_recovered_and_process_terminated() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "claude-stalled").await?;
            sqlx::query("update agents set runtime = 'claude' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "claude-stalled-ch").await?;
            let work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, context, status)
                values ($1, $2, 'stalled turn', 'stalled turn', 'running')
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
                values ($1, $2, 'claude', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(work_item_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let mut child = Command::new("sleep")
                .arg("30")
                .process_group(0)
                .stdin(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .map_err(|err| err.to_string())?;
            let pid = child.id().map(|id| id as i32);
            let stdin = child.stdin.take().ok_or("sleep stdin unavailable")?;
            let stale = Instant::now() - WARM_TURN_STALL_TIMEOUT - Duration::from_secs(5);
            let runtime = Arc::new(WarmClaudeRuntime {
                stdin: AsyncMutex::new(stdin),
                state: AsyncMutex::new(WarmClaudeState {
                    alive: true,
                    active: Some(ClaudeActiveTurn {
                        run_id,
                        started_at: stale,
                        last_event_at: stale,
                        first_delta_at: None,
                        work_item_id: Some(work_item_id),
                        channel_id: Some(channel_id),
                        thread_root_id: None,
                        stream_key: claude_stream_key(run_id),
                        pending_memory_context: None,
                        surface_delivered_seq: None,
                        text: ClaudeTextState::default(),
                        interrupt_requested: false,
                        auth_required: false,
                        network_failure: false,
                        usage: RunUsage::default(),
                    }),
                    session_id: Some("11111111-1111-4111-8111-111111111111".to_owned()),
                    persisted_session: None,
                    context_tokens: 0,
                    last_surface: None,
                    injected_memory_context: None,
                    last_activity: stale,
                    pending_steers: Vec::new(),
                }),
                pid,
                environment_variables: String::new(),
                provider: ClaudeCli,
            });
            let registry = WarmClaudeRegistry::default();
            registry.insert(agent_id, runtime.clone()).await;

            let action =
                next_claude_reaper_action(&runtime, CLAUDE_IDLE_TIMEOUT, WARM_TURN_STALL_TIMEOUT)
                    .await;
            let stalled_ms = match action {
                ClaudeReaperAction::RecoverStalled(ms) => ms,
                _ => return Err("expected RecoverStalled action".to_owned()),
            };
            reap_stalled_claude_turn(&pool, &registry, agent_id, &runtime, stalled_ms).await;

            assert!(
                tokio::time::timeout(Duration::from_secs(10), child.wait())
                    .await
                    .is_ok(),
                "stalled claude process group should exit"
            );
            assert!(registry.get(agent_id).await.is_none());
            let run_status: String =
                sqlx::query_scalar("select status from agent_runs where id = $1")
                    .bind(run_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            let work_status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(run_status, "failed");
            assert_eq!(work_status, "failed");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }
}
