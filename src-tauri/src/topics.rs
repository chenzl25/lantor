use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::app::{to_string, CommandResult};
use crate::models::{ActiveTopic, ThreadParticipant, ThreadTopicState};
use crate::ui_notifications::{enqueue_ui_event_in_tx, UiEvent};

const MAX_ACTIVE_TOPICS: usize = 200;
const ACTIVE_CANDIDATE_WINDOW_DAYS: i64 = 7;
const ARCHIVED_CANDIDATE_WINDOW_DAYS: i64 = 60;
const MULTI_TURN_DECAY_HOURS: i64 = 48;
const SINGLE_REPLY_DECAY_HOURS: i64 = 12;
const MAX_TOPIC_PARTICIPANTS: usize = 5;
const MAX_AGENT_TOPIC_TITLE_CHARS: usize = 120;
const AI_TOPIC_TITLE_REFRESH_HINT_REPLIES: i64 = 5;
const GITHUB_TOPIC_DRIFT_HINT_REPLIES: i64 = 6;

pub(crate) const TOPIC_TITLE_SOURCE_OWNER: &str = "owner";
pub(crate) const TOPIC_TITLE_SOURCE_AI: &str = "ai";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AgentTopicTitleOutcome {
    Updated { title: String, reply_count: i64 },
    Unchanged { title: String },
    SkippedOwnerLocked { existing_title: String },
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateThreadTopicPatch {
    pub(crate) title: Option<String>,
    pub(crate) pinned: Option<bool>,
    pub(crate) archived: Option<bool>,
}

fn parse_participants(json: Option<String>) -> Vec<ThreadParticipant> {
    #[derive(Deserialize)]
    struct Row {
        #[serde(flatten)]
        participant: ThreadParticipant,
        first_seq: i64,
    }
    let mut rows: Vec<Row> = json
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    rows.sort_by_key(|row| row.first_seq);
    rows.into_iter()
        .take(MAX_TOPIC_PARTICIPANTS)
        .map(|row| row.participant)
        .collect()
}

fn compact_snippet(body: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_space = true;
    for ch in body.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
        if out.chars().count() >= max_chars + 16 {
            break;
        }
    }
    let trimmed = out.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let prefix: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", prefix.trim_end())
}

fn clean_first_line(body: &str, max_chars: usize) -> String {
    let first = body
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let stripped = first
        .trim_start_matches('#')
        .trim_start_matches(['*', '_', '`', '>', '-', ' '])
        .trim_end_matches(['*', '_', '`', ' ']);
    compact_snippet(stripped, max_chars)
}

fn normalize_agent_topic_title(raw: &str) -> CommandResult<String> {
    let mut text = compact_snippet(raw, MAX_AGENT_TOPIC_TITLE_CHARS + 32);
    loop {
        let trimmed = text.trim();
        let unwrapped = if trimmed.len() >= 2
            && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
                || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
                || (trimmed.starts_with('`') && trimmed.ends_with('`')))
        {
            trimmed[1..trimmed.len() - 1].trim()
        } else if let Some(rest) = trimmed.strip_prefix("# ") {
            rest.trim()
        } else if let Some(rest) = trimmed.strip_prefix("## ") {
            rest.trim()
        } else if let Some(rest) = trimmed.strip_prefix("### ") {
            rest.trim()
        } else {
            break;
        };
        text = unwrapped.to_owned();
    }
    let normalized = compact_snippet(&text, MAX_AGENT_TOPIC_TITLE_CHARS);
    if normalized.is_empty() {
        return Err("topic_title requires a non-empty title".to_owned());
    }
    Ok(normalized)
}

fn is_owner_locked_title(title: &str, title_source: &str) -> bool {
    let has_title = !title.trim().is_empty();
    if !has_title {
        return false;
    }
    let source = title_source.trim();
    source.is_empty() || source.eq_ignore_ascii_case(TOPIC_TITLE_SOURCE_OWNER)
}

fn strip_github_task_prefix(title: &str) -> String {
    let trimmed = title.trim();
    for prefix in ["Review ", "Investigate "] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if let Some((head, tail)) = rest.split_once(": ") {
                if head.contains('#') && !tail.trim().is_empty() {
                    return compact_snippet(tail.trim(), 140);
                }
            }
        }
    }
    compact_snippet(trimmed, 140)
}

fn normalize_github_state(raw_state: Option<&str>, is_draft: bool) -> Option<String> {
    let normalized = raw_state.map(|s| s.trim().to_ascii_lowercase())?;
    if normalized.is_empty() {
        return None;
    }
    if normalized == "open" && is_draft {
        return Some("draft".to_owned());
    }
    Some(normalized)
}

#[allow(clippy::too_many_arguments)]
fn classify_is_archived(
    pinned: bool,
    archived_at: Option<DateTime<Utc>>,
    latest_activity_at: DateTime<Utc>,
    open_decision_count: i32,
    has_active_work: bool,
    github_url: Option<&str>,
    github_state: Option<&str>,
    task_id: Option<Uuid>,
    task_status: Option<&str>,
    reply_count: i64,
    now: DateTime<Utc>,
) -> bool {
    if pinned {
        return false;
    }
    if archived_at.is_some_and(|cutoff| latest_activity_at <= cutoff) {
        return true;
    }
    if open_decision_count > 0 || has_active_work {
        return false;
    }
    let github_closed = matches!(github_state, Some("merged" | "closed"));
    if github_closed {
        return true;
    }
    let age = now.signed_duration_since(latest_activity_at);
    if reply_count >= 2 {
        age > Duration::hours(MULTI_TURN_DECAY_HOURS)
    } else if reply_count == 1
        || github_url.is_some()
        || (task_id.is_some() && task_status != Some("done"))
    {
        age > Duration::hours(SINGLE_REPLY_DECAY_HOURS)
    } else {
        true
    }
}

pub(crate) async fn load_active_topics(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
    include_archived: bool,
) -> CommandResult<Vec<ActiveTopic>> {
    load_active_topics_at(pool, channel_id, include_archived, Utc::now()).await
}

