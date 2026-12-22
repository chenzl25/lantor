use std::{sync::Arc, time::Instant};

use sqlx::SqlitePool;
use uuid::Uuid;

use super::{
    steer::settle_antigravity_steer_request, AntigravitySurface, WarmAntigravityRuntime,
    ANTIGRAVITY_RUNTIME,
};
use crate::events::activity::{record_agent_activity, work_status_title};
use crate::provider_auth::{record_provider_auth_failure, record_provider_turn_success};
use crate::runtime::warm::load_work_item_status;
use crate::runtime::{
    lifecycle::{end_turn, TurnEnd},
    network_retry::{plan_network_retry, raise_network_failure_card, NetworkRetryPlan},
    process::{terminate_process_group, upsert_runtime_thread_id},
    session_context::{store_injected_memory, store_surface_delivery},
    streaming::{
        consume_streaming_agent_control_lines, delete_streaming_agent_message_by_key,
        finish_streaming_agent_message,
    },
    turn_outcome::{
        finished_work_status, keep_first_error, resolve_warm_turn_outcome, retry_transient_sqlite,
    },
};
use crate::ui_notifications::{notify_supervisor_wake, reconcile_work_item_change};
use crate::{app::CommandResult, mark_task_after_work_item_finished};

pub(super) async fn store_antigravity_context_tokens(
    pool: &SqlitePool,
    agent_id: Uuid,
    context_tokens: i64,
) -> CommandResult<()> {
    sqlx::query(
        "update runtime_sessions set context_tokens = $2 where agent_id = $1 and runtime = $3",
    )
    .bind(agent_id)
    .bind(context_tokens.max(0))
    .bind(ANTIGRAVITY_RUNTIME)
    .execute(pool)
    .await
    .map_err(|err| err.to_string())?;
    Ok(())
}

