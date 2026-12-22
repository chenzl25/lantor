use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;
use sqlx::{sqlite::SqliteRow, Row, SqlitePool};
use uuid::Uuid;

use crate::agent_routing::resolve_agent_by_handle;
#[cfg(test)]
use crate::application::github::{
    create_github_review_task_with_loader, rereview_github_pull_request_with_loader,
};
use crate::application::github::{
    create_github_review_task_with_options, rereview_github_pull_request_with_options,
    CreateGithubReviewTaskRequest, RereviewGithubPullRequestRequest,
};
use crate::channel_wiki::{
    announce_channel_wiki_publish, list_channel_wiki_revisions, load_channel_wiki_head,
    publish_channel_wiki_revision, short_revision_id, ChannelWikiPublishOutcome,
    ChannelWikiRevision, CHANNEL_WIKI_MAX_BYTES,
};
use crate::db::db_connect;
use crate::decision_store::{
    create_agent_decision, load_agent_decisions, load_decision, resolve_run_decision_anchor,
    withdraw_agent_decision, DecisionOptionInput, NewDecision,
};
use crate::events::activity::record_agent_activity;
use crate::events::control::{cancel_agent_reminder, schedule_agent_reminder, ReminderRequest};
use crate::freshness::advance_agent_target_watermark;
use crate::github::{
    load_github_binding, refresh_github_review_attention, GithubRereviewTaskResult,
    GithubReviewAttentionRefreshResult, GithubReviewTaskResult,
};
#[cfg(test)]
use crate::github::{GithubPullRequestDetail, GithubRepositoryBinding};
use crate::message_store::load_artifact;
use crate::models::DecisionOption;
use crate::ui_notifications::{enqueue_ui_event_in_tx, UiEvent};
use crate::{
    app::{to_string, CommandResult},
    attachments::{attachment_summary_sql, format_attachment_size},
    text::{
        compact_chars_middle, compact_chars_middle_with_note, read_compact_memory_file,
        uuid_prefix_hex,
    },
};

const AGENT_CONTEXT_TOOL_MESSAGE_LIMIT: usize = 2_000;
const MESSAGE_READ_DEFAULT_CHARS: usize = 40_000;
const MESSAGE_READ_MAX_CHARS: usize = 400_000;

struct AgentContextTarget {
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    label: String,
}

struct AgentWorkspaceTarget {
    id: Uuid,
    handle: String,
    working_directory: String,
}

struct AgentInboxTarget {
    id: Uuid,
    handle: String,
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.windows(2)
        .find_map(|window| (window[0] == name).then(|| window[1].clone()))
}

fn has_arg(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| arg == name)
}

