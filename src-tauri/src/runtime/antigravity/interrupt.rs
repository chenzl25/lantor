use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use sqlx::SqlitePool;
use uuid::Uuid;

use super::{
    protocol::{acp_cancel_notification, agy_write_json},
    WarmAntigravityRegistry, WarmAntigravityRuntime,
};
use crate::app::CommandResult;
use crate::events::activity::record_agent_activity;
use crate::run_log::append_run_log;
use crate::runtime::process::terminate_process_group;

/// How long a stop waits for `agy acp` to end a cancelled turn before falling
/// back to terminating the process group.
const ANTIGRAVITY_INTERRUPT_GRACE: Duration = Duration::from_secs(10);

/// Asks the warm Antigravity ACP process to cancel `run_id`'s turn via
/// `session/cancel` without killing the warm process. Returns `false` when the
/// run is not the active turn of a live warm runtime so the caller falls back
/// to signaling the process group.
pub(crate) async fn interrupt_warm_antigravity_run(
    pool: &SqlitePool,
    registry: &WarmAntigravityRegistry,
    agent_id: Uuid,
    run_id: Uuid,
) -> CommandResult<bool> {
    let Some(runtime) = registry.get(agent_id).await else {
        return Ok(false);
    };
    if !interrupt_warm_antigravity_turn(pool, &runtime, run_id).await? {
        return Ok(false);
    }
    tokio::spawn(terminate_if_interrupt_ignored(
        pool.clone(),
        agent_id,
        runtime,
        run_id,
        ANTIGRAVITY_INTERRUPT_GRACE,
    ));
    Ok(true)
}

pub(super) async fn interrupt_warm_antigravity_turn(
    pool: &SqlitePool,
    runtime: &Arc<WarmAntigravityRuntime>,
    run_id: Uuid,
) -> CommandResult<bool> {
    let session_id = runtime.provider.session_id.clone();
    let write_error = {
        let mut state = runtime.state.lock().await;
        if !state.alive {
            return Ok(false);
        }
        state.last_activity = Instant::now();
        let Some(active) = state.active.as_mut() else {
            return Ok(false);
        };
        if active.run_id != run_id {
            return Ok(false);
        }
        if active.interrupt_requested {
            return Ok(true);
        }
        active.interrupt_requested = true;
        // Hold the state lock while writing so a subsequent turn cannot start
        // before `session/cancel` is flushed for this turn.
        let mut stdin = runtime.stdin.lock().await;
        let write_error = agy_write_json(&mut stdin, acp_cancel_notification(&session_id))
            .await
            .err();
        if write_error.is_some() {
            active.interrupt_requested = false;
        }
        write_error
    };
    if let Some(err) = write_error {
        append_run_log(
            pool,
            run_id,
            format!("[agy] session/cancel write failed: {err}\n"),
        )
        .await?;
        return Ok(false);
    }
    append_run_log(
        pool,
        run_id,
        format!("[agy] session/cancel requested session_id={session_id}\n"),
    )
    .await?;
    Ok(true)
}

/// Falls back to a hard process-group stop if `agy acp` never ends the
/// cancelled turn.
pub(super) async fn terminate_if_interrupt_ignored(
    pool: SqlitePool,
    agent_id: Uuid,
    runtime: Arc<WarmAntigravityRuntime>,
    run_id: Uuid,
    grace: Duration,
) {
    tokio::time::sleep(grace).await;
    let still_active = {
        let state = runtime.state.lock().await;
        state.alive
            && state
                .active
                .as_ref()
                .is_some_and(|active| active.run_id == run_id)
    };
    if !still_active {
        return;
    }
    let Some(pid) = runtime.pid else {
        return;
    };
    let detail = match terminate_process_group(pid).await {
        Ok(()) => format!(
            "turn still running {}s after session/cancel; sent SIGTERM to process group {pid}",
            grace.as_secs()
        ),
        Err(err) => format!("turn still running after session/cancel; SIGTERM failed: {err}"),
    };
    let _ = append_run_log(&pool, run_id, format!("[agy] {detail}\n")).await;
    let _ = record_agent_activity(
        &pool,
        Some(agent_id),
        Some(run_id),
        "warning",
        "Interrupt ignored",
        detail,
    )
    .await;
}
