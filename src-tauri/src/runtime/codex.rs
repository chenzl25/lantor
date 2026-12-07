use std::{
    collections::{HashMap, HashSet},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::Mutex as AsyncMutex,
};
use uuid::Uuid;

use crate::agent_environment::apply_agent_environment_variables;
use crate::events::activity::{
    record_agent_activity, record_agent_activity_throttled, record_run_tool_call, RunToolCall,
};
use crate::freshness::advance_agent_target_watermark_for_work_item;
use crate::prompts::{
    build_codex_streaming_prompt, codex_developer_instructions, prepend_memory_context,
};
use crate::run_log::{append_run_log, append_run_log_buffered};
use crate::runtime::{
    lifecycle::{
        create_run_in_tx, fail_work_item_before_run, join_work_item_to_run,
        mark_agent_runtime_failed, mark_run_running_in_tx, return_steer_to_queue, NewRun,
        WarmStartFailure,
    },
    memory_context_update,
    process::{
        cleanup_failed_warm_start, configure_agent_context_tool_env, configure_agent_identity_env,
        load_runtime_thread_id, upsert_runtime_thread_id,
    },
    session_context::{forget_session_context, load_injected_memory, SurfaceDelivery},
    streaming::{
        adopt_streaming_agent_message_key, append_streaming_agent_message_deferred_completion,
        append_streaming_agent_message_deferred_completion_batched,
        delete_streaming_agent_message_by_key, ensure_streaming_agent_message,
        streaming_message_body_is_empty,
    },
    surface::{codex_active_turn_schedule_state, same_codex_surface, CodexActiveTurnScheduleState},
    warm::{
        wait_for_warm_process, warm_stderr_reader, WarmProvider, WarmRegistry, WarmRuntime,
        WarmState,
    },
};
use crate::subscription_status::{
    codex_subscription_status_from_response, persist_agent_subscription_status,
};
use crate::ui_notifications::reconcile_work_item_change;
use crate::usage::record_turn_usage;
use crate::{
    app::{to_string, CommandResult},
    build_steer_followup_prompt, load_inbox_wake_items_for_work_item,
};

mod protocol;
mod reaper;
mod turn;

use protocol::{
    apply_codex_thread_options, apply_codex_turn_options, codex_auth_failure,
    codex_error_notification_detail, codex_item_id, codex_item_started_activity, codex_item_type,
    codex_model_value, codex_network_failure, codex_pending_stream_key, codex_request_error,
    codex_stream_key, codex_thread_id_from_response, codex_token_usage,
    codex_tool_completion_activity, codex_turn_id_from_value,
    codex_unattended_server_request_response, codex_write_json, effective_codex_cwd,
    CodexTokenCount,
};
use reaper::codex_warm_idle_reaper;
pub(crate) use reaper::reap_stuck_codex_turn;
use turn::{finish_codex_steer_request, finish_warm_codex_active_turn};

const CODEX_TURN_START_TIMEOUT: Duration = Duration::from_secs(90);
const CODEX_RATE_LIMIT_REFRESH_MIN_INTERVAL: Duration = Duration::from_secs(30);
const CODEX_APP_SERVER_SHELL_COMMAND: &str =
    "exec codex app-server --listen stdio:// -c 'notify=[]' -c 'features.memories=false'";

/// A `codex app-server` process as a warm runtime provider, bound to the
/// Codex thread it was started or resumed on.
pub(crate) struct CodexAppServer {
    thread_id: String,
}

pub(crate) type WarmCodexRegistry = WarmRegistry<CodexAppServer>;
type WarmCodexRuntime = WarmRuntime<CodexAppServer>;

impl WarmProvider for CodexAppServer {
    type State = WarmCodexState;
    const RUNTIME: &'static str = "codex";
    const PROCESS_TITLE: &'static str = "Codex warm app-server";
    const PROCESS_NAME: &'static str = "codex app-server";

    fn session_thread_id(&self) -> Option<&str> {
        Some(&self.thread_id)
    }

    async fn finish_turn_after_exit(
        pool: &SqlitePool,
        agent_id: Uuid,
        runtime: &Arc<WarmCodexRuntime>,
        detail: String,
    ) {
        let _ = finish_warm_codex_active_turn(pool, agent_id, runtime, false, Some(detail)).await;
    }
}

pub(crate) struct WarmCodexState {
    alive: bool,
    active: Option<CodexActiveTurn>,
    next_request_id: i64,
    pending_rate_limit_request_id: Option<i64>,
    last_rate_limit_request_at: Option<Instant>,
    injected_memory_context: Option<String>,
    last_activity: Instant,
}

impl WarmState for WarmCodexState {
    fn alive(&self) -> bool {
        self.alive
    }

    fn set_alive(&mut self, alive: bool) {
        self.alive = alive;
    }

    fn touch(&mut self) {
        self.last_activity = Instant::now();
    }

    fn active_run_id(&self) -> Option<Uuid> {
        self.active.as_ref().map(|active| active.run_id)
    }

    fn is_busy(&self) -> bool {
        self.active.is_some()
    }
}

async fn request_codex_rate_limits(runtime: &Arc<WarmCodexRuntime>) -> CommandResult<()> {
    let request_id = {
        let mut state = runtime.state.lock().await;
        let recently_requested = state
            .last_rate_limit_request_at
            .is_some_and(|requested_at| {
                requested_at.elapsed() < CODEX_RATE_LIMIT_REFRESH_MIN_INTERVAL
            });
        if recently_requested {
            return Ok(());
        }
        // A lost auxiliary response must not suppress subscription refreshes for
        // the rest of the warm runtime. Request ids are monotonic, so a late
        // response to the superseded read cannot collide with newer work.
        state.pending_rate_limit_request_id = None;
        let request_id = state.next_request_id;
        state.next_request_id += 1;
        state.pending_rate_limit_request_id = Some(request_id);
        state.last_rate_limit_request_at = Some(Instant::now());
        request_id
    };
    let write_result = {
        let mut stdin = runtime.stdin.lock().await;
        codex_write_json(
            &mut stdin,
            json!({
                "method": "account/rateLimits/read",
                "id": request_id
            }),
        )
        .await
    };
    if write_result.is_err() {
        let mut state = runtime.state.lock().await;
        if state.pending_rate_limit_request_id == Some(request_id) {
            state.pending_rate_limit_request_id = None;
            state.last_rate_limit_request_at = None;
        }
    }
    write_result
}

struct CodexActiveTurn {
    run_id: Uuid,
    turn_request_id: i64,
    turn_id: Option<String>,
    started_at: Instant,
    // Bumped on every codex stdout line while this turn is active. Used by the
    // idle reaper to detect an in-flight turn that started (got a turn_id) but
    // then went silent and never emitted `turn/completed`, which would
    // otherwise orphan its work_item in `running` forever.
    last_event_at: Instant,
    first_delta_at: Option<Instant>,
    work_item_id: Option<Uuid>,
    channel_id: Option<Uuid>,
    thread_root_id: Option<Uuid>,
    stream_keys: HashSet<String>,
    pending_key_adopted: bool,
    completed_agent_message_stream_keys: HashSet<String>,
    latest_agent_message_stream_key: Option<String>,
    pending_memory_context: Option<Option<String>>,
    /// Highest surface message seq this turn's prompt delivers. The thread
    /// holds it once the turn succeeds, unless Codex compacted the thread
    /// meanwhile.
    surface_delivered_seq: Option<i64>,
    steer_requests: HashMap<i64, CodexSteerRequest>,
    steer_disabled: bool,
    interrupt_request_id: Option<i64>,
    /// The app-server reported that its login is no longer valid.
    auth_required: bool,
    /// The app-server gave up because the connection to the provider failed.
    network_failure: bool,
    /// The thread's token total before this turn's first request. The turn has
    /// used what the total has grown by since.
    usage_baseline: Option<CodexTokenCount>,
}

struct CodexSteerRequest {
    work_item_id: Uuid,
    run_id: Uuid,
    /// Highest message seq the steered prompt showed; 0 for a compact
    /// follow-up that carries no surface context.
    seen_seq: i64,
}

struct CodexAgentMessageStream {
    run_id: Uuid,
    channel_id: Option<Uuid>,
    thread_root_id: Option<Uuid>,
    pending_stream_key: String,
    stream_key: String,
    should_adopt_pending: bool,
    superseded_stream_key: Option<String>,
}

