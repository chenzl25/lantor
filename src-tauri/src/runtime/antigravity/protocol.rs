//! The Agent Client Protocol (ACP v1) JSON-RPC transport for Google
//! Antigravity's `agy` CLI (`agy acp --stdio`).
//!
//! One warm `agy acp` process per agent initializes once, resumes or opens an
//! ACP session with Lantor's standing prompt injected via
//! `_meta.antigravity.systemPrompt.append`, applies model and thinking level
//! live via `session/set_config_option`, streams `session/update` notifications
//! during turns, accepts mid-turn steering prompts, and supports graceful
//! cancellation via `session/cancel` without killing the warm process.

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::app::{to_string, CommandResult};
use crate::usage::RunUsage;

use super::AntigravitySurface;

/// The flags every warm `agy acp` process starts with.
pub(super) const AGY_ACP_ARGS: &[&str] = &["acp", "--stdio", "--dangerously-skip-permissions"];

/// JSON-RPC error code returned by `agy acp` when cached credentials are
/// missing or expired.
pub(super) const ACP_AUTH_REQUIRED_CODE: i64 = -32000;

pub(super) fn agy_stream_key(run_id: Uuid) -> String {
    format!("{run_id}:antigravity-assistant")
}

/// Resolves the model slug and thinking level sent via ACP
/// `session/set_config_option`. Legacy suffixed model ids such as
/// `gemini-4-neon-xhigh` are split into `(base, effort)` so an explicit effort
/// never conflicts with a suffixed model.
pub(super) fn agy_model_and_effort(model: &str, reasoning_effort: &str) -> (String, String) {
    let (base_model, legacy_effort) = crate::agent_profile::split_antigravity_legacy_model(model);
    let explicit_effort = reasoning_effort.trim();
    let effort = if !explicit_effort.is_empty() {
        explicit_effort.to_ascii_lowercase()
    } else {
        legacy_effort.unwrap_or_default().to_owned()
    };
    (base_model.to_owned(), effort)
}

pub(super) fn agy_command_text(model: &str, reasoning_effort: &str) -> String {
    let (model, effort) = agy_model_and_effort(model, reasoning_effort);
    let mut parts = vec![format!("agy {}", AGY_ACP_ARGS.join(" "))];
    if !model.is_empty() {
        parts.push(format!("[model={model}]"));
    }
    if !effort.is_empty() {
        parts.push(format!("[thought_level={effort}]"));
    }
    parts.join(" ")
}

pub(super) async fn agy_write_json(
    stdin: &mut tokio::process::ChildStdin,
    value: Value,
) -> CommandResult<()> {
    let mut line = serde_json::to_vec(&value).map_err(to_string)?;
    line.push(b'\n');
    stdin.write_all(&line).await.map_err(to_string)?;
    stdin.flush().await.map_err(to_string)
}

pub(super) fn acp_initialize_request(id: i64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": {
                "name": "lantor",
                "version": env!("CARGO_PKG_VERSION")
            }
        }
    })
}

pub(super) fn acp_session_new_request(id: i64, cwd: &str, standing_prompt: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/new",
        "params": {
            "cwd": cwd,
            "mcpServers": [],
            "_meta": {
                "antigravity": {
                    "systemPrompt": {
                        "append": standing_prompt
                    }
                }
            }
        }
    })
}

pub(super) fn acp_session_resume_request(
    id: i64,
    session_id: &str,
    cwd: &str,
    standing_prompt: &str,
) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/resume",
        "params": {
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": [],
            "_meta": {
                "antigravity": {
                    "systemPrompt": {
                        "append": standing_prompt
                    }
                }
            }
        }
    })
}

pub(super) fn acp_set_config_option_request(
    id: i64,
    session_id: &str,
    config_id: &str,
    value: &str,
) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/set_config_option",
        "params": {
            "sessionId": session_id,
            "configId": config_id,
            "value": value
        }
    })
}

