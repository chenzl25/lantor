//! Google Antigravity's `agy` CLI as a warm runtime, through its Agent Client
//! Protocol (`agy acp --stdio`) JSON-RPC server.
//!
//! One warm `agy acp` process per agent initializes once, resumes or creates an
//! ACP session with Lantor's standing prompt injected via
//! `_meta.antigravity.systemPrompt.append`, applies model and thinking level
//! live via `session/set_config_option`, accepts mid-turn steering prompts on
//! the same surface, cancels cleanly via `session/cancel` without killing the
//! process, and reports exact per-turn usage plus 1M context window occupancy.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    env,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use serde_json::Value;
use sqlx::{Row, SqlitePool};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    process::{ChildStdout, Command},
    sync::{oneshot, Mutex as AsyncMutex},
    time::{sleep, timeout},
};
use uuid::Uuid;

use crate::agent_environment::apply_agent_environment_variables;
use crate::app::{to_string, CommandResult};
use crate::events::activity::{
    record_agent_activity, record_agent_activity_throttled, record_run_tool_call, RunToolCall,
};
use crate::freshness::advance_agent_target_watermark_for_work_item;
use crate::prompts::{
    antigravity_standing_prompt, build_antigravity_streaming_prompt, prepend_memory_context,
    remove_managed_antigravity_instructions,
};
use crate::provider_auth::record_provider_auth_failure;
use crate::run_log::append_run_log_buffered;
use crate::runtime::{
    lifecycle::{
        create_run_in_tx, fail_work_item_before_run, idle_agent_waiting_for_login,
        mark_agent_runtime_failed, mark_run_running_in_tx, NewRun, WarmStartFailure,
    },
    memory_context_update,
    process::{
        cleanup_failed_warm_start, configure_agent_context_tool_env, configure_agent_identity_env,
        terminate_process_group, truncate_activity_detail, upsert_runtime_thread_id,
    },
    session_context::{forget_session_context, load_injected_memory, SurfaceDelivery},
    streaming::{
        append_streaming_agent_message_batched, ensure_streaming_agent_message,
        reconcile_streaming_agent_message, start_streaming_agent_text_block,
    },
    warm::{
        recover_stalled_warm_process, stop_idle_process, wait_for_warm_process, warm_stderr_reader,
        WarmProvider, WarmRegistry, WarmRuntime, WarmState, WARM_TURN_STALL_TIMEOUT,
    },
};
use crate::subscription_status::refresh_antigravity_subscription_status_if_due;
use crate::ui_notifications::reconcile_work_item_change;
use crate::usage::{record_turn_usage, RunUsage};

mod attachments;
mod interrupt;
mod protocol;
mod steer;
mod turn;

pub(crate) use interrupt::interrupt_warm_antigravity_run;
pub(crate) use steer::steerable_antigravity_turn_surface;

use attachments::{build_acp_prompt_blocks, load_turn_trigger_context};
use protocol::{
    acp_available_commands, acp_config_option_state, acp_has_config_options,
    acp_initialize_request, acp_is_auth_error, acp_is_network_error, acp_message_text_delta,
    acp_prompt_request_blocks, acp_prompt_result, acp_response_error, acp_response_id,
    acp_session_id, acp_session_new_request, acp_session_resume_request,
    acp_set_config_option_request, acp_thought_delta, acp_tool_call_completed,
    acp_tool_call_failed, acp_tool_call_started, acp_tool_call_update_id,
    acp_unattended_server_request_response, acp_update_steps, acp_usage_update_context_tokens,
    agy_command_text, agy_model_and_effort, agy_stream_key, agy_surface_boundary_marker,
    agy_write_json, AcpToolCallMeta, AGY_ACP_ARGS,
};
use steer::{settle_antigravity_steer_request, steer_warm_antigravity_turn_if_same_surface};
use turn::{finish_warm_antigravity_turn, store_antigravity_context_tokens};

pub(crate) const ANTIGRAVITY_RUNTIME: &str = "antigravity";
const AGY_COMMAND: &str = "agy";
const ANTIGRAVITY_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const ANTIGRAVITY_IDLE_REAPER_INTERVAL: Duration = Duration::from_secs(30);
const ACP_BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(30);
const ACP_CONFIG_RPC_TIMEOUT: Duration = Duration::from_secs(15);

/// An `agy acp --stdio` warm process bound to its active ACP session id.
pub(crate) struct AntigravityCli {
    pub(super) session_id: String,
}

pub(crate) type WarmAntigravityRegistry = WarmRegistry<AntigravityCli>;
type WarmAntigravityRuntime = WarmRuntime<AntigravityCli>;

impl WarmProvider for AntigravityCli {
    type State = WarmAntigravityState;
    const RUNTIME: &'static str = ANTIGRAVITY_RUNTIME;
    const PROCESS_TITLE: &'static str = "Antigravity warm ACP";
    const PROCESS_NAME: &'static str = "agy acp";

    fn session_thread_id(&self) -> Option<&str> {
        Some(&self.session_id)
    }

    async fn finish_turn_after_exit(
        pool: &SqlitePool,
        agent_id: Uuid,
        runtime: &Arc<WarmAntigravityRuntime>,
        detail: String,
    ) {
        let _ = finish_warm_antigravity_turn(pool, agent_id, runtime, false, Some(detail)).await;
    }
}

type PendingRpcResult = Result<Value, (i64, String)>;

pub(crate) struct WarmAntigravityState {
    alive: bool,
    active: Option<AntigravityActiveTurn>,
    next_request_id: i64,
    pending_rpc: HashMap<i64, oneshot::Sender<PendingRpcResult>>,
    applied_model: String,
    applied_effort: String,
    applied_mode: String,
    supports_thought_level: bool,
    supports_mode: bool,
    last_surface: Option<AntigravitySurface>,
    injected_memory_context: Option<String>,
    context_tokens: i64,
    last_activity: Instant,
}

impl WarmState for WarmAntigravityState {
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

pub(super) struct AntigravitySteerRequest {
    pub(super) work_item_id: Uuid,
    pub(super) run_id: Uuid,
    pub(super) seen_seq: i64,
}

struct AntigravityActiveTurn {
    run_id: Uuid,
    started_at: Instant,
    // Bumped on every agy stdout line while this turn is active so the reaper
    // can recover a wedged process that never returns a prompt response.
    last_event_at: Instant,
    first_delta_at: Option<Instant>,
    work_item_id: Option<Uuid>,
    channel_id: Option<Uuid>,
    thread_root_id: Option<Uuid>,
    stream_key: String,
    pending_memory_context: Option<Option<String>>,
    /// Highest surface message seq this turn's prompt delivers. The session
    /// holds it once the turn succeeds.
    surface_delivered_seq: Option<i64>,
    /// In-flight `session/prompt` JSON-RPC request ids (primary prompt plus
    /// any mid-turn steers). The turn finishes when the last one responds.
    in_flight_prompts: VecDeque<i64>,
    steers: HashMap<i64, AntigravitySteerRequest>,
    seen_tool_call_ids: HashSet<String>,
    tool_calls_meta: HashMap<String, AcpToolCallMeta>,
    /// Everything streamed into the reply so far.
    streamed_text: String,
    /// Text emitted since the most recent tool call or steer boundary.
    step_text: String,
    /// Text was written before a tool call or steer boundary, so the final
    /// post-tool text block replaces interim progress notes in the reply.
    has_interim_text: bool,
    awaiting_new_text_block: bool,
    thought_logged_for_step: bool,
    interrupt_requested: bool,
    cancelled_by_provider: bool,
    auth_required: bool,
    network_failure: bool,
    last_error: Option<String>,
    usage: RunUsage,
    context_tokens: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct AntigravitySurface {
    channel_id: Option<Uuid>,
    thread_root_id: Option<Uuid>,
}

#[derive(Clone, Copy)]
struct AntigravityRuntimeConfig<'a> {
    handle: &'a str,
    model: &'a str,
    reasoning_effort: &'a str,
    execution_mode: &'a str,
    working_directory: &'a str,
    environment_variables: &'a str,
}

#[derive(Clone, Copy)]
struct DesiredAcpConfig<'a> {
    model: &'a str,
    effort: &'a str,
    mode: &'a str,
}

