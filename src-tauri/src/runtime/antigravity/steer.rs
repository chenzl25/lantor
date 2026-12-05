//! Live steering (mid-turn same-surface follow-ups) for warm Antigravity ACP
//! sessions.
//!
//! Sending a second `session/prompt` to `agy acp` while a turn is running
//! steers the active session: the initial prompt concludes early at the step
//! boundary and the steered prompt carries the conversation to the final
//! answer. Both JSON-RPC responses arrive in order, so the active turn stays
//! open until the last in-flight prompt finishes.

use std::{sync::Arc, time::Instant};

use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use super::{
    attachments::{build_acp_prompt_blocks, load_turn_trigger_context},
    protocol::{acp_prompt_request_blocks, agy_write_json},
    AntigravitySteerRequest, WarmAntigravityRegistry, WarmAntigravityRuntime,
};
use crate::app::{to_string, CommandResult};
use crate::events::activity::record_agent_activity;
use crate::freshness::advance_agent_target_watermark_for_work_item;
use crate::run_log::append_run_log;
use crate::runtime::{
    lifecycle::{join_work_item_to_run, return_steer_to_queue, settle_codex_steer},
    surface::same_codex_surface,
};
use crate::ui_notifications::reconcile_work_item_change;
use crate::{
    build_steer_followup_prompt, load_inbox_wake_items_for_work_item,
    mark_task_after_work_item_finished,
};

/// Surface of the active Antigravity turn when it can accept a mid-turn
/// follow-up.
pub(crate) async fn steerable_antigravity_turn_surface(
    registry: &WarmAntigravityRegistry,
    agent_id: Uuid,
) -> Option<(Option<Uuid>, Option<Uuid>)> {
    let runtime = registry.get(agent_id).await?;
    let state = runtime.state.lock().await;
    if !state.alive {
        return None;
    }
    let active = state.active.as_ref()?;
    (!active.interrupt_requested).then_some((active.channel_id, active.thread_root_id))
}

pub(super) async fn steer_warm_antigravity_turn_if_same_surface(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    work_item_id: Uuid,
    full_prompt: &str,
    rendered_context_max_seq: i64,
) -> CommandResult<bool> {
    let row = sqlx::query(
        r#"
        select channel_id, thread_root_id, source_kind
        from agent_work_items
        where id = $1 and agent_id = $2 and status = 'queued'
        "#,
    )
    .bind(work_item_id)
    .bind(agent_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    let Some(row) = row else {
        return Ok(false);
    };
    let channel_id: Option<Uuid> = row.get("channel_id");
    let thread_root_id: Option<Uuid> = row.get("thread_root_id");
    let source_kind: String = row.get("source_kind");

    let Some((active_run_id, active_channel_id, active_thread_root_id)) = ({
        let state = runtime.state.lock().await;
        state
            .active
            .as_ref()
            .filter(|active| state.alive && !active.interrupt_requested)
            .map(|active| (active.run_id, active.channel_id, active.thread_root_id))
    }) else {
        return Ok(false);
    };
    if !same_codex_surface(
        pool,
        channel_id,
        thread_root_id,
        active_channel_id,
        active_thread_root_id,
    )
    .await?
    {
        return Ok(false);
    }

    let compact_items = if source_kind == "inbox_wake" {
        load_inbox_wake_items_for_work_item(pool, work_item_id).await?
    } else {
        Vec::new()
    };
    let (steer_prompt, seen_seq) = if compact_items.is_empty() {
        (full_prompt.to_owned(), rendered_context_max_seq)
    } else {
        (build_steer_followup_prompt(&compact_items), 0)
    };
    let known_commands = crate::application::antigravity::known_slash_command_names(pool).await;
    let trigger = load_turn_trigger_context(pool, Some(work_item_id), &known_commands).await?;
    let prompt_blocks = build_acp_prompt_blocks(&trigger, &steer_prompt);

    let request_id = {
        let mut state = runtime.state.lock().await;
        if !state.alive {
            return Ok(false);
        }
        let matches_turn = state.active.as_ref().is_some_and(|active| {
            !active.interrupt_requested
                && active.run_id == active_run_id
                && active.channel_id == active_channel_id
                && active.thread_root_id == active_thread_root_id
        });
        if !matches_turn {
            return Ok(false);
        }
        let request_id = state.next_request_id;
        state.next_request_id += 1;
        state.last_activity = Instant::now();
        let active = state.active.as_mut().expect("active turn checked");
        active.in_flight_prompts.push_back(request_id);
        active.steers.insert(
            request_id,
            AntigravitySteerRequest {
                work_item_id,
                run_id: active_run_id,
                seen_seq,
            },
        );
        request_id
    };

    if let Err(err) = join_work_item_to_run(pool, work_item_id, active_run_id).await {
        let mut state = runtime.state.lock().await;
        if let Some(active) = state.active.as_mut() {
            active.in_flight_prompts.retain(|id| *id != request_id);
            active.steers.remove(&request_id);
        }
        return Err(err);
    }
    reconcile_work_item_change(pool, work_item_id, "work_item_running").await?;

    let write_result = {
        let mut stdin = runtime.stdin.lock().await;
        agy_write_json(
            &mut stdin,
            acp_prompt_request_blocks(request_id, &runtime.provider.session_id, prompt_blocks),
        )
        .await
    };
    if let Err(err) = write_result {
        {
            let mut state = runtime.state.lock().await;
            if let Some(active) = state.active.as_mut() {
                active.in_flight_prompts.retain(|id| *id != request_id);
                active.steers.remove(&request_id);
            }
        }
        return_steer_to_queue(pool, work_item_id).await?;
        reconcile_work_item_change(pool, work_item_id, "work_item_queued").await?;
        return Err(err);
    }

    append_run_log(
        pool,
        active_run_id,
        format!("[agy] session/prompt steer work_item={work_item_id} id={request_id}\n"),
    )
    .await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(active_run_id),
        "dispatch",
        "Follow-up added",
        work_item_id.to_string(),
    )
    .await?;
    Ok(true)
}

/// Settles one steered follow-up work item when its prompt finishes or when
/// the active turn ends unexpectedly.
pub(super) async fn settle_antigravity_steer_request(
    pool: &SqlitePool,
    agent_id: Uuid,
    steer: AntigravitySteerRequest,
    success: bool,
    cancelled: bool,
    error: Option<String>,
) -> CommandResult<()> {
    let (status, completed, run_id) = if success {
        ("done", true, Some(steer.run_id))
    } else if cancelled {
        ("cancelled", true, Some(steer.run_id))
    } else {
        ("queued", false, None)
    };
    settle_codex_steer(pool, steer.work_item_id, status, run_id, completed).await?;
    reconcile_work_item_change(pool, steer.work_item_id, "antigravity_steer_result").await?;
    if success {
        advance_agent_target_watermark_for_work_item(
            pool,
            agent_id,
            steer.work_item_id,
            steer.seen_seq,
        )
        .await?;
    } else if cancelled {
        let _ = mark_task_after_work_item_finished(
            pool,
            steer.work_item_id,
            agent_id,
            steer.run_id,
            "cancelled",
        )
        .await;
    } else {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(steer.run_id),
            "dispatch",
            "Follow-up queued",
            error.unwrap_or_else(|| steer.work_item_id.to_string()),
        )
        .await?;
    }
    Ok(())
}