fn track_codex_agent_message_stream(
    active: &mut CodexActiveTurn,
    item_id: &str,
) -> CodexAgentMessageStream {
    let pending_stream_key = codex_pending_stream_key(active.run_id);
    let stream_key = codex_stream_key(active.run_id, item_id);
    let should_adopt_pending = !active.pending_key_adopted;
    let superseded_stream_key = active
        .latest_agent_message_stream_key
        .replace(stream_key.clone())
        .filter(|previous| previous != &stream_key);

    if let Some(previous) = &superseded_stream_key {
        active.stream_keys.remove(previous);
        active.completed_agent_message_stream_keys.remove(previous);
    }
    active.stream_keys.remove(&pending_stream_key);
    active.stream_keys.insert(stream_key.clone());

    CodexAgentMessageStream {
        run_id: active.run_id,
        channel_id: active.channel_id,
        thread_root_id: active.thread_root_id,
        pending_stream_key,
        stream_key,
        should_adopt_pending,
        superseded_stream_key,
    }
}

pub(crate) async fn cleanup_failed_warm_codex_start(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    work_item_id: Option<Uuid>,
    error: &str,
    failure: WarmStartFailure,
) -> CommandResult<()> {
    cleanup_failed_warm_start(
        pool,
        "codex",
        agent_id,
        run_id,
        work_item_id,
        error,
        failure,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn get_or_spawn_warm_codex_runtime(
    pool: &SqlitePool,
    registry: &WarmCodexRegistry,
    agent_id: Uuid,
    handle: &str,
    model: &str,
    service_tier: &str,
    working_directory: &str,
    environment_variables: &str,
) -> CommandResult<Arc<WarmCodexRuntime>> {
    registry
        .get_or_spawn(pool, agent_id, environment_variables, || {
            spawn_warm_codex_runtime(
                pool,
                registry.clone(),
                agent_id,
                handle,
                model,
                service_tier,
                working_directory,
                environment_variables,
            )
        })
        .await
}

pub(super) fn app_server_command(
    agent_id: Uuid,
    handle: &str,
    cwd: &str,
    environment_variables: &str,
) -> CommandResult<Command> {
    let mut command = Command::new("/bin/zsh");
    command.arg("-lc").arg(CODEX_APP_SERVER_SHELL_COMMAND);
    apply_agent_environment_variables(&mut command, environment_variables)?;
    configure_agent_identity_env(&mut command, agent_id, handle);
    configure_agent_context_tool_env(&mut command);
    #[cfg(unix)]
    command.process_group(0);
    command.current_dir(cwd);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    Ok(command)
}

#[allow(clippy::too_many_arguments)]
async fn spawn_warm_codex_runtime(
    pool: &SqlitePool,
    registry: WarmCodexRegistry,
    agent_id: Uuid,
    handle: &str,
    model: &str,
    service_tier: &str,
    working_directory: &str,
    environment_variables: &str,
) -> CommandResult<Arc<WarmCodexRuntime>> {
    let cwd = effective_codex_cwd(working_directory)?;
    let mut command = app_server_command(agent_id, handle, &cwd, environment_variables)?;

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            mark_agent_runtime_failed(pool, agent_id).await?;
            record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "run_error",
                "Codex warm app-server failed to start",
                err.to_string(),
            )
            .await?;
            return Err(err.to_string());
        }
    };

    let pid = child.id().map(|id| id as i32);
    let Some(mut stdin) = child.stdin.take() else {
        return Err("codex app-server stdin unavailable".to_owned());
    };
    let Some(stdout) = child.stdout.take() else {
        return Err("codex app-server stdout unavailable".to_owned());
    };
    let stderr = child.stderr.take();
    let mut reader = BufReader::new(stdout);
    let developer_instructions = codex_developer_instructions(handle);
    let model_value = codex_model_value(model);
    let mut next_request_id = 1_i64;
    let initialize_id = next_request_id;
    next_request_id += 1;
    let mut thread_request_id = next_request_id;
    next_request_id += 1;

    codex_write_json(
        &mut stdin,
        json!({
            "method": "initialize",
            "id": initialize_id,
            "params": {
                "clientInfo": {
                    "name": "lantor",
                    "title": "Lantor",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "experimentalApi": true
                }
            }
        }),
    )
    .await?;
    codex_write_json(&mut stdin, json!({ "method": "initialized" })).await?;

    let existing_thread_id = load_runtime_thread_id(pool, agent_id, "codex").await?;
    let mut attempted_resume = existing_thread_id.is_some();
    if let Some(thread_id) = existing_thread_id {
        let mut params = json!({
            "threadId": thread_id.clone(),
            "model": model_value.clone(),
            "cwd": cwd.clone(),
            "approvalPolicy": "never",
            "sandbox": "danger-full-access",
            "developerInstructions": developer_instructions.clone(),
            "persistExtendedHistory": true
        });
        apply_codex_thread_options(&mut params, service_tier);
        codex_write_json(
            &mut stdin,
            json!({
                "method": "thread/resume",
                "id": thread_request_id,
                "params": params
            }),
        )
        .await?;
    } else {
        let mut params = json!({
            "model": model_value.clone(),
            "cwd": cwd.clone(),
            "approvalPolicy": "never",
            "sandbox": "danger-full-access",
            "developerInstructions": developer_instructions.clone(),
            "experimentalRawEvents": false,
            "persistExtendedHistory": true
        });
        apply_codex_thread_options(&mut params, service_tier);
        codex_write_json(
            &mut stdin,
            json!({
                "method": "thread/start",
                "id": thread_request_id,
                "params": params
            }),
        )
        .await?;
    }

    let thread_id = loop {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line).await.map_err(to_string)?;
        if bytes == 0 {
            return Err("codex app-server closed during warm initialization".to_owned());
        }
        let line = line.trim_end_matches(['\r', '\n']);
        let value: Value = serde_json::from_str(line).map_err(to_string)?;
        if value.get("id").and_then(Value::as_i64) == Some(thread_request_id) {
            if let Some(error) = codex_request_error(&value) {
                if attempted_resume {
                    attempted_resume = false;
                    thread_request_id = next_request_id;
                    next_request_id += 1;
                    let mut params = json!({
                        "model": model_value.clone(),
                        "cwd": cwd.clone(),
                        "approvalPolicy": "never",
                        "sandbox": "danger-full-access",
                        "developerInstructions": developer_instructions.clone(),
                        "experimentalRawEvents": false,
                        "persistExtendedHistory": true
                    });
                    apply_codex_thread_options(&mut params, service_tier);
                    codex_write_json(
                        &mut stdin,
                        json!({
                            "method": "thread/start",
                            "id": thread_request_id,
                            "params": params
                        }),
                    )
                    .await?;
                    record_agent_activity(
                        pool,
                        Some(agent_id),
                        None,
                        "run",
                        "Codex thread resume failed; starting new thread",
                        error,
                    )
                    .await?;
                    continue;
                }
                return Err(format!("codex thread request failed: {error}"));
            }
            let Some(thread_id) = codex_thread_id_from_response(&value) else {
                return Err("codex thread response missing thread id".to_owned());
            };
            break thread_id;
        }
    };

    upsert_runtime_thread_id(pool, agent_id, "codex", &thread_id, "idle").await?;
    // A resumed thread still holds the memory snapshot an earlier process
    // gave it; a new thread has none on record.
    let injected_memory_context = load_injected_memory(pool, agent_id, "codex", &thread_id).await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "run",
        "Codex warm app-server ready",
        pid.map(|pid| format!("pid={pid}, thread_id={thread_id}"))
            .unwrap_or_else(|| format!("thread_id={thread_id}")),
    )
    .await?;

    let runtime = Arc::new(WarmCodexRuntime {
        stdin: AsyncMutex::new(stdin),
        state: AsyncMutex::new(WarmCodexState {
            alive: true,
            active: None,
            next_request_id,
            pending_rate_limit_request_id: None,
            last_rate_limit_request_at: None,
            injected_memory_context,
            last_activity: Instant::now(),
        }),
        pid,
        environment_variables: environment_variables.to_owned(),
        provider: CodexAppServer { thread_id },
    });

    tokio::spawn(codex_warm_stdout_reader(
        pool.clone(),
        registry.clone(),
        agent_id,
        runtime.clone(),
        reader,
    ));
    if let Some(stderr) = stderr {
        tokio::spawn(warm_stderr_reader(
            pool.clone(),
            agent_id,
            runtime.clone(),
            stderr,
        ));
    }
    tokio::spawn(wait_for_warm_process(
        pool.clone(),
        registry.clone(),
        agent_id,
        runtime.clone(),
        child,
    ));
    tokio::spawn(codex_warm_idle_reaper(
        pool.clone(),
        registry.clone(),
        agent_id,
        runtime.clone(),
    ));

    Ok(runtime)
}