/// Escape SQL LIKE metacharacters so user queries match them literally.
/// Queries using the result must add `escape '\'`.
pub(crate) fn escape_like_pattern(input: &str) -> String {
    input
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn parse_context_tool_limit(args: &[String], default: i64, max: i64) -> CommandResult<i64> {
    let Some(raw) = arg_value(args, "--limit") else {
        return Ok(default);
    };
    let parsed = raw
        .parse::<i64>()
        .map_err(|_| format!("invalid --limit value: {raw}"))?;
    Ok(parsed.clamp(1, max))
}

fn parse_context_tool_usize_limit(
    args: &[String],
    default: usize,
    max: usize,
) -> CommandResult<usize> {
    let Some(raw) = arg_value(args, "--limit") else {
        return Ok(default);
    };
    let parsed = raw
        .parse::<usize>()
        .map_err(|_| format!("invalid --limit value: {raw}"))?;
    Ok(parsed.clamp(1, max))
}

fn parse_context_tool_named_usize(
    args: &[String],
    name: &str,
    default: usize,
    max: usize,
) -> CommandResult<usize> {
    let Some(raw) = arg_value(args, name) else {
        return Ok(default);
    };
    let parsed = raw
        .parse::<usize>()
        .map_err(|_| format!("invalid {name} value: {raw}"))?;
    Ok(parsed.clamp(1, max))
}

pub(crate) fn short_id(id: Uuid) -> String {
    id.to_string().chars().take(8).collect()
}

/// Bounds a message body for agent context. When the middle is cut, the
/// marker names the message so the agent can read the full text back.
pub(crate) fn compact_message_body(body: &str, limit: usize, message_id: Uuid) -> String {
    compact_chars_middle_with_note(
        body,
        limit,
        &format!(
            "here; message-read --message-id {} prints the full message",
            short_id(message_id)
        ),
    )
}

fn tail_chars(value: &str, limit: usize) -> String {
    let trimmed = value.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= limit {
        return trimmed.to_owned();
    }
    let omitted = chars.len().saturating_sub(limit);
    let tail = chars
        .iter()
        .skip(chars.len().saturating_sub(limit))
        .collect::<String>();
    format!("[... Lantor omitted {omitted} earlier chars from run log ...]\n{tail}")
}

fn split_context_target(raw_target: &str) -> (String, Option<String>) {
    let target = raw_target.trim();
    if let Some(rest) = target.strip_prefix("dm:@") {
        if let Some((handle, thread)) = rest.split_once(':') {
            return (format!("dm:@{handle}"), Some(thread.to_owned()));
        }
        return (target.to_owned(), None);
    }
    if let Some(rest) = target.strip_prefix('#') {
        if let Some((channel, thread)) = rest.split_once(':') {
            return (format!("#{channel}"), Some(thread.to_owned()));
        }
    }
    if let Some((channel, thread)) = target.split_once(':') {
        return (channel.to_owned(), Some(thread.to_owned()));
    }
    (target.to_owned(), None)
}

async fn resolve_agent_context_channel(
    pool: &SqlitePool,
    channel_ref: &str,
) -> CommandResult<(Uuid, String)> {
    let channel_ref = channel_ref.trim();
    if channel_ref.is_empty() {
        return Err("target channel is empty".to_owned());
    }

    if let Some(handle) = channel_ref.strip_prefix("dm:@") {
        let row = sqlx::query(
            r#"
            select c.id, a.handle
            from channels c
            join agents a on a.id = c.dm_agent_id
            where c.kind = 'dm' and lower(a.handle) = lower($1)
            "#,
        )
        .bind(handle)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
        let Some(row) = row else {
            return Err(format!("unknown DM target: {channel_ref}"));
        };
        let channel_id: Uuid = row.get("id");
        let handle: String = row.get("handle");
        return Ok((channel_id, format!("dm:@{handle}")));
    }

    if let Ok(channel_id) = Uuid::parse_str(channel_ref.trim_start_matches("channel:")) {
        let row = sqlx::query("select name, kind from channels where id = $1")
            .bind(channel_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
        let Some(row) = row else {
            return Err(format!("unknown channel id: {channel_id}"));
        };
        let name: String = row.get("name");
        let kind: String = row.get("kind");
        return Ok((
            channel_id,
            if kind == "dm" {
                format!("dm:{name}")
            } else {
                format!("#{name}")
            },
        ));
    }

    let name = channel_ref.trim_start_matches('#');
    let row = sqlx::query("select id, name, kind from channels where lower(name) = lower($1)")
        .bind(name)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    let Some(row) = row else {
        return Err(format!("unknown channel: {channel_ref}"));
    };
    let channel_id: Uuid = row.get("id");
    let name: String = row.get("name");
    let kind: String = row.get("kind");
    Ok((
        channel_id,
        if kind == "dm" {
            format!("dm:{name}")
        } else {
            format!("#{name}")
        },
    ))
}

async fn resolve_agent_context_thread(
    pool: &SqlitePool,
    channel_id: Uuid,
    raw_thread: &str,
) -> CommandResult<Uuid> {
    let raw_thread = raw_thread.trim();
    if raw_thread.is_empty() {
        return Err("thread reference is empty".to_owned());
    }
    if let Ok(thread_id) = Uuid::parse_str(raw_thread) {
        return Ok(thread_id);
    }
    let pattern = format!("{raw_thread}%");
    let thread_id: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from messages
        where channel_id = $1 and lower(hex(id)) like replace(lower($2), '-', '')
        order by created_at asc
        limit 1
        "#,
    )
    .bind(channel_id)
    .bind(pattern)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    thread_id.ok_or_else(|| format!("unknown thread/message id in target: {raw_thread}"))
}

async fn resolve_agent_context_target(
    pool: &SqlitePool,
    raw_target: &str,
    thread_override: Option<&str>,
) -> CommandResult<AgentContextTarget> {
    let (channel_ref, thread_from_target) = split_context_target(raw_target);
    let (channel_id, channel_label) = resolve_agent_context_channel(pool, &channel_ref).await?;
    let thread_ref = thread_override
        .map(str::to_owned)
        .or(thread_from_target)
        .filter(|thread| !thread.trim().is_empty());
    let thread_root_id = match thread_ref {
        Some(thread_ref) => {
            Some(resolve_agent_context_thread(pool, channel_id, &thread_ref).await?)
        }
        None => None,
    };
    let label = match thread_root_id {
        Some(thread_root_id) => format!("{channel_label}:{}", short_id(thread_root_id)),
        None => channel_label,
    };
    Ok(AgentContextTarget {
        channel_id,
        thread_root_id,
        label,
    })
}

fn format_context_message_target(row: &SqliteRow, target_label: Option<&str>) -> String {
    if let Some(target_label) = target_label {
        return target_label.to_owned();
    }
    let channel_name = row
        .try_get::<String, _>("channel_name")
        .unwrap_or_else(|_| "unknown".to_owned());
    let channel_kind = row
        .try_get::<String, _>("channel_kind")
        .unwrap_or_else(|_| "channel".to_owned());
    let thread_root_id = row
        .try_get::<Option<Uuid>, _>("thread_root_id")
        .ok()
        .flatten();
    let mut target = if channel_kind == "dm" {
        format!("dm:{channel_name}")
    } else {
        format!("#{channel_name}")
    };
    if let Some(thread_root_id) = thread_root_id {
        target.push(':');
        target.push_str(&short_id(thread_root_id));
    }
    target
}

/// Renders one message as an agent-context row:
/// `[target=... msg=... time=... type=...] sender: body`, plus task and
/// attachment details when the query selected them. Requires `id`,
/// `sender_name`, `sender_role`, `body` and `created_at`; `delivery_state`,
/// `task_number`, `task_status` and `attachment_summary` are optional.
pub(crate) fn format_context_message_row(
    row: &SqliteRow,
    target_label: Option<&str>,
    body_limit: usize,
) -> String {
    let id: Uuid = row.get("id");
    let sender_name: String = row.get("sender_name");
    let sender_role: String = row.get("sender_role");
    let body: String = row.get("body");
    let created_at: DateTime<Utc> = row.get("created_at");
    let task_number: Option<i64> = row.try_get("task_number").ok().flatten();
    let task_status: Option<String> = row.try_get("task_status").ok().flatten();
    let delivery_suffix = row
        .try_get::<String, _>("delivery_state")
        .ok()
        .filter(|state| state != "complete")
        .map(|state| format!(" delivery={state}"))
        .unwrap_or_default();
    let target = format_context_message_target(row, target_label);
    let body = compact_message_body(&body, body_limit, id).replace('\n', " ");
    let mut output = format!(
        "[target={} msg={} time={} type={}{}] {}: {}",
        target,
        short_id(id),
        created_at.to_rfc3339(),
        sender_role,
        delivery_suffix,
        sender_name,
        body
    );
    if let Some(task_number) = task_number {
        output.push_str(&format!(
            " [task #{task_number} status={}]",
            task_status.unwrap_or_else(|| "unknown".to_owned())
        ));
    }
    if let Ok(attachment_summary) = row.try_get::<String, _>("attachment_summary") {
        if !attachment_summary.trim().is_empty() {
            output.push_str("\n  attachments:");
            for line in attachment_summary.lines() {
                output.push_str("\n  - ");
                output.push_str(line);
            }
            output.push_str(
                "\n  To inspect an attachment, run attachment-info with its attachment_id.",
            );
        }
    }
    output
}

async fn current_agent_id_from_env(pool: &SqlitePool) -> CommandResult<Option<Uuid>> {
    if let Ok(agent_id) = env::var("LANTOR_AGENT_ID") {
        let agent_id = Uuid::parse_str(agent_id.trim())
            .map_err(|err| format!("invalid LANTOR_AGENT_ID: {err}"))?;
        return sqlx::query_scalar("select id from agents where id = $1")
            .bind(agent_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string);
    }
    if let Ok(handle) = env::var("LANTOR_AGENT_HANDLE") {
        let normalized = handle.trim().trim_start_matches('@');
        if normalized.is_empty() {
            return Ok(None);
        }
        return sqlx::query_scalar("select id from agents where lower(handle) = lower($1)")
            .bind(normalized)
            .fetch_optional(pool)
            .await
            .map_err(to_string);
    }
    Ok(None)
}

pub(crate) async fn agent_context_history_read(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = arg_value(args, "--target")
        .or_else(|| arg_value(args, "--channel"))
        .ok_or_else(|| "history-read requires --target \"#channel[:thread]\"".to_owned())?;
    let limit = parse_context_tool_limit(args, 30, 100)?;
    let thread_override = arg_value(args, "--thread");
    let target = resolve_agent_context_target(pool, &target, thread_override.as_deref()).await?;

    let rows = if let Some(thread_root_id) = target.thread_root_id {
        sqlx::query(&format!(
            r#"
            select
                m.id, m.sender_name, m.sender_role, m.body, m.thread_root_id, m.seq, m.created_at,
                t.number as task_number, t.status as task_status,
                {}
            from messages m
            left join tasks t on t.message_id = m.id
            where m.channel_id = $1
              and (m.id = $2 or m.thread_root_id = $2)
            order by m.seq desc
            limit $3
            "#,
            attachment_summary_sql()
        ))
        .bind(target.channel_id)
        .bind(thread_root_id)
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(to_string)?
    } else {
        sqlx::query(&format!(
            r#"
            select
                m.id, m.sender_name, m.sender_role, m.body, m.thread_root_id, m.seq, m.created_at,
                t.number as task_number, t.status as task_status,
                {}
            from messages m
            left join tasks t on t.message_id = m.id
            where m.channel_id = $1
              and m.thread_root_id is null
            order by m.seq desc
            limit $2
            "#,
            attachment_summary_sql()
        ))
        .bind(target.channel_id)
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(to_string)?
    };

    let mut output = vec![format!(
        "Lantor history for {} ({} message{})",
        target.label,
        rows.len(),
        if rows.len() == 1 { "" } else { "s" }
    )];
    let max_seq = rows
        .iter()
        .map(|row| row.get::<i64, _>("seq"))
        .max()
        .unwrap_or(0);
    for row in rows.into_iter().rev() {
        output.push(format_context_message_row(
            &row,
            Some(&target.label),
            AGENT_CONTEXT_TOOL_MESSAGE_LIMIT,
        ));
    }
    if let Some(agent_id) = current_agent_id_from_env(pool).await? {
        advance_agent_target_watermark(
            pool,
            agent_id,
            Some(target.channel_id),
            target.thread_root_id,
            max_seq,
        )
        .await?;
    }
    Ok(output.join("\n\n"))
}

/// Prints one message in full, so an agent can read past the truncation
/// marker that context rows and inbox previews leave behind.
pub(crate) async fn agent_context_message_read(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let message_ref = arg_value(args, "--message-id")
        .or_else(|| arg_value(args, "--msg"))
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "message-read requires --message-id <uuid-or-prefix>".to_owned())?;
    let prefix = uuid_prefix_hex(&message_ref).ok_or_else(|| {
        "message-read --message-id must be a message UUID or its 8+ hex prefix".to_owned()
    })?;
    let max_chars = parse_context_tool_named_usize(
        args,
        "--max-chars",
        MESSAGE_READ_DEFAULT_CHARS,
        MESSAGE_READ_MAX_CHARS,
    )?;
    let rows = sqlx::query(&format!(
        r#"
        select
            m.id, m.thread_root_id, m.sender_name, m.sender_role, m.body,
            m.delivery_state, m.created_at,
            c.name as channel_name, c.kind as channel_kind,
            t.number as task_number, t.status as task_status,
            (select count(*) from messages r where r.thread_root_id = m.id) as reply_count,
            {}
        from messages m
        join channels c on c.id = m.channel_id
        left join tasks t on t.message_id = m.id
        where substr(lower(hex(m.id)), 1, length($1)) = $1
        limit 2
        "#,
        attachment_summary_sql()
    ))
    .bind(&prefix)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    let row = match rows.as_slice() {
        [row] => row,
        [] => return Err(format!("no message matches {message_ref}")),
        _ => {
            return Err(format!(
                "message reference {message_ref} is ambiguous; pass more of the id"
            ))
        }
    };

    let id: Uuid = row.get("id");
    let body: String = row.get("body");
    let body_chars = body.chars().count();
    let target = format_context_message_target(row, None);
    let mut output = vec![
        format!("Lantor message {id}"),
        format!("target={target}"),
        format!(
            "time={}",
            row.get::<DateTime<Utc>, _>("created_at").to_rfc3339()
        ),
        format!(
            "sender={} type={}",
            row.get::<String, _>("sender_name"),
            row.get::<String, _>("sender_role")
        ),
    ];
    let delivery_state: String = row.get("delivery_state");
    if delivery_state != "complete" {
        output.push(format!("delivery={delivery_state}"));
    }
    match row.get::<Option<Uuid>, _>("thread_root_id") {
        Some(thread_root_id) => output.push(format!("thread_root_id={thread_root_id}")),
        None => {
            let reply_count: i64 = row.get("reply_count");
            if reply_count > 0 {
                output.push(format!(
                    "thread_replies={reply_count} (history-read --target \"{target}:{}\")",
                    short_id(id)
                ));
            }
        }
    }
    if let Some(task_number) = row.get::<Option<i64>, _>("task_number") {
        output.push(format!(
            "task=#{task_number} status={}",
            row.get::<Option<String>, _>("task_status")
                .unwrap_or_else(|| "unknown".to_owned())
        ));
    }
    let body = if body_chars > max_chars {
        compact_chars_middle_with_note(
            &body,
            max_chars,
            "here; pass a larger --max-chars to read them",
        )
    } else {
        body.trim().to_owned()
    };
    output.push(format!("body ({body_chars} chars):\n{body}"));
    let attachment_summary: String = row.get("attachment_summary");
    if !attachment_summary.trim().is_empty() {
        output.push("attachments:".to_owned());
        for line in attachment_summary.lines() {
            output.push(format!("- {line}"));
        }
        output.push(
            "To inspect an attachment, run attachment-info with its attachment_id.".to_owned(),
        );
    }
    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_message_search(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let query = arg_value(args, "--query")
        .or_else(|| arg_value(args, "-q"))
        .ok_or_else(|| "message-search requires --query <text>".to_owned())?;
    let query = query.trim();
    if query.is_empty() {
        return Err("message-search query is empty".to_owned());
    }
    let limit = parse_context_tool_limit(args, 30, 100)?;
    let target = match arg_value(args, "--target").or_else(|| arg_value(args, "--channel")) {
        Some(target) => Some(resolve_agent_context_target(pool, &target, None).await?),
        None => None,
    };
    let pattern = format!("%{}%", escape_like_pattern(query));
    let wiki_channel_filter = target.as_ref().map(|target| target.channel_id);

    let rows = if let Some(target) = target {
        sqlx::query(&format!(
            r#"
            select
                m.id, m.sender_name, m.sender_role, m.body, m.thread_root_id, m.created_at,
                c.name as channel_name, c.kind as channel_kind,
                t.number as task_number, t.status as task_status,
                {}
            from messages m
            join channels c on c.id = m.channel_id
            left join tasks t on t.message_id = m.id
            where m.channel_id = $1
              and lower(m.body) like lower($2) escape '\'
            order by m.created_at desc
            limit $3
            "#,
            attachment_summary_sql()
        ))
        .bind(target.channel_id)
        .bind(&pattern)
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(to_string)?
    } else {
        sqlx::query(&format!(
            r#"
            select
                m.id, m.sender_name, m.sender_role, m.body, m.thread_root_id, m.created_at,
                c.name as channel_name, c.kind as channel_kind,
                t.number as task_number, t.status as task_status,
                {}
            from messages m
            join channels c on c.id = m.channel_id
            left join tasks t on t.message_id = m.id
            where lower(m.body) like lower($1) escape '\'
            order by m.created_at desc
            limit $2
            "#,
            attachment_summary_sql()
        ))
        .bind(&pattern)
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(to_string)?
    };

    let mut output = vec![format!(
        "Lantor message search for {:?} ({} result{})",
        query,
        rows.len(),
        if rows.len() == 1 { "" } else { "s" }
    )];
    for row in rows {
        output.push(format_context_message_row(
            &row,
            None,
            AGENT_CONTEXT_TOOL_MESSAGE_LIMIT,
        ));
    }

    let wiki_rows = if let Some(channel_id) = wiki_channel_filter {
        sqlx::query(
            r#"
            select c.name as channel_name, c.kind as channel_kind,
                   r.id as rev_id, r.author, r.created_at, r.content
            from channel_wiki_heads h
            join channel_wiki_revisions r on r.id = h.head_id
            join channels c on c.id = h.channel_id
            where h.channel_id = $1
              and lower(r.content) like lower($2) escape '\'
            "#,
        )
        .bind(channel_id)
        .bind(&pattern)
        .fetch_all(pool)
        .await
        .map_err(to_string)?
    } else {
        sqlx::query(
            r#"
            select c.name as channel_name, c.kind as channel_kind,
                   r.id as rev_id, r.author, r.created_at, r.content
            from channel_wiki_heads h
            join channel_wiki_revisions r on r.id = h.head_id
            join channels c on c.id = h.channel_id
            where lower(r.content) like lower($1) escape '\'
            order by r.created_at desc
            limit $2
            "#,
        )
        .bind(&pattern)
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(to_string)?
    };
    if !wiki_rows.is_empty() {
        output.push(format!("Channel wiki matches ({}):", wiki_rows.len()));
        for row in wiki_rows {
            let channel_name: String = row.get("channel_name");
            let channel_kind: String = row.get("channel_kind");
            let rev_id: Uuid = row.get("rev_id");
            let author: String = row.get("author");
            let created_at: DateTime<Utc> = row.get("created_at");
            let content: String = row.get("content");
            let label = if channel_kind == "dm" {
                format!("dm:{channel_name}")
            } else {
                format!("#{channel_name}")
            };
            let snippet = content
                .lines()
                .find(|line| line.to_lowercase().contains(&query.to_lowercase()))
                .unwrap_or_default()
                .trim()
                .chars()
                .take(200)
                .collect::<String>();
            output.push(format!(
                "[wiki target={label} rev={} updated={} author={author}] {snippet}\n  Read the full wiki with wiki-read --channel \"{label}\".",
                short_revision_id(rev_id),
                created_at.to_rfc3339(),
            ));
        }
    }
    Ok(output.join("\n\n"))
}

async fn resolve_wiki_channel(
    pool: &SqlitePool,
    args: &[String],
    command: &str,
) -> CommandResult<(Uuid, String)> {
    let channel = arg_value(args, "--channel")
        .or_else(|| arg_value(args, "--target"))
        .ok_or_else(|| format!("{command} requires --channel \"#channel\""))?;
    let (channel_ref, _) = split_context_target(&channel);
    resolve_agent_context_channel(pool, &channel_ref).await
}

async fn resolve_wiki_revision_ref(
    pool: &SqlitePool,
    channel_id: Uuid,
    raw: &str,
) -> CommandResult<Uuid> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("wiki revision reference is empty".to_owned());
    }
    if let Ok(revision_id) = Uuid::parse_str(raw) {
        return Ok(revision_id);
    }
    let pattern = format!("{raw}%");
    let ids: Vec<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from channel_wiki_revisions
        where channel_id = $1 and lower(hex(id)) like replace(lower($2), '-', '')
        limit 2
        "#,
    )
    .bind(channel_id)
    .bind(pattern)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    match ids.as_slice() {
        [id] => Ok(*id),
        [] => Err(format!("unknown wiki revision: {raw}")),
        _ => Err(format!("ambiguous wiki revision prefix: {raw}")),
    }
}