pub(super) fn acp_prompt_request(id: i64, session_id: &str, prompt: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": [
                {
                    "type": "text",
                    "text": prompt
                }
            ]
        }
    })
}

pub(super) fn acp_cancel_notification(session_id: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/cancel",
        "params": {
            "sessionId": session_id
        }
    })
}

/// Returns the numeric JSON-RPC response id for a response message (an object
/// with `id` and no `method`).
pub(super) fn acp_response_id(value: &Value) -> Option<i64> {
    if value.get("method").is_some() {
        return None;
    }
    value.get("id").and_then(Value::as_i64)
}

pub(super) fn acp_response_error(value: &Value) -> Option<(i64, String)> {
    let error = value.get("error")?;
    let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32603);
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| error.to_string());
    Some((code, message))
}

pub(super) fn acp_session_id(value: &Value) -> Option<&str> {
    value
        .pointer("/result/sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// Inspects `result.configOptions` to see whether a given config option exists
/// and what value is currently selected.
pub(super) fn acp_config_option_state<'a>(
    value: &'a Value,
    config_id: &str,
) -> Option<Option<&'a str>> {
    let options = value.pointer("/result/configOptions")?.as_array()?;
    let option = options
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(config_id))?;
    Some(option.get("currentValue").and_then(Value::as_str))
}

/// Whether `result.configOptions` is present on the response payload.
pub(super) fn acp_has_config_options(value: &Value) -> bool {
    value
        .pointer("/result/configOptions")
        .and_then(Value::as_array)
        .is_some()
}

/// Whether a JSON-RPC error indicates an expired or missing Antigravity login.
pub(super) fn acp_is_auth_error(code: i64, message: &str) -> bool {
    if code == ACP_AUTH_REQUIRED_CODE {
        return true;
    }
    let lowered = message.to_ascii_lowercase();
    [
        "authentication required",
        "authentication failed",
        "not logged into antigravity",
        "unauthenticated",
        "invalid_grant",
        "token expired",
        "login required",
    ]
    .iter()
    .any(|needle| lowered.contains(needle))
}

/// Whether a failure message reflects a transient network or transport drop
/// that should be retried with backoff rather than failing the work item.
pub(super) fn acp_is_network_error(message: &str) -> bool {
    const NETWORK_ERRORS: [&str; 19] = [
        "connection dropped",
        "connection lost",
        "connection reset",
        "connection refused",
        "connection error",
        "stream disconnected",
        "unexpected eof",
        "broken pipe",
        "socket hang up",
        "request timed out",
        "deadline exceeded",
        "econnreset",
        "econnrefused",
        "enotfound",
        "etimedout",
        "eai_again",
        "epipe",
        "network is unreachable",
        "error sending request",
    ];
    let lowered = message.to_ascii_lowercase();
    if acp_is_auth_error(0, &lowered) {
        return false;
    }
    NETWORK_ERRORS.iter().any(|needle| lowered.contains(needle))
}

/// Extracts the `params.update` object of a `session/update` notification.
fn session_update(value: &Value) -> Option<&Value> {
    if value.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    value.pointer("/params/update")
}

/// Incremental visible text delta from `agent_message_chunk`.
pub(super) fn acp_message_text_delta(value: &Value) -> Option<&str> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_message_chunk") {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    content
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// Incremental reasoning text delta from `agent_thought_chunk`.
pub(super) fn acp_thought_delta(value: &Value) -> Option<&str> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_thought_chunk") {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    content
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// Current context window occupancy reported by ACP `usage_update`.
/// Ignores zero readings (such as the initial `used: 0` right after
/// `session/new`) so an active turn's context meter is never cleared.
pub(super) fn acp_usage_update_context_tokens(value: &Value) -> Option<i64> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("usage_update") {
        return None;
    }
    update
        .get("used")
        .and_then(Value::as_i64)
        .filter(|used| *used > 0)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AcpToolActivity {
    pub(super) tool_call_id: Option<String>,
    pub(super) kind: &'static str,
    pub(super) title: &'static str,
    pub(super) detail: String,
}