/// Ends the turn in progress, if any: records what the conversation now
/// holds, settles any remaining steered follow-ups, finishes the reply,
/// updates auth/retry state, and closes the run and its request.
pub(super) async fn finish_warm_antigravity_turn(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    success: bool,
    error: Option<String>,
) -> CommandResult<()> {
    let mut injected_memory = None;
    let session_id = runtime.provider.session_id.clone();
    let (active, context_tokens) = {
        let mut state = runtime.state.lock().await;
        state.last_activity = Instant::now();
        let mut active = state.active.take();
        if success {
            if let Some(next_memory_context) = active
                .as_mut()
                .and_then(|active| active.pending_memory_context.take())
            {
                state.injected_memory_context = next_memory_context.clone();
                injected_memory = Some(next_memory_context);
            }
        }
        if let Some(active) = active.as_ref() {
            state.last_surface = Some(AntigravitySurface {
                channel_id: active.channel_id,
                thread_root_id: active.thread_root_id,
            });
            if active.context_tokens > 0 {
                state.context_tokens = active.context_tokens;
            }
        }
        (active, state.context_tokens)
    };
    let Some(mut active) = active else {
        return Ok(());
    };
    if success && !session_id.is_empty() {
        // The conversation now holds what this turn's prompt brought. Losing
        // the record only makes a later prompt repeat it.
        if let Some(memory) = &injected_memory {
            let _ = store_injected_memory(
                pool,
                agent_id,
                ANTIGRAVITY_RUNTIME,
                &session_id,
                memory.as_deref(),
            )
            .await;
        }
        if let (Some(channel_id), Some(seq)) = (active.channel_id, active.surface_delivered_seq) {
            let _ = store_surface_delivery(
                pool,
                agent_id,
                channel_id,
                active.thread_root_id,
                &session_id,
                seq,
            )
            .await;
        }
    }
    // From here on the turn has left memory, so every step below is best
    // effort except the terminal write: a failed step must not leave the run
    // open, which would block the agent's queue until a restart.
    let mut first_error = None;
    let elapsed_ms = active.started_at.elapsed().as_millis();
    let current_work_status: Option<String> = match active.work_item_id {
        Some(work_item_id) => keep_first_error(
            &mut first_error,
            load_work_item_status(pool, work_item_id).await,
        )
        .flatten(),
        None => None,
    };
    let was_cancelled = active.interrupt_requested
        || active.cancelled_by_provider
        || current_work_status.as_deref() == Some("cancelling");

    // Settle any steered follow-ups that did not finish before the turn ended.
    for (_, steer) in active.steers.drain() {
        keep_first_error(
            &mut first_error,
            settle_antigravity_steer_request(
                pool,
                agent_id,
                steer,
                success && !was_cancelled,
                was_cancelled,
                error.clone(),
            )
            .await,
        );
    }

    let auth_required = !success && !was_cancelled && active.auth_required;
    let network_plan = if !success && !was_cancelled && !auth_required && active.network_failure {
        keep_first_error(
            &mut first_error,
            plan_network_retry(
                pool,
                active.work_item_id,
                current_work_status.as_deref(),
                active.run_id,
                active.started_at.elapsed(),
            )
            .await,
        )
        .flatten()
    } else {
        None
    };
    let network_retry = network_plan.as_ref().and_then(NetworkRetryPlan::retry);
    let dropped = network_plan
        .as_ref()
        .is_some_and(NetworkRetryPlan::drops_scheduled_request);
    let requeued = auth_required || network_retry.is_some();
    // The error text and any partial reply answer nobody: the request runs
    // again, or a schedule asked and nobody waits for an error in the chat.
    let discard_reply = auth_required
        || network_plan
            .as_ref()
            .is_some_and(NetworkRetryPlan::discards_reply);

    if discard_reply {
        keep_first_error(
            &mut first_error,
            delete_streaming_agent_message_by_key(
                pool,
                &active.stream_key,
                if auth_required {
                    "provider_auth_required"
                } else if dropped {
                    "scheduled_network_failure"
                } else {
                    "network_retry"
                },
            )
            .await,
        );
    } else {
        let hidden = if success && !was_cancelled {
            keep_first_error(
                &mut first_error,
                consume_streaming_agent_control_lines(
                    pool,
                    agent_id,
                    active.run_id,
                    active.work_item_id,
                    &active.stream_key,
                )
                .await,
            )
            .unwrap_or(false)
        } else {
            false
        };
        if !hidden {
            let delivery_state = if success && !was_cancelled {
                "complete"
            } else {
                "error"
            };
            keep_first_error(
                &mut first_error,
                retry_transient_sqlite(|| {
                    finish_streaming_agent_message(pool, &active.stream_key, delivery_state)
                })
                .await,
            );
        }
    }

    let outcome = resolve_warm_turn_outcome(success, was_cancelled);
    let log_line = if was_cancelled {
        "agy warm turn cancelled\n".to_owned()
    } else if auth_required {
        format!(
            "agy warm turn needs login; request requeued: {}\n",
            error.as_deref().unwrap_or("authentication required")
        )
    } else if let Some(retry) = network_retry {
        format!(
            "agy warm turn lost its connection; request requeued, retry in {} s: {}\n",
            retry.delay_secs,
            error.as_deref().unwrap_or("connection failed")
        )
    } else if dropped {
        format!(
            "agy warm turn lost its connection; scheduled request dropped: {}\n",
            error.as_deref().unwrap_or("connection failed")
        )
    } else {
        error
            .as_ref()
            .map(|error| format!("agy warm turn failed: {error}\n"))
            .unwrap_or_else(|| format!("agy warm turn completed in {elapsed_ms} ms\n"))
    };
    if outcome.should_reset_runtime {
        runtime.state.lock().await.alive = false;
        if let Some(pid) = runtime.pid {
            let _ = terminate_process_group(pid).await;
        }
    }
    let final_work_status = match active.work_item_id {
        Some(work_item_id) => {
            let current = keep_first_error(
                &mut first_error,
                load_work_item_status(pool, work_item_id).await,
            )
            .flatten();
            Some((
                work_item_id,
                finished_work_status(success, was_cancelled, requeued, current.as_deref()),
            ))
        }
        None => None,
    };
    // If even the retried write fails, the supervisor's orphan sweep closes
    // the run later; the remaining steps still run.
    keep_first_error(
        &mut first_error,
        end_turn(
            pool,
            &TurnEnd {
                agent_id,
                agent_status: outcome.agent_status,
                run_id: active.run_id,
                run_status: outcome.run_status,
                log_line: &log_line,
                run_reason: "antigravity_turn_finished",
                work: final_work_status,
                network_retry,
            },
        )
        .await,
    );
    if let Some((work_item_id, work_status)) = final_work_status {
        if work_status == "queued" {
            keep_first_error(
                &mut first_error,
                reconcile_work_item_change(pool, work_item_id, "work_item_requeued").await,
            );
        } else {
            keep_first_error(
                &mut first_error,
                mark_task_after_work_item_finished(
                    pool,
                    work_item_id,
                    agent_id,
                    active.run_id,
                    work_status,
                )
                .await,
            );
            keep_first_error(
                &mut first_error,
                reconcile_work_item_change(pool, work_item_id, "work_item_finished").await,
            );
        }
        keep_first_error(
            &mut first_error,
            record_agent_activity(
                pool,
                Some(agent_id),
                Some(active.run_id),
                "dispatch",
                if auth_required {
                    "Request requeued until login works"
                } else if network_retry.is_some() {
                    "Request requeued after a lost connection"
                } else if dropped {
                    "Scheduled request dropped after a lost connection"
                } else {
                    work_status_title(work_status)
                },
                work_item_id.to_string(),
            )
            .await,
        );
    }
    let provider_thread_id = if !session_id.is_empty() {
        session_id
    } else {
        runtime
            .pid
            .map(|pid| format!("pid:{pid}"))
            .unwrap_or_else(|| "unknown".to_owned())
    };
    keep_first_error(
        &mut first_error,
        upsert_runtime_thread_id(
            pool,
            agent_id,
            ANTIGRAVITY_RUNTIME,
            &provider_thread_id,
            outcome.runtime_session_status,
        )
        .await,
    );
    keep_first_error(
        &mut first_error,
        store_antigravity_context_tokens(pool, agent_id, context_tokens).await,
    );
    keep_first_error(
        &mut first_error,
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(active.run_id),
            outcome.activity_kind,
            if auth_required {
                "Login required"
            } else if network_retry.is_some() || dropped {
                "Connection lost"
            } else {
                outcome.activity_title
            },
            if success || was_cancelled {
                format!("duration={elapsed_ms} ms")
            } else {
                log_line.trim().to_owned()
            },
        )
        .await,
    );
    if auth_required {
        keep_first_error(
            &mut first_error,
            record_provider_auth_failure(
                pool,
                ANTIGRAVITY_RUNTIME,
                active.channel_id,
                error.as_deref().unwrap_or_default(),
            )
            .await,
        );
    } else if success && !was_cancelled {
        keep_first_error(
            &mut first_error,
            record_provider_turn_success(pool, ANTIGRAVITY_RUNTIME, active.run_id).await,
        );
    }
    if let (Some(NetworkRetryPlan::GiveUp { failures }), Some(work_item_id)) =
        (network_plan, active.work_item_id)
    {
        keep_first_error(
            &mut first_error,
            raise_network_failure_card(
                pool,
                work_item_id,
                failures,
                error.as_deref().unwrap_or_default(),
            )
            .await,
        );
    }
    if success && !was_cancelled {
        let _ = crate::lifecycle_commands::maybe_rotate_agent_session_for_context_limit(
            pool,
            agent_id,
            active.run_id,
        )
        .await;
    }
    let _ = notify_supervisor_wake(pool).await;
    first_error.map_or(Ok(()), Err)
}