struct AppliedAcpConfig {
    model: String,
    effort: String,
    mode: String,
    supports_thought_level: bool,
    supports_mode: bool,
}

enum SpawnAntigravityError {
    AuthRequired(String),
    Other(String),
}

struct AcpBootstrapIo<'a> {
    reader: &'a mut BufReader<ChildStdout>,
    stdin: &'a mut tokio::process::ChildStdin,
    next_request_id: &'a mut i64,
    context_tokens: &'a mut i64,
    discovered_commands:
        &'a mut Option<Vec<crate::application::antigravity::AntigravitySlashCommand>>,
}

struct AcpHandshakeOutcome {
    session_id: String,
    resumed: bool,
    session_response: Value,
    discovered_commands: Option<Vec<crate::application::antigravity::AntigravitySlashCommand>>,
    applied: AppliedAcpConfig,
    lost_conversation: Option<String>,
}

fn effective_antigravity_cwd(working_directory: &str) -> CommandResult<String> {
    let trimmed = working_directory.trim();
    if trimmed.is_empty() {
        Ok(env::current_dir()
            .map_err(to_string)?
            .to_string_lossy()
            .into_owned())
    } else {
        Ok(trimmed.to_owned())
    }
}

/// Returns only prose lines from a text chunk, omitting standalone
/// `LANTOR_EVENT` control lines so control JSON is never echoed as a thinking
/// activity note.
fn non_control_prose(text: &str) -> String {
    text.lines()
        .filter(|line| !line.trim_start().starts_with("LANTOR_EVENT "))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The conversation an earlier process left, unless that process never got
/// past its `pid:` placeholder.
async fn stored_conversation(
    pool: &SqlitePool,
    agent_id: Uuid,
) -> CommandResult<Option<(String, i64)>> {
    let row = sqlx::query(
        "select provider_thread_id, context_tokens from runtime_sessions where agent_id = $1 and runtime = $2",
    )
    .bind(agent_id)
    .bind(ANTIGRAVITY_RUNTIME)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let stored = row.get::<String, _>("provider_thread_id").trim().to_owned();
    if Uuid::parse_str(&stored).is_err() {
        return Ok(None);
    }
    Ok(Some((stored, row.get::<i64, _>("context_tokens").max(0))))
}

/// The surface the agent's most recent finished run answered, so a resumed
/// conversation still gets a thread-boundary marker when the surface moves.
async fn last_antigravity_surface(
    pool: &SqlitePool,
    agent_id: Uuid,
) -> CommandResult<Option<AntigravitySurface>> {
    let row = sqlx::query(
        r#"
        select w.channel_id, w.thread_root_id
        from agent_runs r
        left join agent_work_items w on w.id = r.work_item_id
        where r.agent_id = $1 and r.stopped_at is not null
        order by r.stopped_at desc
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    Ok(row.map(|row| AntigravitySurface {
        channel_id: row.get("channel_id"),
        thread_root_id: row.get("thread_root_id"),
    }))
}

/// Reads stdout lines during bootstrap until the JSON-RPC response matching
/// `expected_id` arrives, collecting any `usage_update` or
/// `available_commands_update` notifications and answering unexpected server
/// requests so handshake never stalls.
async fn read_bootstrap_rpc_response(
    reader: &mut BufReader<ChildStdout>,
    stdin: &mut tokio::process::ChildStdin,
    expected_id: i64,
    context_tokens: &mut i64,
    discovered_commands: &mut Option<Vec<crate::application::antigravity::AntigravitySlashCommand>>,
) -> Result<Value, String> {
    let future = async {
        let mut line = String::new();
        loop {
            line.clear();
            let read = reader.read_line(&mut line).await.map_err(to_string)?;
            if read == 0 {
                return Err(format!(
                    "agy acp exited during handshake waiting for response id={expected_id}"
                ));
            }
            let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            if let Some(reply) = acp_unattended_server_request_response(&value) {
                let _ = agy_write_json(stdin, reply).await;
                continue;
            }
            if let Some(used) = acp_usage_update_context_tokens(&value) {
                *context_tokens = used;
            }
            if let Some(commands) = acp_available_commands(&value) {
                *discovered_commands = Some(commands);
            }
            if acp_response_id(&value) == Some(expected_id) {
                return Ok(value);
            }
        }
    };
    timeout(ACP_BOOTSTRAP_TIMEOUT, future)
        .await
        .map_err(|_| format!("agy acp timed out waiting for handshake response id={expected_id}"))?
}

async fn apply_bootstrap_config(
    io: &mut AcpBootstrapIo<'_>,
    session_id: &str,
    session_response: &Value,
    desired: DesiredAcpConfig<'_>,
) -> Result<AppliedAcpConfig, SpawnAntigravityError> {
    let mut latest = session_response.clone();
    let mut applied_model = acp_config_option_state(&latest, "model")
        .flatten()
        .unwrap_or_default()
        .to_owned();
    if !desired.model.is_empty() && desired.model != applied_model {
        let id = *io.next_request_id;
        *io.next_request_id += 1;
        agy_write_json(
            io.stdin,
            acp_set_config_option_request(id, session_id, "model", desired.model),
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        let resp = read_bootstrap_rpc_response(
            io.reader,
            io.stdin,
            id,
            io.context_tokens,
            io.discovered_commands,
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        if let Some((code, msg)) = acp_response_error(&resp) {
            if acp_is_auth_error(code, &msg) {
                return Err(SpawnAntigravityError::AuthRequired(msg));
            }
            return Err(SpawnAntigravityError::Other(format!(
                "agy acp rejected model {}: {msg}",
                desired.model
            )));
        }
        latest = resp;
        applied_model = desired.model.to_owned();
    }

    let has_config_options = acp_has_config_options(&latest);
    let thought_option = acp_config_option_state(&latest, "thought_level");
    let supports_thought_level = !has_config_options || thought_option.is_some();
    let mut applied_effort = thought_option.flatten().unwrap_or_default().to_owned();
    if !desired.effort.is_empty() && supports_thought_level && desired.effort != applied_effort {
        let id = *io.next_request_id;
        *io.next_request_id += 1;
        agy_write_json(
            io.stdin,
            acp_set_config_option_request(id, session_id, "thought_level", desired.effort),
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        let resp = read_bootstrap_rpc_response(
            io.reader,
            io.stdin,
            id,
            io.context_tokens,
            io.discovered_commands,
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        if let Some((code, msg)) = acp_response_error(&resp) {
            if acp_is_auth_error(code, &msg) {
                return Err(SpawnAntigravityError::AuthRequired(msg));
            }
            return Err(SpawnAntigravityError::Other(format!(
                "agy acp rejected thought_level {}: {msg}",
                desired.effort
            )));
        }
        latest = resp;
        applied_effort = desired.effort.to_owned();
    }

    let has_config_options = acp_has_config_options(&latest);
    let mode_option = acp_config_option_state(&latest, "mode");
    let supports_mode = !has_config_options || mode_option.is_some();
    let mut applied_mode = mode_option.flatten().unwrap_or_default().to_owned();
    if !desired.mode.is_empty() && supports_mode && desired.mode != applied_mode {
        let id = *io.next_request_id;
        *io.next_request_id += 1;
        agy_write_json(
            io.stdin,
            acp_set_config_option_request(id, session_id, "mode", desired.mode),
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        let resp = read_bootstrap_rpc_response(
            io.reader,
            io.stdin,
            id,
            io.context_tokens,
            io.discovered_commands,
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        if let Some((code, msg)) = acp_response_error(&resp) {
            if acp_is_auth_error(code, &msg) {
                return Err(SpawnAntigravityError::AuthRequired(msg));
            }
            return Err(SpawnAntigravityError::Other(format!(
                "agy acp rejected mode {}: {msg}",
                desired.mode
            )));
        }
        applied_mode = desired.mode.to_owned();
    }

    Ok(AppliedAcpConfig {
        model: applied_model,
        effort: applied_effort,
        mode: applied_mode,
        supports_thought_level,
        supports_mode,
    })
}

async fn get_or_spawn_warm_antigravity_runtime(
    pool: &SqlitePool,
    registry: &WarmAntigravityRegistry,
    agent_id: Uuid,
    config: AntigravityRuntimeConfig<'_>,
) -> Result<Arc<WarmAntigravityRuntime>, SpawnAntigravityError> {
    let auth_error: Arc<AsyncMutex<Option<String>>> = Arc::new(AsyncMutex::new(None));
    let auth_error_slot = auth_error.clone();
    let result = registry
        .get_or_spawn(
            pool,
            agent_id,
            config.environment_variables,
            || async move {
                match spawn_warm_antigravity_runtime(pool, registry.clone(), agent_id, config).await
                {
                    Ok(runtime) => Ok(runtime),
                    Err(SpawnAntigravityError::AuthRequired(detail)) => {
                        *auth_error_slot.lock().await = Some(detail.clone());
                        Err(detail)
                    }
                    Err(SpawnAntigravityError::Other(err)) => Err(err),
                }
            },
        )
        .await;
    match result {
        Ok(runtime) => Ok(runtime),
        Err(err) => {
            if let Some(auth_detail) = auth_error.lock().await.take() {
                Err(SpawnAntigravityError::AuthRequired(auth_detail))
            } else {
                Err(SpawnAntigravityError::Other(err))
            }
        }
    }
}

async fn spawn_warm_antigravity_runtime(
    pool: &SqlitePool,
    registry: WarmAntigravityRegistry,
    agent_id: Uuid,
    config: AntigravityRuntimeConfig<'_>,
) -> Result<Arc<WarmAntigravityRuntime>, SpawnAntigravityError> {
    // Clean up any legacy Lantor-generated GEMINI.md now that ACP injects the
    // standing prompt via `_meta.antigravity.systemPrompt.append`.
    let _ = remove_managed_antigravity_instructions(config.working_directory);

    let cwd = effective_antigravity_cwd(config.working_directory)
        .map_err(SpawnAntigravityError::Other)?;
    let stored = stored_conversation(pool, agent_id)
        .await
        .map_err(SpawnAntigravityError::Other)?;
    let standing_prompt = antigravity_standing_prompt(config.handle);
    let (desired_model, desired_effort) =
        agy_model_and_effort(config.model, config.reasoning_effort);
    let desired_mode = config.execution_mode.trim().to_owned();

    let mut command = Command::new(AGY_COMMAND);
    command.args(AGY_ACP_ARGS);
    apply_agent_environment_variables(&mut command, config.environment_variables)
        .map_err(SpawnAntigravityError::Other)?;
    configure_agent_identity_env(&mut command, agent_id, config.handle);
    configure_agent_context_tool_env(&mut command);
    #[cfg(unix)]
    command.process_group(0);
    command.current_dir(&cwd);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            let _ = mark_agent_runtime_failed(pool, agent_id).await;
            let _ = record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "run_error",
                "Antigravity warm ACP failed to start",
                err.to_string(),
            )
            .await;
            return Err(SpawnAntigravityError::Other(err.to_string()));
        }
    };
    let pid = child.id().map(|id| id as i32);
    let Some(mut stdin) = child.stdin.take() else {
        if let Some(pid) = pid {
            let _ = terminate_process_group(pid).await;
        }
        return Err(SpawnAntigravityError::Other(
            "agy acp stdin unavailable".to_owned(),
        ));
    };
    let Some(stdout) = child.stdout.take() else {
        if let Some(pid) = pid {
            let _ = terminate_process_group(pid).await;
        }
        return Err(SpawnAntigravityError::Other(
            "agy acp stdout unavailable".to_owned(),
        ));
    };
    let stderr = child.stderr.take();
    let mut reader = BufReader::new(stdout);
    let mut next_request_id = 1_i64;
    let mut context_tokens = stored.as_ref().map_or(0, |(_, tokens)| *tokens);
    let mut discovered_commands = None;

    let handshake_result: Result<AcpHandshakeOutcome, SpawnAntigravityError> = async {
        // 1. initialize
        let init_id = next_request_id;
        next_request_id += 1;
        agy_write_json(&mut stdin, acp_initialize_request(init_id))
            .await
            .map_err(SpawnAntigravityError::Other)?;
        let init_resp = read_bootstrap_rpc_response(
            &mut reader,
            &mut stdin,
            init_id,
            &mut context_tokens,
            &mut discovered_commands,
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
        if let Some((code, msg)) = acp_response_error(&init_resp) {
            if acp_is_auth_error(code, &msg) {
                return Err(SpawnAntigravityError::AuthRequired(msg));
            }
            return Err(SpawnAntigravityError::Other(format!(
                "agy acp initialize failed: {msg}"
            )));
        }

        // 2. session/resume (when we have a stored conversation) or session/new
        let mut resumed = false;
        let mut lost_conversation: Option<String> = None;
        let mut session_response: Option<Value> = None;
        let mut session_id: Option<String> = None;

        if let Some((stored_id, _)) = &stored {
            let resume_id = next_request_id;
            next_request_id += 1;
            agy_write_json(
                &mut stdin,
                acp_session_resume_request(resume_id, stored_id, &cwd, &standing_prompt),
            )
            .await
            .map_err(SpawnAntigravityError::Other)?;
            let resp = read_bootstrap_rpc_response(
                &mut reader,
                &mut stdin,
                resume_id,
                &mut context_tokens,
                &mut discovered_commands,
            )
            .await
            .map_err(SpawnAntigravityError::Other)?;
            if let Some((code, msg)) = acp_response_error(&resp) {
                if acp_is_auth_error(code, &msg) {
                    return Err(SpawnAntigravityError::AuthRequired(msg));
                }
                lost_conversation = Some(stored_id.clone());
                context_tokens = 0;
            } else {
                let confirmed = acp_session_id(&resp).unwrap_or(stored_id).to_owned();
                if confirmed == *stored_id {
                    resumed = true;
                } else {
                    lost_conversation = Some(stored_id.clone());
                    context_tokens = 0;
                }
                session_id = Some(confirmed);
                session_response = Some(resp);
            }
        }

        if session_id.is_none() {
            let new_id = next_request_id;
            next_request_id += 1;
            agy_write_json(
                &mut stdin,
                acp_session_new_request(new_id, &cwd, &standing_prompt),
            )
            .await
            .map_err(SpawnAntigravityError::Other)?;
            let resp = read_bootstrap_rpc_response(
                &mut reader,
                &mut stdin,
                new_id,
                &mut context_tokens,
                &mut discovered_commands,
            )
            .await
            .map_err(SpawnAntigravityError::Other)?;
            if let Some((code, msg)) = acp_response_error(&resp) {
                if acp_is_auth_error(code, &msg) {
                    return Err(SpawnAntigravityError::AuthRequired(msg));
                }
                return Err(SpawnAntigravityError::Other(format!(
                    "agy acp session/new failed: {msg}"
                )));
            }
            let created_id = acp_session_id(&resp)
                .ok_or_else(|| {
                    SpawnAntigravityError::Other(
                        "agy acp session/new response missing sessionId".to_owned(),
                    )
                })?
                .to_owned();
            session_id = Some(created_id);
            session_response = Some(resp);
        }

        let session_id = session_id.expect("session_id resolved");
        let session_response = session_response.expect("session_response resolved");

        // 3. Apply model, thinking level, and execution mode before the first turn.
        let mut bootstrap_io = AcpBootstrapIo {
            reader: &mut reader,
            stdin: &mut stdin,
            next_request_id: &mut next_request_id,
            context_tokens: &mut context_tokens,
            discovered_commands: &mut discovered_commands,
        };
        let applied = apply_bootstrap_config(
            &mut bootstrap_io,
            &session_id,
            &session_response,
            DesiredAcpConfig {
                model: &desired_model,
                effort: &desired_effort,
                mode: &desired_mode,
            },
        )
        .await?;

        Ok(AcpHandshakeOutcome {
            session_id,
            resumed,
            session_response,
            discovered_commands,
            applied,
            lost_conversation,
        })
    }
    .await;

    let AcpHandshakeOutcome {
        session_id,
        resumed,
        session_response,
        discovered_commands,
        applied,
        lost_conversation,
    } = match handshake_result {
        Ok(result) => result,
        Err(err) => {
            if let Some(pid) = pid {
                let _ = terminate_process_group(pid).await;
            }
            if let SpawnAntigravityError::Other(ref detail) = err {
                let _ = mark_agent_runtime_failed(pool, agent_id).await;
                let _ = record_agent_activity(
                    pool,
                    Some(agent_id),
                    None,
                    "run_error",
                    "Antigravity warm ACP failed to start",
                    detail.clone(),
                )
                .await;
            }
            return Err(err);
        }
    };

    crate::application::antigravity::record_live_session_capabilities(pool, &session_response)
        .await;
    if let Some(commands) = discovered_commands {
        crate::application::antigravity::record_live_slash_commands(pool, commands).await;
    }

    if let Some(lost) = lost_conversation {
        forget_session_context(pool, agent_id, ANTIGRAVITY_RUNTIME)
            .await
            .map_err(SpawnAntigravityError::Other)?;
        record_agent_activity(
            pool,
            Some(agent_id),
            None,
            "warning",
            "Started a new Antigravity conversation",
            format!("agy no longer has conversation {lost}; now {session_id}"),
        )
        .await
        .map_err(SpawnAntigravityError::Other)?;
    }

    let injected_memory_context = if resumed {
        load_injected_memory(pool, agent_id, ANTIGRAVITY_RUNTIME, &session_id)
            .await
            .map_err(SpawnAntigravityError::Other)?
    } else {
        None
    };
    let last_surface = if resumed {
        last_antigravity_surface(pool, agent_id)
            .await
            .map_err(SpawnAntigravityError::Other)?
    } else {
        None
    };

    let runtime = Arc::new(WarmAntigravityRuntime {
        stdin: AsyncMutex::new(stdin),
        state: AsyncMutex::new(WarmAntigravityState {
            alive: true,
            active: None,
            next_request_id,
            pending_rpc: HashMap::new(),
            applied_model: applied.model,
            applied_effort: applied.effort,
            applied_mode: applied.mode,
            supports_thought_level: applied.supports_thought_level,
            supports_mode: applied.supports_mode,
            last_surface,
            injected_memory_context,
            context_tokens,
            last_activity: Instant::now(),
        }),
        pid,
        environment_variables: config.environment_variables.to_owned(),
        provider: AntigravityCli {
            session_id: session_id.clone(),
        },
    });

    upsert_runtime_thread_id(pool, agent_id, ANTIGRAVITY_RUNTIME, &session_id, "idle")
        .await
        .map_err(SpawnAntigravityError::Other)?;
    store_antigravity_context_tokens(pool, agent_id, context_tokens)
        .await
        .map_err(SpawnAntigravityError::Other)?;
    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "run",
        "Antigravity warm ACP ready",
        format!(
            "{}, {}",
            pid.map(|pid| format!("pid={pid}"))
                .unwrap_or_else(|| "pid unavailable".to_owned()),
            if resumed {
                format!("resumed conversation {session_id}")
            } else {
                format!("new conversation {session_id}")
            }
        ),
    )
    .await
    .map_err(SpawnAntigravityError::Other)?;

    tokio::spawn(antigravity_stdout_reader(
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
    tokio::spawn(antigravity_idle_reaper(
        pool.clone(),
        registry,
        agent_id,
        runtime.clone(),
    ));
    tokio::spawn(refresh_antigravity_subscription_status_if_due(
        pool.clone(),
        agent_id,
        config.environment_variables.to_owned(),
    ));
    Ok(runtime)
}

async fn send_live_acp_rpc(
    runtime: &Arc<WarmAntigravityRuntime>,
    build_request: impl FnOnce(i64) -> Value,
) -> Result<Value, String> {
    let (request_id, rx) = {
        let mut state = runtime.state.lock().await;
        if !state.alive {
            return Err("Antigravity warm ACP runtime is not alive".to_owned());
        }
        let id = state.next_request_id;
        state.next_request_id += 1;
        let (tx, rx) = oneshot::channel();
        state.pending_rpc.insert(id, tx);
        state.last_activity = Instant::now();
        (id, rx)
    };
    let request = build_request(request_id);
    let write_res = {
        let mut stdin = runtime.stdin.lock().await;
        agy_write_json(&mut stdin, request).await
    };
    if let Err(err) = write_res {
        runtime.state.lock().await.pending_rpc.remove(&request_id);
        return Err(err);
    }
    match timeout(ACP_CONFIG_RPC_TIMEOUT, rx).await {
        Ok(Ok(Ok(value))) => Ok(value),
        Ok(Ok(Err((_, msg)))) => Err(msg),
        Ok(Err(_)) => Err("agy acp exited before answering config update".to_owned()),
        Err(_) => {
            runtime.state.lock().await.pending_rpc.remove(&request_id);
            Err(format!(
                "agy acp timed out waiting for config response id={request_id}"
            ))
        }
    }
}

/// Applies model, thinking level, and execution mode changes live on an idle
/// warm ACP session without restarting the process.
async fn apply_live_config_if_changed(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    desired: DesiredAcpConfig<'_>,
) -> CommandResult<()> {
    let (
        need_model,
        mut supports_thought_level,
        mut applied_effort,
        mut supports_mode,
        mut applied_mode,
    ) = {
        let state = runtime.state.lock().await;
        if state.active.is_some() {
            return Ok(());
        }
        (
            !desired.model.is_empty() && desired.model != state.applied_model,
            state.supports_thought_level,
            state.applied_effort.clone(),
            state.supports_mode,
            state.applied_mode.clone(),
        )
    };
    let session_id = runtime.provider.session_id.clone();
    if need_model {
        match send_live_acp_rpc(runtime, |id| {
            acp_set_config_option_request(id, &session_id, "model", desired.model)
        })
        .await
        {
            Ok(resp) => {
                let has_options = acp_has_config_options(&resp);
                let thought_option = acp_config_option_state(&resp, "thought_level");
                supports_thought_level = !has_options || thought_option.is_some();
                applied_effort = thought_option.flatten().unwrap_or_default().to_owned();
                let mode_option = acp_config_option_state(&resp, "mode");
                if has_options {
                    supports_mode = mode_option.is_some();
                    if let Some(current_mode) = mode_option.flatten() {
                        applied_mode = current_mode.to_owned();
                    }
                }
                let mut state = runtime.state.lock().await;
                state.applied_model = desired.model.to_owned();
                state.supports_thought_level = supports_thought_level;
                state.applied_effort = applied_effort.clone();
                state.supports_mode = supports_mode;
                state.applied_mode = applied_mode.clone();
            }
            Err(err) => {
                record_agent_activity(
                    pool,
                    Some(agent_id),
                    None,
                    "warning",
                    "Could not switch Antigravity model live",
                    err,
                )
                .await?;
                return Ok(());
            }
        }
    }
    let need_effort =
        !desired.effort.is_empty() && supports_thought_level && desired.effort != applied_effort;
    if need_effort {
        match send_live_acp_rpc(runtime, |id| {
            acp_set_config_option_request(id, &session_id, "thought_level", desired.effort)
        })
        .await
        {
            Ok(_) => {
                let mut state = runtime.state.lock().await;
                state.applied_effort = desired.effort.to_owned();
            }
            Err(err) => {
                record_agent_activity(
                    pool,
                    Some(agent_id),
                    None,
                    "warning",
                    "Could not switch Antigravity thinking level live",
                    err,
                )
                .await?;
            }
        }
    }
    let need_mode = !desired.mode.is_empty() && supports_mode && desired.mode != applied_mode;
    if need_mode {
        match send_live_acp_rpc(runtime, |id| {
            acp_set_config_option_request(id, &session_id, "mode", desired.mode)
        })
        .await
        {
            Ok(_) => {
                let mut state = runtime.state.lock().await;
                state.applied_mode = desired.mode.to_owned();
            }
            Err(err) => {
                record_agent_activity(
                    pool,
                    Some(agent_id),
                    None,
                    "warning",
                    "Could not switch Antigravity execution mode live",
                    err,
                )
                .await?;
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn supervisor_start_antigravity_streaming_agent(
    pool: &SqlitePool,
    registry: &WarmAntigravityRegistry,
    agent_id: Uuid,
    work_item_id: Option<Uuid>,
    handle: String,
    model: String,
    reasoning_effort: String,
    execution_mode: String,
    working_directory: String,
    environment_variables: String,
    work_item_prompt: String,
    rendered_context_max_seq: i64,
    surface_delivery: SurfaceDelivery,
    memory_context: Option<String>,
) -> CommandResult<()> {
    let prompt = build_antigravity_streaming_prompt(&work_item_prompt);
    let model = model.trim().to_owned();
    let reasoning_effort = reasoning_effort.trim().to_owned();
    let execution_mode = execution_mode.trim().to_owned();
    let (desired_model, desired_effort) = agy_model_and_effort(&model, &reasoning_effort);
    let command_text = agy_command_text(&model, &reasoning_effort, &execution_mode);

    let (channel_id, thread_root_id) = match work_item_id {
        Some(work_item_id) => {
            let row = sqlx::query(
                "select channel_id, thread_root_id from agent_work_items where id = $1 and agent_id = $2",
            )
            .bind(work_item_id)
            .bind(agent_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
            match row {
                Some(row) => (
                    row.get::<Option<Uuid>, _>("channel_id"),
                    row.get::<Option<Uuid>, _>("thread_root_id"),
                ),
                None => (None, None),
            }
        }
        None => (None, None),
    };

    let runtime = match get_or_spawn_warm_antigravity_runtime(
        pool,
        registry,
        agent_id,
        AntigravityRuntimeConfig {
            handle: &handle,
            model: &model,
            reasoning_effort: &reasoning_effort,
            execution_mode: &execution_mode,
            working_directory: &working_directory,
            environment_variables: &environment_variables,
        },
    )
    .await
    {
        Ok(runtime) => {
            tokio::spawn(refresh_antigravity_subscription_status_if_due(
                pool.clone(),
                agent_id,
                environment_variables.clone(),
            ));
            runtime
        }
        Err(SpawnAntigravityError::AuthRequired(detail)) => {
            // Keep the work item queued, pause Antigravity dispatch, and raise
            // a single system login card.
            idle_agent_waiting_for_login(pool, agent_id).await?;
            record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "run_error",
                "Login required",
                detail.clone(),
            )
            .await?;
            record_provider_auth_failure(pool, ANTIGRAVITY_RUNTIME, channel_id, &detail).await?;
            return Ok(());
        }
        Err(SpawnAntigravityError::Other(err)) => {
            if let Some(work_item_id) = work_item_id {
                fail_work_item_before_run(pool, work_item_id, "work_item_failed").await?;
                reconcile_work_item_change(pool, work_item_id, "work_item_failed").await?;
            }
            return Err(err);
        }
    };

    {
        let state = runtime.state.lock().await;
        if !state.alive {
            return Err("Antigravity warm ACP runtime is not alive".to_owned());
        }
        if state.active.is_some() {
            drop(state);
            if let Some(work_item_id) = work_item_id {
                if steer_warm_antigravity_turn_if_same_surface(
                    pool,
                    agent_id,
                    &runtime,
                    work_item_id,
                    &prompt,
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

    // Apply model / thinking level / execution mode changes live before starting the turn.
    apply_live_config_if_changed(
        pool,
        agent_id,
        &runtime,
        DesiredAcpConfig {
            model: &desired_model,
            effort: &desired_effort,
            mode: &execution_mode,
        },
    )
    .await?;

    let current_surface = AntigravitySurface {
        channel_id,
        thread_root_id,
    };
    let (surface_boundary, memory_update) = {
        let state = runtime.state.lock().await;
        (
            agy_surface_boundary_marker(state.last_surface, current_surface).unwrap_or_default(),
            memory_context_update(
                state.injected_memory_context.as_deref(),
                memory_context.as_deref(),
            ),
        )
    };
    let session_id = runtime.provider.session_id.as_str();
    let prompt = match surface_delivery.delta_prompt_for(Some(session_id)) {
        Some(delta_prompt) => build_antigravity_streaming_prompt(delta_prompt),
        None => prompt,
    };
    let surface_delivered_seq =
        (surface_delivery.delivered_seq > 0).then_some(surface_delivery.delivered_seq);
    let prompt = format!("{surface_boundary}{prompt}");
    let (turn_prompt, next_injected_memory_context) = match memory_update {
        Some((memory_prompt, next_memory_context)) => (
            prepend_memory_context(prompt.clone(), Some(&memory_prompt)),
            Some(next_memory_context),
        ),
        None => (prompt.clone(), None),
    };
    let known_commands = crate::application::antigravity::known_slash_command_names(pool).await;
    let trigger = load_turn_trigger_context(pool, work_item_id, &known_commands).await?;
    let prompt_blocks = build_acp_prompt_blocks(&trigger, &turn_prompt);
    let mut extra_log = String::new();
    if let Some(ref slash_command) = trigger.slash_command {
        extra_log.push_str(&format!(
            "[agy] native slash command block: {slash_command}\n"
        ));
    }
    if !trigger.attached_names.is_empty() {
        extra_log.push_str(&format!(
            "[agy] attached {} native multimodal block(s): {}\n",
            trigger.attached_names.len(),
            trigger.attached_names.join(", ")
        ));
    }

    let initial_log = format!(
        "$ {command_text}\n[warm process reused]\n{extra_log}\n[streaming agent request]\n{prompt}\n"
    );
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
            .map(|pid| format!("pid={pid}, session_id={session_id}"))
            .unwrap_or_else(|| format!("session_id={session_id}")),
    )
    .await?;

    let stream_key = agy_stream_key(run_id);
    if let Some(channel_id) = channel_id {
        if let Err(err) =
            ensure_streaming_agent_message(pool, agent_id, channel_id, thread_root_id, &stream_key)
                .await
        {
            cleanup_failed_warm_start(
                pool,
                ANTIGRAVITY_RUNTIME,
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

    const BUSY_BEFORE_TURN_START: &str = "Antigravity warm runtime became busy before turn start";
    let request_id_result = {
        let mut state = runtime.state.lock().await;
        if !state.alive {
            Err("Antigravity warm runtime exited before turn start".to_owned())
        } else if state.active.is_some() {
            Err(BUSY_BEFORE_TURN_START.to_owned())
        } else {
            let request_id = state.next_request_id;
            state.next_request_id += 1;
            let now = Instant::now();
            state.last_activity = now;
            let initial_context_tokens = state.context_tokens;
            let mut in_flight_prompts = VecDeque::new();
            in_flight_prompts.push_back(request_id);
            state.active = Some(AntigravityActiveTurn {
                run_id,
                started_at: now,
                last_event_at: now,
                first_delta_at: None,
                work_item_id,
                channel_id,
                thread_root_id,
                stream_key,
                pending_memory_context: next_injected_memory_context,
                surface_delivered_seq,
                in_flight_prompts,
                steers: HashMap::new(),
                seen_tool_call_ids: HashSet::new(),
                tool_calls_meta: HashMap::new(),
                streamed_text: String::new(),
                step_text: String::new(),
                has_interim_text: false,
                awaiting_new_text_block: false,
                thought_logged_for_step: false,
                interrupt_requested: false,
                cancelled_by_provider: false,
                auth_required: false,
                network_failure: false,
                last_error: None,
                usage: RunUsage::default(),
                context_tokens: initial_context_tokens,
            });
            Ok(request_id)
        }
    };
    let request_id = match request_id_result {
        Ok(id) => id,
        Err(err) => {
            cleanup_failed_warm_start(
                pool,
                ANTIGRAVITY_RUNTIME,
                agent_id,
                run_id,
                work_item_id,
                &err,
                if err == BUSY_BEFORE_TURN_START {
                    WarmStartFailure::RuntimeBusy
                } else {
                    WarmStartFailure::Transient
                },
            )
            .await?;
            return Err(err);
        }
    };

    let written = {
        let mut stdin = runtime.stdin.lock().await;
        agy_write_json(
            &mut stdin,
            acp_prompt_request_blocks(request_id, session_id, prompt_blocks),
        )
        .await
    };
    if let Err(err) = written {
        finish_warm_antigravity_turn(pool, agent_id, &runtime, false, Some(err.clone())).await?;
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

async fn antigravity_stdout_reader<R>(
    pool: SqlitePool,
    registry: WarmAntigravityRegistry,
    agent_id: Uuid,
    runtime: Arc<WarmAntigravityRuntime>,
    reader: BufReader<R>,
) where
    R: AsyncRead + Unpin,
{
    let mut lines = reader.lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => {
                if let Err(err) =
                    handle_antigravity_stdout_line(&pool, agent_id, &runtime, &line).await
                {
                    let _ = record_agent_activity(
                        &pool,
                        Some(agent_id),
                        None,
                        "run_error",
                        "Antigravity ACP event failed",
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
                    "agy stdout read failed",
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
        state.pending_rpc.clear();
    }
    let _ = finish_warm_antigravity_turn(
        &pool,
        agent_id,
        &runtime,
        false,
        Some("stdout closed".to_owned()),
    )
    .await;
    registry.remove_if_same(agent_id, &runtime).await;
}

async fn handle_antigravity_stdout_line(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    line: &str,
) -> CommandResult<()> {
    let active_run_id = {
        let mut state = runtime.state.lock().await;
        let now = Instant::now();
        state.last_activity = now;
        if let Some(active) = state.active.as_mut() {
            active.last_event_at = now;
            Some(active.run_id)
        } else {
            None
        }
    };
    if let Some(run_id) = active_run_id {
        append_run_log_buffered(pool, run_id, format!("[agy] {line}\n")).await?;
    }
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return Ok(());
    };

    // Answer any unexpected ACP server-to-client request so the turn cannot
    // deadlock waiting for interactive client approval.
    if let Some(reply) = acp_unattended_server_request_response(&value) {
        let mut stdin = runtime.stdin.lock().await;
        let _ = agy_write_json(&mut stdin, reply).await;
        return Ok(());
    }

    // Complete pending control RPCs (such as live `session/set_config_option`).
    if let Some(response_id) = acp_response_id(&value) {
        let pending = runtime.state.lock().await.pending_rpc.remove(&response_id);
        if let Some(tx) = pending {
            let payload = match acp_response_error(&value) {
                Some(err) => Err(err),
                None => Ok(value),
            };
            let _ = tx.send(payload);
            return Ok(());
        }
    }

    if let Some(commands) = acp_available_commands(&value) {
        crate::application::antigravity::record_live_slash_commands(pool, commands).await;
        return Ok(());
    }

    let Some(run_id) = active_run_id else {
        // Still keep context_tokens fresh if a usage_update arrives between turns.
        if let Some(used) = acp_usage_update_context_tokens(&value) {
            runtime.state.lock().await.context_tokens = used;
        }
        return Ok(());
    };

    // Prompt response (primary or mid-turn steer).
    if let (Some(response_id), Some(prompt_result)) =
        (acp_response_id(&value), acp_prompt_result(&value))
    {
        return handle_prompt_response(pool, agent_id, runtime, run_id, response_id, prompt_result)
            .await;
    }

    apply_antigravity_update(pool, agent_id, runtime, run_id, &value).await
}

async fn handle_prompt_response(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    run_id: Uuid,
    response_id: i64,
    prompt_result: protocol::AcpPromptResult,
) -> CommandResult<()> {
    let (matched, settled_steer, usage_snapshot, remaining_in_flight, final_outcome) = {
        let mut state = runtime.state.lock().await;
        let Some(active) = state
            .active
            .as_mut()
            .filter(|active| active.run_id == run_id)
        else {
            return Ok(());
        };
        let Some(position) = active
            .in_flight_prompts
            .iter()
            .position(|id| *id == response_id)
        else {
            return Ok(());
        };
        active.in_flight_prompts.remove(position);

        if let Some(turn_usage) = prompt_result.usage {
            active.usage.add(&turn_usage);
        }
        if prompt_result.cancelled {
            active.cancelled_by_provider = true;
        }
        let prompt_err = prompt_result.error.map(|(code, msg)| {
            if acp_is_auth_error(code, &msg) {
                active.auth_required = true;
            } else if acp_is_network_error(&msg) {
                active.network_failure = true;
            }
            active.last_error = Some(msg.clone());
            msg
        });

        let settled_steer = active.steers.remove(&response_id).map(|steer| {
            let steer_cancelled = prompt_result.cancelled || active.interrupt_requested;
            let steer_ok = !steer_cancelled && prompt_err.is_none();
            (steer, steer_ok, steer_cancelled, prompt_err)
        });
        let remaining = active.in_flight_prompts.len();
        if remaining > 0 {
            // An earlier prompt finished while a steered follow-up is still in
            // flight: mark any pre-steer prose as interim so the final steered
            // response stands cleanly in the reply.
            if !non_control_prose(&active.step_text).trim().is_empty() {
                active.has_interim_text = true;
                active.step_text.clear();
                active.awaiting_new_text_block = true;
            }
            active.thought_logged_for_step = false;
        }
        let usage_snapshot = (active.usage, active.context_tokens);
        let final_outcome = if remaining == 0 {
            let cancelled = active.interrupt_requested || active.cancelled_by_provider;
            let error = active.last_error.clone();
            let success = !cancelled && error.is_none();
            Some((success, error))
        } else {
            None
        };
        (
            true,
            settled_steer,
            usage_snapshot,
            remaining,
            final_outcome,
        )
    };

    if !matched {
        return Ok(());
    }

    let (usage, context_tokens) = usage_snapshot;
    let _ = record_turn_usage(pool, agent_id, run_id, &usage, context_tokens, Some(0)).await;

    if let Some((steer, steer_ok, steer_cancelled, steer_err)) = settled_steer {
        settle_antigravity_steer_request(
            pool,
            agent_id,
            steer,
            steer_ok,
            steer_cancelled,
            steer_err,
        )
        .await?;
    }

    if remaining_in_flight > 0 {
        return Ok(());
    }

    let Some((success, error)) = final_outcome else {
        return Ok(());
    };
    if success {
        let reconciled = settle_final_reply(pool, agent_id, runtime).await;
        return reconciled
            .and(finish_warm_antigravity_turn(pool, agent_id, runtime, true, None).await);
    }
    finish_warm_antigravity_turn(pool, agent_id, runtime, false, error).await
}

async fn apply_antigravity_update(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    run_id: Uuid,
    value: &Value,
) -> CommandResult<()> {
    if let Some(used) = acp_usage_update_context_tokens(value) {
        let usage = {
            let mut state = runtime.state.lock().await;
            state.context_tokens = used;
            if let Some(active) = state
                .active
                .as_mut()
                .filter(|active| active.run_id == run_id)
            {
                active.context_tokens = used;
                Some(active.usage)
            } else {
                None
            }
        };
        if let Some(usage) = usage {
            let _ = record_turn_usage(pool, agent_id, run_id, &usage, used, Some(0)).await;
        }
        return Ok(());
    }

    if let Some(plan) = acp_update_steps(value) {
        let is_duplicate = {
            let mut state = runtime.state.lock().await;
            let Some(active) = state
                .active
                .as_mut()
                .filter(|active| active.run_id == run_id)
            else {
                return Ok(());
            };
            plan.tool_call_id
                .as_ref()
                .is_some_and(|id| !active.seen_tool_call_ids.insert(id.clone()))
        };
        if !is_duplicate {
            record_agent_activity(
                pool,
                Some(agent_id),
                Some(run_id),
                "thinking",
                plan.title,
                plan.detail,
            )
            .await?;
        }
        return Ok(());
    }

    if let Some(tool) = acp_tool_call_started(value) {
        let (is_duplicate, interim_note) = {
            let mut state = runtime.state.lock().await;
            let Some(active) = state
                .active
                .as_mut()
                .filter(|active| active.run_id == run_id)
            else {
                return Ok(());
            };
            let duplicate = tool
                .tool_call_id
                .as_ref()
                .is_some_and(|id| !active.seen_tool_call_ids.insert(id.clone()));
            if duplicate {
                (true, None)
            } else {
                if let Some(ref tool_call_id) = tool.tool_call_id {
                    active.tool_calls_meta.insert(
                        tool_call_id.clone(),
                        AcpToolCallMeta {
                            name: tool.name.clone(),
                            kind: tool.kind,
                            target: tool.detail.clone(),
                        },
                    );
                }
                active.thought_logged_for_step = false;
                let taken = std::mem::take(&mut active.step_text);
                let prose = non_control_prose(&taken);
                let note = (!prose.trim().is_empty()).then(|| {
                    active.has_interim_text = true;
                    prose
                });
                if !taken.trim().is_empty() {
                    active.awaiting_new_text_block = true;
                }
                (false, note)
            }
        };
        if is_duplicate {
            return Ok(());
        }
        if let Some(note) = interim_note {
            let title: String = note
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .chars()
                .take(120)
                .collect();
            record_agent_activity(
                pool,
                Some(agent_id),
                Some(run_id),
                "thinking",
                title,
                truncate_activity_detail(&note),
            )
            .await?;
        }
        let detail = truncate_activity_detail(&tool.detail);
        match RunToolCall::from_activity_kind(tool.kind) {
            Some(call) => {
                record_run_tool_call(pool, agent_id, run_id, call, tool.title, detail).await?
            }
            None => {
                record_agent_activity_throttled(
                    pool,
                    Some(agent_id),
                    Some(run_id),
                    tool.kind,
                    tool.title,
                    detail,
                )
                .await?
            }
        }
        return Ok(());
    }

    if let Some(tool_call_id) = acp_tool_call_update_id(value) {
        let meta = {
            let state = runtime.state.lock().await;
            state
                .active
                .as_ref()
                .filter(|active| active.run_id == run_id)
                .and_then(|active| active.tool_calls_meta.get(tool_call_id))
                .cloned()
        };
        if let Some(completion) = acp_tool_call_completed(value, meta.as_ref()) {
            record_agent_activity(
                pool,
                Some(agent_id),
                Some(run_id),
                completion.kind,
                completion.title,
                completion.detail,
            )
            .await?;
            return Ok(());
        }
    } else if let Some(completion) = acp_tool_call_completed(value, None) {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            completion.kind,
            completion.title,
            completion.detail,
        )
        .await?;
        return Ok(());
    }

    if let Some((title, detail)) = acp_tool_call_failed(value) {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "warning",
            title,
            truncate_activity_detail(&detail),
        )
        .await?;
        return Ok(());
    }

    if let Some(thought) = acp_thought_delta(value) {
        let should_record = {
            let mut state = runtime.state.lock().await;
            state
                .active
                .as_mut()
                .filter(|active| active.run_id == run_id)
                .is_some_and(|active| {
                    if active.thought_logged_for_step {
                        false
                    } else {
                        active.thought_logged_for_step = true;
                        true
                    }
                })
        };
        if should_record {
            record_agent_activity_throttled(
                pool,
                Some(agent_id),
                Some(run_id),
                "thinking",
                "Thinking",
                truncate_activity_detail(thought),
            )
            .await?;
        }
        return Ok(());
    }

    if let Some(delta) = acp_message_text_delta(value) {
        append_reply_text(pool, agent_id, runtime, delta).await?;
    }
    Ok(())
}

async fn append_reply_text(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    delta: &str,
) -> CommandResult<()> {
    let (run_id, channel_id, thread_root_id, stream_key, new_block, first_delta_ms) = {
        let mut state = runtime.state.lock().await;
        state.last_activity = Instant::now();
        let Some(active) = state.active.as_mut() else {
            return Ok(());
        };
        let new_block = std::mem::take(&mut active.awaiting_new_text_block);
        let first_delta_ms = active.first_delta_at.is_none().then(|| {
            active.first_delta_at = Some(Instant::now());
            active.started_at.elapsed().as_millis()
        });
        active.step_text.push_str(delta);
        active.streamed_text.push_str(delta);
        (
            active.run_id,
            active.channel_id,
            active.thread_root_id,
            active.stream_key.clone(),
            new_block,
            first_delta_ms,
        )
    };
    if let Some(elapsed) = first_delta_ms {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "acting",
            "Responding",
            format!("first_token_ms={elapsed}"),
        )
        .await?;
    }
    let Some(channel_id) = channel_id else {
        return Ok(());
    };
    if new_block {
        start_streaming_agent_text_block(pool, agent_id, channel_id, thread_root_id, &stream_key)
            .await?;
    }
    append_streaming_agent_message_batched(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        &stream_key,
        delta,
    )
    .await?;
    Ok(())
}

/// When notes were written before tool calls or a mid-turn steer, replaces the
/// streamed reply with only the final answer block while preserving any
/// already-delivered control events.
async fn settle_final_reply(
    pool: &SqlitePool,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
) -> CommandResult<()> {
    let (channel_id, thread_root_id, stream_key, final_block) = {
        let state = runtime.state.lock().await;
        let Some(active) = state.active.as_ref() else {
            return Ok(());
        };
        if !active.has_interim_text || active.step_text.trim().is_empty() {
            return Ok(());
        }
        (
            active.channel_id,
            active.thread_root_id,
            active.stream_key.clone(),
            active.step_text.trim().to_owned(),
        )
    };
    let Some(channel_id) = channel_id else {
        return Ok(());
    };
    reconcile_streaming_agent_message(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        &stream_key,
        &[final_block],
    )
    .await
}

enum AntigravityReaperAction {
    Continue,
    Exit,
    StopIdle,
    RecoverStalled(u128),
}

async fn next_antigravity_reaper_action(
    runtime: &Arc<WarmAntigravityRuntime>,
    idle_timeout: Duration,
    stall_timeout: Duration,
) -> AntigravityReaperAction {
    let mut state = runtime.state.lock().await;
    if !state.alive {
        return AntigravityReaperAction::Exit;
    }
    if let Some(active) = state.active.as_ref() {
        let elapsed = active.last_event_at.elapsed();
        if elapsed >= stall_timeout {
            state.alive = false;
            return AntigravityReaperAction::RecoverStalled(elapsed.as_millis());
        }
        return AntigravityReaperAction::Continue;
    }
    if state.last_activity.elapsed() >= idle_timeout {
        state.alive = false;
        return AntigravityReaperAction::StopIdle;
    }
    AntigravityReaperAction::Continue
}

async fn reap_stalled_antigravity_turn(
    pool: &SqlitePool,
    registry: &WarmAntigravityRegistry,
    agent_id: Uuid,
    runtime: &Arc<WarmAntigravityRuntime>,
    stalled_ms: u128,
) {
    let detail = format!(
        "active turn produced no agy events for {stalled_ms} ms; source=idle_reaper; process_group={}",
        runtime
            .pid
            .map(|pid| pid.to_string())
            .unwrap_or_else(|| "unavailable".to_owned())
    );
    let _ = recover_stalled_warm_process(pool, registry, agent_id, runtime, detail).await;
}

async fn antigravity_idle_reaper(
    pool: SqlitePool,
    registry: WarmAntigravityRegistry,
    agent_id: Uuid,
    runtime: Arc<WarmAntigravityRuntime>,
) {
    loop {
        sleep(ANTIGRAVITY_IDLE_REAPER_INTERVAL).await;
        match next_antigravity_reaper_action(
            &runtime,
            ANTIGRAVITY_IDLE_TIMEOUT,
            WARM_TURN_STALL_TIMEOUT,
        )
        .await
        {
            AntigravityReaperAction::Continue => continue,
            AntigravityReaperAction::Exit => return,
            AntigravityReaperAction::StopIdle => {
                stop_idle_process(&pool, agent_id, &runtime, "idle timeout").await;
                return;
            }
            AntigravityReaperAction::RecoverStalled(stalled_ms) => {
                reap_stalled_antigravity_turn(&pool, &registry, agent_id, &runtime, stalled_ms)
                    .await;
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{HashMap, HashSet, VecDeque},
        process::Stdio,
        sync::Arc,
        time::{Duration, Instant},
    };

    use tokio::{process::Command, sync::Mutex as AsyncMutex};
    use uuid::Uuid;

    use super::{
        agy_stream_key, next_antigravity_reaper_action, reap_stalled_antigravity_turn,
        AntigravityActiveTurn, AntigravityCli, AntigravityReaperAction, WarmAntigravityRegistry,
        WarmAntigravityRuntime, WarmAntigravityState, ANTIGRAVITY_IDLE_TIMEOUT,
        ANTIGRAVITY_RUNTIME,
    };
    use crate::runtime::warm::WARM_TURN_STALL_TIMEOUT;
    use crate::test_support::{
        drop_test_schema, insert_test_agent, insert_test_channel, test_pool,
    };
    use crate::usage::RunUsage;

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_antigravity_turn_is_recovered_and_process_terminated() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "agy-stalled").await?;
            sqlx::query("update agents set runtime = $2 where id = $1")
                .bind(agent_id)
                .bind(ANTIGRAVITY_RUNTIME)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "agy-stalled-ch").await?;
            let work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, context, status)
                values ($1, $2, 'stalled agy turn', 'stalled agy turn', 'running')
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
                values ($1, $2, 'agy', 'running')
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
            let runtime = Arc::new(WarmAntigravityRuntime {
                stdin: AsyncMutex::new(stdin),
                state: AsyncMutex::new(WarmAntigravityState {
                    alive: true,
                    active: Some(AntigravityActiveTurn {
                        run_id,
                        started_at: stale,
                        last_event_at: stale,
                        first_delta_at: None,
                        work_item_id: Some(work_item_id),
                        channel_id: Some(channel_id),
                        thread_root_id: None,
                        stream_key: agy_stream_key(run_id),
                        pending_memory_context: None,
                        surface_delivered_seq: None,
                        in_flight_prompts: VecDeque::from([1]),
                        steers: HashMap::new(),
                        seen_tool_call_ids: HashSet::new(),
                        tool_calls_meta: HashMap::new(),
                        streamed_text: String::new(),
                        step_text: String::new(),
                        has_interim_text: false,
                        awaiting_new_text_block: false,
                        thought_logged_for_step: false,
                        interrupt_requested: false,
                        cancelled_by_provider: false,
                        auth_required: false,
                        network_failure: false,
                        last_error: None,
                        usage: RunUsage::default(),
                        context_tokens: 0,
                    }),
                    next_request_id: 2,
                    pending_rpc: HashMap::new(),
                    applied_model: String::new(),
                    applied_effort: String::new(),
                    applied_mode: String::new(),
                    supports_thought_level: true,
                    supports_mode: true,
                    last_surface: None,
                    injected_memory_context: None,
                    context_tokens: 0,
                    last_activity: stale,
                }),
                pid,
                environment_variables: String::new(),
                provider: AntigravityCli {
                    session_id: "aaaaaaaa-1111-4111-8111-111111111111".to_owned(),
                },
            });
            let registry = WarmAntigravityRegistry::default();
            registry.insert(agent_id, runtime.clone()).await;

            let action = next_antigravity_reaper_action(
                &runtime,
                ANTIGRAVITY_IDLE_TIMEOUT,
                WARM_TURN_STALL_TIMEOUT,
            )
            .await;
            let stalled_ms = match action {
                AntigravityReaperAction::RecoverStalled(ms) => ms,
                _ => return Err("expected RecoverStalled action".to_owned()),
            };
            reap_stalled_antigravity_turn(&pool, &registry, agent_id, &runtime, stalled_ms).await;

            assert!(
                tokio::time::timeout(Duration::from_secs(10), child.wait())
                    .await
                    .is_ok(),
                "stalled agy process group should exit"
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

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires live local agy CLI login"]
    async fn live_agy_acp_smoke_test_roundtrip_and_resume() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let workdir = std::env::temp_dir().join(format!("lantor-live-acp-{}", Uuid::new_v4()));
        let result: Result<(), String> = async {
            std::fs::create_dir_all(&workdir).map_err(|err| err.to_string())?;
            let agent_id = insert_test_agent(&pool, "agy-live-smoke").await?;
            sqlx::query(
                "update agents set runtime = 'antigravity', model = 'gemini-3.8-flash', reasoning_effort = 'low', working_directory = $2 where id = $1",
            )
            .bind(agent_id)
            .bind(workdir.to_string_lossy().into_owned())
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "agy-live-smoke").await?;
            let registry = WarmAntigravityRegistry::default();

            let create_work = |title: &str, prompt: &str| {
                let pool = pool.clone();
                let title = title.to_owned();
                let prompt = prompt.to_owned();
                async move {
                    sqlx::query_scalar::<_, Uuid>(
                        "insert into agent_work_items (agent_id, channel_id, title, context, status) values ($1, $2, $3, $4, 'queued') returning id",
                    )
                    .bind(agent_id)
                    .bind(channel_id)
                    .bind(title)
                    .bind(prompt)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())
                }
            };
            let wait_done = |work_id: Uuid| {
                let pool = pool.clone();
                async move {
                    for _ in 0..400 {
                        let status: String =
                            sqlx::query_scalar("select status from agent_work_items where id = $1")
                                .bind(work_id)
                                .fetch_one(&pool)
                                .await
                                .map_err(|err| err.to_string())?;
                        if status == "done" {
                            return Ok(());
                        }
                        if status == "failed" || status == "cancelled" {
                            return Err(format!("work item ended with {status}"));
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    Err("live agy acp turn timed out".to_owned())
                }
            };

            let w1 = create_work("live turn 1", "Reply with ONLY the word: PONG_1").await?;
            super::supervisor_start_antigravity_streaming_agent(
                &pool,
                &registry,
                agent_id,
                Some(w1),
                "agy-live-smoke".to_owned(),
                "gemini-3.8-flash".to_owned(),
                "low".to_owned(),
                "auto".to_owned(),
                workdir.to_string_lossy().into_owned(),
                String::new(),
                "Reply with ONLY the word: PONG_1".to_owned(),
                0,
                crate::runtime::session_context::SurfaceDelivery::default(),
                None,
            )
            .await?;
            wait_done(w1).await?;

            let (in1, out1, ctx1): (i64, i64, i64) = sqlx::query_as(
                "select input_tokens, output_tokens, current_input_tokens from agent_runs where work_item_id = $1",
            )
            .bind(w1)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let reply1: String = sqlx::query_scalar(
                "select body from messages where sender_agent_id = $1 order by seq desc limit 1",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let sid1: String = sqlx::query_scalar(
                "select provider_thread_id from runtime_sessions where agent_id = $1 and runtime = 'antigravity'",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert!(reply1.contains("PONG_1"), "unexpected reply1: {reply1}");
            assert!(
                in1 > 0 && out1 > 0 && ctx1 > 0,
                "usage missing: {in1}/{out1}/{ctx1}"
            );

            // Stop idle process and verify session/resume works on process #2!
            registry.stop_idle_processes(&pool, "live test resume").await;
            for _ in 0..100 {
                if registry.get(agent_id).await.is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let w2 = create_work(
                "live turn 2",
                "What exact word did you reply in the previous turn? Output ONLY that word.",
            )
            .await?;
            super::supervisor_start_antigravity_streaming_agent(
                &pool,
                &registry,
                agent_id,
                Some(w2),
                "agy-live-smoke".to_owned(),
                "gemini-3.8-flash".to_owned(),
                "low".to_owned(),
                "auto".to_owned(),
                workdir.to_string_lossy().into_owned(),
                String::new(),
                "What exact word did you reply in the previous turn? Output ONLY that word."
                    .to_owned(),
                0,
                crate::runtime::session_context::SurfaceDelivery::default(),
                None,
            )
            .await?;
            wait_done(w2).await?;

            let reply2: String = sqlx::query_scalar(
                "select body from messages where sender_agent_id = $1 order by seq desc limit 1",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let sid2: String = sqlx::query_scalar(
                "select provider_thread_id from runtime_sessions where agent_id = $1 and runtime = 'antigravity'",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let (in2, out2, ctx2): (i64, i64, i64) = sqlx::query_as(
                "select input_tokens, output_tokens, current_input_tokens from agent_runs where work_item_id = $1",
            )
            .bind(w2)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            eprintln!("LIVE ACP SMOKE OK: sid={sid1}->{sid2}, T1=({in1},{out1},ctx={ctx1}) reply1={reply1:?}, T2=({in2},{out2},ctx={ctx2}) reply2={reply2:?}");
            assert_eq!(sid1, sid2, "session/resume must preserve conversation id");
            assert!(
                reply2.contains("PONG_1"),
                "resumed session lost memory: {reply2}"
            );
            assert!(
                in2 < in1 * 2,
                "turn 2 usage must be per-turn, not runaway cumulative"
            );

            registry.stop_idle_processes(&pool, "live test done").await;
            Ok(())
        }
        .await;
        let _ = std::fs::remove_dir_all(&workdir);
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }
}
