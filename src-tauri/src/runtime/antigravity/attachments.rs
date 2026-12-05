//! Loads native ACP multimodal attachment blocks (`image` and embedded text
//! `resource`) and detects native slash commands from the owner messages that
//! triggered a work item.

use std::{collections::HashSet, path::Path};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::app::{to_string, CommandResult};

const MAX_NATIVE_IMAGES: usize = 4;
const MAX_NATIVE_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_NATIVE_TEXT_FILES: usize = 4;
const MAX_NATIVE_TEXT_BYTES: usize = 64 * 1024;

pub(crate) struct AcpTurnTriggerContext {
    pub(crate) slash_command: Option<String>,
    pub(crate) attachment_blocks: Vec<Value>,
    pub(crate) attached_names: Vec<String>,
}

fn is_supported_acp_image_mime(mime: &str) -> bool {
    matches!(
        mime.trim().to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    )
}

fn is_supported_acp_text_mime(mime: &str, name: &str) -> bool {
    let lowered = mime.trim().to_ascii_lowercase();
    if lowered.starts_with("text/")
        || matches!(
            lowered.as_str(),
            "application/json"
                | "application/xml"
                | "application/toml"
                | "application/yaml"
                | "application/x-yaml"
                | "application/javascript"
                | "application/typescript"
                | "application/sql"
        )
    {
        return true;
    }
    if lowered != "application/octet-stream" {
        return false;
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "rs" | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "cc"
            | "cpp"
            | "h"
            | "hpp"
            | "sh"
            | "zsh"
            | "toml"
            | "yaml"
            | "yml"
            | "json"
            | "sql"
            | "md"
            | "txt"
            | "css"
            | "html"
            | "xml"
            | "csv"
            | "log"
    )
}

/// Extracts a leading Antigravity slash command from an owner message after
/// stripping optional leading `@handle` mentions, verifying the command name is
/// in `known_commands` so filesystem paths like `/Users/foo` are never treated
/// as slash commands.
pub(super) fn extract_acp_slash_command(
    owner_body: &str,
    known_commands: &HashSet<String>,
) -> Option<String> {
    let mut rest = owner_body.trim();
    // Strip leading @mentions such as "@Neon /plan ..." or "@Neon @Speed /boost ...".
    while let Some(after_at) = rest.strip_prefix('@') {
        let handle_len = after_at
            .find(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ':' | ';'))
            .unwrap_or(after_at.len());
        if handle_len == 0 {
            break;
        }
        rest = after_at[handle_len..]
            .trim_start_matches(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ':' | ';'));
    }
    let after_slash = rest.strip_prefix('/')?;
    let cmd_end = after_slash
        .find(|ch: char| ch.is_whitespace())
        .unwrap_or(after_slash.len());
    let cmd = &after_slash[..cmd_end];
    if cmd.is_empty()
        || !cmd
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return None;
    }
    if !known_commands.contains(&cmd.to_ascii_lowercase()) {
        return None;
    }
    Some(rest.to_owned())
}

fn file_uri_for_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.starts_with("file://") {
        trimmed.to_owned()
    } else if trimmed.starts_with('/') {
        format!("file://{trimmed}")
    } else {
        format!("file:///{trimmed}")
    }
}