pub(crate) async fn load_active_topics_at(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
    include_archived: bool,
    now: DateTime<Utc>,
) -> CommandResult<Vec<ActiveTopic>> {
    let window_days = if include_archived {
        ARCHIVED_CANDIDATE_WINDOW_DAYS
    } else {
        ACTIVE_CANDIDATE_WINDOW_DAYS
    };
    let candidate_cutoff = (now - Duration::days(window_days)).to_rfc3339();

    let rows = sqlx::query(
        r#"
        with candidate_ids as (
            select thread_root_id as id
            from thread_topics
            where pinned <> 0
               or title_source = 'owner'
               or archived_at is not null
               or updated_at >= $2
            union
            select thread_root_id as id from github_resource_threads
            union
            select coalesce(thread_root_id, message_id) as id
            from decisions
            where status = 'open'
            union
            select thread_root_id as id
            from agent_work_items
            where status in ('queued', 'running', 'cancelling')
              and thread_root_id is not null
            union
            select message_id as id
            from tasks
            where status <> 'done'
            union
            select distinct thread_root_id as id
            from messages
            where thread_root_id is not null
              and sender_role <> 'system'
              and delivery_state <> 'streaming'
              and created_at >= $2
        ),
        scoped_roots as (
            select
                root.id,
                root.channel_id,
                root.body,
                root.sender_name,
                root.sender_role,
                root.created_at,
                c.name as channel_name,
                c.kind as channel_kind
            from candidate_ids cand
            join messages root on root.id = cand.id
            join channels c on c.id = root.channel_id
            where root.thread_root_id is null
              and ($1 is null or root.channel_id = $1)
        ),
        visible_replies as not materialized (
            select
                m.id,
                m.seq,
                m.thread_root_id,
                m.sender_role,
                m.sender_name,
                m.sender_agent_id,
                m.body,
                m.created_at
            from messages m
            join scoped_roots sr on sr.id = m.thread_root_id
            where m.thread_root_id is not null
              and m.delivery_state <> 'streaming'
              and not (
                m.sender_role <> 'system'
                and m.sender_role <> 'owner'
                and m.stream_key glob '????????-????-????-????-????????????:*'
                and m.delivery_state = 'complete'
                and trim(m.body) = ''
                and not exists (select 1 from message_attachments ma where ma.message_id = m.id)
                and not exists (select 1 from artifacts ar where ar.message_id = m.id)
              )
        ),
        thread_read_markers as (
            select
                sr.id as thread_root_id,
                read_state.last_read_seq as channel_read_seq,
                case
                    when read_state.last_read_seq is not null then thread_read_state.read_until
                    when thread_read_state.read_until is null then read_state.last_read_at
                    when read_state.last_read_at is null then thread_read_state.read_until
                    when julianday(thread_read_state.read_until) >= julianday(read_state.last_read_at)
                        then thread_read_state.read_until
                    else read_state.last_read_at
                end as read_until
            from scoped_roots sr
            left join channel_read_state read_state on read_state.channel_id = sr.channel_id
            left join owner_inbox_read_state thread_read_state
              on thread_read_state.item_id = 'thread:' || lower(
                substr(hex(sr.id), 1, 8) || '-' ||
                substr(hex(sr.id), 9, 4) || '-' ||
                substr(hex(sr.id), 13, 4) || '-' ||
                substr(hex(sr.id), 17, 4) || '-' ||
                substr(hex(sr.id), 21, 12)
              )
        ),
        reply_agg as (
            select
                vr.thread_root_id,
                count(case when vr.sender_role <> 'system' then 1 end) as reply_count,
                cast(sum(case
                    when vr.sender_role not in ('owner', 'system')
                      and (rm.channel_read_seq is null or vr.seq > rm.channel_read_seq)
                      and julianday(vr.created_at) > julianday(
                        coalesce(rm.read_until, '0001-01-01T00:00:00+00:00')
                      ) then 1
                    else 0
                end) as integer) as agent_unread_count,
                max(case when vr.sender_role <> 'system' then vr.created_at end) as latest_reply_at
            from visible_replies vr
            left join thread_read_markers rm on rm.thread_root_id = vr.thread_root_id
            group by vr.thread_root_id
        ),
        thread_participants as (
            select
                thread_root_id,
                json_group_array(json_object(
                    'sender_role', sender_role,
                    'sender_name', sender_name,
                    'sender_agent_id',
                    case when sender_agent_id is null then null else lower(hex(sender_agent_id)) end,
                    'first_seq', first_seq
                )) as participants
            from (
                select thread_root_id, sender_role, sender_name, sender_agent_id,
                       min(seq) as first_seq
                from visible_replies
                where sender_role not in ('system', 'owner')
                group by thread_root_id, sender_role, sender_name, sender_agent_id
            )
            group by thread_root_id
        ),
        open_decisions as (
            select
                coalesce(thread_root_id, message_id) as thread_root_id,
                cast(count(*) as integer) as open_decision_count
            from decisions
            where status = 'open'
            group by coalesce(thread_root_id, message_id)
        ),
        active_work as (
            select distinct thread_root_id
            from agent_work_items
            where status in ('queued', 'running', 'cancelling')
              and thread_root_id is not null
        ),
        github_links as (
            select
                grt.thread_root_id,
                grt.resource_kind as github_kind,
                grt.resource_number as github_number,
                grt.resource_url as github_url,
                repo.name_with_owner as github_repository,
                coalesce(nullif(rrc.title, ''), nullif(ic.title, ''), nullif(ref.title, '')) as github_title,
                coalesce(nullif(idc.state, ''), nullif(ref.state, ''), nullif(rrc.state, ''), nullif(ic.state, '')) as github_raw_state,
                coalesce(rrc.is_draft, idc.is_draft, ref.is_draft, 0) as github_is_draft,
                nullif(idc.review_decision, '') as github_review_decision,
                coalesce(nullif(rrc.checks_status, ''), nullif(ref.checks_status, '')) as github_checks_status,
                row_number() over (partition by grt.thread_root_id order by grt.created_at asc) as link_rank
            from github_resource_threads grt
            join scoped_roots sr on sr.id = grt.thread_root_id
            left join channel_github_repositories repo
              on repo.channel_id = grt.channel_id
             and repo.repository_id = grt.repository_id
            left join github_review_request_cache rrc
              on rrc.channel_id = grt.channel_id
             and rrc.pull_number = grt.resource_number
             and grt.resource_kind = 'pull_request'
            left join github_issue_cache ic
              on ic.channel_id = grt.channel_id
             and ic.issue_number = grt.resource_number
             and grt.resource_kind = 'issue'
            left join github_reference_state_cache ref
              on lower(ref.repository_key) = lower(repo.name_with_owner)
             and ref.number = grt.resource_number
            left join github_inbox_detail_cache idc
              on lower(idc.repository_key) = lower(repo.name_with_owner)
             and idc.number = grt.resource_number
        )
        select
            sr.id as thread_root_id,
            sr.channel_id,
            sr.channel_name,
            sr.channel_kind,
            sr.body as root_body,
            sr.sender_name as root_sender_name,
            sr.sender_role as root_sender_role,
            sr.created_at,
            coalesce(ra.reply_count, 0) as reply_count,
            coalesce(ra.agent_unread_count, 0) as agent_unread_count,
            coalesce(od.open_decision_count, 0) as open_decision_count,
            (aw.thread_root_id is not null) as has_active_work,
            coalesce(ra.latest_reply_at, sr.created_at) as latest_activity_at,
            latest_msg.body as latest_reply_body,
            latest_msg.sender_name as latest_reply_sender_name,
            latest_msg.sender_role as latest_reply_sender_role,
            tp.participants as participants,
            coalesce(tt.title, '') as topic_title,
            coalesce(tt.title_source, '') as topic_title_source,
            coalesce(tt.pinned, 0) as pinned,
            tt.archived_at,
            gl.github_url,
            gl.github_kind,
            gl.github_number,
            gl.github_repository,
            gl.github_title,
            gl.github_raw_state,
            coalesce(gl.github_is_draft, 0) as github_is_draft,
            gl.github_review_decision,
            gl.github_checks_status,
            t.id as task_id,
            t.number as task_number,
            t.title as task_title,
            t.status as task_status,
            t.assignee_agent_id as task_assignee_id
        from scoped_roots sr
        left join reply_agg ra on ra.thread_root_id = sr.id
        left join messages latest_msg on latest_msg.id = (
            select vr.id from visible_replies vr
            where vr.thread_root_id = sr.id
              and vr.sender_role <> 'system'
            order by julianday(vr.created_at) desc, vr.created_at desc, vr.seq desc
            limit 1
        )
        left join thread_participants tp on tp.thread_root_id = sr.id
        left join open_decisions od on od.thread_root_id = sr.id
        left join active_work aw on aw.thread_root_id = sr.id
        left join thread_topics tt on tt.thread_root_id = sr.id
        left join github_links gl on gl.thread_root_id = sr.id and gl.link_rank = 1
        left join tasks t on t.message_id = sr.id
        order by coalesce(tt.pinned, 0) desc, julianday(coalesce(ra.latest_reply_at, sr.created_at)) desc
        "#,
    )
    .bind(channel_id)
    .bind(candidate_cutoff)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    let mut topics = Vec::new();
    for row in rows {
        let root_body: String = row.get("root_body");
        let root_sender_name: String = row.get("root_sender_name");
        let root_sender_role: String = row.get("root_sender_role");
        let created_at: DateTime<Utc> = row.get("created_at");
        let latest_activity_at: DateTime<Utc> = row.get("latest_activity_at");
        let reply_count: i64 = row.get("reply_count");
        let agent_unread_count: i32 = row.get("agent_unread_count");
        let open_decision_count: i32 = row.get("open_decision_count");
        let has_active_work: bool = row.get("has_active_work");
        let pinned: bool = row.get::<i64, _>("pinned") != 0;
        let archived_at: Option<DateTime<Utc>> = row.get("archived_at");

        let github_url: Option<String> = row.get("github_url");
        let github_kind: Option<String> = row.get("github_kind");
        let github_number: Option<i64> = row.get("github_number");
        let github_repository: Option<String> = row.get("github_repository");
        let github_title: Option<String> = row.get("github_title");
        let github_raw_state: Option<String> = row.get("github_raw_state");
        let github_is_draft: bool = row.get::<i64, _>("github_is_draft") != 0;
        let github_state = normalize_github_state(github_raw_state.as_deref(), github_is_draft);
        let github_review_decision: Option<String> = row.get("github_review_decision");
        let github_checks_status: Option<String> = row.get("github_checks_status");

        let task_id: Option<Uuid> = row.get("task_id");
        let task_number: Option<i64> = row.get("task_number");
        let task_title: Option<String> = row.get("task_title");
        let task_status: Option<String> = row.get("task_status");
        let task_assignee_id: Option<Uuid> = row.get("task_assignee_id");

        let is_archived = classify_is_archived(
            pinned,
            archived_at,
            latest_activity_at,
            open_decision_count,
            has_active_work,
            github_url.as_deref(),
            github_state.as_deref(),
            task_id,
            task_status.as_deref(),
            reply_count,
            now,
        );
        if !include_archived && is_archived {
            continue;
        }

        let topic_title: String = row.get("topic_title");
        let raw_title_source: String = row.get("topic_title_source");
        let custom_title = !topic_title.trim().is_empty();
        let title_source = if !custom_title {
            String::new()
        } else if raw_title_source.trim().is_empty() {
            TOPIC_TITLE_SOURCE_OWNER.to_owned()
        } else {
            raw_title_source
        };
        let title = if custom_title {
            compact_snippet(topic_title.trim(), 140)
        } else if let Some(gh_title) = github_title.as_deref().filter(|s| !s.trim().is_empty()) {
            compact_snippet(gh_title, 140)
        } else if let Some(t_title) = task_title.as_deref().filter(|s| !s.trim().is_empty()) {
            strip_github_task_prefix(t_title)
        } else {
            let candidate = clean_first_line(&root_body, 120);
            if candidate.is_empty() {
                "Untitled topic".to_owned()
            } else {
                candidate
            }
        };

        let latest_reply_body: Option<String> = row.get("latest_reply_body");
        let latest_reply_sender_name: Option<String> = row.get("latest_reply_sender_name");
        let latest_reply_sender_role: Option<String> = row.get("latest_reply_sender_role");

        topics.push(ActiveTopic {
            thread_root_id: row.get("thread_root_id"),
            channel_id: row.get("channel_id"),
            channel_name: row.get("channel_name"),
            channel_kind: row.get("channel_kind"),
            title,
            custom_title,
            title_source,
            root_preview: compact_snippet(&root_body, 180),
            latest_preview: latest_reply_body
                .as_deref()
                .map(|b| compact_snippet(b, 180))
                .unwrap_or_default(),
            latest_sender_name: latest_reply_sender_name.unwrap_or(root_sender_name),
            latest_sender_role: latest_reply_sender_role.unwrap_or(root_sender_role),
            reply_count,
            agent_unread_count,
            open_decision_count,
            has_active_work,
            created_at,
            latest_activity_at,
            pinned,
            archived_at,
            is_archived,
            participants: parse_participants(row.get("participants")),
            github_url,
            github_kind,
            github_number,
            github_repository,
            github_state,
            github_review_decision,
            github_checks_status,
            task_id,
            task_number,
            task_status,
            task_assignee_id,
        });
        if topics.len() >= MAX_ACTIVE_TOPICS {
            break;
        }
    }

    Ok(topics)
}

