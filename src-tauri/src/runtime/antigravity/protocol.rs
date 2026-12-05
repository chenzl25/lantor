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
use crate::application::antigravity::AntigravitySlashCommand;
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

pub(super) fn agy_command_text(
    model: &str,
    reasoning_effort: &str,
    execution_mode: &str,
) -> String {
    let (model, effort) = agy_model_and_effort(model, reasoning_effort);
    let mode = execution_mode.trim();
    let mut parts = vec![format!("agy {}", AGY_ACP_ARGS.join(" "))];
    if !model.is_empty() {
        parts.push(format!("[model={model}]"));
    }
    if !effort.is_empty() {
        parts.push(format!("[thought_level={effort}]"));
    }
    if !mode.is_empty() {
        parts.push(format!("[mode={mode}]"));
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

pub(super) fn acp_prompt_request_blocks(id: i64, session_id: &str, blocks: Vec<Value>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": blocks
        }
    })
}

#[cfg(test)]
pub(super) fn acp_prompt_request(id: i64, session_id: &str, prompt: &str) -> Value {
    acp_prompt_request_blocks(
        id,
        session_id,
        vec![json!({
            "type": "text",
            "text": prompt
        })],
    )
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

/// Extracts the list of slash commands & skills published by an ACP
/// `available_commands_update` session notification.
pub(super) fn acp_available_commands(value: &Value) -> Option<Vec<AntigravitySlashCommand>> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("available_commands_update") {
        return None;
    }
    let items = update.get("availableCommands")?.as_array()?;
    let mut commands = Vec::new();
    for item in items {
        let Some(name) = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .map(|name| name.trim_start_matches('/'))
            .filter(|name| !name.is_empty())
        else {
            continue;
        };
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_owned();
        commands.push(AntigravitySlashCommand {
            name: name.to_owned(),
            description,
        });
    }
    (!commands.is_empty()).then_some(commands)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AcpPlanStep {
    pub(super) title: String,
    pub(super) status: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AcpPlanUpdate {
    pub(super) tool_call_id: Option<String>,
    pub(super) title: String,
    pub(super) detail: String,
    pub(super) done_count: usize,
    pub(super) total_count: usize,
    pub(super) steps: Vec<AcpPlanStep>,
}

fn truncate_inline(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut truncated: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    truncated.push('…');
    truncated
}

/// Parses an Antigravity `update_steps` tool call into a structured plan
/// checklist activity event.
pub(super) fn acp_update_steps(value: &Value) -> Option<AcpPlanUpdate> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call") {
        return None;
    }
    let name = update.get("name").and_then(Value::as_str).map(str::trim)?;
    if name != "update_steps" {
        return None;
    }
    let args = update.get("args").or_else(|| update.get("rawInput"))?;
    let raw_steps = args.get("steps")?.as_array()?;
    let mut steps = Vec::new();
    for item in raw_steps.iter().take(12) {
        let Some(title) = item
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
        else {
            continue;
        };
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|status| !status.is_empty())
            .unwrap_or("pending")
            .to_ascii_lowercase();
        steps.push(AcpPlanStep {
            title: truncate_inline(title, 120),
            status,
        });
    }
    if steps.is_empty() {
        return None;
    }
    let total_count = steps.len();
    let done_count = steps.iter().filter(|step| step.status == "done").count();
    let current_step = steps
        .iter()
        .find(|step| step.status == "in_progress")
        .or_else(|| steps.iter().find(|step| step.status == "pending"))
        .map(|step| step.title.clone());
    let title = if done_count == total_count {
        format!("Plan {done_count}/{total_count} done")
    } else if let Some(ref current) = current_step {
        format!(
            "Plan {done_count}/{total_count} · {}",
            truncate_inline(current, 72)
        )
    } else {
        format!("Plan {done_count}/{total_count}")
    };
    let steps_json: Vec<Value> = steps
        .iter()
        .map(|step| {
            json!({
                "title": step.title,
                "status": step.status,
            })
        })
        .collect();
    let mut detail_obj = serde_json::Map::new();
    detail_obj.insert("steps_done".to_owned(), json!(done_count));
    detail_obj.insert("steps_total".to_owned(), json!(total_count));
    if let Some(current) = current_step {
        detail_obj.insert("current_step".to_owned(), json!(current));
    }
    detail_obj.insert("steps".to_owned(), Value::Array(steps_json));
    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    Some(AcpPlanUpdate {
        tool_call_id,
        title,
        detail: Value::Object(detail_obj).to_string(),
        done_count,
        total_count,
        steps,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AcpToolActivity {
    pub(super) tool_call_id: Option<String>,
    pub(super) name: String,
    pub(super) kind: &'static str,
    pub(super) title: &'static str,
    pub(super) detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct AcpToolCallMeta {
    pub(super) name: String,
    pub(super) kind: &'static str,
    pub(super) target: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AcpToolCompletion {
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
/// `update_steps` is handled separately by [`acp_update_steps`].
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
    if name == "update_steps" {
        return None;
    }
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
            name: name.to_owned(),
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
            name: name.to_owned(),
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
            name: name.to_owned(),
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
            name: name.to_owned(),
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
            name: name.to_owned(),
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
        name: name.to_owned(),
        kind: "tools",
        title: "Using tool",
        detail,
    })
}

/// Computes a compact unified-style diff preview (`+added -removed` and up to
/// 24 preview lines) from ACP `oldText` / `newText` diff payloads.
fn build_compact_diff(old_text: &str, new_text: &str) -> (usize, usize, String) {
    let old_lines: Vec<&str> = if old_text.is_empty() {
        Vec::new()
    } else {
        old_text.lines().collect()
    };
    let new_lines: Vec<&str> = if new_text.is_empty() {
        Vec::new()
    } else {
        new_text.lines().collect()
    };

    let mut prefix = 0usize;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut old_end = old_lines.len();
    let mut new_end = new_lines.len();
    while old_end > prefix && new_end > prefix && old_lines[old_end - 1] == new_lines[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }

    let old_mid = &old_lines[prefix..old_end];
    let new_mid = &new_lines[prefix..new_end];
    if old_mid.is_empty() && new_mid.is_empty() {
        return (0, 0, String::new());
    }

    let mut diff_ops: Vec<(char, &str)> = Vec::new();
    // Use exact LCS DP for moderate changed slices so mixed insertions/edits
    // render clean minimal hunks; fall back to block replacement for huge edits.
    if old_mid.len() * new_mid.len() <= 20_000 {
        let rows = old_mid.len();
        let cols = new_mid.len();
        let mut dp = vec![vec![0u16; cols + 1]; rows + 1];
        for i in (0..rows).rev() {
            for j in (0..cols).rev() {
                dp[i][j] = if old_mid[i] == new_mid[j] {
                    dp[i + 1][j + 1] + 1
                } else {
                    dp[i + 1][j].max(dp[i][j + 1])
                };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < rows && j < cols {
            if old_mid[i] == new_mid[j] {
                diff_ops.push((' ', old_mid[i]));
                i += 1;
                j += 1;
            } else if dp[i + 1][j] >= dp[i][j + 1] {
                diff_ops.push(('-', old_mid[i]));
                i += 1;
            } else {
                diff_ops.push(('+', new_mid[j]));
                j += 1;
            }
        }
        while i < rows {
            diff_ops.push(('-', old_mid[i]));
            i += 1;
        }
        while j < cols {
            diff_ops.push(('+', new_mid[j]));
            j += 1;
        }
    } else {
        for line in old_mid {
            diff_ops.push(('-', line));
        }
        for line in new_mid {
            diff_ops.push(('+', line));
        }
    }

    let added = diff_ops.iter().filter(|(op, _)| *op == '+').count();
    let removed = diff_ops.iter().filter(|(op, _)| *op == '-').count();

    let ctx_before = prefix.saturating_sub(1);
    let ctx_after_end = (old_end + 1).min(old_lines.len());
    let old_hunk_start = ctx_before + 1;
    let new_hunk_start = ctx_before + 1;
    let old_hunk_len = (prefix - ctx_before) + old_mid.len() + (ctx_after_end - old_end);
    let new_hunk_len = (prefix - ctx_before) + new_mid.len() + (ctx_after_end - old_end);

    const MAX_PREVIEW_LINES: usize = 24;
    const MAX_PREVIEW_CHARS: usize = 1800;
    let mut rendered = vec![format!(
        "@@ -{old_hunk_start},{old_hunk_len} +{new_hunk_start},{new_hunk_len} @@"
    )];
    let mut total_chars = rendered[0].len();
    let mut truncated = false;

    let mut push_line = |prefix_char: char, text: &str| {
        if truncated {
            return;
        }
        if rendered.len() >= MAX_PREVIEW_LINES {
            truncated = true;
            return;
        }
        let clean = text.trim_end_matches('\r');
        let line_body = if clean.chars().count() <= 160 {
            clean.to_owned()
        } else {
            let mut s: String = clean.chars().take(159).collect();
            s.push('…');
            s
        };
        let line = format!("{prefix_char}{line_body}");
        if total_chars + line.len() + 1 > MAX_PREVIEW_CHARS {
            truncated = true;
            return;
        }
        total_chars += line.len() + 1;
        rendered.push(line);
    };

    for line in &old_lines[ctx_before..prefix] {
        push_line(' ', line);
    }
    for (op, line) in &diff_ops {
        push_line(*op, line);
    }
    for line in &old_lines[old_end..ctx_after_end] {
        push_line(' ', line);
    }
    if truncated {
        rendered.push("… (diff truncated)".to_owned());
    }

    (added, removed, rendered.join("\n"))
}

fn truncate_command_output(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_owned();
    }
    // Keep the tail of command output since test/build summaries and errors
    // almost always appear at the end.
    let skip = count.saturating_sub(max_chars.saturating_sub(2));
    let tail: String = trimmed.chars().skip(skip).collect();
    format!("…\n{}", tail.trim_start_matches('\n'))
}

/// Returns the `toolCallId` on a `tool_call_update` notification, if present.
pub(super) fn acp_tool_call_update_id(value: &Value) -> Option<&str> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update") {
        return None;
    }
    update
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// Extracts rich completion details (unified file diffs or command exit codes
/// and output snippets) from an ACP `tool_call_update` with `status == "completed"`.
pub(super) fn acp_tool_call_completed(
    value: &Value,
    meta: Option<&AcpToolCallMeta>,
) -> Option<AcpToolCompletion> {
    let update = session_update(value)?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update") {
        return None;
    }
    let status = update.get("status").and_then(Value::as_str)?;
    if status != "completed" {
        return None;
    }

    // 1. Diff payload from `edit_file` / `write_file`.
    if let Some(diff_item) = update
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("type").and_then(Value::as_str) == Some("diff"))
        })
    {
        let path = diff_item
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .or_else(|| meta.map(|m| m.target.as_str()).filter(|t| !t.is_empty()))
            .unwrap_or("file");
        let old_text = diff_item
            .get("oldText")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let new_text = diff_item
            .get("newText")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let (added, removed, diff_preview) = build_compact_diff(old_text, new_text);
        let mut detail_obj = serde_json::Map::new();
        detail_obj.insert("file".to_owned(), json!(path));
        if added > 0 || removed > 0 {
            detail_obj.insert(
                "diff_summary".to_owned(),
                json!(format!("+{added} -{removed}")),
            );
        }
        if !diff_preview.is_empty() {
            detail_obj.insert("diff".to_owned(), json!(diff_preview));
        }
        return Some(AcpToolCompletion {
            kind: "file_edit",
            title: "File edit finished",
            detail: Value::Object(detail_obj).to_string(),
        });
    }

    // 2. Shell command exit code & output snippet.
    let raw_output = update.get("rawOutput");
    let exit_code = raw_output
        .and_then(|raw| raw.get("exit_code").or_else(|| raw.get("exitCode")))
        .and_then(Value::as_i64);
    let is_command = meta.is_some_and(|m| m.kind == "command")
        || exit_code.is_some()
        || update.get("kind").and_then(Value::as_str) == Some("execute");
    if is_command {
        let output_text = raw_output
            .and_then(|raw| {
                raw.get("output")
                    .or_else(|| raw.get("stdout"))
                    .or_else(|| raw.get("stderr"))
                    .and_then(Value::as_str)
            })
            .or_else(|| {
                update
                    .pointer("/content/0/content/text")
                    .and_then(Value::as_str)
            })
            .unwrap_or_default();
        let compact_output = truncate_command_output(output_text, 1200);
        if exit_code.is_none() && compact_output.is_empty() {
            return None;
        }
        let mut detail_obj = serde_json::Map::new();
        if let Some(target) = meta
            .map(|m| m.target.as_str())
            .filter(|target| !target.is_empty())
        {
            detail_obj.insert("command".to_owned(), json!(truncate_inline(target, 200)));
        }
        if let Some(code) = exit_code {
            detail_obj.insert("exit_code".to_owned(), json!(code));
        }
        if !compact_output.is_empty() {
            detail_obj.insert("output".to_owned(), json!(compact_output));
        }
        let title = if exit_code.is_some_and(|code| code != 0) {
            "Command failed"
        } else {
            "Command finished"
        };
        return Some(AcpToolCompletion {
            kind: "command",
            title,
            detail: Value::Object(detail_obj).to_string(),
        });
    }

    None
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