/// Loads native ACP image / embedded text attachment blocks and any leading
/// slash command from the source messages associated with `work_item_id`.
pub(super) async fn load_turn_trigger_context(
    pool: &SqlitePool,
    work_item_id: Option<Uuid>,
    known_commands: &HashSet<String>,
) -> CommandResult<AcpTurnTriggerContext> {
    let Some(work_item_id) = work_item_id else {
        return Ok(AcpTurnTriggerContext {
            slash_command: None,
            attachment_blocks: Vec::new(),
            attached_names: Vec::new(),
        });
    };

    let message_rows = sqlx::query(
        r#"
        select distinct m.id, m.body, m.sender_role, m.seq
        from messages m
        where m.id in (
            select source_message_id
            from agent_work_items
            where id = $1 and source_message_id is not null
            union
            select source_message_id
            from agent_inbox_items
            where work_item_id = $1 and source_message_id is not null
        )
        order by m.seq asc
        "#,
    )
    .bind(work_item_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    if message_rows.is_empty() {
        return Ok(AcpTurnTriggerContext {
            slash_command: None,
            attachment_blocks: Vec::new(),
            attached_names: Vec::new(),
        });
    }

    let slash_command = message_rows.iter().rev().find_map(|row| {
        let role: String = row.get("sender_role");
        if role != "owner" {
            return None;
        }
        let body: String = row.get("body");
        extract_acp_slash_command(&body, known_commands)
    });

    let mut attachment_blocks = Vec::new();
    let mut attached_names = Vec::new();
    let mut seen_attachment_ids = HashSet::new();
    let mut image_count = 0usize;
    let mut text_count = 0usize;

    for row in &message_rows {
        let message_id: Uuid = row.get("id");
        let attachments = sqlx::query(
            r#"
            select id, original_name, mime_type, size_bytes, storage_path
            from message_attachments
            where message_id = $1
            order by created_at asc
            "#,
        )
        .bind(message_id)
        .fetch_all(pool)
        .await
        .map_err(to_string)?;

        for attachment in attachments {
            let attachment_id: Uuid = attachment.get("id");
            if !seen_attachment_ids.insert(attachment_id) {
                continue;
            }
            let original_name: String = attachment.get("original_name");
            let mime_type: String = attachment.get("mime_type");
            let size_bytes: i64 = attachment.get("size_bytes");
            let storage_path: String = attachment.get("storage_path");
            if size_bytes <= 0 || storage_path.trim().is_empty() {
                continue;
            }

            if is_supported_acp_image_mime(&mime_type)
                && image_count < MAX_NATIVE_IMAGES
                && (size_bytes as usize) <= MAX_NATIVE_IMAGE_BYTES
            {
                if let Ok(bytes) = tokio::fs::read(&storage_path).await {
                    if bytes.len() <= MAX_NATIVE_IMAGE_BYTES && !bytes.is_empty() {
                        attachment_blocks.push(json!({
                            "type": "image",
                            "mimeType": mime_type.trim(),
                            "data": BASE64.encode(&bytes),
                        }));
                        attached_names.push(original_name);
                        image_count += 1;
                    }
                }
                continue;
            }

            if is_supported_acp_text_mime(&mime_type, &original_name)
                && text_count < MAX_NATIVE_TEXT_FILES
                && (size_bytes as usize) <= MAX_NATIVE_TEXT_BYTES
            {
                if let Ok(bytes) = tokio::fs::read(&storage_path).await {
                    if bytes.len() <= MAX_NATIVE_TEXT_BYTES && !bytes.is_empty() {
                        if let Ok(text) = String::from_utf8(bytes) {
                            let effective_mime = if mime_type.trim().is_empty()
                                || mime_type.eq_ignore_ascii_case("application/octet-stream")
                            {
                                "text/plain"
                            } else {
                                mime_type.trim()
                            };
                            attachment_blocks.push(json!({
                                "type": "resource",
                                "resource": {
                                    "uri": file_uri_for_path(&storage_path),
                                    "mimeType": effective_mime,
                                    "text": text,
                                }
                            }));
                            attached_names.push(original_name);
                            text_count += 1;
                        }
                    }
                }
            }
        }
    }

    Ok(AcpTurnTriggerContext {
        slash_command,
        attachment_blocks,
        attached_names,
    })
}

/// Assembles ACP `session/prompt` content blocks for a turn:
/// - When the triggering owner message starts with a known Antigravity slash
///   command (e.g. `/compact`, `/plan`, `/boost`), puts that command in the
///   first text block so `agy acp` expands it natively, followed by the Lantor
///   context prompt in the second text block.
/// - Appends any native `image` and embedded text `resource` blocks directly.
pub(super) fn build_acp_prompt_blocks(
    trigger: &AcpTurnTriggerContext,
    turn_prompt: &str,
) -> Vec<Value> {
    let prompt_text = if trigger.attached_names.is_empty() {
        turn_prompt.to_owned()
    } else {
        format!(
            "{turn_prompt}\n\n[Attached directly as native ACP multimodal content: {}]",
            trigger.attached_names.join(", ")
        )
    };
    let mut blocks = Vec::with_capacity(
        1 + usize::from(trigger.slash_command.is_some()) + trigger.attachment_blocks.len(),
    );
    if let Some(ref slash_command) = trigger.slash_command {
        blocks.push(json!({
            "type": "text",
            "text": slash_command,
        }));
    }
    blocks.push(json!({
        "type": "text",
        "text": prompt_text,
    }));
    blocks.extend(trigger.attachment_blocks.iter().cloned());
    blocks
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::extract_acp_slash_command;

    #[test]
    fn slash_command_extraction_strips_leading_mentions_and_ignores_paths() {
        let known: HashSet<String> = ["compact", "plan", "boost", "grill-me"]
            .into_iter()
            .map(str::to_owned)
            .collect();

        assert_eq!(
            extract_acp_slash_command("/compact", &known),
            Some("/compact".to_owned())
        );
        assert_eq!(
            extract_acp_slash_command("@Neon /boost inspect race condition", &known),
            Some("/boost inspect race condition".to_owned())
        );
        assert_eq!(
            extract_acp_slash_command("@Neon, /grill-me architecture", &known),
            Some("/grill-me architecture".to_owned())
        );
        assert_eq!(
            extract_acp_slash_command("/Users/dylan/Desktop/file.rs", &known),
            None
        );
        assert_eq!(
            extract_acp_slash_command("please run /plan later", &known),
            None
        );
        assert_eq!(extract_acp_slash_command("/unknown_cmd hi", &known), None);
    }
}