pub(crate) async fn update_thread_topic_in_pool(
    pool: &SqlitePool,
    thread_root_id: Uuid,
    patch: UpdateThreadTopicPatch,
) -> CommandResult<ThreadTopicState> {
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;

    let root_row = sqlx::query(
        r#"
        select
            m.id,
            m.thread_root_id,
            coalesce(
                (select max(r.created_at) from messages r where r.thread_root_id = m.id and r.sender_role <> 'system' and r.delivery_state <> 'streaming'),
                m.created_at
            ) as latest_at,
            (select count(*) from messages r where r.thread_root_id = m.id and r.sender_role <> 'system' and r.delivery_state <> 'streaming') as reply_count
        from messages m
        where m.id = $1
        "#,
    )
    .bind(thread_root_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(to_string)?;
    let Some(root_row) = root_row else {
        return Err("thread does not exist".to_owned());
    };
    let parent_root: Option<Uuid> = root_row.get("thread_root_id");
    if parent_root.is_some() {
        return Err("topic target must be a thread root message".to_owned());
    }
    let latest_at: DateTime<Utc> = root_row.get("latest_at");
    let reply_count: i64 = root_row.get("reply_count");

    let existing = sqlx::query(
        "select title, title_source, title_reply_count, pinned, archived_at from thread_topics where thread_root_id = $1",
    )
    .bind(thread_root_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(to_string)?;

    let mut title: String = existing
        .as_ref()
        .map(|row| row.get("title"))
        .unwrap_or_default();
    let mut title_source: String = existing
        .as_ref()
        .map(|row| row.get("title_source"))
        .unwrap_or_default();
    if !title.trim().is_empty() && title_source.trim().is_empty() {
        title_source = TOPIC_TITLE_SOURCE_OWNER.to_owned();
    }
    let mut title_reply_count: i64 = existing
        .as_ref()
        .map(|row| row.get("title_reply_count"))
        .unwrap_or(0);
    let mut pinned: bool = existing
        .as_ref()
        .map(|row| row.get::<i64, _>("pinned") != 0)
        .unwrap_or(false);
    let existing_archived_at: Option<DateTime<Utc>> =
        existing.as_ref().and_then(|row| row.get("archived_at"));
    let mut archived_at = existing_archived_at;

    let now = Utc::now();
    if let Some(next_title) = patch.title {
        let trimmed: String = next_title.trim().chars().take(160).collect();
        if trimmed.is_empty() {
            title.clear();
            title_source.clear();
            title_reply_count = 0;
        } else {
            title = trimmed;
            title_source = TOPIC_TITLE_SOURCE_OWNER.to_owned();
            title_reply_count = reply_count;
        }
    }
    if let Some(next_pinned) = patch.pinned {
        pinned = next_pinned;
        if next_pinned {
            archived_at = None;
        }
    }
    if let Some(next_archived) = patch.archived {
        if next_archived {
            pinned = false;
            archived_at = Some(if latest_at > now { latest_at } else { now });
        } else {
            archived_at = None;
            // Restoring an auto-decayed (or aged-out) topic needs a pin so it
            // stays in Active instead of immediately decaying back into Archive.
            if patch.pinned.is_none() {
                let decay_hours = if reply_count >= 2 {
                    MULTI_TURN_DECAY_HOURS
                } else {
                    SINGLE_REPLY_DECAY_HOURS
                };
                let decayed = existing_archived_at.is_none()
                    || now.signed_duration_since(latest_at) > Duration::hours(decay_hours);
                if decayed {
                    pinned = true;
                }
            }
        }
    }
    sqlx::query(
        r#"
        insert into thread_topics (thread_root_id, title, title_source, title_reply_count, pinned, archived_at, updated_at)
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (thread_root_id) do update set
            title = excluded.title,
            title_source = excluded.title_source,
            title_reply_count = excluded.title_reply_count,
            pinned = excluded.pinned,
            archived_at = excluded.archived_at,
            updated_at = excluded.updated_at
        "#,
    )
    .bind(thread_root_id)
    .bind(&title)
    .bind(&title_source)
    .bind(title_reply_count)
    .bind(if pinned { 1_i64 } else { 0_i64 })
    .bind(archived_at)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(to_string)?;

    enqueue_ui_event_in_tx(
        &mut tx,
        &UiEvent::Refresh {
            reason: "thread_topic_updated",
        },
    )
    .await?;
    tx.commit().await.map_err(to_string)?;

    Ok(ThreadTopicState {
        thread_root_id,
        title,
        title_source,
        pinned,
        archived_at,
        updated_at: now,
    })
}

/// Applies an agent-emitted `topic_title` control event for a thread.
/// Owner-set titles are locked and never overwritten by agents.
pub(crate) async fn set_agent_topic_title_in_pool(
    pool: &SqlitePool,
    thread_root_id: Uuid,
    raw_title: &str,
) -> CommandResult<AgentTopicTitleOutcome> {
    let next_title = normalize_agent_topic_title(raw_title)?;

    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;

    let root_row = sqlx::query(
        r#"
        select
            m.id,
            m.thread_root_id,
            (select count(*) from messages r where r.thread_root_id = m.id and r.sender_role <> 'system' and r.delivery_state <> 'streaming') as reply_count
        from messages m
        where m.id = $1
        "#,
    )
    .bind(thread_root_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(to_string)?;
    let Some(root_row) = root_row else {
        return Err("thread does not exist".to_owned());
    };
    let parent_root: Option<Uuid> = root_row.get("thread_root_id");
    if parent_root.is_some() {
        return Err("topic_title target must be a thread root message".to_owned());
    }
    let reply_count: i64 = root_row.get("reply_count");

    let existing = sqlx::query(
        "select title, title_source, pinned, archived_at from thread_topics where thread_root_id = $1",
    )
    .bind(thread_root_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(to_string)?;

    let existing_title: String = existing
        .as_ref()
        .map(|row| row.get("title"))
        .unwrap_or_default();
    let existing_source: String = existing
        .as_ref()
        .map(|row| row.get("title_source"))
        .unwrap_or_default();
    if is_owner_locked_title(&existing_title, &existing_source) {
        return Ok(AgentTopicTitleOutcome::SkippedOwnerLocked {
            existing_title: existing_title.trim().to_owned(),
        });
    }
    if existing_title.trim() == next_title
        && existing_source.eq_ignore_ascii_case(TOPIC_TITLE_SOURCE_AI)
    {
        return Ok(AgentTopicTitleOutcome::Unchanged { title: next_title });
    }

    let pinned: bool = existing
        .as_ref()
        .map(|row| row.get::<i64, _>("pinned") != 0)
        .unwrap_or(false);
    let archived_at: Option<DateTime<Utc>> =
        existing.as_ref().and_then(|row| row.get("archived_at"));
    let now = Utc::now();

    sqlx::query(
        r#"
        insert into thread_topics (thread_root_id, title, title_source, title_reply_count, pinned, archived_at, updated_at)
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (thread_root_id) do update set
            title = excluded.title,
            title_source = excluded.title_source,
            title_reply_count = excluded.title_reply_count,
            pinned = excluded.pinned,
            archived_at = excluded.archived_at,
            updated_at = excluded.updated_at
        "#,
    )
    .bind(thread_root_id)
    .bind(&next_title)
    .bind(TOPIC_TITLE_SOURCE_AI)
    .bind(reply_count)
    .bind(if pinned { 1_i64 } else { 0_i64 })
    .bind(archived_at)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(to_string)?;

    enqueue_ui_event_in_tx(
        &mut tx,
        &UiEvent::Refresh {
            reason: "thread_topic_updated",
        },
    )
    .await?;
    tx.commit().await.map_err(to_string)?;

    Ok(AgentTopicTitleOutcome::Updated {
        title: next_title,
        reply_count,
    })
}

/// Renders a single-line `topic_title:` wake-prompt hint describing the current
/// thread's topic title state so the active agent can name or refresh it cleanly.
pub(crate) async fn load_thread_topic_prompt_line(
    pool: &SqlitePool,
    thread_root_id: Option<Uuid>,
) -> CommandResult<Option<String>> {
    let Some(thread_root_id) = thread_root_id else {
        return Ok(None);
    };

    let row = sqlx::query(
        r#"
        select
            coalesce(tt.title, '') as topic_title,
            coalesce(tt.title_source, '') as topic_title_source,
            coalesce(tt.title_reply_count, 0) as topic_title_reply_count,
            (select count(*) from messages r
             where r.thread_root_id = m.id
               and r.sender_role <> 'system'
               and r.delivery_state <> 'streaming') as reply_count,
            (select
                coalesce(nullif(rrc.title, ''), nullif(ic.title, ''), nullif(ref.title, ''))
             from github_resource_threads grt
             left join channel_github_repositories repo
               on repo.channel_id = grt.channel_id
              and repo.repository_id = grt.repository_id
             left join github_review_request_cache rrc
               on rrc.channel_id = grt.channel_id
              and rrc.pull_number = grt.resource_number
              and grt.resource_kind = 'pull_request'
             left join github_issue_cache ic
               on ic.channel_id = grt.channel_id
              and ic.issue_number = grt.resource_number
              and grt.resource_kind = 'issue'
             left join github_reference_state_cache ref
               on lower(ref.repository_key) = lower(repo.name_with_owner)
              and ref.number = grt.resource_number
             where grt.thread_root_id = m.id
             order by grt.created_at asc
             limit 1) as github_title,
            exists(select 1 from github_resource_threads grt where grt.thread_root_id = m.id) as has_github_link,
            t.title as task_title
        from messages m
        left join thread_topics tt on tt.thread_root_id = m.id
        left join tasks t on t.message_id = m.id
        where m.id = $1
          and m.thread_root_id is null
        "#,
    )
    .bind(thread_root_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;

    let Some(row) = row else {
        return Ok(None);
    };

    let topic_title: String = row.get("topic_title");
    let topic_title_source: String = row.get("topic_title_source");
    let topic_title_reply_count: i64 = row.get("topic_title_reply_count");
    let reply_count: i64 = row.get("reply_count");
    let github_title: Option<String> = row.get("github_title");
    let has_github_link: bool = row.get("has_github_link");
    let task_title: Option<String> = row.get("task_title");

    let quote = |value: &str| {
        serde_json::to_string(&compact_snippet(value, 140))
            .unwrap_or_else(|_| format!("\"{}\"", compact_snippet(value, 140)))
    };

    if is_owner_locked_title(&topic_title, &topic_title_source) {
        return Ok(Some(format!(
            "{} (set by owner; do not change)",
            quote(&topic_title)
        )));
    }

    if !topic_title.trim().is_empty() {
        let new_replies = reply_count.saturating_sub(topic_title_reply_count);
        if new_replies >= AI_TOPIC_TITLE_REFRESH_HINT_REPLIES {
            return Ok(Some(format!(
                "{} (ai, now reply {reply_count}; emit topic_title only if the topic clearly shifted)",
                quote(&topic_title)
            )));
        }
        return Ok(Some(format!(
            "{} (ai; keep unless clearly inaccurate or the topic shifted)",
            quote(&topic_title)
        )));
    }

    let effective_github_title = github_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| compact_snippet(s, 140))
        .or_else(|| {
            if has_github_link {
                task_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(strip_github_task_prefix)
            } else {
                None
            }
        });

    if let Some(gh_title) = effective_github_title {
        if reply_count >= GITHUB_TOPIC_DRIFT_HINT_REPLIES {
            return Ok(Some(format!(
                "{} (from GitHub PR/Issue, now reply {reply_count}; keep if still focused on it, or emit topic_title if the thread moved to a different topic)",
                quote(&gh_title)
            )));
        }
        return Ok(Some(format!(
            "{} (from GitHub PR/Issue; keep as-is while focused on this item)",
            quote(&gh_title)
        )));
    }

    Ok(Some(
        r#"none (emit one `LANTOR_EVENT {"type":"topic_title","title":"<short summary>"}` when you reply, unless replying silently or to a brief greeting)"#
            .to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use chrono::{Duration, Utc};
    use uuid::Uuid;

    use super::{load_active_topics_at, update_thread_topic_in_pool, UpdateThreadTopicPatch};
    use crate::test_support::{drop_test_schema, test_pool};

    #[tokio::test]
    async fn active_topics_reflect_pin_archive_decay_and_github_pr_lifecycle() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let now = Utc::now();

        let channel_id = Uuid::new_v4();
        sqlx::query("insert into channels (id, name, description, kind) values ($1, 'vllm-dev', '', 'channel')")
            .bind(channel_id)
            .execute(&pool)
            .await
            .unwrap();
        let agent_id = Uuid::new_v4();
        sqlx::query("insert into agents (id, handle, display_name, role) values ($1, 'arch', 'Arch', 'agent')")
            .bind(agent_id)
            .execute(&pool)
            .await
            .unwrap();
        // Advance channel read marker so unread count doesn't pin old threads active.
        sqlx::query("insert into channel_read_state (channel_id, last_read_at, last_read_seq) values ($1, $2, 999999)")
            .bind(channel_id)
            .bind(now)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "insert into channel_github_repositories (channel_id, repository_id, name_with_owner, url, account_login, review_login) values ($1, 'repo-1', 'vllm-project/vllm', 'https://github.com/vllm-project/vllm', 'chenzl25', 'chenzl25')",
        )
        .bind(channel_id)
        .execute(&pool)
        .await
        .unwrap();

        // 1. Multi-turn chat thread from 36 hours ago -> active (<= 48h).
        let recent_root = Uuid::new_v4();
        let thirty_six_hours_ago = now - Duration::hours(36);
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', 'Design active topics workspace', $3)")
            .bind(recent_root).bind(channel_id).bind(thirty_six_hours_ago)
            .execute(&pool).await.unwrap();
        for offset in [1_i64, 2] {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Arch', 'agent', 'Reply', $5)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(recent_root).bind(agent_id)
                .bind(thirty_six_hours_ago + Duration::minutes(offset))
                .execute(&pool).await.unwrap();
        }

        // 2. Single-reply quick question from 14 hours ago -> decayed (> 12h).
        let quick_root = Uuid::new_v4();
        let fourteen_hours_ago = now - Duration::hours(14);
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', 'Quick syntax question', $3)")
            .bind(quick_root).bind(channel_id).bind(fourteen_hours_ago)
            .execute(&pool).await.unwrap();
        sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Arch', 'agent', 'Answer', $5)")
            .bind(Uuid::new_v4()).bind(channel_id).bind(quick_root).bind(agent_id)
            .bind(fourteen_hours_ago + Duration::minutes(1))
            .execute(&pool).await.unwrap();

        // 3. Recent open GitHub PR review thread (20h ago, 2 replies) whose legacy task
        //    was marked 'done' -> stays active (<= 48h).
        let open_pr_root = Uuid::new_v4();
        let twenty_hours_ago = now - Duration::hours(20);
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, is_task, created_at) values ($1, $2, 'Dylan', 'owner', 'Review PR #72015', true, $3)")
            .bind(open_pr_root).bind(channel_id).bind(twenty_hours_ago)
            .execute(&pool).await.unwrap();
        for offset in [1_i64, 2] {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Arch', 'agent', 'Review reply', $5)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(open_pr_root).bind(agent_id)
                .bind(twenty_hours_ago + Duration::minutes(offset))
                .execute(&pool).await.unwrap();
        }
        let open_pr_task_id: Uuid = sqlx::query_scalar(
            "insert into tasks (message_id, channel_id, title, status, assignee_agent_id, version, created_at, updated_at) values ($1, $2, 'Review vllm-project/vllm#72015: Rust Frontend LoRA', 'done', $3, 1, $4, $4) returning id",
        )
        .bind(open_pr_root).bind(channel_id).bind(agent_id).bind(twenty_hours_ago)
        .fetch_one(&pool).await.unwrap();
        sqlx::query(
            "insert into github_resource_threads (channel_id, repository_id, resource_kind, resource_number, resource_url, thread_root_id, task_id, head_sha) values ($1, 'repo-1', 'pull_request', 72015, 'https://github.com/vllm-project/vllm/pull/72015', $2, $3, 'abc')",
        )
        .bind(channel_id).bind(open_pr_root).bind(open_pr_task_id)
        .execute(&pool).await.unwrap();
        sqlx::query(
            "insert into github_reference_state_cache (repository_key, number, kind, name_with_owner, title, url, state, state_reason, is_draft, checks_status, github_updated_at, fetched_at) values ('vllm-project/vllm', 72015, 'pull', 'vllm-project/vllm', 'Rust Frontend LoRA', 'https://github.com/vllm-project/vllm/pull/72015', 'open', '', 0, 'success', $1, $1)",
        )
        .bind(now)
        .execute(&pool).await.unwrap();

        // 4. Stale open GitHub PR thread (50h ago, no active work/decision/pin) -> decayed (> 48h).
        let stale_pr_root = Uuid::new_v4();
        let fifty_hours_ago = now - Duration::hours(50);
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, is_task, created_at) values ($1, $2, 'Dylan', 'owner', 'Review PR #70001', true, $3)")
            .bind(stale_pr_root).bind(channel_id).bind(fifty_hours_ago)
            .execute(&pool).await.unwrap();
        for offset in [1_i64, 2] {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Arch', 'agent', 'Old review reply', $5)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(stale_pr_root).bind(agent_id)
                .bind(fifty_hours_ago + Duration::minutes(offset))
                .execute(&pool).await.unwrap();
        }
        sqlx::query(
            "insert into github_resource_threads (channel_id, repository_id, resource_kind, resource_number, resource_url, thread_root_id, head_sha) values ($1, 'repo-1', 'pull_request', 70001, 'https://github.com/vllm-project/vllm/pull/70001', $2, 'old')",
        )
        .bind(channel_id).bind(stale_pr_root)
        .execute(&pool).await.unwrap();
        sqlx::query(
            "insert into github_reference_state_cache (repository_key, number, kind, name_with_owner, title, url, state, state_reason, is_draft, checks_status, github_updated_at, fetched_at) values ('vllm-project/vllm', 70001, 'pull', 'vllm-project/vllm', 'Stale Open PR', 'https://github.com/vllm-project/vllm/pull/70001', 'open', '', 0, 'success', $1, $1)",
        )
        .bind(now)
        .execute(&pool).await.unwrap();

        // 5. Stale legacy unclosed task (50h ago, status = 'in_progress') -> decayed (> 48h).
        let stale_task_root = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, is_task, created_at) values ($1, $2, 'Dylan', 'owner', 'Legacy unfinished task', true, $3)")
            .bind(stale_task_root).bind(channel_id).bind(fifty_hours_ago)
            .execute(&pool).await.unwrap();
        for offset in [1_i64, 2] {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Arch', 'agent', 'Old task reply', $5)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(stale_task_root).bind(agent_id)
                .bind(fifty_hours_ago + Duration::minutes(offset))
                .execute(&pool).await.unwrap();
        }
        sqlx::query(
            "insert into tasks (message_id, channel_id, title, status, assignee_agent_id, version, created_at, updated_at) values ($1, $2, 'Legacy unfinished task', 'in_progress', $3, 1, $4, $4)",
        )
        .bind(stale_task_root).bind(channel_id).bind(agent_id).bind(fifty_hours_ago)
        .execute(&pool).await.unwrap();

        // 6. Merged GitHub PR review thread -> auto-archived even if recent!
        let merged_pr_root = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, is_task, created_at) values ($1, $2, 'Dylan', 'owner', 'Review PR #74264', true, $3)")
            .bind(merged_pr_root).bind(channel_id).bind(now - Duration::hours(2))
            .execute(&pool).await.unwrap();
        sqlx::query(
            "insert into github_resource_threads (channel_id, repository_id, resource_kind, resource_number, resource_url, thread_root_id, head_sha) values ($1, 'repo-1', 'pull_request', 74264, 'https://github.com/vllm-project/vllm/pull/74264', $2, 'def')",
        )
        .bind(channel_id).bind(merged_pr_root)
        .execute(&pool).await.unwrap();
        sqlx::query(
            "insert into github_reference_state_cache (repository_key, number, kind, name_with_owner, title, url, state, state_reason, is_draft, checks_status, github_updated_at, fetched_at) values ('vllm-project/vllm', 74264, 'pull', 'vllm-project/vllm', 'Merged PR', 'https://github.com/vllm-project/vllm/pull/74264', 'merged', '', 0, 'success', $1, $1)",
        )
        .bind(now)
        .execute(&pool).await.unwrap();

        // 7. Stale thread (> 48h) with active running work -> stays active!
        let live_stale_root = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', 'Long running investigation', $3)")
            .bind(live_stale_root).bind(channel_id).bind(fifty_hours_ago)
            .execute(&pool).await.unwrap();
        sqlx::query(
            "insert into agent_work_items (agent_id, channel_id, thread_root_id, title, status, context) values ($1, $2, $3, 'Investigating', 'running', '')",
        )
        .bind(agent_id).bind(channel_id).bind(live_stale_root)
        .execute(&pool).await.unwrap();

        let active = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        let active_ids: Vec<Uuid> = active.iter().map(|t| t.thread_root_id).collect();
        assert_eq!(active_ids, vec![open_pr_root, recent_root, live_stale_root]);
        assert_eq!(active[0].title, "Rust Frontend LoRA");
        assert_eq!(active[0].github_state.as_deref(), Some("open"));

        // Pinning the decayed quick thread brings it to the top with a custom title.
        update_thread_topic_in_pool(
            &pool,
            quick_root,
            UpdateThreadTopicPatch {
                title: Some("Important pinned note".to_owned()),
                pinned: Some(true),
                archived: None,
            },
        )
        .await
        .unwrap();
        let after_pin = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        assert_eq!(after_pin[0].thread_root_id, quick_root);
        assert!(after_pin[0].pinned);
        assert_eq!(after_pin[0].title, "Important pinned note");

        // Archiving recent_root hides it from active and moves it into include_archived.
        update_thread_topic_in_pool(
            &pool,
            recent_root,
            UpdateThreadTopicPatch {
                title: None,
                pinned: None,
                archived: Some(true),
            },
        )
        .await
        .unwrap();
        let after_archive = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        assert!(!after_archive
            .iter()
            .any(|t| t.thread_root_id == recent_root));

        // Restoring an auto-decayed topic brings it back to Active (pinned).
        let restored = update_thread_topic_in_pool(
            &pool,
            stale_task_root,
            UpdateThreadTopicPatch {
                title: None,
                pinned: None,
                archived: Some(false),
            },
        )
        .await
        .unwrap();
        assert!(restored.pinned);

        // Posting a fresh reply on stale_pr_root reawakens it back into Active automatically.
        sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Arch', 'agent', 'New follow-up', $5)")
            .bind(Uuid::new_v4()).bind(channel_id).bind(stale_pr_root).bind(agent_id)
            .bind(now - Duration::minutes(5))
            .execute(&pool).await.unwrap();
        let after_reawaken = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        assert!(after_reawaken
            .iter()
            .any(|t| t.thread_root_id == stale_pr_root));
        assert!(after_reawaken
            .iter()
            .any(|t| t.thread_root_id == stale_task_root && t.pinned));

        let with_archived = load_active_topics_at(&pool, Some(channel_id), true, now)
            .await
            .unwrap();
        assert!(with_archived
            .iter()
            .any(|t| t.thread_root_id == recent_root && t.is_archived));
        assert!(with_archived
            .iter()
            .any(|t| t.thread_root_id == merged_pr_root && t.is_archived));
        drop_test_schema(pool, schema).await;
    }

    #[tokio::test]
    async fn stale_unread_thread_decays_out_of_active_after_48h() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let now = Utc::now();
        let channel_id = Uuid::new_v4();
        sqlx::query("insert into channels (id, name, description, kind) values ($1, 'lantor-dev', '', 'channel')")
            .bind(channel_id)
            .execute(&pool)
            .await
            .unwrap();
        let agent_id = Uuid::new_v4();
        sqlx::query("insert into agents (id, handle, display_name, role) values ($1, 'neon', 'Neon', 'agent')")
            .bind(agent_id)
            .execute(&pool)
            .await
            .unwrap();

        // No channel_read_state row => agent replies remain unread (agent_unread_count > 0).
        let stale_unread_root = Uuid::new_v4();
        let three_days_ago = now - Duration::days(3);
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', 'Old unread thread', $3)")
            .bind(stale_unread_root).bind(channel_id).bind(three_days_ago)
            .execute(&pool).await.unwrap();
        for offset in [1_i64, 2] {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Neon', 'agent', 'Unread reply', $5)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(stale_unread_root).bind(agent_id)
                .bind(three_days_ago + Duration::minutes(offset))
                .execute(&pool).await.unwrap();
        }

        let active = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        assert!(
            active.is_empty(),
            "stale thread with old unread count must decay out of Active"
        );

        let archived = load_active_topics_at(&pool, Some(channel_id), true, now)
            .await
            .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].thread_root_id, stale_unread_root);
        assert!(archived[0].agent_unread_count > 0);
        assert!(archived[0].is_archived);
        drop_test_schema(pool, schema).await;
    }

    #[tokio::test]
    async fn github_review_task_does_not_auto_flip_to_in_review_after_first_turn() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let channel_id = Uuid::new_v4();
        sqlx::query("insert into channels (id, name, description, kind) values ($1, 'vllm-dev', '', 'channel')")
            .bind(channel_id)
            .execute(&pool)
            .await
            .unwrap();
        let agent_id = Uuid::new_v4();
        sqlx::query("insert into agents (id, handle, display_name, role) values ($1, 'arch', 'Arch', 'agent')")
            .bind(agent_id)
            .execute(&pool)
            .await
            .unwrap();
        let root_id = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, is_task) values ($1, $2, 'Dylan', 'owner', 'Review PR', true)")
            .bind(root_id).bind(channel_id)
            .execute(&pool).await.unwrap();
        let task_id: Uuid = sqlx::query_scalar(
            "insert into tasks (message_id, channel_id, title, status, assignee_agent_id, version) values ($1, $2, 'Review vllm#100: test', 'in_progress', $3, 1) returning id",
        )
        .bind(root_id).bind(channel_id).bind(agent_id)
        .fetch_one(&pool).await.unwrap();
        sqlx::query(
            "insert into github_resource_threads (channel_id, repository_id, resource_kind, resource_number, resource_url, thread_root_id, task_id, head_sha) values ($1, 'repo-1', 'pull_request', 100, 'https://github.com/vllm-project/vllm/pull/100', $2, $3, 'sha1')",
        )
        .bind(channel_id).bind(root_id).bind(task_id)
        .execute(&pool).await.unwrap();
        let work_item_id: Uuid = sqlx::query_scalar(
            "insert into agent_work_items (agent_id, channel_id, thread_root_id, task_id, title, status, context) values ($1, $2, $3, $4, 'Review PR', 'done', '') returning id",
        )
        .bind(agent_id).bind(channel_id).bind(root_id).bind(task_id)
        .fetch_one(&pool).await.unwrap();

        crate::agent_work_dispatch::mark_task_after_work_item_finished(
            &pool,
            work_item_id,
            agent_id,
            Uuid::new_v4(),
            "done",
        )
        .await
        .unwrap();

        let status: String = sqlx::query_scalar("select status from tasks where id = $1")
            .bind(task_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(status, "in_progress");
        drop_test_schema(pool, schema).await;
    }

    #[tokio::test]
    async fn agent_topic_title_respects_owner_lock_pin_preservation_and_prompt_hints() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let now = Utc::now();
        let channel_id = Uuid::new_v4();
        sqlx::query("insert into channels (id, name, description, kind) values ($1, 'lantor-dev', '', 'channel')")
            .bind(channel_id)
            .execute(&pool)
            .await
            .unwrap();
        let agent_id = Uuid::new_v4();
        sqlx::query("insert into agents (id, handle, display_name, role) values ($1, 'theo', 'Theo', 'agent')")
            .bind(agent_id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("insert into channel_github_repositories (channel_id, repository_id, name_with_owner, url, account_login, review_login) values ($1, 'repo-1', 'vllm-project/vllm', 'https://github.com/vllm-project/vllm', 'chenzl25', 'chenzl25')")
            .bind(channel_id)
            .execute(&pool)
            .await
            .unwrap();

        // 1. Plain chat thread starts with `topic_title: none (...)`.
        let root_id = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', '@Theo 看一下截图', $3)")
            .bind(root_id).bind(channel_id).bind(now - Duration::minutes(10))
            .execute(&pool).await.unwrap();
        let reply_id = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Theo', 'agent', '好的', $5)")
            .bind(reply_id).bind(channel_id).bind(root_id).bind(agent_id).bind(now - Duration::minutes(9))
            .execute(&pool).await.unwrap();

        let initial_hint = super::load_thread_topic_prompt_line(&pool, Some(root_id))
            .await
            .unwrap()
            .expect("hint for root thread");
        assert!(initial_hint.starts_with("none (emit one"));

        // Rejects empty titles and reply targets.
        assert!(super::set_agent_topic_title_in_pool(&pool, root_id, "   ")
            .await
            .is_err());
        assert!(
            super::set_agent_topic_title_in_pool(&pool, reply_id, "Valid")
                .await
                .is_err()
        );

        // Agent sets title (with surrounding quotes/newlines normalized).
        let set_outcome = super::set_agent_topic_title_in_pool(
            &pool,
            root_id,
            "  \"# 修复 GitHub 列表\nDIFF 列截断\"  ",
        )
        .await
        .unwrap();
        assert_eq!(
            set_outcome,
            super::AgentTopicTitleOutcome::Updated {
                title: "修复 GitHub 列表 DIFF 列截断".to_owned(),
                reply_count: 1,
            }
        );

        // Identical title is a clean no-op.
        let repeat_outcome =
            super::set_agent_topic_title_in_pool(&pool, root_id, "修复 GitHub 列表 DIFF 列截断")
                .await
                .unwrap();
        assert_eq!(
            repeat_outcome,
            super::AgentTopicTitleOutcome::Unchanged {
                title: "修复 GitHub 列表 DIFF 列截断".to_owned(),
            }
        );

        let topics = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        assert_eq!(topics.len(), 1);
        assert_eq!(topics[0].title, "修复 GitHub 列表 DIFF 列截断");
        assert!(topics[0].custom_title);
        assert_eq!(topics[0].title_source, super::TOPIC_TITLE_SOURCE_AI);

        // Pinning without touching title must keep title_source = "ai".
        let pinned = update_thread_topic_in_pool(
            &pool,
            root_id,
            UpdateThreadTopicPatch {
                title: None,
                pinned: Some(true),
                archived: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(pinned.title, "修复 GitHub 列表 DIFF 列截断");
        assert_eq!(pinned.title_source, super::TOPIC_TITLE_SOURCE_AI);
        assert!(pinned.pinned);

        let ai_hint_recent = super::load_thread_topic_prompt_line(&pool, Some(root_id))
            .await
            .unwrap()
            .unwrap();
        assert!(
            ai_hint_recent.contains("(ai; keep unless clearly inaccurate or the topic shifted)")
        );

        // After 5+ new replies, hint mentions current reply count and shift condition.
        for offset in 1..=5_i64 {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, 'Dylan', 'owner', 'follow up', $4)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(root_id).bind(now - Duration::minutes(8 - offset))
                .execute(&pool).await.unwrap();
        }
        let ai_hint_shifted = super::load_thread_topic_prompt_line(&pool, Some(root_id))
            .await
            .unwrap()
            .unwrap();
        assert!(ai_hint_shifted
            .contains("(ai, now reply 6; emit topic_title only if the topic clearly shifted)"));

        // Agent can refine an AI title when topic evolves.
        let refined =
            super::set_agent_topic_title_in_pool(&pool, root_id, "GitHub 列表列宽与移动端布局修复")
                .await
                .unwrap();
        assert_eq!(
            refined,
            super::AgentTopicTitleOutcome::Updated {
                title: "GitHub 列表列宽与移动端布局修复".to_owned(),
                reply_count: 6,
            }
        );

        // Owner manual rename locks the title against agent overwrites.
        let owner_state = update_thread_topic_in_pool(
            &pool,
            root_id,
            UpdateThreadTopicPatch {
                title: Some("我的手动标题".to_owned()),
                pinned: None,
                archived: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(owner_state.title_source, super::TOPIC_TITLE_SOURCE_OWNER);
        let owner_hint = super::load_thread_topic_prompt_line(&pool, Some(root_id))
            .await
            .unwrap()
            .unwrap();
        assert!(owner_hint.contains("set by owner; do not change"));

        let blocked = super::set_agent_topic_title_in_pool(&pool, root_id, "AI 试图覆盖")
            .await
            .unwrap();
        assert_eq!(
            blocked,
            super::AgentTopicTitleOutcome::SkippedOwnerLocked {
                existing_title: "我的手动标题".to_owned(),
            }
        );

        // Clearing owner title unlocks AI naming again.
        let cleared = update_thread_topic_in_pool(
            &pool,
            root_id,
            UpdateThreadTopicPatch {
                title: Some("   ".to_owned()),
                pinned: None,
                archived: None,
            },
        )
        .await
        .unwrap();
        assert!(cleared.title.is_empty());
        assert!(cleared.title_source.is_empty());

        let unlocked = super::set_agent_topic_title_in_pool(&pool, root_id, "重新由 AI 命名")
            .await
            .unwrap();
        assert!(matches!(
            unlocked,
            super::AgentTopicTitleOutcome::Updated { .. }
        ));

        // 2. GitHub PR thread keeps PR title initially, then suggests drift check after 6 replies.
        let pr_root = Uuid::new_v4();
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', 'Review PR #73202', $3)")
            .bind(pr_root).bind(channel_id).bind(now - Duration::minutes(30))
            .execute(&pool).await.unwrap();
        sqlx::query("insert into github_resource_threads (channel_id, repository_id, resource_kind, resource_number, resource_url, thread_root_id, head_sha) values ($1, 'repo-1', 'pull_request', 73202, 'https://github.com/vllm-project/vllm/pull/73202', $2, 'abc')")
            .bind(channel_id).bind(pr_root)
            .execute(&pool).await.unwrap();
        sqlx::query("insert into github_reference_state_cache (repository_key, number, kind, name_with_owner, title, url, state, state_reason, is_draft, checks_status, github_updated_at, fetched_at) values ('vllm-project/vllm', 73202, 'pull', 'vllm-project/vllm', 'Configure dynamo-multimodal by data', 'https://github.com/vllm-project/vllm/pull/73202', 'open', '', 1, 'success', $1, $1)")
            .bind(now)
            .execute(&pool).await.unwrap();

        let pr_hint_early = super::load_thread_topic_prompt_line(&pool, Some(pr_root))
            .await
            .unwrap()
            .unwrap();
        assert!(pr_hint_early.contains("Configure dynamo-multimodal by data"));
        assert!(pr_hint_early.contains("from GitHub PR/Issue; keep as-is"));

        for offset in 1..=6_i64 {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, 'Dylan', 'owner', 'drift reply', $4)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(pr_root).bind(now - Duration::minutes(20 - offset))
                .execute(&pool).await.unwrap();
        }
        let pr_hint_drifted = super::load_thread_topic_prompt_line(&pool, Some(pr_root))
            .await
            .unwrap()
            .unwrap();
        assert!(pr_hint_drifted.contains(
            "now reply 6; keep if still focused on it, or emit topic_title if the thread moved"
        ));

        // 3. Unpinned AI-titled thread still decays normally after 48h.
        let old_root = Uuid::new_v4();
        let old_time = now - Duration::hours(60);
        sqlx::query("insert into messages (id, channel_id, sender_name, sender_role, body, created_at) values ($1, $2, 'Dylan', 'owner', 'Old chat', $3)")
            .bind(old_root).bind(channel_id).bind(old_time)
            .execute(&pool).await.unwrap();
        for offset in [1_i64, 2] {
            sqlx::query("insert into messages (id, channel_id, thread_root_id, sender_agent_id, sender_name, sender_role, body, created_at) values ($1, $2, $3, $4, 'Theo', 'agent', 'old reply', $5)")
                .bind(Uuid::new_v4()).bind(channel_id).bind(old_root).bind(agent_id).bind(old_time + Duration::minutes(offset))
                .execute(&pool).await.unwrap();
        }
        super::set_agent_topic_title_in_pool(&pool, old_root, "旧话题总结")
            .await
            .unwrap();
        let active_after_old = load_active_topics_at(&pool, Some(channel_id), false, now)
            .await
            .unwrap();
        assert!(!active_after_old
            .iter()
            .any(|t| t.thread_root_id == old_root));

        drop_test_schema(pool, schema).await;
    }
}
