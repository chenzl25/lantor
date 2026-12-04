use std::collections::HashSet;

use sqlx::{Row, Sqlite, SqlitePool, Transaction};
use uuid::Uuid;

use crate::app::{to_string, CommandResult};
use crate::attachments::remove_attachment_files;
use crate::events::activity::record_agent_activity;
use crate::models::{Channel, ChannelMember, ThreadActivity, ThreadParticipant};
use crate::ui_notifications::{enqueue_ui_event_in_tx, UiEvent};

async fn enqueue_channel_member_change_in_tx(
    transaction: &mut Transaction<'_, Sqlite>,
    channel_id: Uuid,
    agent_id: Uuid,
    member: bool,
    reason: &str,
) -> CommandResult<()> {
    if !member {
        return enqueue_ui_event_in_tx(
            transaction,
            &UiEvent::ChannelMemberRemove {
                reason,
                channel_id,
                agent_id,
            },
        )
        .await;
    }

    let row = sqlx::query(
        r#"
        select a.handle as agent_handle,
               a.display_name as agent_display_name,
               cm.created_at as created_at
        from channel_members cm
        join agents a on a.id = cm.agent_id
        where cm.channel_id = $1 and cm.agent_id = $2
        "#,
    )
    .bind(channel_id)
    .bind(agent_id)
    .fetch_optional(&mut **transaction)
    .await
    .map_err(to_string)?;
    let Some(row) = row else {
        return enqueue_ui_event_in_tx(transaction, &UiEvent::Refresh { reason }).await;
    };
    let member = ChannelMember {
        channel_id,
        agent_id,
        agent_handle: row.get("agent_handle"),
        agent_display_name: row.get("agent_display_name"),
        created_at: row.get("created_at"),
    };
    enqueue_ui_event_in_tx(
        transaction,
        &UiEvent::ChannelMemberUpsert {
            reason,
            member: &member,
        },
    )
    .await
}