pub(crate) async fn active_codex_turn_surface(
    registry: &WarmCodexRegistry,
    agent_id: Uuid,
) -> Option<(Option<Uuid>, Option<Uuid>, CodexActiveTurnScheduleState)> {
    let runtime = registry.get(agent_id).await?;
    let state = runtime.state.lock().await;
    let active = state.active.as_ref()?;
    Some((
        active.channel_id,
        active.thread_root_id,
        codex_active_turn_schedule_state(
            active.turn_id.as_deref(),
            active.steer_disabled,
            active.started_at.elapsed(),
            CODEX_TURN_START_TIMEOUT,
        ),
    ))
}

pub(crate) async fn interrupt_warm_codex_run(
    pool: &SqlitePool,
    registry: &WarmCodexRegistry,
    agent_id: Uuid,
    run_id: Uuid,
) -> CommandResult<bool> {
    let Some(runtime) = registry.get(agent_id).await else {
        return Ok(false);
    };
    interrupt_warm_codex_turn(pool, agent_id, &runtime, run_id).await
}

async fn interrupt_warm_codex_turn(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmCodexRuntime>,
    run_id: Uuid,
) -> CommandResult<bool> {
    let (request_id, turn_id) = {
        let mut state = runtime.state.lock().await;
        let Some(active) = state.active.as_ref() else {
            return Ok(false);
        };
        if active.run_id != run_id {
            return Ok(false);
        }
        let Some(turn_id) = active.turn_id.clone() else {
            return Ok(false);
        };
        if active.interrupt_request_id.is_some() {
            return Ok(true);
        }
        let request_id = state.next_request_id;
        state.next_request_id += 1;
        state
            .active
            .as_mut()
            .expect("active turn checked")
            .interrupt_request_id = Some(request_id);
        state.last_activity = Instant::now();
        (request_id, turn_id)
    };

    {
        let mut stdin = runtime.stdin.lock().await;
        codex_write_json(
            &mut stdin,
            json!({
                "method": "turn/interrupt",
                "id": request_id,
                "params": {
                    "threadId": runtime.provider.thread_id.clone(),
                    "turnId": turn_id
                }
            }),
        )
        .await?;
    }

    append_run_log(
        pool,
        run_id,
        format!("[codex] turn/interrupt requested id={request_id}\n"),
    )
    .await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "run",
        "Stop requested",
        turn_id,
    )
    .await?;
    Ok(true)
}

async fn steer_warm_codex_turn_if_same_surface(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmCodexRuntime>,
    work_item_id: Uuid,
    codex_prompt: &str,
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

    let (active_run_id, active_channel_id, active_thread_root_id, active_turn_id) = {
        let state = runtime.state.lock().await;
        let Some(active) = state.active.as_ref() else {
            return Ok(false);
        };
        if active.steer_disabled {
            return Ok(false);
        }
        (
            active.run_id,
            active.channel_id,
            active.thread_root_id,
            active.turn_id.clone(),
        )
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
    let Some(turn_id) = active_turn_id else {
        return Ok(false);
    };
    let compact_items = if source_kind == "inbox_wake" {
        load_inbox_wake_items_for_work_item(pool, work_item_id).await?
    } else {
        Vec::new()
    };
    let (steer_prompt, seen_seq) = if compact_items.is_empty() {
        (codex_prompt.to_owned(), rendered_context_max_seq)
    } else {
        (build_steer_followup_prompt(&compact_items), 0)
    };

    let request_id = {
        let mut state = runtime.state.lock().await;
        let Some(active) = state.active.as_mut() else {
            return Ok(false);
        };
        if active.steer_disabled {
            return Ok(false);
        }
        if active.run_id != active_run_id || active.turn_id.as_deref() != Some(turn_id.as_str()) {
            return Ok(false);
        }
        if active.channel_id != active_channel_id || active.thread_root_id != active_thread_root_id
        {
            return Ok(false);
        }
        let run_id = active.run_id;
        let request_id = state.next_request_id;
        state.next_request_id += 1;
        state.last_activity = Instant::now();
        state
            .active
            .as_mut()
            .expect("active turn checked")
            .steer_requests
            .insert(
                request_id,
                CodexSteerRequest {
                    work_item_id,
                    run_id,
                    seen_seq,
                },
            );
        request_id
    };

    join_work_item_to_run(pool, work_item_id, active_run_id).await?;
    reconcile_work_item_change(pool, work_item_id, "work_item_running").await?;

    let write_result = {
        let mut stdin = runtime.stdin.lock().await;
        codex_write_json(
            &mut stdin,
            json!({
                "method": "turn/steer",
                "id": request_id,
                "params": {
                    "threadId": runtime.provider.thread_id.clone(),
                    "expectedTurnId": turn_id,
                    "input": [{
                        "type": "text",
                        "text": steer_prompt,
                        "text_elements": []
                    }]
                }
            }),
        )
        .await
    };

    if let Err(err) = write_result {
        {
            let mut state = runtime.state.lock().await;
            if let Some(active) = state.active.as_mut() {
                active.steer_requests.remove(&request_id);
            }
        }
        return_steer_to_queue(pool, work_item_id).await?;
        reconcile_work_item_change(pool, work_item_id, "work_item_queued").await?;
        return Err(err);
    }

    append_run_log(
        pool,
        active_run_id,
        format!("[codex] turn/steer work_item={work_item_id}\n"),
    )
    .await?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn supervisor_start_codex_streaming_agent(
    pool: &SqlitePool,
    codex_registry: &WarmCodexRegistry,
    agent_id: Uuid,
    work_item_id: Option<Uuid>,
    handle: String,
    model: String,
    reasoning_effort: String,
    service_tier: String,
    working_directory: String,
    environment_variables: String,
    work_item_prompt: String,
    rendered_context_max_seq: i64,
    surface_delivery: SurfaceDelivery,
    memory_context: Option<String>,
) -> CommandResult<()> {
    let command_text = "codex app-server --listen stdio://".to_owned();
    let codex_prompt = build_codex_streaming_prompt(&work_item_prompt);
    let runtime = match get_or_spawn_warm_codex_runtime(
        pool,
        codex_registry,
        agent_id,
        &handle,
        &model,
        &service_tier,
        &working_directory,
        &environment_variables,
    )
    .await
    {
        Ok(runtime) => runtime,
        Err(err) => {
            // Left queued, the request would be started again on the next
            // pass, at once when the app-server exits during startup.
            if let Some(work_item_id) = work_item_id {
                fail_work_item_before_run(pool, work_item_id, "work_item_failed").await?;
                reconcile_work_item_change(pool, work_item_id, "work_item_failed").await?;
            }
            return Err(err);
        }
    };
    let _ = request_codex_rate_limits(&runtime).await;

    {
        let state = runtime.state.lock().await;
        if !state.alive {
            return Err("codex warm runtime is not alive".to_owned());
        }
        if state.active.is_some() {
            drop(state);
            if let Some(work_item_id) = work_item_id {
                if steer_warm_codex_turn_if_same_surface(
                    pool,
                    agent_id,
                    &runtime,
                    work_item_id,
                    &codex_prompt,
                    rendered_context_max_seq,
                )
                .await?
                {
                    return Ok(());
                }
            }
            record_agent_activity_throttled(
                pool,
                Some(agent_id),
                None,
                "dispatch",
                "Agent busy",
                work_item_id
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "no agent request".to_owned()),
            )
            .await?;
            return Ok(());
        }
    }

    // The thread this process resumed may already hold the surface's earlier
    // messages; only that thread gets the prompt that leaves them out.
    let codex_prompt = match surface_delivery.delta_prompt_for(Some(&runtime.provider.thread_id)) {
        Some(delta_prompt) => build_codex_streaming_prompt(delta_prompt),
        None => codex_prompt,
    };
    let surface_delivered_seq =
        (surface_delivery.delivered_seq > 0).then_some(surface_delivery.delivered_seq);
    let (codex_prompt, memory_update) = {
        let state = runtime.state.lock().await;
        let memory_update = memory_context_update(
            state.injected_memory_context.as_deref(),
            memory_context.as_deref(),
        );
        (codex_prompt, memory_update)
    };
    let (codex_turn_prompt, next_injected_memory_context) = match memory_update {
        Some((memory_prompt, next_memory_context)) => (
            prepend_memory_context(codex_prompt.clone(), Some(&memory_prompt)),
            Some(next_memory_context),
        ),
        None => (codex_prompt.clone(), None),
    };

    let initial_log = if codex_prompt.is_empty() {
        format!("$ {command_text}\n[warm process reused]\n")
    } else {
        format!(
            "$ {command_text}\n[warm process reused]\n\n[streaming agent request]\n{codex_prompt}\n"
        )
    };

    let mut transaction = pool.begin().await.map_err(to_string)?;
    let run_id = create_run_in_tx(
        &mut transaction,
        &NewRun {
            agent_id,
            work_item_id,
            command: &command_text,
            working_directory: &working_directory,
            log: &initial_log,
        },
    )
    .await?;

    let (channel_id, thread_root_id) = if let Some(work_item_id) = work_item_id {
        let row = sqlx::query(
            r#"
            select channel_id, thread_root_id
            from agent_work_items
            where id = $1 and agent_id = $2
            "#,
        )
        .bind(work_item_id)
        .bind(agent_id)
        .fetch_one(&mut *transaction)
        .await
        .map_err(to_string)?;
        (
            row.get::<Option<Uuid>, _>("channel_id"),
            row.get::<Option<Uuid>, _>("thread_root_id"),
        )
    } else {
        (None, None)
    };

    mark_run_running_in_tx(&mut transaction, agent_id, run_id, runtime.pid).await?;
    transaction.commit().await.map_err(to_string)?;
    if let Some(work_item_id) = work_item_id {
        reconcile_work_item_change(pool, work_item_id, "work_item_running").await?;
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "dispatch",
            "Request started",
            work_item_id.to_string(),
        )
        .await?;
    }
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "run",
        "Started working",
        runtime
            .pid
            .map(|pid| format!("pid={pid}, thread_id={}", runtime.provider.thread_id))
            .unwrap_or_else(|| format!("thread_id={}", runtime.provider.thread_id)),
    )
    .await?;

    let pending_stream_key = codex_pending_stream_key(run_id);
    if let Some(channel_id) = channel_id {
        if let Err(err) = ensure_streaming_agent_message(
            pool,
            agent_id,
            channel_id,
            thread_root_id,
            &pending_stream_key,
        )
        .await
        {
            cleanup_failed_warm_codex_start(
                pool,
                agent_id,
                run_id,
                work_item_id,
                &err,
                WarmStartFailure::Transient,
            )
            .await?;
            return Err(err);
        }
    }

    let cwd = match effective_codex_cwd(&working_directory) {
        Ok(cwd) => cwd,
        Err(err) => {
            cleanup_failed_warm_codex_start(
                pool,
                agent_id,
                run_id,
                work_item_id,
                &err,
                WarmStartFailure::Fatal,
            )
            .await?;
            return Err(err);
        }
    };
    let model_value = codex_model_value(&model);
    let request_id_result = {
        let mut state = runtime.state.lock().await;
        if !state.alive {
            Err("codex warm runtime exited before turn start".to_owned())
        } else if state.active.is_some() {
            Err("codex warm runtime became busy before turn start".to_owned())
        } else {
            let request_id = state.next_request_id;
            state.next_request_id += 1;
            state.last_activity = Instant::now();
            let mut stream_keys = HashSet::new();
            if channel_id.is_some() {
                stream_keys.insert(pending_stream_key.clone());
            }
            state.active = Some(CodexActiveTurn {
                run_id,
                turn_request_id: request_id,
                turn_id: None,
                started_at: Instant::now(),
                last_event_at: Instant::now(),
                first_delta_at: None,
                work_item_id,
                channel_id,
                thread_root_id,
                stream_keys,
                pending_key_adopted: false,
                completed_agent_message_stream_keys: HashSet::new(),
                latest_agent_message_stream_key: None,
                pending_memory_context: next_injected_memory_context,
                surface_delivered_seq,
                steer_requests: HashMap::new(),
                steer_disabled: false,
                interrupt_request_id: None,
                auth_required: false,
                network_failure: false,
                usage_baseline: None,
            });
            Ok(request_id)
        }
    };
    let request_id = match request_id_result {
        Ok(request_id) => request_id,
        Err(err) => {
            cleanup_failed_warm_codex_start(
                pool,
                agent_id,
                run_id,
                work_item_id,
                &err,
                if err == "codex warm runtime became busy before turn start" {
                    WarmStartFailure::RuntimeBusy
                } else {
                    WarmStartFailure::Transient
                },
            )
            .await?;
            return Err(err);
        }
    };
    let write_result = {
        let mut stdin = runtime.stdin.lock().await;
        let mut params = json!({
            "threadId": runtime.provider.thread_id.clone(),
            "input": [{
                "type": "text",
                "text": codex_turn_prompt,
                "text_elements": []
            }],
            "cwd": cwd,
            "approvalPolicy": "never",
            "model": model_value
        });
        apply_codex_turn_options(&mut params, &reasoning_effort, &service_tier);
        codex_write_json(
            &mut stdin,
            json!({
                "method": "turn/start",
                "id": request_id,
                "params": params
            }),
        )
        .await
    };

    if let Err(err) = write_result {
        finish_warm_codex_active_turn(pool, agent_id, &runtime, false, Some(err.clone())).await?;
        return Err(err);
    }
    if let Some(work_item_id) = work_item_id {
        advance_agent_target_watermark_for_work_item(
            pool,
            agent_id,
            work_item_id,
            rendered_context_max_seq,
        )
        .await?;
    }

    Ok(())
}