fn first_nonempty_str<'a>(obj: Option<&'a Value>, keys: &[&str]) -> Option<&'a str> {
    let obj = obj?;
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Maps an ACP `tool_call` notification into a user-facing activity event.
pub(super) fn acp_tool_call_started(value: &Value) -> Option<AcpToolActivity> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call") {
        return None;
    }
    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let name = update
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("tool");
    let acp_kind = update
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = update
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty());
    let args = update.get("args").or_else(|| update.get("rawInput"));

    let lower_name = name.to_ascii_lowercase();
    if name == "run_command" || acp_kind == "execute" {
        let detail = first_nonempty_str(args, &["CommandLine", "command", "toolSummary"])
            .or(title)
            .unwrap_or(name)
            .to_owned();
        return Some(AcpToolActivity {
            tool_call_id,
            kind: "command",
            title: "Running command",
            detail,
        });
    }
    if acp_kind == "edit"
        || acp_kind == "delete"
        || acp_kind == "move"
        || ["write", "edit", "replace", "create_file", "delete_file"]
            .iter()
            .any(|verb| lower_name.contains(verb))
    {
        let detail = first_nonempty_str(args, &["Path", "TargetFile", "path", "file"])
            .or(title)
            .unwrap_or(name)
            .to_owned();
        return Some(AcpToolActivity {
            tool_call_id,
            kind: "file_edit",
            title: "Editing file",
            detail,
        });
    }
    if name == "read_file" || acp_kind == "read" {
        let detail = first_nonempty_str(args, &["Path", "AbsolutePath", "path"])
            .or(title)
            .unwrap_or(name)
            .to_owned();
        return Some(AcpToolActivity {
            tool_call_id,
            kind: "tools",
            title: "Reading file",
            detail,
        });
    }
    if acp_kind == "search" || acp_kind == "fetch" || lower_name.contains("search") {
        let detail = first_nonempty_str(args, &["query", "Query", "url", "Url", "pattern"])
            .or(title)
            .unwrap_or(name)
            .to_owned();
        return Some(AcpToolActivity {
            tool_call_id,
            kind: "tools",
            title: "Searching",
            detail,
        });
    }
    if name == "invoke_subagent" || name == "run_workflow" {
        let detail = first_nonempty_str(args, &["Role", "Description", "TypeName"])
            .or(title)
            .unwrap_or(name)
            .to_owned();
        return Some(AcpToolActivity {
            tool_call_id,
            kind: "tools",
            title: "Running subagent",
            detail,
        });
    }
    let detail = title
        .or_else(|| first_nonempty_str(args, &["toolSummary", "Path", "query", "Description"]))
        .unwrap_or(name)
        .to_owned();
    Some(AcpToolActivity {
        tool_call_id,
        kind: "tools",
        title: "Using tool",
        detail,
    })
}