pub(crate) async fn load_channels(pool: &SqlitePool) -> CommandResult<Vec<Channel>> {
    let rows = sqlx::query(
        r#"
        with unread_messages as (
            select c.id as channel_id, m.sender_role, m.seq, m.thread_root_id
            from channels c
            left join channel_read_state r on r.channel_id = c.id
            join messages m on m.channel_id = c.id
              and m.seq > coalesce(r.last_read_seq, 0)
              -- Legacy writers can still insert timestamp-only markers.
              -- Migrated markers and new mark_read requests use seq only.
              and (r.last_read_seq is not null or julianday(m.created_at) > julianday(
                coalesce(r.last_read_at, '0001-01-01T00:00:00+00:00')
              ))
              and m.sender_role <> 'owner'
              and m.delivery_state <> 'streaming'
              and not (
                m.sender_role <> 'system'
                and m.delivery_state = 'complete'
                and trim(m.body) = ''
                and m.stream_key glob '????????-????-????-????-????????????:*'
                and not exists (
                  select 1 from message_attachments ma where ma.message_id = m.id
                )
                and not exists (
                  select 1 from artifacts ar where ar.message_id = m.id
                )
              )
              -- A thread receipt (from a thread shown without the
              -- conversation, e.g. expanded) also reads those replies here.
              and not exists (
                select 1 from owner_inbox_read_state thread_read
                where m.thread_root_id is not null
                  and thread_read.item_id = 'thread:' || lower(
                    substr(hex(m.thread_root_id), 1, 8) || '-' ||
                    substr(hex(m.thread_root_id), 9, 4) || '-' ||
                    substr(hex(m.thread_root_id), 13, 4) || '-' ||
                    substr(hex(m.thread_root_id), 17, 4) || '-' ||
                    substr(hex(m.thread_root_id), 21, 12)
                  )
                  and julianday(m.created_at) <= julianday(thread_read.read_until)
              )
        ), unread_counts as (
            select channel_id, count(*) as unread_count,
                   sum(case when sender_role not in ('owner', 'system') then 1 else 0 end) as agent_unread_count,
                   -- Clients open a channel at its first unread top-level
                   -- message; unread thread replies do not move that point.
                   min(case when thread_root_id is null then seq end) as first_unread_root_seq
            from unread_messages
            group by channel_id
        ), github_sources as (
            -- Once the GitHub inbox is on for the account a channel reviews
            -- as, its notifications are the channel's GitHub unread state.
            select b.channel_id, b.name_with_owner, b.review_attention_synced_at,
                   b.issue_queue_synced_at,
                   coalesce((
                       select s.enabled and s.account_login <> ''
                              and lower(s.account_login) = lower(b.review_login)
                       from github_inbox_state s
                       where s.id = 1
                   ), 0) as from_inbox
            from channel_github_repositories b
        )
        select
            c.id,
            c.name,
            c.description,
            c.kind,
            c.dm_agent_id,
            (select created_at from messages m where m.channel_id = c.id order by m.seq desc limit 1) as latest_message_at,
            coalesce(unread_counts.unread_count, 0) as unread_count,
            coalesce(unread_counts.agent_unread_count, 0) as agent_unread_count,
            unread_counts.first_unread_root_seq,
            cast(case
                when github_sources.from_inbox then (
                    select count(*)
                    from github_inbox_threads notification
                    where lower(notification.repository) = lower(github_sources.name_with_owner)
                      and notification.unread
                      and notification.subject_type in ('PullRequest', 'Issue')
                )
                else (
                    select count(*)
                    from github_review_request_cache review_attention
                    where review_attention.channel_id = c.id
                      and review_attention.is_review_requested
                      and review_attention.attention_unread
                )
            end as integer) as github_unread_count,
            coalesce(github_sources.from_inbox, 0) as github_unread_from_inbox,
            github_sources.review_attention_synced_at as github_review_synced_at,
            github_sources.issue_queue_synced_at as github_issue_synced_at
        from channels c
        left join unread_counts on unread_counts.channel_id = c.id
        left join github_sources on github_sources.channel_id = c.id
        order by
          case
            when c.kind = 'channel' and c.name = 'lantor' then 0
            when c.kind = 'channel' then 1
            else 2
          end,
          c.name
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    Ok(rows
        .into_iter()
        .map(|row| Channel {
            id: row.get("id"),
            name: row.get("name"),
            description: row.get("description"),
            kind: row.get("kind"),
            dm_agent_id: row.get("dm_agent_id"),
            unread_count: row.get("unread_count"),
            agent_unread_count: row.get("agent_unread_count"),
            first_unread_root_seq: row.get("first_unread_root_seq"),
            github_unread_count: row.get("github_unread_count"),
            github_unread_from_inbox: row.get("github_unread_from_inbox"),
            github_review_synced_at: row.get("github_review_synced_at"),
            github_issue_synced_at: row.get("github_issue_synced_at"),
            latest_message_at: row.get("latest_message_at"),
        })
        .collect())
}

pub(crate) async fn load_thread_activities(
    pool: &SqlitePool,
) -> CommandResult<Vec<ThreadActivity>> {
    load_channel_thread_activities(pool, None).await
}

pub(crate) async fn load_channel_thread_activities(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
) -> CommandResult<Vec<ThreadActivity>> {
    let rows = sqlx::query(
        r#"
        with visible_thread_replies as not materialized (
            select
                m.id,
                m.seq,
                m.channel_id,
                m.thread_root_id,
                m.sender_role,
                m.sender_name,
                m.sender_agent_id,
                m.created_at
            from messages m
            where m.thread_root_id is not null
              and ($1 is null or m.channel_id = $1)
              and m.delivery_state <> 'streaming'
              and not (
                m.sender_role <> 'system'
                and m.sender_role <> 'owner'
                and m.stream_key glob '????????-????-????-????-????????????:*'
                and m.delivery_state = 'complete'
                and trim(m.body) = ''
                and not exists (
                  select 1 from message_attachments ma where ma.message_id = m.id
                )
                and not exists (
                  select 1 from artifacts ar where ar.message_id = m.id
                )
              )
        ),
        thread_read_markers as (
            select
                root.id as thread_root_id,
                read_state.last_read_seq as channel_read_seq,
                case
                    when read_state.last_read_seq is not null then thread_read_state.read_until
                    when thread_read_state.read_until is null then read_state.last_read_at
                    when read_state.last_read_at is null then thread_read_state.read_until
                    when julianday(thread_read_state.read_until) >= julianday(read_state.last_read_at)
                        then thread_read_state.read_until
                    else read_state.last_read_at
                end as read_until
            from messages root
            left join channel_read_state read_state on read_state.channel_id = root.channel_id
            left join owner_inbox_read_state thread_read_state
              on thread_read_state.item_id = 'thread:' || lower(
                substr(hex(root.id), 1, 8) || '-' ||
                substr(hex(root.id), 9, 4) || '-' ||
                substr(hex(root.id), 13, 4) || '-' ||
                substr(hex(root.id), 17, 4) || '-' ||
                substr(hex(root.id), 21, 12)
              )
            where root.thread_root_id is null
              and ($1 is null or root.channel_id = $1)
        ),
        totals as (
        select
            root.id as thread_root_id,
            root.channel_id,
            count(*) as reply_count,
            cast(sum(case
                when reply.sender_role <> 'owner'
                  and (read_marker.channel_read_seq is null or reply.seq > read_marker.channel_read_seq)
                  and julianday(reply.created_at) > julianday(
                    coalesce(read_marker.read_until, '0001-01-01T00:00:00+00:00')
                  ) then 1
                else 0
            end) as integer) as unread_count,
            cast(sum(case
                when reply.sender_role not in ('owner', 'system')
                  and (read_marker.channel_read_seq is null or reply.seq > read_marker.channel_read_seq)
                  and julianday(reply.created_at) > julianday(
                    coalesce(read_marker.read_until, '0001-01-01T00:00:00+00:00')
                  ) then 1
                else 0
            end) as integer) as agent_unread_count,
            min(case
                when reply.sender_role not in ('owner', 'system')
                  and (read_marker.channel_read_seq is null or reply.seq > read_marker.channel_read_seq)
                  and julianday(reply.created_at) > julianday(
                    coalesce(read_marker.read_until, '0001-01-01T00:00:00+00:00')
                  ) then reply.seq
                else null
            end) as first_unread_agent_seq,
            root.id as latest_root_id
        from messages root
        join visible_thread_replies reply on reply.thread_root_id = root.id
        left join thread_read_markers read_marker on read_marker.thread_root_id = root.id
        where root.thread_root_id is null
          and ($1 is null or root.channel_id = $1)
        group by root.id, root.channel_id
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
                from visible_thread_replies
                where sender_role <> 'system'
                group by thread_root_id, sender_role, sender_name, sender_agent_id
            )
            group by thread_root_id
        )
        select totals.thread_root_id, totals.channel_id, totals.reply_count, totals.unread_count,
               totals.agent_unread_count, first_unread.id as first_unread_agent_message_id,
               latest.id as latest_message_id, latest.created_at as latest_activity_at,
               participants.participants as participants
        from totals join messages latest on latest.id = (
            select vr.id from visible_thread_replies vr
            where vr.thread_root_id = totals.latest_root_id
            order by julianday(vr.created_at) desc, vr.created_at desc, vr.id desc limit 1
        )
        left join messages first_unread on first_unread.seq = totals.first_unread_agent_seq
        left join thread_participants participants
          on participants.thread_root_id = totals.thread_root_id
        order by julianday(latest.created_at) desc, latest.created_at desc, totals.thread_root_id desc
        "#,
    )
    .bind(channel_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    Ok(rows
        .into_iter()
        .map(|row| ThreadActivity {
            reply_count: row.get("reply_count"),
            thread_root_id: row.get("thread_root_id"),
            channel_id: row.get("channel_id"),
            unread_count: row.get("unread_count"),
            agent_unread_count: row.get("agent_unread_count"),
            first_unread_agent_message_id: row.get("first_unread_agent_message_id"),
            latest_message_id: row.get("latest_message_id"),
            latest_activity_at: row.get("latest_activity_at"),
            participants: thread_participants(row.get("participants")),
        })
        .collect())
}

/// The reply row shows three avatars after the agents still replying, so a few
/// more participants cover the ones it skips.
const MAX_THREAD_PARTICIPANTS: usize = 5;

/// The distinct senders of a thread's replies in the order they first replied,
/// from the query's JSON array.
fn thread_participants(json: Option<String>) -> Vec<ThreadParticipant> {
    #[derive(serde::Deserialize)]
    struct Row {
        #[serde(flatten)]
        participant: ThreadParticipant,
        first_seq: i64,
    }
    let mut rows: Vec<Row> = json
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default();
    rows.sort_by_key(|row| row.first_seq);
    rows.into_iter()
        .take(MAX_THREAD_PARTICIPANTS)
        .map(|row| row.participant)
        .collect()
}

pub(crate) async fn load_channel_members(pool: &SqlitePool) -> CommandResult<Vec<ChannelMember>> {
    let rows = sqlx::query(
        r#"
        select
            m.channel_id,
            m.agent_id,
            a.handle as agent_handle,
            a.display_name as agent_display_name,
            m.created_at
        from channel_members m
        join agents a on a.id = m.agent_id
        join channels c on c.id = m.channel_id
        order by c.name, a.handle
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    Ok(rows
        .into_iter()
        .map(|row| ChannelMember {
            channel_id: row.get("channel_id"),
            agent_id: row.get("agent_id"),
            agent_handle: row.get("agent_handle"),
            agent_display_name: row.get("agent_display_name"),
            created_at: row.get("created_at"),
        })
        .collect())
}

pub(crate) async fn create_channel_in_pool(
    pool: &SqlitePool,
    name: &str,
    description: &str,
) -> CommandResult<Uuid> {
    let normalized = normalize_channel_name(name);
    if normalized.is_empty() {
        return Err("channel name is empty".to_owned());
    }
    ensure_channel_name_available(pool, &normalized, None).await?;
    let mut transaction = pool.begin().await.map_err(to_string)?;
    let channel_id = sqlx::query_scalar(
        r#"
        insert into channels (name, description, kind)
        values ($1, $2, 'channel')
        returning id
        "#,
    )
    .bind(normalized)
    .bind(description.trim())
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "channel_created",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(channel_id)
}

pub(crate) async fn create_channel_with_members(
    pool: &SqlitePool,
    name: &str,
    description: &str,
    agent_ids: Option<Vec<Uuid>>,
) -> CommandResult<Uuid> {
    let normalized = normalize_channel_name(name);
    if normalized.is_empty() {
        return Err("channel name is empty".to_owned());
    }
    ensure_channel_name_available(pool, &normalized, None).await?;
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let channel_id: Uuid = sqlx::query_scalar(
        r#"
        insert into channels (name, description, kind)
        values ($1, $2, 'channel')
        returning id
        "#,
    )
    .bind(normalized)
    .bind(description.trim())
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;
    if let Some(ids) = agent_ids {
        let mut seen = HashSet::new();
        for agent_id in ids {
            if !seen.insert(agent_id) {
                continue;
            }
            sqlx::query(
                r#"
                insert into channel_members (channel_id, agent_id)
                values ($1, $2)
                on conflict (channel_id, agent_id) do nothing
                "#,
            )
            .bind(channel_id)
            .bind(agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
            enqueue_channel_member_change_in_tx(
                &mut transaction,
                channel_id,
                agent_id,
                true,
                "channel_membership_updated",
            )
            .await?;
        }
    }
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "channel_created",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(channel_id)
}

pub(crate) async fn update_channel_in_pool(
    pool: &SqlitePool,
    channel_id: Uuid,
    name: String,
    description: String,
) -> CommandResult<()> {
    let normalized = normalize_channel_name(&name);
    if normalized.is_empty() {
        return Err("channel name is empty".to_owned());
    }

    let kind: Option<String> = sqlx::query_scalar("select kind from channels where id = $1")
        .bind(channel_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    match kind.as_deref() {
        Some("dm") => return Err("direct messages cannot be renamed".to_owned()),
        Some(_) => {}
        None => return Err("channel does not exist".to_owned()),
    }
    ensure_channel_name_available(pool, &normalized, Some(channel_id)).await?;

    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        update channels
        set name = $2, description = $3
        where id = $1
        "#,
    )
    .bind(channel_id)
    .bind(normalized)
    .bind(description.trim())
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "channel_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(())
}

pub(crate) async fn set_channel_agent_membership_in_pool(
    pool: &SqlitePool,
    channel_id: Uuid,
    agent_id: Uuid,
    member: bool,
) -> CommandResult<()> {
    let channel_row = sqlx::query("select name, kind from channels where id = $1")
        .bind(channel_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    let Some(channel_row) = channel_row else {
        return Err("channel does not exist".to_owned());
    };
    let channel_name: String = channel_row.get("name");
    let channel_kind: String = channel_row.get("kind");
    if channel_kind == "dm" {
        return Err("direct message membership is fixed".to_owned());
    }

    let agent_handle: Option<String> =
        sqlx::query_scalar("select handle from agents where id = $1")
            .bind(agent_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
    if agent_handle.is_none() {
        return Err("agent does not exist".to_owned());
    }

    let mut transaction = pool.begin().await.map_err(to_string)?;
    if member {
        sqlx::query(
            r#"
            insert into channel_members (channel_id, agent_id)
            values ($1, $2)
            on conflict (channel_id, agent_id) do nothing
            "#,
        )
        .bind(channel_id)
        .bind(agent_id)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    } else {
        sqlx::query("delete from channel_members where channel_id = $1 and agent_id = $2")
            .bind(channel_id)
            .bind(agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
    }
    enqueue_channel_member_change_in_tx(
        &mut transaction,
        channel_id,
        agent_id,
        member,
        "channel_membership_updated",
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;

    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "membership",
        if member {
            "Agent joined channel"
        } else {
            "Agent left channel"
        },
        format!("#{channel_name}"),
    )
    .await?;

    Ok(())
}

pub(crate) async fn delete_channel_in_pool(
    pool: &SqlitePool,
    channel_id: Uuid,
) -> CommandResult<()> {
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let attachment_paths = sqlx::query_scalar::<_, String>(
        r#"
        select ma.storage_path
        from message_attachments ma
        join messages m on m.id = ma.message_id
        where m.channel_id = $1
        "#,
    )
    .bind(channel_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(to_string)?;
    let result = sqlx::query("delete from channels where id = $1")
        .bind(channel_id)
        .execute(&mut *tx)
        .await
        .map_err(to_string)?;
    if result.rows_affected() == 0 {
        return Err("channel does not exist".to_owned());
    }
    enqueue_ui_event_in_tx(
        &mut tx,
        &UiEvent::Refresh {
            reason: "channel_deleted",
        },
    )
    .await?;
    tx.commit().await.map_err(to_string)?;
    remove_attachment_files(&attachment_paths);

    Ok(())
}

pub(crate) async fn open_dm_with_agent_in_pool(
    pool: &SqlitePool,
    agent_id: Uuid,
) -> CommandResult<String> {
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let agent_row = sqlx::query("select handle from agents where id = $1")
        .bind(agent_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(to_string)?;
    let Some(agent_row) = agent_row else {
        return Err("agent does not exist".to_owned());
    };
    let agent_handle: String = agent_row.get("handle");

    let existing: Option<Uuid> = sqlx::query_scalar(
        "select id from channels where kind = 'dm' and dm_agent_id = $1 limit 1",
    )
    .bind(agent_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(to_string)?;
    if let Some(channel_id) = existing {
        tx.commit().await.map_err(to_string)?;
        return Ok(channel_id.to_string());
    }

    let channel_id: Uuid = sqlx::query_scalar(
        r#"
        insert into channels (name, description, kind, dm_agent_id)
        values ($1, $2, 'dm', $3)
        returning id
        "#,
    )
    .bind(format!("dm:{agent_id}"))
    .bind(format!("Direct message with @{agent_handle}"))
    .bind(agent_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(to_string)?;

    sqlx::query(
        r#"
        insert into channel_members (channel_id, agent_id)
        values ($1, $2)
        on conflict (channel_id, agent_id) do nothing
        "#,
    )
    .bind(channel_id)
    .bind(agent_id)
    .execute(&mut *tx)
    .await
    .map_err(to_string)?;

    enqueue_ui_event_in_tx(
        &mut tx,
        &UiEvent::Refresh {
            reason: "dm_opened",
        },
    )
    .await?;
    tx.commit().await.map_err(to_string)?;
    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "dm",
        "Direct message opened",
        format!("@{agent_handle}"),
    )
    .await?;
    Ok(channel_id.to_string())
}

async fn ensure_channel_name_available(
    pool: &SqlitePool,
    normalized: &str,
    excluding_channel_id: Option<Uuid>,
) -> CommandResult<()> {
    let existing_id: Option<Uuid> = match excluding_channel_id {
        Some(channel_id) => sqlx::query_scalar(
            r#"
            select id
            from channels
            where name = $1 and id <> $2
            limit 1
            "#,
        )
        .bind(normalized)
        .bind(channel_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?,
        None => sqlx::query_scalar(
            r#"
            select id
            from channels
            where name = $1
            limit 1
            "#,
        )
        .bind(normalized)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?,
    };
    if existing_id.is_some() {
        return Err(format!("channel #{normalized} already exists"));
    }
    Ok(())
}

pub(crate) async fn add_agent_to_channel(
    pool: &SqlitePool,
    channel_id: Uuid,
    agent_id: Uuid,
) -> CommandResult<()> {
    let kind: Option<String> = sqlx::query_scalar("select kind from channels where id = $1")
        .bind(channel_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    if kind.as_deref() == Some("dm") {
        return Err("direct message membership is fixed".to_owned());
    }
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        insert into channel_members (channel_id, agent_id)
        values ($1, $2)
        on conflict (channel_id, agent_id) do nothing
        "#,
    )
    .bind(channel_id)
    .bind(agent_id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_channel_member_change_in_tx(
        &mut transaction,
        channel_id,
        agent_id,
        true,
        "channel_membership_updated",
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(())
}

pub(crate) fn normalize_channel_name(name: &str) -> String {
    name.trim()
        .trim_start_matches('#')
        .to_lowercase()
        .replace(' ', "-")
}

#[cfg(test)]
mod tests {
    use std::fs as std_fs;

    use chrono::{DateTime, Utc};
    use sqlx::{Row, SqlitePool};
    use uuid::Uuid;

    use super::{
        create_channel_in_pool, create_channel_with_members, delete_channel_in_pool, load_channels,
        load_thread_activities, open_dm_with_agent_in_pool, set_channel_agent_membership_in_pool,
        update_channel_in_pool,
    };
    use crate::attachments::write_attachment_file;
    use crate::db::{db_connect_with_url, migrate};

    #[tokio::test]
    async fn create_channel_with_members_rolls_back_the_channel_on_invalid_membership() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let result = create_channel_with_members(
                &pool,
                "atomic-channel",
                "must roll back",
                Some(vec![Uuid::new_v4()]),
            )
            .await;
            assert!(result.is_err());

            let channel_count: i64 =
                sqlx::query_scalar("select count(*) from channels where name = 'atomic-channel'")
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            let event_count: i64 = sqlx::query_scalar(
                "select count(*) from ui_events where json_extract(event_json, '$.reason') = 'channel_created'",
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(channel_count, 0);
            assert_eq!(event_count, 0);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn channel_unread_count_compares_mixed_timezone_timestamps_by_instant() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "mixed-timezone-unread").await?;
            sqlx::query(
                r#"
                insert into channel_read_state (channel_id, last_read_at)
                values ($1, '2026-05-19T08:42:52.432+00:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Dylan', 'owner', 'own message after read marker', '2026-05-19T08:42:52.433+00:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Agent', 'agent', 'older in absolute time', '2026-05-19T13:20:09.372481+08:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let channels = load_channels(&pool).await?;
            let channel = channels
                .iter()
                .find(|channel| channel.id == channel_id)
                .ok_or_else(|| "missing test channel".to_owned())?;
            assert_eq!(channel.unread_count, 0);

            sqlx::query(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Agent', 'agent', 'newer in absolute time', '2026-05-19T17:00:00+08:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let channels = load_channels(&pool).await?;
            let channel = channels
                .iter()
                .find(|channel| channel.id == channel_id)
                .ok_or_else(|| "missing test channel".to_owned())?;
            assert_eq!(channel.unread_count, 1);

            let bodies: Vec<String> = sqlx::query_scalar(
                r#"
                select body
                from messages
                where channel_id = $1
                order by julianday(created_at) asc, created_at asc
                "#,
            )
            .bind(channel_id)
            .fetch_all(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(
                bodies,
                vec![
                    "older in absolute time",
                    "own message after read marker",
                    "newer in absolute time",
                ]
            );
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn channel_reports_first_unread_root_but_not_thread_replies_or_owner_roots() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "first-unread-root").await?;
            async fn insert(
                pool: &SqlitePool,
                channel_id: Uuid,
                role: &str,
                thread_root_id: Option<Uuid>,
            ) -> Result<(Uuid, i64), String> {
                let id: Uuid = sqlx::query_scalar(
                    r#"
                    insert into messages (channel_id, thread_root_id, sender_name, sender_role, body)
                    values ($1, $2, 'Sender', $3, 'body')
                    returning id
                    "#,
                )
                .bind(channel_id)
                .bind(thread_root_id)
                .bind(role)
                .fetch_one(pool)
                .await
                .map_err(|err| err.to_string())?;
                // The seq is assigned by an after-insert trigger.
                let seq = sqlx::query_scalar("select seq from messages where id = $1")
                    .bind(id)
                    .fetch_one(pool)
                    .await
                    .map_err(|err| err.to_string())?;
                Ok((id, seq))
            }
            async fn first_unread(pool: &SqlitePool, channel_id: Uuid) -> Result<Option<i64>, String> {
                Ok(load_channels(pool)
                    .await?
                    .into_iter()
                    .find(|channel| channel.id == channel_id)
                    .ok_or_else(|| "missing test channel".to_owned())?
                    .first_unread_root_seq)
            }

            let (read_root, read_root_seq) = insert(&pool, channel_id, "agent", None).await?;
            assert_eq!(first_unread(&pool, channel_id).await?, Some(read_root_seq));
            crate::owner_inbox::mark_channel_read_through_in_pool(&pool, channel_id, None).await?;
            assert_eq!(first_unread(&pool, channel_id).await?, None);

            insert(&pool, channel_id, "owner", None).await?;
            insert(&pool, channel_id, "agent", Some(read_root)).await?;
            assert_eq!(
                first_unread(&pool, channel_id).await?,
                None,
                "an unread thread reply leaves the channel at its latest message"
            );

            let (_, first_root_seq) = insert(&pool, channel_id, "agent", None).await?;
            insert(&pool, channel_id, "system", None).await?;
            assert_eq!(first_unread(&pool, channel_id).await?, Some(first_root_seq));
            crate::owner_inbox::mark_channel_read_through_in_pool(&pool, channel_id, Some(first_root_seq))
                .await?;
            assert!(first_unread(&pool, channel_id).await?.is_some_and(|seq| seq > first_root_seq));

            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn channel_unread_count_skips_replies_read_through_their_thread() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "thread-receipt-unread").await?;
            async fn insert(
                pool: &SqlitePool,
                channel_id: Uuid,
                thread_root_id: Option<Uuid>,
                created_at: &str,
            ) -> Result<Uuid, String> {
                sqlx::query_scalar(
                    r#"
                    insert into messages (channel_id, thread_root_id, sender_name, sender_role, body, created_at)
                    values ($1, $2, 'arch', 'agent', 'body', $3)
                    returning id
                    "#,
                )
                .bind(channel_id)
                .bind(thread_root_id)
                .bind(created_at)
                .fetch_one(pool)
                .await
                .map_err(|err| err.to_string())
            }
            async fn unread(pool: &SqlitePool, channel_id: Uuid) -> Result<(i32, i32), String> {
                let channel = load_channels(pool)
                    .await?
                    .into_iter()
                    .find(|channel| channel.id == channel_id)
                    .ok_or_else(|| "missing test channel".to_owned())?;
                Ok((channel.unread_count, channel.agent_unread_count))
            }

            let root = insert(&pool, channel_id, None, "2026-10-23T06:00:00+00:00").await?;
            crate::owner_inbox::mark_channel_read_through_in_pool(&pool, channel_id, None).await?;
            insert(&pool, channel_id, Some(root), "2026-10-23T06:10:00+00:00").await?;
            insert(&pool, channel_id, Some(root), "2026-10-23T06:20:00+00:00").await?;
            insert(&pool, channel_id, None, "2026-10-23T06:25:00+00:00").await?;
            assert_eq!(unread(&pool, channel_id).await?, (3, 3));

            // An expanded thread receipts its replies without moving the channel watermark.
            let cutoff = DateTime::parse_from_rfc3339("2026-10-23T06:20:00+00:00")
                .map_err(|err| err.to_string())?
                .with_timezone(&Utc);
            crate::owner_inbox::mark_inbox_items_read_in_pool(&pool, [(format!("thread:{root}"), cutoff)])
                .await?;
            assert_eq!(
                unread(&pool, channel_id).await?,
                (1, 1),
                "read replies stop counting; the unseen top-level message still does"
            );

            insert(&pool, channel_id, Some(root), "2026-10-23T06:30:00+00:00").await?;
            assert_eq!(unread(&pool, channel_id).await?, (2, 2), "a reply after the receipt is unread");

            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn channel_unread_count_excludes_progress_only_complete_messages() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "progress-only-unread").await?;
            sqlx::query(
                r#"
                insert into channel_read_state (channel_id, last_read_at)
                values ($1, '2026-05-22T08:00:00+00:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, sender_name, sender_role, body, delivery_state, stream_key, created_at
                )
                values (
                    $1,
                    'Dylan',
                    'agent',
                    '',
                    'complete',
                    '11111111-1111-1111-1111-111111111111:msg_progress',
                    '2026-05-22T08:01:00+00:00'
                )
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let channels = load_channels(&pool).await?;
            let channel = channels
                .iter()
                .find(|channel| channel.id == channel_id)
                .ok_or_else(|| "missing test channel".to_owned())?;
            assert_eq!(channel.unread_count, 0);

            let attachment_message_id: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (
                    channel_id, sender_name, sender_role, body, delivery_state, stream_key, created_at
                )
                values (
                    $1,
                    'Dylan',
                    'agent',
                    '',
                    'complete',
                    '22222222-2222-2222-2222-222222222222:msg_attachment',
                    '2026-05-22T08:02:00+00:00'
                )
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into message_attachments (
                    message_id, original_name, mime_type, size_bytes, storage_path
                )
                values ($1, 'screenshot.png', 'image/png', 42, '/tmp/screenshot.png')
                "#,
            )
            .bind(attachment_message_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let artifact_message_id: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (
                    channel_id, sender_name, sender_role, body, delivery_state, stream_key, created_at
                )
                values (
                    $1,
                    'Dylan',
                    'agent',
                    '',
                    'complete',
                    '33333333-3333-3333-3333-333333333333:msg_artifact',
                    '2026-05-22T08:03:00+00:00'
                )
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into artifacts (message_id, channel_id, kind, title, content)
                values ($1, $2, 'markdown', 'Report', 'Visible artifact')
                "#,
            )
            .bind(artifact_message_id)
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let channels = load_channels(&pool).await?;
            let channel = channels
                .iter()
                .find(|channel| channel.id == channel_id)
                .ok_or_else(|| "missing test channel".to_owned())?;
            assert_eq!(channel.unread_count, 2);

            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn thread_activities_report_latest_visible_reply_and_unread_counts() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "thread-unread-activity").await?;
            sqlx::query(
                r#"
                insert into channel_read_state (channel_id, last_read_at)
                values ($1, '2026-05-22T08:00:00+00:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_a_root: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Martin', 'owner', 'thread a root', '2026-05-22T07:00:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'Dylan', 'agent', 'already read reply', '2026-05-22T07:30:00+00:00')
                "#,
            )
            .bind(channel_id)
            .bind(thread_a_root)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, delivery_state, stream_key, created_at
                )
                values (
                    $1,
                    $2,
                    'Dylan',
                    'agent',
                    '',
                    'complete',
                    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:msg_hidden',
                    '2026-05-22T08:10:00+00:00'
                )
                "#,
            )
            .bind(channel_id)
            .bind(thread_a_root)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'Martin', 'owner', 'owner follow-up should not be unread', '2026-05-22T08:12:00+00:00')
                "#,
            )
            .bind(channel_id)
            .bind(thread_a_root)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_a_latest_reply: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'Dylan', 'agent', 'visible unread reply', '2026-05-22T08:15:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .bind(thread_a_root)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_b_root: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Martin', 'owner', 'thread b root', '2026-05-22T07:05:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_b_latest_reply: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'OtherAgent', 'agent', 'second thread latest', '2026-05-22T08:05:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .bind(thread_b_root)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_c_root: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Martin', 'owner', 'thread c root', '2026-05-22T07:08:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'OtherAgent', 'agent', 'thread read before marker', '2026-05-22T08:05:00+00:00')
                "#,
            )
            .bind(channel_id)
            .bind(thread_c_root)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_c_latest_reply: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'OtherAgent', 'agent', 'thread unread after marker', '2026-05-22T08:12:30+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .bind(thread_c_root)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into owner_inbox_read_state (item_id, read_until)
                values ($1, '2026-05-22T08:10:00+00:00')
                "#,
            )
            .bind(format!("thread:{thread_c_root}"))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_hidden_only_root: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Martin', 'owner', 'hidden-only root', '2026-05-22T07:10:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, delivery_state, stream_key, created_at
                )
                values (
                    $1,
                    $2,
                    'Dylan',
                    'agent',
                    '',
                    'streaming',
                    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb:msg_streaming',
                    '2026-05-22T08:20:00+00:00'
                )
                "#,
            )
            .bind(channel_id)
            .bind(thread_hidden_only_root)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, delivery_state, stream_key, created_at
                )
                values (
                    $1,
                    $2,
                    'Dylan',
                    'agent',
                    'non-uuid streaming should not count',
                    'streaming',
                    'manual-stream-key',
                    '2026-05-22T08:25:00+00:00'
                )
                "#,
            )
            .bind(channel_id)
            .bind(thread_hidden_only_root)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let activities = load_thread_activities(&pool).await?;
            assert_eq!(activities.len(), 3);

            let first = &activities[0];
            assert_eq!(first.thread_root_id, thread_a_root);
            assert_eq!(first.channel_id, channel_id);
            assert_eq!(first.unread_count, 1);
            assert_eq!(first.latest_message_id, thread_a_latest_reply);

            let second = &activities[1];
            assert_eq!(second.thread_root_id, thread_c_root);
            assert_eq!(second.channel_id, channel_id);
            assert_eq!(second.unread_count, 1);
            assert_eq!(second.latest_message_id, thread_c_latest_reply);

            let third = &activities[2];
            assert_eq!(third.thread_root_id, thread_b_root);
            assert_eq!(third.channel_id, channel_id);
            assert_eq!(third.unread_count, 1);
            assert_eq!(third.latest_message_id, thread_b_latest_reply);

            assert!(activities
                .iter()
                .all(|activity| activity.thread_root_id != thread_hidden_only_root));

            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn thread_activities_use_newer_channel_read_marker_over_older_thread_marker() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "thread-read-marker-max").await?;
            sqlx::query(
                r#"
                insert into channel_read_state (channel_id, last_read_at)
                values ($1, '2026-05-22T08:30:00+00:00')
                "#,
            )
            .bind(channel_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let thread_root: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, created_at)
                values ($1, 'Martin', 'owner', 'thread root', '2026-05-22T07:00:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let latest_reply: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (
                    channel_id, thread_root_id, sender_name, sender_role, body, created_at
                )
                values ($1, $2, 'Dylan', 'agent', 'reply after old thread marker', '2026-05-22T08:20:00+00:00')
                returning id
                "#,
            )
            .bind(channel_id)
            .bind(thread_root)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            sqlx::query(
                r#"
                insert into owner_inbox_read_state (item_id, read_until)
                values ($1, '2026-05-22T08:10:00+00:00')
                "#,
            )
            .bind(format!("thread:{thread_root}"))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let activities = load_thread_activities(&pool).await?;
            let activity = activities
                .iter()
                .find(|activity| activity.thread_root_id == thread_root)
                .ok_or_else(|| "missing thread activity".to_owned())?;
            assert_eq!(activity.latest_message_id, latest_reply);
            assert_eq!(activity.unread_count, 0);

            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn create_channel_rejects_duplicate_name() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = create_channel_in_pool(&pool, "Project Room", "original").await?;
            let duplicate = create_channel_in_pool(&pool, "#project room", "updated").await;
            let err = match duplicate {
                Ok(_) => return Err("duplicate channel create succeeded".to_owned()),
                Err(err) => err,
            };
            assert_eq!(err, "channel #project-room already exists");

            let description: String =
                sqlx::query_scalar("select description from channels where id = $1")
                    .bind(channel_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(description, "original");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn rename_channel_rejects_duplicate_name() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let alpha_id = create_channel_in_pool(&pool, "alpha", "").await?;
            let beta_id = create_channel_in_pool(&pool, "beta", "").await?;
            update_channel_in_pool(
                &pool,
                alpha_id,
                "#Alpha".to_owned(),
                "self rename".to_owned(),
            )
            .await?;

            let duplicate =
                update_channel_in_pool(&pool, beta_id, "alpha".to_owned(), "duplicate".to_owned())
                    .await;
            let err = match duplicate {
                Ok(_) => return Err("duplicate channel rename succeeded".to_owned()),
                Err(err) => err,
            };
            assert_eq!(err, "channel #alpha already exists");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn set_channel_agent_membership_updates_regular_channels() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "membership-agent").await?;
            let channel_id = insert_test_channel(&pool, "membership-channel").await?;

            set_channel_agent_membership_in_pool(&pool, channel_id, agent_id, true).await?;
            let joined: i64 = sqlx::query_scalar(
                "select count(*) from channel_members where channel_id = $1 and agent_id = $2",
            )
            .bind(channel_id)
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(joined, 1);

            set_channel_agent_membership_in_pool(&pool, channel_id, agent_id, false).await?;
            let left: i64 = sqlx::query_scalar(
                "select count(*) from channel_members where channel_id = $1 and agent_id = $2",
            )
            .bind(channel_id)
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(left, 0);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn dm_open_is_idempotent_and_cascades_with_agent() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "dm-idempotent").await?;
            let dm1 = open_dm_with_agent_in_pool(&pool, agent_id).await?;
            let dm2 = open_dm_with_agent_in_pool(&pool, agent_id).await?;
            assert_eq!(dm1, dm2);

            let dm_channel_id = Uuid::parse_str(&dm1).map_err(|err| err.to_string())?;
            let row = sqlx::query(
                r#"
                select c.kind, c.dm_agent_id, count(m.agent_id) as members
                from channels c
                left join channel_members m on m.channel_id = c.id
                where c.id = $1
                group by c.kind, c.dm_agent_id
                "#,
            )
            .bind(dm_channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let kind: String = row.get("kind");
            let dm_agent_id: Uuid = row.get("dm_agent_id");
            let members: i64 = row.get("members");
            assert_eq!(kind, "dm");
            assert_eq!(dm_agent_id, agent_id);
            assert_eq!(members, 1);

            sqlx::query("delete from agents where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let remaining: i64 = sqlx::query_scalar("select count(*) from channels where id = $1")
                .bind(dm_channel_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
            assert_eq!(remaining, 0);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn delete_channel_removes_timeline_and_unlinks_requests() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "channel-delete-agent").await?;
            let channel_id = insert_test_channel(&pool, "channel-delete").await?;
            sqlx::query("insert into channel_members (channel_id, agent_id) values ($1, $2)")
                .bind(channel_id)
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let message_id: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body, is_task)
                values ($1, 'Dylan', 'owner', 'delete channel body', true)
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let attachment_id = Uuid::new_v4();
            let attachment_path =
                write_attachment_file(message_id, attachment_id, "channel.txt", b"channel")?;
            sqlx::query(
                r#"
                insert into message_attachments (
                    id, message_id, original_name, mime_type, size_bytes, storage_path
                )
                values ($1, $2, 'channel.txt', 'text/plain', 7, $3)
                "#,
            )
            .bind(attachment_id)
            .bind(message_id)
            .bind(&attachment_path)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into tasks (message_id, channel_id, title, status, assignee_agent_id)
                values ($1, $2, 'delete channel task', 'in_progress', $3)
                "#,
            )
            .bind(message_id)
            .bind(channel_id)
            .bind(agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into reminders (channel_id, creator_agent_id, title, due_at)
                values ($1, $2, 'channel reminder', strftime('%Y-%m-%dT%H:%M:%f+00:00','now','+1 hour'))
                "#,
            )
            .bind(channel_id)
            .bind(agent_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, source_message_id, title, context, status)
                values ($1, $2, $3, 'request', 'context', 'queued')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            delete_channel_in_pool(&pool, channel_id).await?;

            let channel_count: i64 =
                sqlx::query_scalar("select count(*) from channels where id = $1")
                    .bind(channel_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(channel_count, 0);
            let message_count: i64 =
                sqlx::query_scalar("select count(*) from messages where id = $1")
                    .bind(message_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(message_count, 0);
            let unlinked_work_item_channel: Option<Uuid> =
                sqlx::query_scalar("select channel_id from agent_work_items where id = $1")
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(unlinked_work_item_channel, None);
            let reminder_channel_count: i64 = sqlx::query_scalar(
                "select count(*) from reminders where title = 'channel reminder' and channel_id is null",
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(reminder_channel_count, 1);
            assert!(!std::path::Path::new(&attachment_path).exists());
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    async fn test_pool() -> Option<(SqlitePool, String)> {
        let database_path =
            std::env::temp_dir().join(format!("lantor-test-{}.sqlite", Uuid::new_v4().simple()));
        let database_path = database_path.to_string_lossy().into_owned();
        let database_url = format!("sqlite://{database_path}");
        let pool = match db_connect_with_url(&database_url, 1).await {
            Ok(pool) => pool,
            Err(err) => {
                eprintln!("skipping SQLite-backed Lantor test: {err}");
                return None;
            }
        };
        if let Err(err) = migrate(&pool).await {
            eprintln!("skipping SQLite-backed Lantor test: {err}");
            pool.close().await;
            drop_sqlite_test_files(&database_path);
            return None;
        }
        Some((pool, database_path))
    }

    fn drop_sqlite_test_files(database_path: &str) {
        let _ = std_fs::remove_file(database_path);
        let _ = std_fs::remove_file(format!("{database_path}-wal"));
        let _ = std_fs::remove_file(format!("{database_path}-shm"));
    }

    async fn drop_test_schema(pool: SqlitePool, database_path: String) {
        pool.close().await;
        drop_sqlite_test_files(&database_path);
    }

    async fn insert_test_agent(pool: &SqlitePool, handle: &str) -> Result<Uuid, String> {
        sqlx::query_scalar(
            r#"
            insert into agents (handle, display_name, role, status, runtime, model, avatar, description)
            values ($1, $2, 'agent', 'idle', 'codex', 'gpt-5.5', 'D', 'test agent')
            returning id
            "#,
        )
        .bind(handle)
        .bind(handle)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())
    }

    async fn insert_test_channel(pool: &SqlitePool, name: &str) -> Result<Uuid, String> {
        sqlx::query_scalar(
            r#"
            insert into channels (name, description, kind)
            values ($1, 'test channel', 'channel')
            returning id
            "#,
        )
        .bind(name)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())
    }
}