async fn codex_warm_stdout_reader(
    pool: SqlitePool,
    registry: WarmCodexRegistry,
    agent_id: Uuid,
    runtime: Arc<WarmCodexRuntime>,
    reader: BufReader<tokio::process::ChildStdout>,
) {
    let mut lines = reader.lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => {
                if let Err(err) =
                    handle_codex_warm_stdout_line(&pool, agent_id, &runtime, &line).await
                {
                    let _ = record_agent_activity(
                        &pool,
                        Some(agent_id),
                        None,
                        "run_error",
                        "Codex stream event failed",
                        err,
                    )
                    .await;
                }
            }
            Ok(None) => break,
            Err(err) => {
                let _ = record_agent_activity(
                    &pool,
                    Some(agent_id),
                    None,
                    "run_error",
                    "Codex stdout read failed",
                    err.to_string(),
                )
                .await;
                break;
            }
        }
    }

    {
        let mut state = runtime.state.lock().await;
        state.alive = false;
    }
    let _ = finish_warm_codex_active_turn(
        &pool,
        agent_id,
        &runtime,
        false,
        Some("stdout closed".into()),
    )
    .await;
    registry.remove_if_same(agent_id, &runtime).await;
}

/// What the turn has used up to this usage notification. The thread's total
/// keeps counting across turns, so the turn's share is its growth since the
/// first notification, whose latest request is the turn's first. Without a
/// total the latest request is all that is known.
fn codex_turn_token_count(
    baseline: &mut Option<CodexTokenCount>,
    total: Option<CodexTokenCount>,
    last: CodexTokenCount,
) -> CodexTokenCount {
    match total {
        Some(total) => total.minus(baseline.get_or_insert_with(|| total.minus(&last))),
        None => last,
    }
}