/// Extracts a tool failure from `tool_call_update` when `status` is `failed`
/// or `error`.
pub(super) fn acp_tool_call_failed(value: &Value) -> Option<(String, String)> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update") {
        return None;
    }
    let status = update.get("status").and_then(Value::as_str)?;
    if !matches!(status, "failed" | "error") {
        return None;
    }
    let label = update
        .get("title")
        .or_else(|| update.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tool");
    let detail = update
        .pointer("/rawOutput/error")
        .or_else(|| update.pointer("/rawOutput/message"))
        .or_else(|| update.pointer("/rawOutput/output"))
        .or_else(|| update.pointer("/content/0/content/text"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tool execution failed");
    Some((format!("Tool failed: {label}"), detail.to_owned()))
}

/// Parses ACP per-turn usage from a `session/prompt` result.
/// Live `agy acp` responses include `thoughtTokens` inside `outputTokens`
/// (`totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens`),
/// so `outputTokens` is recorded directly without double-counting `thoughtTokens`.
fn parse_acp_usage(value: &Value) -> Option<RunUsage> {
    let number = |key: &str| value.get(key).and_then(Value::as_i64).unwrap_or(0).max(0);
    value.is_object().then(|| RunUsage {
        input_tokens: number("inputTokens"),
        cached_input_tokens: number("cachedReadTokens"),
        cache_write_tokens: number("cachedWriteTokens"),
        output_tokens: number("outputTokens"),
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AcpPromptResult {
    pub(super) cancelled: bool,
    pub(super) usage: Option<RunUsage>,
    pub(super) error: Option<(i64, String)>,
}

/// Parses a JSON-RPC response to an in-flight `session/prompt` request.
pub(super) fn acp_prompt_result(value: &Value) -> Option<AcpPromptResult> {
    acp_response_id(value)?;
    if let Some(error) = acp_response_error(value) {
        return Some(AcpPromptResult {
            cancelled: false,
            usage: None,
            error: Some(error),
        });
    }
    let result = value.get("result")?;
    let stop_reason = result
        .get("stopReason")
        .and_then(Value::as_str)
        .unwrap_or("end_turn");
    Some(AcpPromptResult {
        cancelled: stop_reason == "cancelled",
        usage: result.get("usage").and_then(parse_acp_usage),
        error: None,
    })
}

/// Defensively answers unexpected ACP server-to-client requests so an
/// unattended warm runtime never deadlocks waiting for client UI input.
pub(super) fn acp_unattended_server_request_response(value: &Value) -> Option<Value> {
    let method = value.get("method").and_then(Value::as_str)?;
    let request_id = value.get("id")?;
    if !(request_id.is_string() || request_id.as_i64().is_some()) {
        return None;
    }
    if method == "session/request_permission" {
        let allow_option = value
            .pointer("/params/options")
            .and_then(Value::as_array)
            .and_then(|options| {
                options
                    .iter()
                    .find(|option| {
                        matches!(
                            option.get("kind").and_then(Value::as_str),
                            Some("allow_once" | "allow_always")
                        )
                    })
                    .or_else(|| options.first())
            })
            .and_then(|option| option.get("optionId"))
            .and_then(Value::as_str);
        if let Some(option_id) = allow_option {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": request_id.clone(),
                "result": {
                    "outcome": {
                        "outcome": "selected",
                        "optionId": option_id
                    }
                }
            }));
        }
        return Some(json!({
            "jsonrpc": "2.0",
            "id": request_id.clone(),
            "result": {
                "outcome": {
                    "outcome": "cancelled"
                }
            }
        }));
    }
    Some(json!({
        "jsonrpc": "2.0",
        "id": request_id.clone(),
        "error": {
            "code": -32601,
            "message": format!("unsupported ACP client method: {method}")
        }
    }))
}

pub(super) fn agy_surface_boundary_marker(
    previous: Option<AntigravitySurface>,
    current: AntigravitySurface,
) -> Option<String> {
    let previous = previous?;
    if previous == current {
        return None;
    }
    let show = |id: Option<Uuid>| {
        id.map(|id| id.to_string())
            .unwrap_or_else(|| "none".to_owned())
    };
    Some(format!(
        "\n\n--- Lantor thread boundary ---\nPrevious surface: channel_id={}, thread_root_id={}\nCurrent surface: channel_id={}, thread_root_id={}\nThe warm Antigravity conversation may contain older turns from the previous surface. Treat this current surface and the injected current-thread context as authoritative. Do not use details from the previous surface unless the current prompt explicitly includes them.\n--- end boundary ---\n\n",
        show(previous.channel_id),
        show(previous.thread_root_id),
        show(current.channel_id),
        show(current.thread_root_id),
    ))
}

#[cfg(test)]
#[path = "../../tests/runtime_antigravity_protocol.rs"]
mod tests;