async fn current_agent_wiki_author(pool: &SqlitePool, channel_id: Uuid) -> CommandResult<String> {
    let Some(agent_id) = current_agent_id_from_env(pool).await? else {
        return Ok("owner".to_owned());
    };
    let row = sqlx::query(
        r#"
        select
            a.handle,
            c.kind as channel_kind,
            c.dm_agent_id,
            exists(
                select 1 from channel_members cm
                where cm.channel_id = $2 and cm.agent_id = a.id
            ) as is_member
        from agents a
        join channels c on c.id = $2
        where a.id = $1
        "#,
    )
    .bind(agent_id)
    .bind(channel_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?
    .ok_or_else(|| "current agent or channel no longer exists".to_owned())?;
    let handle: String = row.get("handle");
    let channel_kind: String = row.get("channel_kind");
    let dm_agent_id: Option<Uuid> = row.get("dm_agent_id");
    let is_member: bool = row.get("is_member");
    let allowed = match channel_kind.as_str() {
        "dm" => dm_agent_id == Some(agent_id),
        _ => is_member,
    };
    if !allowed {
        return Err(format!(
            "@{handle} is not a member of this channel; only channel members and the owner may edit its wiki"
        ));
    }
    Ok(format!("@{handle}"))
}

fn format_wiki_revision_summary(revision: &ChannelWikiRevision, is_head: bool) -> String {
    let mut line = format!(
        "rev {}{} parent={} author={} time={} size={}B",
        short_revision_id(revision.id),
        if is_head { " [head]" } else { "" },
        revision
            .parent_id
            .map(short_revision_id)
            .unwrap_or_else(|| "none".to_owned()),
        revision.author,
        revision.created_at.to_rfc3339(),
        revision.content.len(),
    );
    if !revision.note.trim().is_empty() {
        line.push_str(&format!(" note: {}", revision.note.trim()));
    }
    line
}

pub(crate) async fn agent_context_wiki_read(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let (channel_id, channel_label) = resolve_wiki_channel(pool, args, "wiki-read").await?;
    let Some(head) = load_channel_wiki_head(pool, channel_id).await? else {
        return Ok(format!(
            "{channel_label} has no wiki yet. Create one with wiki-write --channel \"{channel_label}\" --file <markdown-path> --note \"<one-line reason>\"."
        ));
    };
    Ok(format!(
        "Channel wiki for {channel_label}\n{}\nTo update: wiki-write --channel \"{channel_label}\" --parent {} --file <markdown-path> --note \"<one-line reason>\"\n\n{}",
        format_wiki_revision_summary(&head, true),
        short_revision_id(head.id),
        head.content.trim(),
    ))
}

pub(crate) async fn agent_context_wiki_write(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let (channel_id, channel_label) = resolve_wiki_channel(pool, args, "wiki-write").await?;
    let content = match (arg_value(args, "--file"), arg_value(args, "--content")) {
        (Some(_), Some(_)) => {
            return Err("wiki-write accepts --file or --content, not both".to_owned())
        }
        (Some(path), None) => fs::read_to_string(Path::new(&path))
            .map_err(|err| format!("failed to read {path}: {err}"))?,
        (None, Some(content)) => content,
        (None, None) => {
            return Err(
                "wiki-write requires the new full wiki content via --file <markdown-path> or --content <text>"
                    .to_owned(),
            )
        }
    };
    let note = arg_value(args, "--note").unwrap_or_default();
    let author = current_agent_wiki_author(pool, channel_id).await?;
    let parent_id = match arg_value(args, "--parent") {
        Some(parent) => Some(resolve_wiki_revision_ref(pool, channel_id, &parent).await?),
        None => None,
    };
    if parent_id.is_none() {
        if let Some(head) = load_channel_wiki_head(pool, channel_id).await? {
            return Err(format!(
                "{channel_label} already has a wiki at rev {}; pass --parent {} (re-read with wiki-read first, then merge your edit into the latest content)",
                short_revision_id(head.id),
                short_revision_id(head.id),
            ));
        }
    }
    match publish_channel_wiki_revision(pool, channel_id, parent_id, &content, &author, &note)
        .await?
    {
        ChannelWikiPublishOutcome::Published(revision) => {
            announce_channel_wiki_publish(pool, channel_id, &revision).await;
            Ok(format!(
                "Published wiki rev {} for {channel_label} ({} bytes, limit {}). Agents will see this revision announced on their next wake in this channel.",
                short_revision_id(revision.id),
                revision.content.len(),
                CHANNEL_WIKI_MAX_BYTES,
            ))
        }
        ChannelWikiPublishOutcome::Conflict(head) => Err(format!(
            "wiki head moved: current head is now rev {} ({}). Re-read with wiki-read --channel \"{channel_label}\", merge your edit into the latest content, then retry with --parent {}.",
            short_revision_id(head.id),
            format_wiki_revision_summary(&head, true),
            short_revision_id(head.id),
        )),
    }
}

pub(crate) async fn agent_context_wiki_log(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let (channel_id, channel_label) = resolve_wiki_channel(pool, args, "wiki-log").await?;
    let limit = parse_context_tool_limit(args, 10, 50)?;
    let head_id = load_channel_wiki_head(pool, channel_id)
        .await?
        .map(|head| head.id);
    let revisions = list_channel_wiki_revisions(pool, channel_id, limit).await?;
    if revisions.is_empty() {
        return Ok(format!("{channel_label} has no wiki revisions."));
    }
    let mut output = vec![format!(
        "Wiki revision log for {channel_label} ({} revision{}, newest first):",
        revisions.len(),
        if revisions.len() == 1 { "" } else { "s" }
    )];
    for revision in &revisions {
        output.push(format_wiki_revision_summary(
            revision,
            head_id == Some(revision.id),
        ));
    }
    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_attachment_info(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let raw_id = arg_value(args, "--attachment-id")
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "attachment-info requires --attachment-id <uuid>".to_owned())?;
    let attachment_id =
        Uuid::parse_str(raw_id.trim()).map_err(|err| format!("invalid attachment id: {err}"))?;
    let row = sqlx::query(
        r#"
        select
            ma.id,
            ma.message_id,
            ma.original_name,
            ma.mime_type,
            ma.size_bytes,
            ma.storage_path,
            ma.created_at,
            m.channel_id,
            m.thread_root_id,
            c.name as channel_name,
            c.kind as channel_kind
        from message_attachments ma
        join messages m on m.id = ma.message_id
        join channels c on c.id = m.channel_id
        where ma.id = $1
        "#,
    )
    .bind(attachment_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?
    .ok_or_else(|| format!("attachment {attachment_id} does not exist"))?;

    let mime_type: String = row.get("mime_type");
    let storage_path: String = row.get("storage_path");
    let exists = PathBuf::from(&storage_path).exists();
    let channel_name: String = row.get("channel_name");
    let channel_kind: String = row.get("channel_kind");
    let surface = if channel_kind == "dm" {
        format!("dm:{channel_name}")
    } else {
        format!("#{channel_name}")
    };
    let mut output = vec![
        format!("Lantor attachment {}", row.get::<Uuid, _>("id")),
        format!("message_id={}", row.get::<Uuid, _>("message_id")),
        format!("surface={surface}"),
        format!("name=\"{}\"", row.get::<String, _>("original_name")),
        format!("mime={mime_type}"),
        format!("size={}", format_attachment_size(row.get("size_bytes"))),
        format!("local_path=\"{storage_path}\""),
        format!("file_exists={exists}"),
    ];
    if mime_type.starts_with("image/") {
        output.push(
            "vision_hint=This is an image attachment. Inspect local_path directly with your runtime's file/vision support before answering visual UI questions."
                .to_owned(),
        );
    }
    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_agent_inspect(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = arg_value(args, "--target")
        .or_else(|| arg_value(args, "--agent"))
        .ok_or_else(|| "agent-inspect requires --target @handle".to_owned())?;
    let agent_id = resolve_agent_by_handle(pool, &target).await?;
    let agent = sqlx::query(
        r#"
        select handle, display_name, role, status, runtime, model, reasoning_effort, service_tier,
               execution_mode, avatar, description, working_directory, daily_budget_micros
        from agents
        where id = $1
        "#,
    )
    .bind(agent_id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;
    let handle: String = agent.get("handle");
    let mut output = vec![
        format!("Agent @{handle}"),
        format!("display_name={}", agent.get::<String, _>("display_name")),
        format!("role={}", agent.get::<String, _>("role")),
        format!("status={}", agent.get::<String, _>("status")),
        format!(
            "runtime={}/{}",
            agent.get::<String, _>("runtime"),
            agent.get::<String, _>("model")
        ),
        {
            let runtime = agent.get::<String, _>("runtime");
            let reasoning_effort = agent.get::<String, _>("reasoning_effort");
            if runtime.eq_ignore_ascii_case("claude") {
                let effort = if reasoning_effort.trim().is_empty() {
                    "default".to_owned()
                } else {
                    reasoning_effort
                };
                format!("claude_options=effort:{effort}")
            } else if runtime.eq_ignore_ascii_case("antigravity") {
                let effort = if reasoning_effort.trim().is_empty() {
                    "default".to_owned()
                } else {
                    reasoning_effort
                };
                let execution_mode = agent.get::<String, _>("execution_mode");
                if execution_mode.trim().is_empty() {
                    format!("antigravity_options=effort:{effort}")
                } else {
                    format!("antigravity_options=effort:{effort} mode:{execution_mode}")
                }
            } else {
                format!(
                    "codex_options=reasoning_effort:{} service_tier:{}",
                    reasoning_effort,
                    agent.get::<String, _>("service_tier")
                )
            }
        },
        format!("description={}", agent.get::<String, _>("description")),
        format!(
            "working_directory={}",
            agent.get::<String, _>("working_directory")
        ),
        format!(
            "daily_budget=${:.4}",
            agent.get::<i64, _>("daily_budget_micros") as f64 / 1_000_000.0
        ),
    ];

    let runs = sqlx::query(
        r#"
        select status, command, input_tokens, output_tokens, cost_micros, started_at, stopped_at
        from agent_runs
        where agent_id = $1
        order by started_at desc
        limit 5
        "#,
    )
    .bind(agent_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    if !runs.is_empty() {
        output.push("recent_runs:".to_owned());
        for row in runs {
            let started_at: DateTime<Utc> = row.get("started_at");
            let stopped_at: Option<DateTime<Utc>> = row.get("stopped_at");
            output.push(format!(
                "- {} status={} tokens={}/{} cost=${:.4} command=\"{}\" stopped={}",
                started_at.to_rfc3339(),
                row.get::<String, _>("status"),
                row.get::<i64, _>("input_tokens"),
                row.get::<i64, _>("output_tokens"),
                row.get::<i64, _>("cost_micros") as f64 / 1_000_000.0,
                compact_chars_middle(&row.get::<String, _>("command"), 120).replace('"', "\\\""),
                stopped_at
                    .map(|value| value.to_rfc3339())
                    .unwrap_or_else(|| "active".to_owned())
            ));
        }
    }

    let work_items = sqlx::query(
        r#"
        select source_kind, title, status, created_at, updated_at
        from agent_work_items
        where agent_id = $1
        order by created_at desc
        limit 5
        "#,
    )
    .bind(agent_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    if !work_items.is_empty() {
        output.push("recent_requests:".to_owned());
        for row in work_items {
            let created_at: DateTime<Utc> = row.get("created_at");
            output.push(format!(
                "- {} [{}] {} status={}",
                created_at.to_rfc3339(),
                row.get::<String, _>("source_kind"),
                compact_chars_middle(&row.get::<String, _>("title"), 120).replace('\n', " "),
                row.get::<String, _>("status")
            ));
        }
    }

    let activities = sqlx::query(
        r#"
        select phase, status, summary, created_at
        from agent_activities
        where agent_id = $1 or agent_handle = $2
        order by created_at desc
        limit 5
        "#,
    )
    .bind(agent_id)
    .bind(&handle)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    if !activities.is_empty() {
        output.push("recent_activity:".to_owned());
        for row in activities {
            let created_at: DateTime<Utc> = row.get("created_at");
            output.push(format!(
                "- {} {}:{} {}",
                created_at.to_rfc3339(),
                row.get::<String, _>("phase"),
                row.get::<String, _>("status"),
                compact_chars_middle(&row.get::<String, _>("summary"), 120).replace('\n', " ")
            ));
        }
    }

    Ok(output.join("\n"))
}

async fn resolve_agent_run_id(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_ref: &str,
) -> CommandResult<Uuid> {
    let run_ref = run_ref.trim();
    if run_ref.is_empty() {
        return Err("run-read requires --run-id <uuid-or-prefix>".to_owned());
    }
    if let Ok(run_id) = Uuid::parse_str(run_ref) {
        let exists: bool = sqlx::query_scalar(
            "select exists(select 1 from agent_runs where id = $1 and agent_id = $2)",
        )
        .bind(run_id)
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(to_string)?;
        if exists {
            return Ok(run_id);
        }
        return Err(format!("unknown run id for this agent: {run_ref}"));
    }

    let rows = sqlx::query(
        r#"
        select id
        from agent_runs
        where agent_id = $1
        order by started_at desc
        limit 200
        "#,
    )
    .bind(agent_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    let matches = rows
        .into_iter()
        .filter_map(|row| {
            let id: Uuid = row.get("id");
            id.to_string().starts_with(run_ref).then_some(id)
        })
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [run_id] => Ok(*run_id),
        [] => Err(format!("unknown run id prefix for this agent: {run_ref}")),
        _ => Err(format!("ambiguous run id prefix for this agent: {run_ref}")),
    }
}

pub(crate) async fn agent_context_run_read(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_inbox_target(pool, args)
        .await
        .map_err(|err| err.replace("inbox commands", "run-read"))?;
    let run_ref = arg_value(args, "--run-id")
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "run-read requires --run-id <uuid-or-prefix>".to_owned())?;
    let run_id = resolve_agent_run_id(pool, target.id, &run_ref).await?;
    let limit = parse_context_tool_limit(args, 8, 30)?;
    let log_limit = parse_context_tool_named_usize(args, "--log-limit", 8_000, 64_000)?;

    let row = sqlx::query(
        r#"
        select
            r.status,
            r.command,
            r.working_directory,
            r.log,
            r.input_tokens,
            r.output_tokens,
            r.cost_micros,
            r.started_at,
            r.stopped_at,
            w.id as work_item_id,
            w.source_kind,
            w.title as work_title,
            w.context as work_context,
            w.status as work_status,
            w.channel_id,
            w.thread_root_id,
            c.name as channel_name,
            c.kind as channel_kind
        from agent_runs r
        left join agent_work_items w on w.id = r.work_item_id
        left join channels c on c.id = w.channel_id
        where r.id = $1 and r.agent_id = $2
        "#,
    )
    .bind(run_id)
    .bind(target.id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;

    let started_at: DateTime<Utc> = row.get("started_at");
    let stopped_at: Option<DateTime<Utc>> = row.get("stopped_at");
    let mut output = vec![
        format!("Lantor run {} for @{}", short_id(run_id), target.handle),
        format!("run_id={run_id}"),
        format!(
            "status={} tokens={}/{} cost=${:.4}",
            row.get::<String, _>("status"),
            row.get::<i64, _>("input_tokens"),
            row.get::<i64, _>("output_tokens"),
            row.get::<i64, _>("cost_micros") as f64 / 1_000_000.0
        ),
        format!(
            "started_at={} stopped_at={}",
            started_at.to_rfc3339(),
            stopped_at
                .map(|value| value.to_rfc3339())
                .unwrap_or_else(|| "active".to_owned())
        ),
        format!(
            "command=\"{}\"",
            compact_chars_middle(&row.get::<String, _>("command"), 240).replace('"', "\\\"")
        ),
        format!(
            "working_directory={}",
            row.get::<String, _>("working_directory")
        ),
    ];

    let work_item_id: Option<Uuid> = row.get("work_item_id");
    if let Some(work_item_id) = work_item_id {
        output.push("work_item:".to_owned());
        output.push(format!(
            "- id={} source_kind={} status={} title={}",
            work_item_id,
            row.get::<String, _>("source_kind"),
            row.get::<String, _>("work_status"),
            compact_chars_middle(&row.get::<String, _>("work_title"), 240).replace('\n', " ")
        ));
        let channel_name: Option<String> = row.get("channel_name");
        let channel_kind: Option<String> = row.get("channel_kind");
        let thread_root_id: Option<Uuid> = row.get("thread_root_id");
        if let Some(channel_name) = channel_name {
            let target_label = if channel_kind.as_deref() == Some("dm") {
                format!("dm:{channel_name}")
            } else {
                format!("#{channel_name}")
            };
            let target_with_thread = if let Some(thread_root_id) = thread_root_id {
                format!("{target_label}:{}", short_id(thread_root_id))
            } else {
                target_label
            };
            output.push(format!("- surface={target_with_thread}"));
            output.push(format!(
                "history_hint=\"$LANTOR_CONTEXT_TOOL\" --agent-context-tool history-read --target {:?} --limit 30",
                target_with_thread
            ));
        }
        let context: String = row.get("work_context");
        if !context.trim().is_empty() {
            output.push("work_item_context:".to_owned());
            output.push(compact_chars_middle(&context, 4_000));
        }
    }

    let run_prefix = format!("{run_id}:%");
    let messages = sqlx::query(
        r#"
        select
            m.id,
            m.sender_name,
            m.sender_role,
            m.body,
            m.created_at,
            m.thread_root_id,
            c.name as channel_name,
            c.kind as channel_kind,
            null as task_number,
            null as task_status
        from messages m
        join channels c on c.id = m.channel_id
        where m.sender_agent_id = $1
          and m.stream_key like $2
          and trim(m.body) <> ''
        order by m.created_at asc
        limit $3
        "#,
    )
    .bind(target.id)
    .bind(&run_prefix)
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    if !messages.is_empty() {
        output.push("visible_messages:".to_owned());
        for row in messages {
            output.push(format_context_message_row(
                &row,
                None,
                AGENT_CONTEXT_TOOL_MESSAGE_LIMIT,
            ));
        }
    }

    let activities = sqlx::query(
        r#"
        select phase, status, title, detail, created_at
        from agent_activities
        where run_id = $1
        order by created_at asc
        limit $2
        "#,
    )
    .bind(run_id)
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    if !activities.is_empty() {
        output.push("activities:".to_owned());
        for row in activities {
            let created_at: DateTime<Utc> = row.get("created_at");
            let title: String = row.get("title");
            let detail: String = row.get("detail");
            let detail = if detail.trim().is_empty() {
                String::new()
            } else {
                format!(
                    ": {}",
                    compact_chars_middle(&detail, AGENT_CONTEXT_TOOL_MESSAGE_LIMIT)
                        .replace('\n', " ")
                )
            };
            output.push(format!(
                "- {} {}:{} {}{}",
                created_at.to_rfc3339(),
                row.get::<String, _>("phase"),
                row.get::<String, _>("status"),
                compact_chars_middle(&title, 160).replace('\n', " "),
                detail
            ));
        }
    }

    let log: String = row.get("log");
    if !log.trim().is_empty() && log_limit > 0 {
        output.push(format!("log_tail_chars={log_limit}:"));
        output.push(tail_chars(&log, log_limit));
    }

    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_artifact_read_in_pool(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let raw_id = arg_value(args, "--artifact-id")
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "artifact-read requires --artifact-id <uuid>".to_owned())?;
    let artifact_id =
        Uuid::parse_str(raw_id.trim()).map_err(|err| format!("invalid artifact id: {err}"))?;
    let artifact = load_artifact(pool, artifact_id).await?;
    Ok(format!(
        "Lantor artifact {}\nkind={}\ntitle={}\nsummary={}\nmessage_id={}\nchannel_id={}\nthread_root_id={}\ncreator=@{}\nmetadata={}\n\n{}",
        artifact.id,
        artifact.kind,
        artifact.title,
        artifact.summary,
        artifact.message_id,
        artifact.channel_id,
        artifact
            .thread_root_id
            .map(|value| value.to_string())
            .unwrap_or_else(|| "none".to_owned()),
        artifact.creator_agent_handle.unwrap_or_else(|| "unknown".to_owned()),
        artifact.metadata,
        artifact.content
    ))
}

async fn resolve_agent_workspace_target(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<AgentWorkspaceTarget> {
    let explicit_target = arg_value(args, "--target").or_else(|| arg_value(args, "--agent"));
    let row = if let Some(target) = explicit_target {
        let agent_id = resolve_agent_by_handle(pool, &target).await?;
        sqlx::query("select id, handle, working_directory from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?
    } else if let Ok(agent_id) = env::var("LANTOR_AGENT_ID") {
        let agent_id = Uuid::parse_str(agent_id.trim())
            .map_err(|err| format!("invalid LANTOR_AGENT_ID: {err}"))?;
        sqlx::query("select id, handle, working_directory from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?
    } else if let Ok(handle) = env::var("LANTOR_AGENT_HANDLE") {
        let agent_id = resolve_agent_by_handle(pool, &handle).await?;
        sqlx::query("select id, handle, working_directory from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?
    } else {
        return Err("workspace commands require --target @handle or LANTOR_AGENT_ID".to_owned());
    };

    Ok(AgentWorkspaceTarget {
        id: row.get("id"),
        handle: row.get("handle"),
        working_directory: row.get("working_directory"),
    })
}

fn workspace_path(target: &AgentWorkspaceTarget) -> CommandResult<PathBuf> {
    let working_directory = target.working_directory.trim();
    if working_directory.is_empty() {
        return Err(format!(
            "@{} has no working_directory configured",
            target.handle
        ));
    }
    Ok(PathBuf::from(working_directory))
}

async fn resolve_agent_inbox_target(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<AgentInboxTarget> {
    let explicit_target = arg_value(args, "--target").or_else(|| arg_value(args, "--agent"));
    let row = if let Some(target) = explicit_target {
        let agent_id = resolve_agent_by_handle(pool, &target).await?;
        sqlx::query("select id, handle from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?
    } else if let Ok(agent_id) = env::var("LANTOR_AGENT_ID") {
        let agent_id = Uuid::parse_str(agent_id.trim())
            .map_err(|err| format!("invalid LANTOR_AGENT_ID: {err}"))?;
        sqlx::query("select id, handle from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?
    } else if let Ok(handle) = env::var("LANTOR_AGENT_HANDLE") {
        let agent_id = resolve_agent_by_handle(pool, &handle).await?;
        sqlx::query("select id, handle from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?
    } else {
        return Err("inbox commands require --target @handle or LANTOR_AGENT_ID".to_owned());
    };

    Ok(AgentInboxTarget {
        id: row.get("id"),
        handle: row.get("handle"),
    })
}

fn parse_inbox_states(args: &[String]) -> CommandResult<(String, Vec<String>)> {
    let state = arg_value(args, "--state").unwrap_or_else(|| "active".to_owned());
    let normalized = state.trim().to_ascii_lowercase();
    let states = match normalized.as_str() {
        "active" => vec!["unread".to_owned(), "processing".to_owned()],
        "unread" => vec!["unread".to_owned()],
        "processing" => vec!["processing".to_owned()],
        "archived" | "done" => vec!["archived".to_owned()],
        "all" => vec![
            "unread".to_owned(),
            "processing".to_owned(),
            "archived".to_owned(),
        ],
        other => {
            return Err(format!(
                "invalid inbox --state {other:?}; expected active, unread, processing, archived, or all"
            ));
        }
    };
    Ok((normalized, states))
}

fn inbox_surface_label(
    channel_name: Option<&str>,
    channel_kind: Option<&str>,
    thread_root_id: Option<Uuid>,
) -> String {
    match (channel_kind, channel_name, thread_root_id) {
        (Some("dm"), Some(name), Some(thread_root_id)) => {
            format!("dm:{name}:{}", short_id(thread_root_id))
        }
        (Some("dm"), Some(name), None) => format!("dm:{name}"),
        (_, Some(name), Some(thread_root_id)) => format!("#{name}:{}", short_id(thread_root_id)),
        (_, Some(name), None) => format!("#{name}"),
        _ => "unknown".to_owned(),
    }
}

fn inbox_history_target(channel_id: Uuid, thread_root_id: Option<Uuid>) -> String {
    if let Some(thread_root_id) = thread_root_id {
        format!("{channel_id}:{}", short_id(thread_root_id))
    } else {
        channel_id.to_string()
    }
}

async fn resolve_inbox_item_id(
    pool: &SqlitePool,
    agent_id: Uuid,
    raw_id: &str,
) -> CommandResult<Uuid> {
    let raw_id = raw_id.trim().trim_start_matches("inbox:");
    if raw_id.is_empty() {
        return Err("inbox id is empty".to_owned());
    }
    if let Ok(inbox_id) = Uuid::parse_str(raw_id) {
        let exists: Option<Uuid> =
            sqlx::query_scalar("select id from agent_inbox_items where id = $1 and agent_id = $2")
                .bind(inbox_id)
                .bind(agent_id)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?;
        return exists.ok_or_else(|| format!("inbox item {inbox_id} is not visible to this agent"));
    }

    let rows = sqlx::query_scalar::<_, Uuid>(
        r#"
        select id
        from agent_inbox_items
        where agent_id = $1 and lower(hex(id)) like replace(lower($2), '-', '')
        order by created_at desc
        limit 2
        "#,
    )
    .bind(agent_id)
    .bind(format!("{raw_id}%"))
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    match rows.as_slice() {
        [id] => Ok(*id),
        [] => Err(format!("unknown inbox item id prefix: {raw_id}")),
        _ => Err(format!("ambiguous inbox item id prefix: {raw_id}")),
    }
}

fn memory_path(workspace: &Path) -> PathBuf {
    workspace.join("MEMORY.md")
}

fn file_summary(path: &Path) -> String {
    match fs::metadata(path) {
        Ok(metadata) => {
            if metadata.is_dir() {
                "dir".to_owned()
            } else if metadata.is_file() {
                format!("file bytes={}", metadata.len())
            } else {
                "other".to_owned()
            }
        }
        Err(err) => format!("missing error={}", err),
    }
}

fn should_skip_workspace_entry(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    matches!(
        name,
        ".git" | "node_modules" | "target" | "dist" | ".next" | ".turbo"
    )
}

fn collect_workspace_entries(
    root: &Path,
    current: &Path,
    depth: usize,
    max_depth: usize,
    limit: usize,
    entries: &mut Vec<String>,
) {
    if entries.len() >= limit || depth > max_depth {
        return;
    }
    let Ok(read_dir) = fs::read_dir(current) else {
        return;
    };
    let mut children = read_dir
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    children.sort_by(|left, right| {
        left.file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .cmp(
                right
                    .file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default(),
            )
    });
    for child in children {
        if entries.len() >= limit {
            return;
        }
        if should_skip_workspace_entry(&child) {
            continue;
        }
        let relative = child.strip_prefix(root).unwrap_or(&child);
        let is_dir = child.is_dir();
        entries.push(format!(
            "- {}{} ({})",
            relative.display(),
            if is_dir { "/" } else { "" },
            file_summary(&child)
        ));
        if is_dir && depth < max_depth {
            collect_workspace_entries(root, &child, depth + 1, max_depth, limit, entries);
        }
    }
}

pub(crate) async fn agent_context_workspace_info(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_workspace_target(pool, args).await?;
    let workspace = workspace_path(&target)?;
    let memory = memory_path(&workspace);
    let cwd = env::current_dir()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|err| format!("unavailable: {err}"));
    let mut output = vec![
        format!("Lantor workspace for @{}", target.handle),
        format!("agent_id={}", target.id),
        format!("working_directory=\"{}\"", workspace.display()),
        format!("context_tool_cwd=\"{}\"", cwd.replace('"', "\\\"")),
        format!("workspace_exists={}", workspace.exists()),
        format!("workspace_kind={}", file_summary(&workspace)),
        format!("memory_path=\"{}\"", memory.display()),
        format!("memory_exists={}", memory.exists()),
        format!("memory_kind={}", file_summary(&memory)),
    ];

    if workspace.exists() && workspace.is_dir() {
        let mut entries = Vec::new();
        collect_workspace_entries(&workspace, &workspace, 1, 1, 12, &mut entries);
        if !entries.is_empty() {
            output.push("top_level_entries:".to_owned());
            output.extend(entries);
        }
    }
    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_memory_read(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_workspace_target(pool, args).await?;
    let workspace = workspace_path(&target)?;
    let memory = memory_path(&workspace);
    if !memory.exists() {
        return Ok(format!(
            "Lantor MEMORY.md for @{}\nmemory_path=\"{}\"\nmemory_exists=false",
            target.handle,
            memory.display()
        ));
    }
    let metadata = fs::metadata(&memory).map_err(to_string)?;
    if !metadata.is_file() {
        return Err(format!(
            "MEMORY.md is not a regular file: {}",
            memory.display()
        ));
    }
    let limit = parse_context_tool_usize_limit(args, 16 * 1024, 64 * 1024)?;
    let compacted = read_compact_memory_file(&memory, metadata.len(), limit)?;
    Ok(format!(
        "Lantor MEMORY.md for @{}\nmemory_path=\"{}\"\nbytes={}\nchars_returned={}\n\n{}",
        target.handle,
        memory.display(),
        metadata.len(),
        compacted.chars().count(),
        compacted
    ))
}

pub(crate) async fn agent_context_workspace_list(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_workspace_target(pool, args).await?;
    let workspace = workspace_path(&target)?;
    if !workspace.exists() {
        return Ok(format!(
            "Lantor workspace list for @{}\nworking_directory=\"{}\"\nworkspace_exists=false",
            target.handle,
            workspace.display()
        ));
    }
    if !workspace.is_dir() {
        return Err(format!(
            "working_directory is not a directory: {}",
            workspace.display()
        ));
    }
    let limit = parse_context_tool_usize_limit(args, 80, 500)?;
    let max_depth = arg_value(args, "--max-depth")
        .map(|value| {
            value
                .parse::<usize>()
                .map(|parsed| parsed.clamp(1, 5))
                .map_err(|_| format!("invalid --max-depth value: {value}"))
        })
        .transpose()?
        .unwrap_or(2);
    let mut entries = Vec::new();
    collect_workspace_entries(&workspace, &workspace, 1, max_depth, limit, &mut entries);
    let mut output = vec![format!(
        "Lantor workspace list for @{}\nworking_directory=\"{}\"\nmax_depth={} limit={} returned={}",
        target.handle,
        workspace.display(),
        max_depth,
        limit,
        entries.len()
    )];
    output.extend(entries);
    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_inbox_list(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_inbox_target(pool, args).await?;
    let (state_label, states) = parse_inbox_states(args)?;
    let limit = parse_context_tool_limit(args, 20, 100)?;
    let state_placeholders = (0..states.len())
        .map(|index| format!("${}", index + 2))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        r#"
        select
            i.id,
            i.kind,
            i.priority,
            i.state,
            i.title,
            i.body_preview,
            i.channel_id,
            c.name as channel_name,
            c.kind as channel_kind,
            i.thread_root_id,
            i.source_message_id,
            i.task_id,
            i.work_item_id,
            i.created_at,
            i.updated_at
        from agent_inbox_items i
        left join channels c on c.id = i.channel_id
        where i.agent_id = $1
          and i.state in ({state_placeholders})
        order by
            case i.state when 'processing' then 0 when 'unread' then 1 else 2 end,
            i.priority desc,
            i.created_at asc
        limit ${limit_param}
        "#,
        limit_param = states.len() + 2
    );
    let mut query = sqlx::query(&sql).bind(target.id);
    for state in &states {
        query = query.bind(state);
    }
    let rows = query.bind(limit).fetch_all(pool).await.map_err(to_string)?;

    let mut output = vec![format!(
        "Lantor inbox for @{}\nstate={} limit={} returned={}",
        target.handle,
        state_label,
        limit,
        rows.len()
    )];
    if rows.is_empty() {
        output.push("No matching inbox items.".to_owned());
        return Ok(output.join("\n"));
    }

    for row in rows {
        let id: Uuid = row.get("id");
        let created_at: DateTime<Utc> = row.get("created_at");
        let channel_name: Option<String> = row.get("channel_name");
        let channel_kind: Option<String> = row.get("channel_kind");
        let thread_root_id: Option<Uuid> = row.get("thread_root_id");
        let surface = inbox_surface_label(
            channel_name.as_deref(),
            channel_kind.as_deref(),
            thread_root_id,
        );
        let preview = compact_chars_middle(row.get::<String, _>("body_preview").trim(), 240)
            .replace('\n', "\n  ");
        let mut line = format!(
            "- {} kind={} state={} priority={} target={} created={} title={:?}",
            short_id(id),
            row.get::<String, _>("kind"),
            row.get::<String, _>("state"),
            row.get::<i32, _>("priority"),
            surface,
            created_at.to_rfc3339(),
            row.get::<String, _>("title")
        );
        if let Some(source_message_id) = row.get::<Option<Uuid>, _>("source_message_id") {
            line.push_str(&format!(" source_message={}", short_id(source_message_id)));
        }
        if let Some(task_id) = row.get::<Option<Uuid>, _>("task_id") {
            line.push_str(&format!(" task_id={}", short_id(task_id)));
        }
        if let Some(work_item_id) = row.get::<Option<Uuid>, _>("work_item_id") {
            line.push_str(&format!(" work_item={}", short_id(work_item_id)));
        }
        if !preview.is_empty() {
            line.push_str(&format!("\n  preview: {preview}"));
        }
        line.push_str(&format!(
            "\n  read: \"$LANTOR_CONTEXT_TOOL\" --agent-context-tool inbox-read --inbox-id {}",
            short_id(id)
        ));
        output.push(line);
    }

    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_inbox_read(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_inbox_target(pool, args).await?;
    let raw_id = arg_value(args, "--inbox-id")
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "inbox-read requires --inbox-id <uuid-or-prefix>".to_owned())?;
    let inbox_id = resolve_inbox_item_id(pool, target.id, &raw_id).await?;
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        update agent_inbox_items
        set state = case when state = 'archived' then state else 'processing' end,
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where id = $1 and agent_id = $2
        "#,
    )
    .bind(inbox_id)
    .bind(target.id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "inbox_read",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;

    let row = sqlx::query(&format!(
        r#"
        select
            i.id,
            i.kind,
            i.priority,
            i.state,
            i.title,
            i.body_preview,
            i.payload,
            i.channel_id,
            c.name as channel_name,
            c.kind as channel_kind,
            i.thread_root_id,
            i.source_message_id,
            i.task_id,
            i.work_item_id,
            i.created_at,
            i.updated_at,
            m.sender_name as source_sender_name,
            m.sender_role as source_sender_role,
            m.body as source_body,
            m.created_at as source_created_at,
            {}
        from agent_inbox_items i
        left join channels c on c.id = i.channel_id
        left join messages m on m.id = i.source_message_id
        where i.id = $1 and i.agent_id = $2
        "#,
        attachment_summary_sql()
    ))
    .bind(inbox_id)
    .bind(target.id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;

    let channel_name: Option<String> = row.get("channel_name");
    let channel_kind: Option<String> = row.get("channel_kind");
    let thread_root_id: Option<Uuid> = row.get("thread_root_id");
    let surface = inbox_surface_label(
        channel_name.as_deref(),
        channel_kind.as_deref(),
        thread_root_id,
    );
    let payload: Value = row.get("payload");
    let payload = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_owned());
    let body_preview = compact_chars_middle(row.get::<String, _>("body_preview").trim(), 1200);
    let mut output = vec![
        format!("Lantor inbox item {}", row.get::<Uuid, _>("id")),
        format!("agent=@{}", target.handle),
        format!("short_id={}", short_id(inbox_id)),
        format!("kind={}", row.get::<String, _>("kind")),
        format!("state={}", row.get::<String, _>("state")),
        format!("priority={}", row.get::<i32, _>("priority")),
        format!("target={surface}"),
        format!("title={:?}", row.get::<String, _>("title")),
        format!(
            "created_at={}",
            row.get::<DateTime<Utc>, _>("created_at").to_rfc3339()
        ),
    ];
    if let Some(channel_id) = row.get::<Option<Uuid>, _>("channel_id") {
        output.push(format!("channel_id={channel_id}"));
    }
    if let Some(thread_root_id) = thread_root_id {
        output.push(format!("thread_root_id={thread_root_id}"));
    }
    if let Some(source_message_id) = row.get::<Option<Uuid>, _>("source_message_id") {
        output.push(format!("source_message_id={source_message_id}"));
    }
    if let Some(task_id) = row.get::<Option<Uuid>, _>("task_id") {
        output.push(format!("task_id={task_id}"));
    }
    if let Some(work_item_id) = row.get::<Option<Uuid>, _>("work_item_id") {
        output.push(format!("work_item_id={work_item_id}"));
    }
    if !body_preview.is_empty() {
        output.push(format!("preview:\n{body_preview}"));
    }
    if let (Some(source_body), Some(source_message_id)) = (
        row.get::<Option<String>, _>("source_body"),
        row.get::<Option<Uuid>, _>("source_message_id"),
    ) {
        let source_sender = row
            .get::<Option<String>, _>("source_sender_name")
            .unwrap_or_else(|| "unknown".to_owned());
        let source_role = row
            .get::<Option<String>, _>("source_sender_role")
            .unwrap_or_else(|| "unknown".to_owned());
        let source_created = row
            .get::<Option<DateTime<Utc>>, _>("source_created_at")
            .map(|created| created.to_rfc3339())
            .unwrap_or_else(|| "unknown".to_owned());
        let mut source_message = format!(
            "source_message:\n  sender={}({})\n  created_at={}\n  body:\n{}",
            source_sender,
            source_role,
            source_created,
            compact_message_body(
                &source_body,
                AGENT_CONTEXT_TOOL_MESSAGE_LIMIT,
                source_message_id
            )
        );
        let attachment_summary: String = row.get("attachment_summary");
        if !attachment_summary.trim().is_empty() {
            source_message.push_str("\n  attachments:");
            for line in attachment_summary.lines() {
                source_message.push_str("\n  - ");
                source_message.push_str(line);
            }
            source_message.push_str(
                "\n  To inspect an attachment, run attachment-info with its attachment_id.",
            );
        }
        output.push(source_message);
    }
    output.push(format!("payload:\n{payload}"));
    if let Some(channel_id) = row.get::<Option<Uuid>, _>("channel_id") {
        let history_target = inbox_history_target(channel_id, thread_root_id);
        output.push(format!(
            "history_hint=\"$LANTOR_CONTEXT_TOOL\" --agent-context-tool history-read --target {:?} --limit 30",
            history_target
        ));
    } else if surface != "unknown" {
        output.push(format!(
            "history_hint=\"$LANTOR_CONTEXT_TOOL\" --agent-context-tool history-read --target {:?} --limit 30",
            surface
        ));
    }
    if row.get::<Option<Uuid>, _>("work_item_id").is_some() {
        output.push(
            "archive_note=linked work-item inbox items are archived automatically when the work item finishes; do not call inbox-archive for normal completion".to_owned(),
        );
    } else {
        output.push(format!(
            "archive_if_cleared=\"$LANTOR_CONTEXT_TOOL\" --agent-context-tool inbox-archive --inbox-id {}",
            short_id(inbox_id)
        ));
    }

    Ok(output.join("\n\n"))
}

pub(crate) async fn agent_context_inbox_archive(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let target = resolve_agent_inbox_target(pool, args).await?;
    let raw_id = arg_value(args, "--inbox-id")
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "inbox-archive requires --inbox-id <uuid-or-prefix>".to_owned())?;
    let inbox_id = resolve_inbox_item_id(pool, target.id, &raw_id).await?;
    let mut transaction = pool.begin().await.map_err(to_string)?;
    let row = sqlx::query(
        r#"
        update agent_inbox_items
        set state = 'archived',
            archived_at = coalesce(archived_at, strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where id = $1 and agent_id = $2
        returning id, kind, title
        "#,
    )
    .bind(inbox_id)
    .bind(target.id)
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "inbox_archived",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(format!(
        "Archived Lantor inbox item {} for @{} kind={} title={:?}",
        short_id(row.get("id")),
        target.handle,
        row.get::<String, _>("kind"),
        row.get::<String, _>("title")
    ))
}

fn render_agent_context_github_sync(
    channel_label: &str,
    result: &GithubReviewAttentionRefreshResult,
) -> CommandResult<String> {
    serde_json::to_string_pretty(&serde_json::json!({
        "channel": channel_label,
        "channel_id": result.channel_id,
        "repository": result.repository,
        "review_login": result.review_login,
        "review_requests": result.review_request_count,
        "new_unread": result.new_unread_count,
        "unread": result.unread_count,
        "baseline_established": result.baseline_established,
    }))
    .map_err(to_string)
}

pub(crate) async fn agent_context_github_sync(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let channel = arg_value(args, "--channel")
        .or_else(|| arg_value(args, "--target"))
        .ok_or_else(|| "github sync requires --channel \"#channel\"".to_owned())?;
    let (channel_id, channel_label) = resolve_agent_context_channel(pool, &channel).await?;
    let result = refresh_github_review_attention(pool, channel_id).await?;
    render_agent_context_github_sync(&channel_label, &result)
}

fn parse_github_pull_number(args: &[String], command: &str) -> CommandResult<i64> {
    let raw = arg_value(args, "--pr")
        .or_else(|| arg_value(args, "--pull"))
        .ok_or_else(|| format!("{command} requires --pr <number>"))?;
    let trimmed = raw.trim().trim_start_matches('#');
    let number = trimmed
        .parse::<i64>()
        .map_err(|_| format!("invalid --pr value: {raw}"))?;
    if number <= 0 {
        return Err("pull request number must be positive".to_owned());
    }
    Ok(number)
}

async fn ensure_agent_channel_member(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    channel_label: &str,
) -> CommandResult<()> {
    let row = sqlx::query(
        r#"
        select
            a.handle,
            c.kind as channel_kind,
            c.dm_agent_id,
            exists(
                select 1 from channel_members cm
                where cm.channel_id = $2 and cm.agent_id = a.id
            ) as is_member
        from agents a
        join channels c on c.id = $2
        where a.id = $1
        "#,
    )
    .bind(agent_id)
    .bind(channel_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?
    .ok_or_else(|| "current agent or channel no longer exists".to_owned())?;
    let handle: String = row.get("handle");
    let channel_kind: String = row.get("channel_kind");
    let dm_agent_id: Option<Uuid> = row.get("dm_agent_id");
    let is_member: bool = row.get("is_member");
    let allowed = match channel_kind.as_str() {
        "dm" => dm_agent_id == Some(agent_id),
        _ => is_member,
    };
    if !allowed {
        return Err(format!("@{handle} is not a member of {channel_label}"));
    }
    Ok(())
}

fn render_agent_context_github_review_task(
    channel_label: &str,
    channel_id: Uuid,
    repository: &str,
    pull_number: i64,
    result: &GithubReviewTaskResult,
    dispatched: bool,
) -> CommandResult<String> {
    serde_json::to_string_pretty(&serde_json::json!({
        "channel": channel_label,
        "channel_id": channel_id,
        "repository": repository,
        "pull_number": pull_number,
        "task_id": result.task_id,
        "task_number": result.task_number,
        "thread_root_id": result.thread_root_id,
        "head_sha": result.head_sha,
        "created": result.created,
        "dispatched": dispatched,
    }))
    .map_err(to_string)
}

fn render_agent_context_github_rereview(
    channel_label: &str,
    channel_id: Uuid,
    repository: &str,
    pull_number: i64,
    result: &GithubRereviewTaskResult,
    dispatched: bool,
) -> CommandResult<String> {
    serde_json::to_string_pretty(&serde_json::json!({
        "channel": channel_label,
        "channel_id": channel_id,
        "repository": repository,
        "pull_number": pull_number,
        "task_id": result.task_id,
        "task_number": result.task_number,
        "thread_root_id": result.thread_root_id,
        "previous_head_sha": result.previous_head_sha,
        "head_sha": result.head_sha,
        "commits_ahead": result.commits_ahead,
        "dispatched": dispatched,
    }))
    .map_err(to_string)
}

struct ParsedGithubReviewTaskArgs {
    channel_id: Uuid,
    channel_label: String,
    repository: String,
    pull_number: i64,
    agent_id: Uuid,
    focus: Option<String>,
    dispatch: bool,
}

async fn parse_github_review_task_args(
    pool: &SqlitePool,
    caller_agent_id: Option<Uuid>,
    args: &[String],
) -> CommandResult<ParsedGithubReviewTaskArgs> {
    let channel = arg_value(args, "--channel")
        .or_else(|| arg_value(args, "--target"))
        .ok_or_else(|| "github review-task requires --channel \"#channel\"".to_owned())?;
    let pull_number = parse_github_pull_number(args, "github review-task")?;
    let (channel_id, channel_label) = resolve_agent_context_channel(pool, &channel).await?;
    if let Some(caller) = caller_agent_id {
        ensure_agent_channel_member(pool, caller, channel_id, &channel_label).await?;
    }
    let agent_id = match arg_value(args, "--agent") {
        Some(handle) => resolve_agent_by_handle(pool, &handle).await?,
        None => caller_agent_id.ok_or_else(|| {
            "github review-task requires --agent \"@handle\" outside an agent runtime".to_owned()
        })?,
    };
    let binding = load_github_binding(pool, channel_id)
        .await?
        .ok_or_else(|| "channel has no GitHub repository binding".to_owned())?;
    let focus = arg_value(args, "--focus");
    let dispatch = !has_arg(args, "--no-dispatch");
    Ok(ParsedGithubReviewTaskArgs {
        channel_id,
        channel_label,
        repository: binding.name_with_owner,
        pull_number,
        agent_id,
        focus,
        dispatch,
    })
}

pub(crate) async fn agent_context_github_review_task(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let caller_agent_id = current_agent_id_from_env(pool).await?;
    let parsed = parse_github_review_task_args(pool, caller_agent_id, args).await?;
    let result = create_github_review_task_with_options(
        pool,
        CreateGithubReviewTaskRequest {
            channel_id: parsed.channel_id,
            pull_number: parsed.pull_number,
            agent_id: parsed.agent_id,
            focus: parsed.focus,
        },
        parsed.dispatch,
    )
    .await?;
    let dispatched = result.created && parsed.dispatch;
    render_agent_context_github_review_task(
        &parsed.channel_label,
        parsed.channel_id,
        &parsed.repository,
        parsed.pull_number,
        &result,
        dispatched,
    )
}

#[cfg(test)]
pub(crate) async fn github_review_task_for_agent_with_loader<F, Fut>(
    pool: &SqlitePool,
    caller_agent_id: Option<Uuid>,
    args: &[String],
    load_pr: F,
) -> CommandResult<String>
where
    F: FnOnce(GithubRepositoryBinding, i64) -> Fut,
    Fut: std::future::Future<Output = CommandResult<GithubPullRequestDetail>>,
{
    let parsed = parse_github_review_task_args(pool, caller_agent_id, args).await?;
    let result = create_github_review_task_with_loader(
        pool,
        CreateGithubReviewTaskRequest {
            channel_id: parsed.channel_id,
            pull_number: parsed.pull_number,
            agent_id: parsed.agent_id,
            focus: parsed.focus,
        },
        parsed.dispatch,
        load_pr,
    )
    .await?;
    let dispatched = result.created && parsed.dispatch;
    render_agent_context_github_review_task(
        &parsed.channel_label,
        parsed.channel_id,
        &parsed.repository,
        parsed.pull_number,
        &result,
        dispatched,
    )
}

struct ParsedGithubRereviewArgs {
    channel_id: Uuid,
    channel_label: String,
    repository: String,
    pull_number: i64,
    dispatch: bool,
}

async fn parse_github_rereview_args(
    pool: &SqlitePool,
    caller_agent_id: Option<Uuid>,
    args: &[String],
) -> CommandResult<ParsedGithubRereviewArgs> {
    let channel = arg_value(args, "--channel")
        .or_else(|| arg_value(args, "--target"))
        .ok_or_else(|| "github rereview requires --channel \"#channel\"".to_owned())?;
    let pull_number = parse_github_pull_number(args, "github rereview")?;
    let (channel_id, channel_label) = resolve_agent_context_channel(pool, &channel).await?;
    if let Some(caller) = caller_agent_id {
        ensure_agent_channel_member(pool, caller, channel_id, &channel_label).await?;
    }
    let binding = load_github_binding(pool, channel_id)
        .await?
        .ok_or_else(|| "channel has no GitHub repository binding".to_owned())?;
    let dispatch = !has_arg(args, "--no-dispatch");
    Ok(ParsedGithubRereviewArgs {
        channel_id,
        channel_label,
        repository: binding.name_with_owner,
        pull_number,
        dispatch,
    })
}

pub(crate) async fn agent_context_github_rereview(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let caller_agent_id = current_agent_id_from_env(pool).await?;
    let parsed = parse_github_rereview_args(pool, caller_agent_id, args).await?;
    let result = rereview_github_pull_request_with_options(
        pool,
        RereviewGithubPullRequestRequest {
            channel_id: parsed.channel_id,
            pull_number: parsed.pull_number,
        },
        parsed.dispatch,
    )
    .await?;
    render_agent_context_github_rereview(
        &parsed.channel_label,
        parsed.channel_id,
        &parsed.repository,
        parsed.pull_number,
        &result,
        parsed.dispatch,
    )
}

#[cfg(test)]
pub(crate) async fn github_rereview_for_agent_with_loader<F, Fut>(
    pool: &SqlitePool,
    caller_agent_id: Option<Uuid>,
    args: &[String],
    load_pr: F,
) -> CommandResult<String>
where
    F: FnOnce(GithubRepositoryBinding, i64, String) -> Fut,
    Fut: std::future::Future<Output = CommandResult<(GithubPullRequestDetail, Option<i64>)>>,
{
    let parsed = parse_github_rereview_args(pool, caller_agent_id, args).await?;
    let result = rereview_github_pull_request_with_loader(
        pool,
        RereviewGithubPullRequestRequest {
            channel_id: parsed.channel_id,
            pull_number: parsed.pull_number,
        },
        parsed.dispatch,
        load_pr,
    )
    .await?;
    render_agent_context_github_rereview(
        &parsed.channel_label,
        parsed.channel_id,
        &parsed.repository,
        parsed.pull_number,
        &result,
        parsed.dispatch,
    )
}

/// Same shape as the `decision_request` control line, minus `type`.
#[derive(Debug, Deserialize)]
struct DecisionRequestPayload {
    #[serde(alias = "question")]
    title: String,
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    options: Option<Vec<DecisionOptionInput>>,
    #[serde(default)]
    task_number: Option<i64>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    channel_id: Option<Uuid>,
    #[serde(default)]
    thread_root_id: Option<Uuid>,
}

async fn require_current_agent(pool: &SqlitePool, command: &str) -> CommandResult<Uuid> {
    current_agent_id_from_env(pool).await?.ok_or_else(|| {
        format!("{command} must run inside an agent runtime (LANTOR_AGENT_ID is not set)")
    })
}

/// The agent's in-flight run, if any. Decision cards default to that run's
/// conversation, exactly like the agent's normal reply.
async fn current_agent_run_id(pool: &SqlitePool, agent_id: Uuid) -> CommandResult<Option<Uuid>> {
    sqlx::query_scalar(
        r#"
        select id
        from agent_runs
        where agent_id = $1 and status in ('starting', 'running', 'stopping')
        order by started_at desc
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)
}

fn read_decision_payload(args: &[String]) -> CommandResult<Option<DecisionRequestPayload>> {
    read_json_payload(args, "decision-request")
}

/// A command's JSON payload from `--json`, `--file` or `--stdin`; `None` when
/// none of them is given.
fn read_json_payload<T: serde::de::DeserializeOwned>(
    args: &[String],
    command: &str,
) -> CommandResult<Option<T>> {
    let sources = [
        arg_value(args, "--json").is_some(),
        arg_value(args, "--file").is_some(),
        has_arg(args, "--stdin"),
    ];
    if sources.iter().filter(|given| **given).count() > 1 {
        return Err(format!(
            "{command} accepts only one of --json, --file, or --stdin"
        ));
    }
    let raw = if let Some(json) = arg_value(args, "--json") {
        json
    } else if let Some(path) = arg_value(args, "--file") {
        fs::read_to_string(Path::new(&path))
            .map_err(|err| format!("failed to read {path}: {err}"))?
    } else if has_arg(args, "--stdin") {
        let mut raw = String::new();
        std::io::stdin()
            .read_to_string(&mut raw)
            .map_err(|err| format!("failed to read stdin: {err}"))?;
        raw
    } else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Err(format!("{command} payload is empty"));
    }
    serde_json::from_str(raw.trim())
        .map(Some)
        .map_err(|err| format!("invalid {command} JSON: {err}"))
}

async fn decision_target_label(
    pool: &SqlitePool,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
) -> CommandResult<String> {
    let (_, label) = resolve_agent_context_channel(pool, &channel_id.to_string()).await?;
    Ok(match thread_root_id {
        Some(thread_root_id) => format!("{label}:{}", short_id(thread_root_id)),
        None => label,
    })
}

fn format_decision_options(options: &[DecisionOption]) -> String {
    options
        .iter()
        .map(|option| {
            let mut text = format!("[{}] {}", option.id, option.label);
            if option.recommended {
                text.push_str(" (recommended)");
            }
            text
        })
        .collect::<Vec<_>>()
        .join(" · ")
}

pub(crate) async fn agent_context_decision_request(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let agent_id = require_current_agent(pool, "decision-request").await?;
    decision_request_for_agent(pool, agent_id, args).await
}

async fn decision_request_for_agent(
    pool: &SqlitePool,
    agent_id: Uuid,
    args: &[String],
) -> CommandResult<String> {
    let payload = match read_decision_payload(args)? {
        Some(payload) => payload,
        None => DecisionRequestPayload {
            title: arg_value(args, "--title").ok_or_else(|| {
                "decision-request needs a JSON payload (--stdin, --json, or --file) or --title for an approve/decline card".to_owned()
            })?,
            context: arg_value(args, "--context"),
            options: None,
            task_number: None,
            channel: None,
            channel_id: None,
            thread_root_id: None,
        },
    };
    let run_id = current_agent_run_id(pool, agent_id).await?;
    let (anchor_channel_id, anchor_thread_root_id, anchor_task_id) = match run_id {
        Some(run_id) => resolve_run_decision_anchor(pool, agent_id, run_id).await?,
        None => (None, None, None),
    };
    let (channel_id, thread_root_id, default_task_id) =
        if let Some(target) = arg_value(args, "--target") {
            let target = resolve_agent_context_target(pool, &target, None).await?;
            (target.channel_id, target.thread_root_id, None)
        } else if let Some(channel_id) = payload.channel_id {
            (channel_id, payload.thread_root_id, None)
        } else if let Some(channel) = payload.channel.as_deref() {
            let (channel_id, _) = resolve_agent_context_channel(pool, channel).await?;
            (channel_id, payload.thread_root_id, None)
        } else if let Some(anchor_channel_id) = anchor_channel_id {
            (
                anchor_channel_id,
                payload.thread_root_id.or(anchor_thread_root_id),
                anchor_task_id,
            )
        } else {
            return Err(
                "no active Lantor conversation for this agent; pass --target \"#channel[:thread]\""
                    .to_owned(),
            );
        };
    let task_id = match payload.task_number {
        Some(task_number) => Some(
            sqlx::query_scalar::<_, Uuid>("select id from tasks where number = $1")
                .bind(task_number)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?
                .ok_or_else(|| format!("task #{task_number} does not exist"))?,
        ),
        None => default_task_id,
    };
    let (decision_id, message_id) = create_agent_decision(
        pool,
        NewDecision {
            agent_id,
            channel_id,
            thread_root_id,
            task_id,
            title: &payload.title,
            context: payload.context.as_deref(),
            options: payload.options,
        },
    )
    .await?;
    let decision = load_decision(pool, decision_id).await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        run_id,
        "decision",
        "Decision requested",
        serde_json::json!({
            "decision_id": decision_id,
            "message_id": message_id,
            "title": decision.title,
        })
        .to_string(),
    )
    .await?;
    let target = decision_target_label(pool, channel_id, thread_root_id).await?;
    let task = decision
        .task_number
        .map(|number| format!(", linked to task #{number}"))
        .unwrap_or_default();
    Ok(format!(
        "Posted decision card msg={} in {target}{task}: {}\nOptions: {}\nThe owner answers from the card or the Needs-you view; the answer arrives as an @mention in that thread. Do not repeat the options or re-ask the question in your reply.\nWithdraw if it is settled in chat: decision-withdraw --message-id {} --reason \"<why>\"",
        short_id(message_id),
        decision.title,
        format_decision_options(&decision.options),
        short_id(message_id),
    ))
}

pub(crate) async fn agent_context_decision_withdraw(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let agent_id = require_current_agent(pool, "decision-withdraw").await?;
    decision_withdraw_for_agent(pool, agent_id, args).await
}

async fn decision_withdraw_for_agent(
    pool: &SqlitePool,
    agent_id: Uuid,
    args: &[String],
) -> CommandResult<String> {
    let message_ref = arg_value(args, "--message-id")
        .or_else(|| arg_value(args, "--msg"))
        .ok_or_else(|| "decision-withdraw requires --message-id <card msg id>".to_owned())?;
    let reason = arg_value(args, "--reason");
    let decision_id =
        withdraw_agent_decision(pool, agent_id, &message_ref, reason.as_deref()).await?;
    let run_id = current_agent_run_id(pool, agent_id).await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        run_id,
        "decision",
        "Decision withdrawn",
        serde_json::json!({ "decision_id": decision_id }).to_string(),
    )
    .await?;
    let decision = load_decision(pool, decision_id).await?;
    Ok(format!(
        "Withdrew decision card msg={}: {}",
        short_id(decision.message_id),
        decision.title
    ))
}

pub(crate) async fn agent_context_decision_list(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let agent_id = require_current_agent(pool, "decision-list").await?;
    decision_list_for_agent(pool, agent_id, args).await
}

async fn decision_list_for_agent(
    pool: &SqlitePool,
    agent_id: Uuid,
    args: &[String],
) -> CommandResult<String> {
    let state = arg_value(args, "--state").unwrap_or_else(|| "open".to_owned());
    let open_only = match state.as_str() {
        "open" => true,
        "all" => false,
        other => return Err(format!("invalid --state {other}; use open or all")),
    };
    let limit = parse_context_tool_limit(args, 20, 100)?;
    let decisions = load_agent_decisions(pool, agent_id, open_only, limit).await?;
    if decisions.is_empty() {
        return Ok(format!("No {state} decision cards."));
    }
    let mut output = vec![format!(
        "Your decision cards (state={state}, {} shown):",
        decisions.len()
    )];
    for decision in decisions {
        let target =
            decision_target_label(pool, decision.channel_id, decision.thread_root_id).await?;
        let mut line = format!(
            "[msg={} status={} time={} target={}] {}",
            short_id(decision.message_id),
            decision.status,
            decision.created_at.to_rfc3339(),
            target,
            decision.title,
        );
        match decision.status.as_str() {
            "open" => {
                line.push_str("\n  options: ");
                line.push_str(&format_decision_options(&decision.options));
            }
            "answered" => {
                let answer = decision
                    .answer_option_id
                    .as_deref()
                    .and_then(|id| decision.options.iter().find(|option| option.id == id))
                    .map(|option| format!("[{}] {}", option.id, option.label))
                    .unwrap_or_else(|| "answered in words".to_owned());
                line.push_str(&format!("\n  answer: {answer}"));
            }
            _ => {}
        }
        if decision.status != "open" && !decision.answer_note.trim().is_empty() {
            line.push_str(&format!(
                "\n  note: {}",
                compact_chars_middle(decision.answer_note.trim(), 400).replace('\n', " ")
            ));
        }
        output.push(line);
    }
    Ok(output.join("\n"))
}

pub(crate) async fn agent_context_reminder_create(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let agent_id = require_current_agent(pool, "reminder-create").await?;
    reminder_create_for_agent(pool, agent_id, args).await
}

/// Schedules a reminder or loop like the `reminder_create` control line and
/// prints its id, so the agent can cancel it later.
async fn reminder_create_for_agent(
    pool: &SqlitePool,
    agent_id: Uuid,
    args: &[String],
) -> CommandResult<String> {
    let mut request: ReminderRequest = read_json_payload(args, "reminder-create")?.ok_or_else(|| {
        "reminder-create needs a JSON payload (--stdin, --json, or --file) shaped like the reminder_create control line".to_owned()
    })?;
    if let Some(target) = arg_value(args, "--target") {
        let target = resolve_agent_context_target(pool, &target, None).await?;
        request.channel = None;
        request.channel_id = Some(target.channel_id);
        request.thread_root_id = target.thread_root_id;
    }
    let run_id = current_agent_run_id(pool, agent_id).await?;
    let title = request.title.trim().to_owned();
    let check_action = request.check_action.clone().unwrap_or_default();
    let reminder = schedule_agent_reminder(pool, agent_id, run_id, request).await?;
    let place = match reminder.channel_id {
        Some(channel_id) => {
            format!(
                " in {}",
                decision_target_label(pool, channel_id, reminder.thread_root_id).await?
            )
        }
        None => String::new(),
    };
    let check = match check_action.trim() {
        "" => String::new(),
        "post" => ", check output is posted".to_owned(),
        "wake" => ", check output wakes you".to_owned(),
        other => format!(", check action {other}"),
    };
    Ok(format!(
        "Created reminder {}: {title}\nNext: {}, {}{check}{place}.\nCancel with: reminder-cancel --reminder-id {}",
        reminder.id,
        reminder.due_at.to_rfc3339(),
        reminder_cadence(&reminder.recurrence, reminder.interval_seconds),
        short_id(reminder.id),
    ))
}

fn reminder_cadence(recurrence: &str, interval_seconds: Option<i64>) -> String {
    match (recurrence, interval_seconds) {
        (_, Some(seconds)) if seconds % 60 == 0 => format!("every {} min", seconds / 60),
        (_, Some(seconds)) => format!("every {seconds} s"),
        ("none", None) => "once".to_owned(),
        (recurrence, None) => recurrence.to_owned(),
    }
}

/// The agent's own reminder whose id is `id` or starts with it, dashes
/// optional. Only reminders the agent created can be named.
async fn resolve_own_reminder(
    pool: &SqlitePool,
    agent_id: Uuid,
    id: &str,
    active_only: bool,
) -> CommandResult<(Uuid, String)> {
    let wanted = id.trim().to_lowercase().replace('-', "");
    if wanted.len() < 4 || !wanted.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err(format!(
            "invalid reminder id {id:?}: give the id or at least its first 4 hex digits"
        ));
    }
    let rows = sqlx::query(
        r#"
        select id, title
        from reminders
        where creator_agent_id = $1
          and ($2 = 0 or status in ('scheduled', 'fired'))
        "#,
    )
    .bind(agent_id)
    .bind(i64::from(active_only))
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    let matches: Vec<(Uuid, String)> = rows
        .iter()
        .map(|row| (row.get::<Uuid, _>("id"), row.get::<String, _>("title")))
        .filter(|(id, _)| id.simple().to_string().starts_with(&wanted))
        .collect();
    match matches.as_slice() {
        [single] => Ok(single.clone()),
        [] => Err(format!(
            "no {}reminder of yours matches {id}; reminder-list shows them",
            if active_only { "active " } else { "" }
        )),
        several => Err(format!(
            "{id} matches {} of your reminders; give more of the id: {}",
            several.len(),
            several
                .iter()
                .map(|(id, title)| format!("{id} ({title})"))
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

pub(crate) async fn agent_context_reminder_cancel(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let agent_id = require_current_agent(pool, "reminder-cancel").await?;
    reminder_cancel_for_agent(pool, agent_id, args).await
}

async fn reminder_cancel_for_agent(
    pool: &SqlitePool,
    agent_id: Uuid,
    args: &[String],
) -> CommandResult<String> {
    let id = arg_value(args, "--reminder-id")
        .or_else(|| arg_value(args, "--id"))
        .ok_or_else(|| "reminder-cancel requires --reminder-id <uuid-or-prefix>".to_owned())?;
    let (reminder_id, title) = resolve_own_reminder(pool, agent_id, &id, true).await?;
    let run_id = current_agent_run_id(pool, agent_id).await?;
    cancel_agent_reminder(pool, agent_id, run_id, reminder_id).await?;
    Ok(format!("Cancelled reminder {reminder_id}: {title}"))
}

pub(crate) async fn agent_context_reminder_list(
    pool: &SqlitePool,
    args: &[String],
) -> CommandResult<String> {
    let agent_id = require_current_agent(pool, "reminder-list").await?;
    reminder_list_for_agent(pool, agent_id, args).await
}

/// The agent's own reminders, active ones first.
async fn reminder_list_for_agent(
    pool: &SqlitePool,
    agent_id: Uuid,
    args: &[String],
) -> CommandResult<String> {
    let all = match arg_value(args, "--state").as_deref() {
        None | Some("active") => false,
        Some("all") => true,
        Some(other) => return Err(format!("unknown --state {other:?}; use active or all")),
    };
    let limit = parse_context_tool_limit(args, 20, 100)?;
    let rows = sqlx::query(
        r#"
        select id, channel_id, thread_root_id, title, status, recurrence, interval_seconds,
               check_action, last_check_status, due_at
        from reminders
        where creator_agent_id = $1
          and ($2 = 1 or status in ('scheduled', 'fired'))
        order by case when status in ('scheduled', 'fired') then 0 else 1 end, due_at
        limit $3
        "#,
    )
    .bind(agent_id)
    .bind(i64::from(all))
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    if rows.is_empty() {
        return Ok(if all {
            "You have no reminders.".to_owned()
        } else {
            "You have no active reminders.".to_owned()
        });
    }
    let mut lines = Vec::with_capacity(rows.len());
    for row in rows {
        let id: Uuid = row.get("id");
        let title: String = row.get("title");
        let status: String = row.get("status");
        let recurrence: String = row.get("recurrence");
        let interval_seconds: Option<i64> = row.get("interval_seconds");
        let check_action: String = row.get("check_action");
        let last_check_status: String = row.get("last_check_status");
        let due_at: DateTime<Utc> = row.get("due_at");
        let place = match row.get::<Option<Uuid>, _>("channel_id") {
            Some(channel_id) => format!(
                " in {}",
                decision_target_label(pool, channel_id, row.get("thread_root_id")).await?
            ),
            None => String::new(),
        };
        let mut line = format!(
            "{id} [{status}] {title}: {}, next {}{place}",
            reminder_cadence(&recurrence, interval_seconds),
            due_at.to_rfc3339(),
        );
        if !check_action.is_empty() {
            line.push_str(&format!(", check {check_action}"));
            if !last_check_status.is_empty() {
                line.push_str(&format!(" (last {last_check_status})"));
            }
        }
        lines.push(line);
    }
    Ok(lines.join("\n"))
}

pub(crate) async fn run_agent_context_tool(args: &[String]) -> CommandResult<String> {
    if args.is_empty() || has_arg(args, "--help") || has_arg(args, "-h") {
        return Ok(
            "Lantor agent context tool\n\nCommands:\n  inbox-list [--state active|unread|processing|archived|all] [--limit 20]\n  inbox-read --inbox-id <uuid-or-prefix>\n  inbox-archive --inbox-id <uuid-or-prefix>\n  workspace-info [--target @handle]\n  workspace-list [--target @handle] [--max-depth 2] [--limit 80]\n  memory-read [--target @handle] [--limit 16000]\n  run-read --run-id <uuid-or-prefix> [--target @handle] [--limit 8] [--log-limit 8000]\n  history-read --target \"#channel[:thread]\" [--limit 30]\n  message-read --message-id <uuid-or-prefix> [--max-chars 40000]\n  message-search --query <text> [--target \"#channel\"] [--limit 30]\n  wiki-read --channel \"#channel\"\n  wiki-write --channel \"#channel\" [--parent <rev>] --file <markdown-path> | --content <text> [--note \"<one-line reason>\"]\n  wiki-log --channel \"#channel\" [--limit 10]\n  github sync --channel \"#channel\"\n  github review-task --channel \"#channel\" --pr <number> [--agent @handle] [--focus \"<text>\"] [--no-dispatch]\n  github rereview --channel \"#channel\" --pr <number> [--no-dispatch]\n  attachment-info --attachment-id <uuid>\n  artifact-read --artifact-id <uuid>\n  agent-inspect --target @handle\n  decision-request --stdin | --json <payload> | --file <path> | --title <question> [--context <why>] [--target \"#channel[:thread]\"]\n  decision-withdraw --message-id <card-msg-id> [--reason <why>]\n  decision-list [--state open|all] [--limit 20]\n  reminder-create --stdin | --json <payload> | --file <path> [--target \"#channel[:thread]\"]\n  reminder-cancel --reminder-id <uuid-or-prefix>\n  reminder-list [--state active|all] [--limit 20]\n\nTargets may be #channel, #channel:<message-id-prefix>, dm:@agent, channel UUID, or channel UUID:<message-id-prefix>. Inbox, run, workspace, and memory commands default to the current LANTOR_AGENT_ID when invoked by an agent."
                .to_owned(),
        );
    }

    let pool = db_connect(2).await.map_err(to_string)?;
    match args[0].as_str() {
        "inbox-list" | "inbox" | "inbox-check" => agent_context_inbox_list(&pool, args).await,
        "inbox-read" | "read-inbox" => agent_context_inbox_read(&pool, args).await,
        "inbox-archive" | "archive-inbox" | "inbox-done" => {
            agent_context_inbox_archive(&pool, args).await
        }
        "workspace-info" | "workspace" | "self-workspace" => {
            agent_context_workspace_info(&pool, args).await
        }
        "workspace-list" | "list-workspace" | "workspace-ls" => {
            agent_context_workspace_list(&pool, args).await
        }
        "memory-read" | "read-memory" | "memory" => agent_context_memory_read(&pool, args).await,
        "run-read" | "read-run" | "run" => agent_context_run_read(&pool, args).await,
        "history-read" | "read-history" | "read" => agent_context_history_read(&pool, args).await,
        "message-read" | "read-message" => agent_context_message_read(&pool, args).await,
        "message-search" | "search-messages" | "search" => {
            agent_context_message_search(&pool, args).await
        }
        "wiki-read" | "read-wiki" => agent_context_wiki_read(&pool, args).await,
        "wiki-write" | "write-wiki" | "wiki-update" => agent_context_wiki_write(&pool, args).await,
        "wiki-log" | "wiki-history" => agent_context_wiki_log(&pool, args).await,
        "wiki" => match args.get(1).map(String::as_str) {
            Some("read") => agent_context_wiki_read(&pool, &args[1..]).await,
            Some("write" | "update") => agent_context_wiki_write(&pool, &args[1..]).await,
            Some("log" | "history") => agent_context_wiki_log(&pool, &args[1..]).await,
            Some(other) => Err(format!("unknown wiki command: {other}")),
            None => Err("wiki requires a subcommand; available: read, write, log".to_owned()),
        },
        "github-sync" | "github-fetch" | "sync-github" => {
            agent_context_github_sync(&pool, args).await
        }
        "github-review-task" | "create-github-review-task" => {
            agent_context_github_review_task(&pool, args).await
        }
        "github-rereview" | "rereview-github" => agent_context_github_rereview(&pool, args).await,
        "github" => match args.get(1).map(String::as_str) {
            Some("sync" | "fetch") => agent_context_github_sync(&pool, &args[1..]).await,
            Some("review-task" | "review") => {
                agent_context_github_review_task(&pool, &args[1..]).await
            }
            Some("rereview") => agent_context_github_rereview(&pool, &args[1..]).await,
            Some(other) => Err(format!("unknown GitHub command: {other}")),
            None => Err(
                "github requires a subcommand; available: sync, review-task, rereview".to_owned(),
            ),
        },
        "attachment-info" | "attachment" | "attachment-view" => {
            agent_context_attachment_info(&pool, args).await
        }
        "agent-inspect" | "inspect-agent" | "agent-query" => {
            agent_context_agent_inspect(&pool, args).await
        }
        "artifact-read" | "artifact" | "artifact-view" => {
            agent_context_artifact_read_in_pool(&pool, args).await
        }
        "reminder-create" | "create-reminder" => agent_context_reminder_create(&pool, args).await,
        "reminder-cancel" | "cancel-reminder" => agent_context_reminder_cancel(&pool, args).await,
        "reminder-list" | "reminders" => agent_context_reminder_list(&pool, args).await,
        "decision-request" | "request-decision" => {
            agent_context_decision_request(&pool, args).await
        }
        "decision-withdraw" | "withdraw-decision" => {
            agent_context_decision_withdraw(&pool, args).await
        }
        "decision-list" | "list-decisions" | "decisions" => {
            agent_context_decision_list(&pool, args).await
        }
        "decision" => match args.get(1).map(String::as_str) {
            Some("request") => agent_context_decision_request(&pool, &args[1..]).await,
            Some("withdraw") => agent_context_decision_withdraw(&pool, &args[1..]).await,
            Some("list") => agent_context_decision_list(&pool, &args[1..]).await,
            Some(other) => Err(format!("unknown decision command: {other}")),
            None => {
                Err("decision requires a subcommand; available: request, withdraw, list".to_owned())
            }
        },
        other => Err(format!("unknown agent context tool command: {other}")),
    }
}

#[cfg(test)]
#[path = "tests/context_tool.rs"]
mod relocated_tests;