async fn handle_codex_warm_stdout_line(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmCodexRuntime>,
    line: &str,
) -> CommandResult<()> {
    let value: Value = serde_json::from_str(line).map_err(to_string)?;
    let active_run_id = {
        let mut state = runtime.state.lock().await;
        match state.active.as_mut() {
            Some(active) => {
                // Any codex output means the in-flight turn is still alive; reset
                // the stall timer so the idle reaper only fires on real silence.
                active.last_event_at = Instant::now();
                Some(active.run_id)
            }
            None => None,
        }
    };
    if let Some(run_id) = active_run_id {
        // Best effort: a lost log line must not keep a turn-ending event from
        // finishing the turn below.
        let _ = append_run_log_buffered(pool, run_id, format!("[codex] {line}\n")).await;
    }

    if codex_item_type(&value) == Some("contextCompaction") {
        // The summary may have dropped what Lantor put into the thread, so
        // the next turns bring the memory snapshot and surface messages again.
        {
            let mut state = runtime.state.lock().await;
            state.injected_memory_context = None;
            if let Some(active) = state.active.as_mut() {
                active.pending_memory_context = None;
                active.surface_delivered_seq = None;
            }
        }
        forget_session_context(pool, agent_id, "codex").await?;
    }

    if let (Some(run_id), Some((total, last))) = (active_run_id, codex_token_usage(&value)) {
        let turn = {
            let mut state = runtime.state.lock().await;
            state
                .active
                .as_mut()
                .filter(|active| active.run_id == run_id)
                .map(|active| codex_turn_token_count(&mut active.usage_baseline, total, last))
        };
        if let Some(turn) = turn {
            let _ = record_turn_usage(
                pool,
                agent_id,
                run_id,
                &turn.run_usage(),
                last.input_tokens,
                None,
            )
            .await;
        }
    }

    // App-server can ask the client to collect user input even when command/file
    // approvals are disabled. Lantor runs agents unattended, so decline MCP
    // elicitations before interpreting `id` as a response to one of our own
    // requests. Server and client request id spaces can overlap.
    if let Some(response) = codex_unattended_server_request_response(&value) {
        let method = value
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("server request");
        {
            let mut stdin = runtime.stdin.lock().await;
            codex_write_json(&mut stdin, response).await?;
        }
        if let Some(run_id) = active_run_id {
            append_run_log(
                pool,
                run_id,
                format!("[lantor] automatically declined codex {method}\n"),
            )
            .await?;
        }
        return Ok(());
    }

    if let Some(response_id) = value.get("id").and_then(Value::as_i64) {
        let is_rate_limit_response = {
            let mut state = runtime.state.lock().await;
            if state.pending_rate_limit_request_id == Some(response_id) {
                state.pending_rate_limit_request_id = None;
                true
            } else {
                false
            }
        };
        if is_rate_limit_response {
            if codex_request_error(&value).is_none() {
                if let Some(snapshot) = codex_subscription_status_from_response(&value) {
                    persist_agent_subscription_status(pool, agent_id, &snapshot).await?;
                }
            }
            return Ok(());
        }
        let matched = {
            let mut state = runtime.state.lock().await;
            let Some(active) = state.active.as_mut() else {
                return Ok(());
            };
            if active.turn_request_id == response_id {
                if let Some(turn_id) = codex_turn_id_from_value(&value) {
                    active.turn_id = Some(turn_id);
                    state.last_activity = Instant::now();
                }
                Some((true, None, false))
            } else if let Some(steer) = active.steer_requests.remove(&response_id) {
                if codex_request_error(&value).is_some() {
                    active.steer_disabled = true;
                }
                state.last_activity = Instant::now();
                Some((false, Some(steer), false))
            } else if active.interrupt_request_id == Some(response_id) {
                active.interrupt_request_id = None;
                state.last_activity = Instant::now();
                Some((false, None, true))
            } else {
                None
            }
        };
        if let Some((is_turn_start, steer, is_interrupt)) = matched {
            if is_turn_start {
                if let Some(error) = codex_request_error(&value) {
                    finish_warm_codex_active_turn(pool, agent_id, runtime, false, Some(error))
                        .await?;
                } else if let Some(run_id) = active_run_id {
                    record_agent_activity(
                        pool,
                        Some(agent_id),
                        Some(run_id),
                        "run",
                        "Request acknowledged",
                        response_id.to_string(),
                    )
                    .await?;
                }
                return Ok(());
            }
            if is_interrupt {
                if let Some(error) = codex_request_error(&value) {
                    finish_warm_codex_active_turn(pool, agent_id, runtime, false, Some(error))
                        .await?;
                } else if let Some(run_id) = active_run_id {
                    record_agent_activity(
                        pool,
                        Some(agent_id),
                        Some(run_id),
                        "run",
                        "Stop acknowledged",
                        response_id.to_string(),
                    )
                    .await?;
                }
                return Ok(());
            }
            if let Some(steer) = steer {
                if let Some(error) = codex_request_error(&value) {
                    finish_codex_steer_request(pool, agent_id, steer, false, false, Some(error))
                        .await?;
                } else {
                    finish_codex_steer_request(pool, agent_id, steer, true, false, None).await?;
                }
                return Ok(());
            }
        }
    }

    match value.get("method").and_then(Value::as_str) {
        Some("account/rateLimits/updated") => {
            request_codex_rate_limits(runtime).await?;
        }
        Some("turn/started") => {
            if value.pointer("/params/threadId").and_then(Value::as_str)
                != Some(runtime.provider.thread_id.as_str())
            {
                return Ok(());
            }
            if let Some(turn_id) = codex_turn_id_from_value(&value) {
                let mut state = runtime.state.lock().await;
                if let Some(active) = state.active.as_mut() {
                    active.turn_id = Some(turn_id);
                    state.last_activity = Instant::now();
                }
            }
        }
        Some("item/agentMessage/delta") => {
            let item_id = value
                .pointer("/params/itemId")
                .and_then(Value::as_str)
                .unwrap_or("agent-message");
            let delta = value
                .pointer("/params/delta")
                .and_then(Value::as_str)
                .unwrap_or("");
            if delta.is_empty() {
                return Ok(());
            }
            let (stream, first_delta_elapsed) = {
                let mut state = runtime.state.lock().await;
                let Some(active) = state.active.as_mut() else {
                    return Ok(());
                };
                let first_delta_elapsed = if active.first_delta_at.is_none() {
                    let elapsed = active.started_at.elapsed();
                    active.first_delta_at = Some(Instant::now());
                    Some(elapsed)
                } else {
                    None
                };
                (
                    track_codex_agent_message_stream(active, item_id),
                    first_delta_elapsed,
                )
            };
            if let Some(elapsed) = first_delta_elapsed {
                record_agent_activity(
                    pool,
                    Some(agent_id),
                    Some(stream.run_id),
                    "acting",
                    "Responding",
                    format!("first_token_ms={}", elapsed.as_millis()),
                )
                .await?;
            }
            if let Some(previous) = &stream.superseded_stream_key {
                delete_streaming_agent_message_by_key(
                    pool,
                    previous,
                    "superseded_intermediate_reply",
                )
                .await?;
            }
            if let Some(channel_id) = stream.channel_id {
                if stream.should_adopt_pending {
                    adopt_streaming_agent_message_key(
                        pool,
                        &stream.pending_stream_key,
                        &stream.stream_key,
                    )
                    .await?;
                    if let Some(active) = runtime
                        .state
                        .lock()
                        .await
                        .active
                        .as_mut()
                        .filter(|active| active.run_id == stream.run_id)
                    {
                        active.pending_key_adopted = true;
                    }
                }
                append_streaming_agent_message_deferred_completion_batched(
                    pool,
                    agent_id,
                    channel_id,
                    stream.thread_root_id,
                    &stream.stream_key,
                    delta,
                )
                .await?;
            }
        }
        Some("item/completed") if codex_item_type(&value) == Some("agentMessage") => {
            let Some(item_id) = codex_item_id(&value) else {
                return Ok(());
            };
            let stream = {
                let mut state = runtime.state.lock().await;
                let Some(active) = state.active.as_mut() else {
                    return Ok(());
                };
                let stream = track_codex_agent_message_stream(active, item_id);
                active
                    .completed_agent_message_stream_keys
                    .insert(stream.stream_key.clone());
                stream
            };
            if let Some(previous) = &stream.superseded_stream_key {
                delete_streaming_agent_message_by_key(
                    pool,
                    previous,
                    "superseded_intermediate_reply",
                )
                .await?;
            }
            if let Some(channel_id) = stream.channel_id {
                if stream.should_adopt_pending {
                    adopt_streaming_agent_message_key(
                        pool,
                        &stream.pending_stream_key,
                        &stream.stream_key,
                    )
                    .await?;
                    if let Some(active) = runtime
                        .state
                        .lock()
                        .await
                        .active
                        .as_mut()
                        .filter(|active| active.run_id == stream.run_id)
                    {
                        active.pending_key_adopted = true;
                    }
                }
                if streaming_message_body_is_empty(pool, &stream.stream_key).await? {
                    if let Some(text) = value
                        .pointer("/params/item/text")
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                    {
                        append_streaming_agent_message_deferred_completion(
                            pool,
                            agent_id,
                            channel_id,
                            stream.thread_root_id,
                            &stream.stream_key,
                            text,
                        )
                        .await?;
                    }
                }
            }
        }
        Some("item/completed") => {
            let Some(run_id) = active_run_id else {
                return Ok(());
            };
            if let Some((kind, title, detail)) = codex_tool_completion_activity(&value) {
                record_agent_activity_throttled(
                    pool,
                    Some(agent_id),
                    Some(run_id),
                    kind,
                    title,
                    detail,
                )
                .await?;
            }
        }
        Some("item/started") => {
            let Some(run_id) = active_run_id else {
                return Ok(());
            };
            let (kind, title, detail) = codex_item_started_activity(&value);
            match RunToolCall::from_activity_kind(kind) {
                Some(call) => {
                    record_run_tool_call(pool, agent_id, run_id, call, title, detail).await?
                }
                None => {
                    record_agent_activity_throttled(
                        pool,
                        Some(agent_id),
                        Some(run_id),
                        kind,
                        title,
                        detail,
                    )
                    .await?
                }
            }
        }
        Some("item/reasoning/textDelta") | Some("item/reasoning/summaryTextDelta") => {
            let Some(run_id) = active_run_id else {
                return Ok(());
            };
            if let Some(delta) = value.pointer("/params/delta").and_then(Value::as_str) {
                if !delta.trim().is_empty() {
                    append_run_log_buffered(pool, run_id, format!("[thinking] {delta}\n")).await?;
                }
            }
        }
        Some("turn/completed") => {
            if value.pointer("/params/threadId").and_then(Value::as_str)
                == Some(runtime.provider.thread_id.as_str())
            {
                if codex_auth_failure(&value) {
                    mark_codex_turn_auth_required(runtime).await;
                    let detail = value
                        .pointer("/params/turn/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("codex turn failed: unauthorized")
                        .to_owned();
                    finish_warm_codex_active_turn(pool, agent_id, runtime, false, Some(detail))
                        .await?;
                } else {
                    finish_warm_codex_active_turn(pool, agent_id, runtime, true, None).await?;
                }
            }
        }
        Some("error") => {
            if let Some(detail) = codex_error_notification_detail(&value) {
                if codex_auth_failure(&value) {
                    mark_codex_turn_auth_required(runtime).await;
                } else if codex_network_failure(&value) {
                    if let Some(active) = runtime.state.lock().await.active.as_mut() {
                        active.network_failure = true;
                    }
                }
                finish_warm_codex_active_turn(pool, agent_id, runtime, false, Some(detail)).await?;
            } else {
                let mut state = runtime.state.lock().await;
                state.last_activity = Instant::now();
            }
        }
        _ => {}
    }

    Ok(())
}

async fn mark_codex_turn_auth_required(runtime: &Arc<WarmCodexRuntime>) {
    if let Some(active) = runtime.state.lock().await.active.as_mut() {
        active.auth_required = true;
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{HashMap, HashSet},
        process::Stdio,
        sync::Arc,
        time::{Duration, Instant},
    };

    use sqlx::Row;
    use tokio::{
        io::{AsyncBufReadExt, BufReader},
        process::Command,
        sync::Mutex as AsyncMutex,
    };

    use crate::runtime::surface::{codex_active_turn_schedule_state, CodexActiveTurnScheduleState};
    use crate::test_support::{
        drop_test_schema, insert_test_agent, insert_test_channel, test_pool,
    };

    use super::{
        codex_turn_token_count, finish_warm_codex_active_turn, track_codex_agent_message_stream,
        CodexActiveTurn, CodexAppServer, CodexTokenCount, WarmCodexRuntime,
        CODEX_APP_SERVER_SHELL_COMMAND, CODEX_TURN_START_TIMEOUT,
    };

    #[test]
    fn a_turn_uses_what_the_thread_total_grew_by() {
        let count = |input_tokens, cached_input_tokens, output_tokens| CodexTokenCount {
            input_tokens,
            cached_input_tokens,
            output_tokens,
        };
        let mut baseline = None;
        // The thread already counted 944,091 input tokens in earlier turns.
        assert_eq!(
            codex_turn_token_count(
                &mut baseline,
                Some(count(1_044_849, 814_592, 2_737)),
                count(100_758, 13_184, 145),
            ),
            count(100_758, 13_184, 145)
        );
        let second = (
            Some(count(1_449_565, 1_218_304, 2_955)),
            count(101_370, 101_120, 77),
        );
        assert_eq!(
            codex_turn_token_count(&mut baseline, second.0, second.1),
            count(505_474, 416_896, 363)
        );
        assert_eq!(
            codex_turn_token_count(&mut baseline, second.0, second.1),
            count(505_474, 416_896, 363),
            "a repeated notification adds nothing"
        );
        assert_eq!(
            codex_turn_token_count(&mut None, None, count(101_370, 101_120, 77)),
            count(101_370, 101_120, 77)
        );
    }

    #[tokio::test]
    async fn run_usage_covers_every_request_and_discounts_cached_input() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "codex-usage-agent").await?;
            sqlx::query("update agents set model = 'gpt-6.1-sol' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "codex-usage-channel").await?;
            let work_item_id: uuid::Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, status)
                values ($1, $2, 'review', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let run_id: uuid::Uuid = sqlx::query_scalar(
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
            let stream_key = format!("{run_id}:warm-codex");
            let runtime =
                test_runtime_with_active_turn(run_id, work_item_id, channel_id, stream_key).await?;
            for line in [
                r#"{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-1","tokenUsage":{"total":{"totalTokens":1047586,"inputTokens":1044849,"cachedInputTokens":814592,"outputTokens":2737},"last":{"totalTokens":100903,"inputTokens":100758,"cachedInputTokens":13184,"outputTokens":145}}}}"#,
                r#"{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-1","tokenUsage":{"total":{"totalTokens":1452520,"inputTokens":1449565,"cachedInputTokens":1218304,"outputTokens":2955},"last":{"totalTokens":101447,"inputTokens":101370,"cachedInputTokens":101120,"outputTokens":77}}}}"#,
            ] {
                super::handle_codex_warm_stdout_line(&pool, agent_id, &runtime, line).await?;
            }

            let row = sqlx::query(
                "select input_tokens, current_input_tokens, output_tokens, cost_micros from agent_runs where id = $1",
            )
            .bind(run_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            // The turn sent 505,474 input tokens over its requests, 416,896 of
            // them cached: $2 and $0.10 per million, and $10 for 363 of output.
            assert_eq!(row.get::<i64, _>("input_tokens"), 505_474);
            assert_eq!(row.get::<i64, _>("current_input_tokens"), 101_370);
            assert_eq!(row.get::<i64, _>("output_tokens"), 363);
            assert_eq!(row.get::<i64, _>("cost_micros"), 222_475);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[test]
    fn codex_app_server_disables_provider_memories() {
        assert!(CODEX_APP_SERVER_SHELL_COMMAND.contains("-c 'features.memories=false'"));
    }

    async fn test_runtime_with_active_turn(
        run_id: uuid::Uuid,
        work_item_id: uuid::Uuid,
        channel_id: uuid::Uuid,
        stream_key: String,
    ) -> Result<Arc<WarmCodexRuntime>, String> {
        // This fixture exercises turn finalization, not process-group signaling. Keep the
        // placeholder process detached from the runtime pid so the test cannot signal its
        // surrounding test runner process group on CI.
        let mut command = Command::new("true");
        command.stdin(Stdio::piped());
        let mut child = command.spawn().map_err(|err| err.to_string())?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "test process stdin unavailable".to_owned())?;
        Ok(Arc::new(WarmCodexRuntime {
            stdin: AsyncMutex::new(stdin),
            state: AsyncMutex::new(super::WarmCodexState {
                alive: true,
                active: Some(CodexActiveTurn {
                    run_id,
                    turn_request_id: 1,
                    turn_id: Some("turn-1".to_owned()),
                    started_at: Instant::now(),
                    last_event_at: Instant::now(),
                    first_delta_at: None,
                    work_item_id: Some(work_item_id),
                    channel_id: Some(channel_id),
                    thread_root_id: None,
                    stream_keys: HashSet::from([stream_key]),
                    pending_key_adopted: false,
                    completed_agent_message_stream_keys: HashSet::new(),
                    latest_agent_message_stream_key: None,
                    pending_memory_context: None,
                    surface_delivered_seq: None,
                    steer_requests: HashMap::new(),
                    steer_disabled: false,
                    interrupt_request_id: None,
                    auth_required: false,
                    network_failure: false,
                    usage_baseline: None,
                }),
                next_request_id: 2,
                pending_rate_limit_request_id: None,
                last_rate_limit_request_at: None,
                injected_memory_context: None,
                last_activity: Instant::now(),
            }),
            pid: None,
            environment_variables: String::new(),
            provider: CodexAppServer {
                thread_id: "test-codex-thread".to_owned(),
            },
        }))
    }

    #[tokio::test]
    async fn warm_codex_counts_each_started_command_and_file_change() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let agent_id = insert_test_agent(&pool, "codex-counter").await.unwrap();
        let channel_id = insert_test_channel(&pool, "codex-counter").await.unwrap();
        let work_item_id: uuid::Uuid = sqlx::query_scalar(
            "insert into agent_work_items (agent_id, channel_id, title, status) values ($1, $2, 'count calls', 'running') returning id",
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        let run_id: uuid::Uuid = sqlx::query_scalar(
            "insert into agent_runs (agent_id, work_item_id, command, status) values ($1, $2, 'codex', 'running') returning id",
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        let runtime =
            test_runtime_with_active_turn(run_id, work_item_id, channel_id, "codex-counter".into())
                .await
                .unwrap();
        let item = |method: &str, item: serde_json::Value| {
            serde_json::json!({"method": method, "params": {"threadId": "test-codex-thread", "item": item}})
                .to_string()
        };
        let command =
            serde_json::json!({"type": "commandExecution", "id": "c", "command": "cargo test"});
        // Rerunning the same command right away is still a second call.
        for line in [
            item("item/started", command.clone()),
            item("item/completed", command.clone()),
            item("item/started", command),
            item(
                "item/started",
                serde_json::json!({"type": "fileChange", "id": "f", "changes": [{"path": "src/main.rs"}]}),
            ),
        ] {
            super::handle_codex_warm_stdout_line(&pool, agent_id, &runtime, &line)
                .await
                .unwrap();
        }
        let totals: Vec<(String, i64, i64)> = sqlx::query_as(
            r#"
            select title,
                json_extract(metadata, '$.run_command_count'),
                json_extract(metadata, '$.run_file_edit_count')
            from agent_activities
            where run_id = $1
            order by rowid
            "#,
        )
        .bind(run_id)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            totals,
            vec![
                ("Running command".to_owned(), 1, 0),
                ("Command finished".to_owned(), 1, 0),
                ("Running command".to_owned(), 2, 0),
                ("Editing file".to_owned(), 2, 1),
            ]
        );
        drop(runtime);
        drop_test_schema(pool, schema).await;
    }

    #[tokio::test]
    async fn warm_codex_declines_mcp_elicitation_without_an_active_turn() {
        let mut command = Command::new("cat");
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().expect("spawn stdin echo process");
        let stdin = child.stdin.take().expect("test process stdin");
        let stdout = child.stdout.take().expect("test process stdout");
        let runtime = Arc::new(WarmCodexRuntime {
            stdin: AsyncMutex::new(stdin),
            state: AsyncMutex::new(super::WarmCodexState {
                alive: true,
                active: None,
                next_request_id: 1,
                pending_rate_limit_request_id: None,
                last_rate_limit_request_at: None,
                injected_memory_context: None,
                last_activity: Instant::now(),
            }),
            pid: child.id().map(|id| id as i32),
            environment_variables: String::new(),
            provider: CodexAppServer {
                thread_id: "test-codex-thread".to_owned(),
            },
        });
        let pool =
            sqlx::SqlitePool::connect_lazy("sqlite::memory:").expect("create lazy sqlite pool");

        super::handle_codex_warm_stdout_line(
            &pool,
            uuid::Uuid::new_v4(),
            &runtime,
            r#"{"method":"mcpServer/elicitation/request","id":0,"params":{}}"#,
        )
        .await
        .expect("decline elicitation");

        let mut lines = BufReader::new(stdout).lines();
        let response = tokio::time::timeout(Duration::from_secs(1), lines.next_line())
            .await
            .expect("receive response before timeout")
            .expect("read response")
            .expect("response line");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&response).expect("valid json response"),
            serde_json::json!({
                "id": 0,
                "result": {
                    "action": "decline",
                    "content": null,
                    "_meta": null
                }
            })
        );

        drop(runtime);
        child.kill().await.expect("stop stdin echo process");
    }

    #[tokio::test]
    async fn failed_warm_codex_turn_keeps_agent_routable_and_stops_runtime() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "codex-failure-agent").await?;
            sqlx::query("update agents set status = 'running', runtime = 'codex' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "codex-failure-channel").await?;
            let work_item_id: uuid::Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, status)
                values ($1, $2, 'warm codex failure', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let run_id: uuid::Uuid = sqlx::query_scalar(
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
            let stream_key = format!("{run_id}:warm-codex");
            sqlx::query(
                r#"
                insert into messages (
                    channel_id, sender_agent_id, sender_name, sender_role,
                    body, delivery_state, stream_key
                )
                values ($1, $2, 'codex-failure-agent', 'agent', 'partial', 'streaming', $3)
                "#,
            )
            .bind(channel_id)
            .bind(agent_id)
            .bind(&stream_key)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let runtime =
                test_runtime_with_active_turn(run_id, work_item_id, channel_id, stream_key.clone())
                    .await?;
            finish_warm_codex_active_turn(
                &pool,
                agent_id,
                &runtime,
                false,
                Some("stream disconnected before completion".to_owned()),
            )
            .await?;

            let agent_status: String =
                sqlx::query_scalar("select status from agents where id = $1")
                    .bind(agent_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(agent_status, "idle");

            let run = sqlx::query("select status, log, stopped_at from agent_runs where id = $1")
                .bind(run_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
            assert_eq!(run.get::<String, _>("status"), "failed");
            assert!(run
                .get::<String, _>("log")
                .contains("stream disconnected before completion"));
            assert!(run.get::<Option<String>, _>("stopped_at").is_some());

            let work_status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(work_status, "failed");

            let delivery_state: String =
                sqlx::query_scalar("select delivery_state from messages where stream_key = $1")
                    .bind(&stream_key)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(delivery_state, "error");

            let runtime_status: String = sqlx::query_scalar(
                "select status from runtime_sessions where agent_id = $1 and runtime = 'codex'",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(runtime_status, "stopped");
            assert!(!runtime.state.lock().await.alive);

            let run_error_count: i64 = sqlx::query_scalar(
                "select count(*) from agent_activities where agent_id = $1 and run_id = $2 and kind = 'run_error'",
            )
            .bind(agent_id)
            .bind(run_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(run_error_count, 1);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[test]
    fn codex_active_turn_without_turn_id_times_out_for_scheduling() {
        assert_eq!(
            codex_active_turn_schedule_state(
                Some("turn-1"),
                false,
                CODEX_TURN_START_TIMEOUT + Duration::from_secs(1),
                CODEX_TURN_START_TIMEOUT,
            ),
            CodexActiveTurnScheduleState::ReadyForSteer
        );
        assert_eq!(
            codex_active_turn_schedule_state(
                None,
                false,
                CODEX_TURN_START_TIMEOUT - Duration::from_secs(1),
                CODEX_TURN_START_TIMEOUT,
            ),
            CodexActiveTurnScheduleState::WaitingForTurnId
        );
        assert_eq!(
            codex_active_turn_schedule_state(
                None,
                false,
                CODEX_TURN_START_TIMEOUT + Duration::from_secs(1),
                CODEX_TURN_START_TIMEOUT,
            ),
            CodexActiveTurnScheduleState::StuckBeforeTurnId
        );
    }

    #[test]
    fn later_codex_agent_message_supersedes_hidden_candidate() {
        let run_id = uuid::Uuid::new_v4();
        let pending_stream_key = format!("{run_id}:pending");
        let mut active = CodexActiveTurn {
            run_id,
            turn_request_id: 1,
            turn_id: Some("turn-1".to_owned()),
            started_at: Instant::now(),
            last_event_at: Instant::now(),
            first_delta_at: None,
            work_item_id: None,
            channel_id: None,
            thread_root_id: None,
            stream_keys: HashSet::from([pending_stream_key]),
            pending_key_adopted: false,
            completed_agent_message_stream_keys: HashSet::new(),
            latest_agent_message_stream_key: None,
            pending_memory_context: None,
            surface_delivered_seq: None,
            steer_requests: HashMap::new(),
            steer_disabled: false,
            interrupt_request_id: None,
            auth_required: false,
            network_failure: false,
            usage_baseline: None,
        };

        let first = track_codex_agent_message_stream(&mut active, "item-1");
        assert!(first.superseded_stream_key.is_none());
        assert!(active.stream_keys.contains(&first.stream_key));
        assert!(active.latest_agent_message_stream_key.as_ref() == Some(&first.stream_key));
        active
            .completed_agent_message_stream_keys
            .insert(first.stream_key.clone());

        let second = track_codex_agent_message_stream(&mut active, "item-2");
        assert_eq!(second.superseded_stream_key, Some(first.stream_key.clone()));
        assert!(!active.stream_keys.contains(&first.stream_key));
        assert!(!active
            .completed_agent_message_stream_keys
            .contains(&first.stream_key));
        assert!(active.stream_keys.contains(&second.stream_key));
        assert!(active.latest_agent_message_stream_key.as_ref() == Some(&second.stream_key));
    }

    #[tokio::test]
    async fn unauthorized_codex_turn_requeues_the_request_and_pauses_codex() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "codex-login-agent").await?;
            let channel_id = insert_test_channel(&pool, "codex-login-channel").await?;
            let work_item_id: uuid::Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, status)
                values ($1, $2, 'review', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let run_id: uuid::Uuid = sqlx::query_scalar(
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
            let stream_key = format!("{run_id}:warm-codex");
            let runtime =
                test_runtime_with_active_turn(run_id, work_item_id, channel_id, stream_key).await?;
            let line = r#"{"method":"error","params":{"error":{"message":"Provided authentication token is expired. Please try signing in again.","codexErrorInfo":"unauthorized","additionalDetails":null},"willRetry":false,"threadId":"thread-1","turnId":"turn-1"}}"#;
            super::handle_codex_warm_stdout_line(&pool, agent_id, &runtime, line).await?;

            let work_status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(work_status, "queued");
            let auth: String =
                sqlx::query_scalar("select status from provider_auth_state where runtime = 'codex'")
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(auth, "needs_login");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn an_unauthorized_retry_followed_by_another_error_is_not_a_login_failure() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "codex-retry-401-agent").await?;
            let channel_id = insert_test_channel(&pool, "codex-retry-401-channel").await?;
            let work_item_id: uuid::Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, status)
                values ($1, $2, 'review', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let run_id: uuid::Uuid = sqlx::query_scalar(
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
            let stream_key = format!("{run_id}:warm-codex");
            let runtime =
                test_runtime_with_active_turn(run_id, work_item_id, channel_id, stream_key).await?;
            for line in [
                r#"{"method":"error","params":{"error":{"message":"Reconnecting... 1/5","codexErrorInfo":"unauthorized"},"willRetry":true}}"#,
                r#"{"method":"error","params":{"error":{"message":"Selected model is at capacity.","codexErrorInfo":"serverOverloaded"},"willRetry":false}}"#,
            ] {
                super::handle_codex_warm_stdout_line(&pool, agent_id, &runtime, line).await?;
            }

            let work_status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(work_status, "failed");
            let auth: Option<String> =
                sqlx::query_scalar("select status from provider_auth_state where runtime = 'codex'")
                    .fetch_optional(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(auth, None);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn a_lost_codex_connection_requeues_the_request_and_other_errors_do_not() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            for (handle, lines, expected) in [
                (
                    "codex-stream-idle",
                    vec![
                        r#"{"method":"error","params":{"error":{"message":"Reconnecting... 5/5","codexErrorInfo":{"responseStreamDisconnected":{"httpStatusCode":null}}},"willRetry":true}}"#,
                        r#"{"method":"error","params":{"error":{"message":"stream disconnected before completion: idle timeout waiting for SSE","codexErrorInfo":"other"},"willRetry":false}}"#,
                    ],
                    "queued",
                ),
                (
                    "codex-stream-tagged",
                    vec![
                        r#"{"method":"error","params":{"error":{"message":"gave up","codexErrorInfo":{"responseStreamConnectionFailed":{"httpStatusCode":null}}},"willRetry":false}}"#,
                    ],
                    "queued",
                ),
                (
                    "codex-at-capacity",
                    vec![
                        r#"{"method":"error","params":{"error":{"message":"Selected model is at capacity. Please try a different model.","codexErrorInfo":"serverOverloaded"},"willRetry":false}}"#,
                    ],
                    "failed",
                ),
                (
                    "codex-routing",
                    vec![
                        r#"{"method":"error","params":{"error":{"message":"workspace routing discovery failed","codexErrorInfo":"other"},"willRetry":false}}"#,
                    ],
                    "failed",
                ),
            ] {
                let agent_id = insert_test_agent(&pool, handle).await?;
                let channel_id = insert_test_channel(&pool, handle).await?;
                let work_item_id: uuid::Uuid = sqlx::query_scalar(
                    r#"
                    insert into agent_work_items (agent_id, channel_id, title, status)
                    values ($1, $2, 'review', 'running')
                    returning id
                    "#,
                )
                .bind(agent_id)
                .bind(channel_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                let run_id: uuid::Uuid = sqlx::query_scalar(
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
                let stream_key = format!("{run_id}:warm-codex");
                let runtime =
                    test_runtime_with_active_turn(run_id, work_item_id, channel_id, stream_key)
                        .await?;
                for line in lines {
                    super::handle_codex_warm_stdout_line(&pool, agent_id, &runtime, line).await?;
                }

                let row = sqlx::query(
                    "select status, network_failures from agent_work_items where id = $1",
                )
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                assert_eq!(row.get::<String, _>("status"), expected, "{handle}");
                assert_eq!(
                    row.get::<i64, _>("network_failures"),
                    i64::from(expected == "queued"),
                    "{handle}"
                );
            }
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn a_thread_keeps_what_a_finished_turn_gave_it_until_codex_compacts_it() {
        use crate::runtime::session_context::{load_injected_memory, load_surface_delivery};

        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let thread = "test-codex-thread";
            for (handle, compacted) in [("codex-held", false), ("codex-compacted", true)] {
                let agent_id = insert_test_agent(&pool, handle).await?;
                let channel_id = insert_test_channel(&pool, handle).await?;
                // A turn's start creates these rows before any turn ends.
                crate::freshness::advance_agent_target_watermark(
                    &pool,
                    agent_id,
                    Some(channel_id),
                    None,
                    1,
                )
                .await?;
                crate::runtime::process::upsert_runtime_thread_id(
                    &pool, agent_id, "codex", thread, "idle",
                )
                .await?;
                let work_item_id: uuid::Uuid = sqlx::query_scalar(
                    "insert into agent_work_items (agent_id, channel_id, title, status) values ($1, $2, 'review', 'running') returning id",
                )
                .bind(agent_id)
                .bind(channel_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                let run_id: uuid::Uuid = sqlx::query_scalar(
                    "insert into agent_runs (agent_id, work_item_id, command, status) values ($1, $2, 'codex app-server', 'running') returning id",
                )
                .bind(agent_id)
                .bind(work_item_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                let stream_key = format!("{run_id}:warm-codex");
                let runtime =
                    test_runtime_with_active_turn(run_id, work_item_id, channel_id, stream_key)
                        .await?;
                {
                    // The turn's prompt brought the surface up to seq 7 and a
                    // new memory snapshot.
                    let mut state = runtime.state.lock().await;
                    let active = state.active.as_mut().expect("active turn");
                    active.surface_delivered_seq = Some(7);
                    active.pending_memory_context = Some(Some("memory v2".to_owned()));
                }
                if compacted {
                    super::handle_codex_warm_stdout_line(
                        &pool,
                        agent_id,
                        &runtime,
                        r#"{"method":"item/completed","params":{"item":{"type":"contextCompaction","id":"compaction-1"},"threadId":"test-codex-thread","turnId":"turn-1"}}"#,
                    )
                    .await?;
                }
                finish_warm_codex_active_turn(&pool, agent_id, &runtime, true, None).await?;

                let held = (
                    load_surface_delivery(&pool, agent_id, channel_id, None).await?,
                    load_injected_memory(&pool, agent_id, "codex", thread).await?,
                );
                let expected = if compacted {
                    (None, None)
                } else {
                    (
                        Some((thread.to_owned(), 7)),
                        Some("memory v2".to_owned()),
                    )
                };
                assert_eq!(held, expected, "{handle}");
            }
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn a_codex_runtime_that_cannot_start_fails_its_request() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "codex-start-failure").await?;
            let work_item_id: uuid::Uuid = sqlx::query_scalar(
                "insert into agent_work_items (agent_id, title, status) values ($1, 'start me', 'queued') returning id",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            // No process can start in a directory that does not exist.
            let missing_directory = std::env::temp_dir()
                .join(format!("lantor-missing-{}", uuid::Uuid::new_v4().simple()))
                .to_string_lossy()
                .into_owned();

            let started = super::supervisor_start_codex_streaming_agent(
                &pool,
                &super::WarmCodexRegistry::default(),
                agent_id,
                Some(work_item_id),
                "codex-start-failure".to_owned(),
                String::new(),
                String::new(),
                String::new(),
                missing_directory,
                String::new(),
                "start me".to_owned(),
                0,
                super::SurfaceDelivery::default(),
                None,
            )
            .await;
            assert!(started.is_err());

            // As with Claude, the request fails rather than waiting in the
            // queue for the next start attempt.
            let (status, completed): (String, bool) = sqlx::query_as(
                "select status, completed_at is not null from agent_work_items where id = $1",
            )
            .bind(work_item_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!((status.as_str(), completed), ("failed", true));
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }
}
