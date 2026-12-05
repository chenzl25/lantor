use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use serde_json::json;
use sqlx::{Row, SqlitePool};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::agent_routing::queue_agent_message_mentions;
use crate::app::{to_string, CommandResult};
use crate::events::{
    activity::record_agent_activity,
    control::{
        control_event_hides_empty_streaming_reply, control_event_is_silent_reply,
        handle_streaming_agent_event_json, silent_reply_reason,
        split_terminal_streaming_agent_event_lines, StreamControlGate,
    },
};
use crate::freshness::{
    hold_work_item_output_if_stale, stale_output_for_work_item,
    try_complete_streaming_message_if_fresh,
};
use crate::message_store::{attach_linked_files_best_effort, load_message_patch_in_tx};
use crate::runtime::lifecycle;
use crate::ui_notifications::{enqueue_ui_event_in_tx, reconcile_work_item_change, UiEvent};

/// Coalescing window for hot streaming text deltas after the first visible chunk.
pub(crate) const STREAM_DELTA_FLUSH_INTERVAL: Duration = Duration::from_millis(100);
/// Flush early once coalesced streaming text reaches this byte threshold.
pub(crate) const STREAM_DELTA_FLUSH_BYTES: usize = 4 * 1024;

struct PendingStream {
    gate: StreamControlGate,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    silent_reply: bool,
    hide_empty_reply: bool,
    has_visible_text: bool,
    has_persisted_visible: bool,
    message_id: Option<Uuid>,
    control_context: Option<(Uuid, Uuid, Option<Uuid>)>,
    pending_visible: String,
    pending_complete_on_truncation: bool,
    flush_scheduled: bool,
    queued_events: Vec<String>,
}

type StreamBufferKey = (PathBuf, String);
fn stream_buffers() -> &'static Mutex<HashMap<StreamBufferKey, PendingStream>> {
    static BUFFERS: OnceLock<Mutex<HashMap<StreamBufferKey, PendingStream>>> = OnceLock::new();
    BUFFERS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn stream_flush_locks() -> &'static Mutex<HashMap<StreamBufferKey, Arc<AsyncMutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<StreamBufferKey, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn stream_buffer_key(pool: &SqlitePool, stream_key: &str) -> StreamBufferKey {
    (
        pool.connect_options().get_filename().to_path_buf(),
        stream_key.to_owned(),
    )
}
fn flush_lock_for(pool: &SqlitePool, stream_key: &str) -> Arc<AsyncMutex<()>> {
    let key = stream_buffer_key(pool, stream_key);
    stream_flush_locks()
        .lock()
        .unwrap()
        .entry(key)
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}
fn remove_flush_lock(pool: &SqlitePool, stream_key: &str) {
    stream_flush_locks()
        .lock()
        .unwrap()
        .remove(&stream_buffer_key(pool, stream_key));
}

pub(crate) const STREAMING_MESSAGE_BODY_LIMIT: usize = 200_000;
pub(crate) const STREAMING_TRUNCATION_MARKER: &str = "\n\n[stream truncated by Lantor]";

pub(crate) fn capped_stream_delta(delta: &str, current_len: usize) -> (String, bool) {
    if current_len >= STREAMING_MESSAGE_BODY_LIMIT {
        return (String::new(), true);
    }
    let remaining = STREAMING_MESSAGE_BODY_LIMIT - current_len;
    let delta_len = delta.chars().count();
    if delta_len <= remaining {
        return (delta.to_owned(), false);
    }

    let marker_len = STREAMING_TRUNCATION_MARKER.chars().count();
    let keep = remaining.saturating_sub(marker_len);
    let mut capped: String = delta.chars().take(keep).collect();
    if remaining >= marker_len {
        capped.push_str(STREAMING_TRUNCATION_MARKER);
    }
    (capped, true)
}

#[cfg(test)]
pub(crate) async fn append_streaming_agent_message(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    delta: &str,
) -> CommandResult<Uuid> {
    append_streaming_agent_message_inner(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        stream_key,
        delta,
        true,
        false,
    )
    .await
}

/// Hot-path variant for provider stdout readers: persists the first visible
/// chunk and any control events immediately, then coalesces subsequent text
/// deltas for up to [`STREAM_DELTA_FLUSH_INTERVAL`] (or [`STREAM_DELTA_FLUSH_BYTES`]).
pub(crate) async fn append_streaming_agent_message_batched(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    delta: &str,
) -> CommandResult<Uuid> {
    append_streaming_agent_message_inner(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        stream_key,
        delta,
        true,
        true,
    )
    .await
}

pub(crate) async fn append_streaming_agent_message_deferred_completion(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    delta: &str,
) -> CommandResult<Uuid> {
    append_streaming_agent_message_inner(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        stream_key,
        delta,
        false,
        false,
    )
    .await
}

/// Hot-path deferred-completion variant for Codex delta streams.
pub(crate) async fn append_streaming_agent_message_deferred_completion_batched(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    delta: &str,
) -> CommandResult<Uuid> {
    append_streaming_agent_message_inner(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        stream_key,
        delta,
        false,
        true,
    )
    .await
}

/// Flushes any coalesced visible streaming text for `stream_key` to SQLite in
/// FIFO order, serialized per stream key.
pub(crate) async fn flush_streaming_visible_buffer(
    pool: &SqlitePool,
    stream_key: &str,
) -> CommandResult<Option<Uuid>> {
    let key = stream_buffer_key(pool, stream_key);
    let flush_lock = flush_lock_for(pool, stream_key);
    let (message_id, needs_completion) = {
        let _guard = flush_lock.lock().await;
        let pending = {
            let mut buffers = stream_buffers().lock().unwrap();
            let Some(state) = buffers.get_mut(&key) else {
                return Ok(None);
            };
            state.flush_scheduled = false;
            if state.silent_reply || state.pending_visible.is_empty() {
                state.pending_visible.clear();
                return Ok(state.message_id);
            }
            let visible = std::mem::take(&mut state.pending_visible);
            let complete_on_truncation = state.pending_complete_on_truncation;
            (
                state.agent_id,
                state.channel_id,
                state.thread_root_id,
                visible,
                complete_on_truncation,
            )
        };
        let (agent_id, channel_id, thread_root_id, visible, complete_on_truncation) = pending;
        let (message_id, needs_completion) = append_visible_streaming_agent_message(
            pool,
            agent_id,
            channel_id,
            thread_root_id,
            stream_key,
            &visible,
            complete_on_truncation,
        )
        .await?;
        if let Some(state) = stream_buffers().lock().unwrap().get_mut(&key) {
            state.message_id = Some(message_id);
            state.has_persisted_visible = true;
        }
        (message_id, needs_completion)
    };
    if needs_completion {
        Box::pin(finish_streaming_agent_message(pool, stream_key, "complete")).await?;
    }
    Ok(Some(message_id))
}

#[allow(clippy::too_many_arguments)]
async fn append_streaming_agent_message_inner(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    delta: &str,
    complete_on_truncation: bool,
    batched: bool,
) -> CommandResult<Uuid> {
    if stream_key.trim().is_empty() {
        return Err("stream_key is empty".to_owned());
    }
    let key = stream_buffer_key(pool, stream_key);
    let cached_state = {
        let buffers = stream_buffers().lock().unwrap();
        buffers.get(&key).map(|state| {
            (
                state.message_id,
                state.has_persisted_visible,
                state.control_context,
            )
        })
    };

    let control_context = match cached_state.and_then(|(_, _, ctx)| ctx) {
        Some(ctx) => Some(ctx),
        None => load_streaming_control_context(pool, stream_key).await?,
    };

    // Only check DB delivery_state before we have an active batched stream, or
    // for unbatched/empty calls; flush_streaming_visible_buffer always guards
    // against writing to a non-streaming row.
    if !batched || cached_state.and_then(|(id, _, _)| id).is_none() {
        if let Some(row) =
            sqlx::query("select id, delivery_state from messages where stream_key = $1")
                .bind(stream_key)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?
        {
            if row.get::<String, _>("delivery_state") != "streaming" {
                return Ok(row.get("id"));
            }
        }
    }

    let already_silent = if cached_state.is_none() {
        match control_context {
            Some((_, run_id, work_item_id)) => {
                run_consumed_silent_reply(pool, run_id, work_item_id).await?
            }
            None => false,
        }
    } else {
        false
    };

    if delta.is_empty() {
        if already_silent {
            if let Some(id) =
                sqlx::query_scalar::<_, Uuid>("select id from messages where stream_key = $1")
                    .bind(stream_key)
                    .fetch_optional(pool)
                    .await
                    .map_err(to_string)?
            {
                return Ok(id);
            }
            return Ok(cached_state
                .and_then(|(id, _, _)| id)
                .unwrap_or_else(Uuid::nil));
        }
        return ensure_streaming_agent_message(
            pool,
            agent_id,
            channel_id,
            thread_root_id,
            stream_key,
        )
        .await;
    }

    let (
        events,
        silent_reply,
        hide_empty_reply,
        should_flush_now,
        should_schedule_timer,
        cached_message_id,
    ) = {
        let mut buffers = stream_buffers().lock().unwrap();
        let state = buffers.entry(key.clone()).or_insert_with(|| PendingStream {
            gate: StreamControlGate::new(true),
            agent_id,
            channel_id,
            thread_root_id,
            silent_reply: already_silent,
            hide_empty_reply: false,
            has_visible_text: false,
            has_persisted_visible: false,
            message_id: None,
            control_context,
            pending_visible: String::new(),
            pending_complete_on_truncation: complete_on_truncation,
            flush_scheduled: false,
            queued_events: Vec::new(),
        });
        if state.control_context.is_none() && control_context.is_some() {
            state.control_context = control_context;
        }
        state.pending_complete_on_truncation |= complete_on_truncation;
        let mut output = state.gate.push(delta);
        state.has_visible_text |= !output.visible.trim().is_empty();
        if !state.has_visible_text {
            output.visible.clear();
        }
        state.silent_reply |= output
            .events
            .iter()
            .any(|json| control_event_is_silent_reply(json));
        state.hide_empty_reply |= output
            .events
            .iter()
            .any(|json| control_event_hides_empty_streaming_reply(json));
        if control_context.is_none() {
            state.queued_events.append(&mut output.events);
        } else {
            output.events.splice(..0, state.queued_events.drain(..));
        }
        if state.silent_reply {
            output.visible.clear();
            state.pending_visible.clear();
        } else if !output.visible.is_empty() {
            state.pending_visible.push_str(&output.visible);
        }
        let has_events = !output.events.is_empty();
        let has_pending_visible = !state.pending_visible.is_empty();
        let flush_now = !state.silent_reply
            && (!batched
                || has_events
                || (!state.has_persisted_visible && has_pending_visible)
                || state.pending_visible.len() >= STREAM_DELTA_FLUSH_BYTES);
        let schedule_timer =
            !state.silent_reply && !flush_now && has_pending_visible && !state.flush_scheduled;
        if schedule_timer {
            state.flush_scheduled = true;
        }
        (
            output.events,
            state.silent_reply,
            state.hide_empty_reply,
            flush_now,
            schedule_timer,
            state.message_id,
        )
    };

    if silent_reply && control_context.is_some() {
        if let Some((control_agent_id, run_id, _)) = control_context {
            for json in events {
                handle_streaming_agent_event_json(pool, control_agent_id, run_id, &json).await?;
            }
        }
        // Serialize against any in-flight coalesced delta timer before deleting
        // so a late timer flush cannot resurrect the retracted message.
        let flush_lock = flush_lock_for(pool, stream_key);
        let _guard = flush_lock.lock().await;
        let existing_id: Option<Uuid> =
            sqlx::query_scalar("select id from messages where stream_key = $1")
                .bind(stream_key)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?;
        if let Some(id) = existing_id {
            delete_streaming_agent_message_inner(pool, id, "silent_reply", false).await?;
            return Ok(id);
        }
        return Ok(cached_message_id.unwrap_or_else(Uuid::nil));
    }

    // Persist and broadcast only visible text. Pending controls never touch the
    // message body or message outbox, even when split across arbitrary deltas.
    let message_id = if should_flush_now {
        if let Some(id) = flush_streaming_visible_buffer(pool, stream_key).await? {
            id
        } else {
            let id = ensure_streaming_agent_message(
                pool,
                agent_id,
                channel_id,
                thread_root_id,
                stream_key,
            )
            .await?;
            if let Some(state) = stream_buffers().lock().unwrap().get_mut(&key) {
                state.message_id = Some(id);
            }
            id
        }
    } else {
        if should_schedule_timer {
            let pool_clone = pool.clone();
            let key_owned = stream_key.to_owned();
            tokio::spawn(async move {
                tokio::time::sleep(STREAM_DELTA_FLUSH_INTERVAL).await;
                let _ = flush_streaming_visible_buffer(&pool_clone, &key_owned).await;
            });
        }
        match cached_message_id {
            Some(id) => id,
            None => {
                let id = ensure_streaming_agent_message(
                    pool,
                    agent_id,
                    channel_id,
                    thread_root_id,
                    stream_key,
                )
                .await?;
                if let Some(state) = stream_buffers().lock().unwrap().get_mut(&key) {
                    state.message_id = Some(id);
                }
                id
            }
        }
    };

    if let Some((control_agent_id, run_id, _)) = control_context {
        for json in events {
            handle_streaming_agent_event_json(pool, control_agent_id, run_id, &json).await?;
        }
    }
    if control_context.is_some()
        && hide_empty_reply
        && stored_streaming_message_body_is_empty(pool, stream_key).await?
    {
        delete_streaming_agent_message(pool, message_id, "stream_event_consumed").await?;
    }
    Ok(message_id)
}

async fn append_visible_streaming_agent_message(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    delta: &str,
    complete_on_truncation: bool,
) -> CommandResult<(Uuid, bool)> {
    if stream_key.trim().is_empty() {
        return Err("stream_key is empty".to_owned());
    }
    if delta.is_empty() {
        let message_id =
            ensure_streaming_agent_message(pool, agent_id, channel_id, thread_root_id, stream_key)
                .await?;
        return Ok((message_id, false));
    }

    if let Some(row) = sqlx::query(
        "select id, delivery_state, length(body) as body_len from messages where stream_key = $1",
    )
    .bind(stream_key)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?
    {
        let message_id: Uuid = row.get("id");
        let delivery_state: String = row.get("delivery_state");
        if delivery_state != "streaming" {
            return Ok((message_id, false));
        }
        let body_len: i32 = row.get("body_len");
        let (append_delta, truncated) = capped_stream_delta(delta, body_len.max(0) as usize);
        if append_delta.is_empty() && truncated {
            return Ok((message_id, complete_on_truncation));
        }
        let delivery_state = if truncated && complete_on_truncation {
            "complete"
        } else {
            "streaming"
        };
        let mut transaction = pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(to_string)?;
        // The placeholder row is reserved when the run starts, possibly minutes
        // before any prose. Order the reply from its first visible text instead,
        // so messages posted meanwhile stay ahead of it. The control gate
        // strips leading whitespace-only output, so an empty body means no
        // visible text has landed yet.
        if body_len <= 0 && !append_delta.trim().is_empty() {
            sqlx::query(
                r#"
                update messages
                set body = body || $2,
                    delivery_state = $3,
                    seq = (select coalesce(max(seq), 0) + 1 from messages),
                    created_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
                where id = $1
                "#,
            )
            .bind(message_id)
            .bind(&append_delta)
            .bind(delivery_state)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
            let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
            enqueue_ui_event_in_tx(
                &mut transaction,
                &UiEvent::MessageUpsert {
                    reason: "stream_first_text",
                    message: &message,
                },
            )
            .await?;
        } else {
            sqlx::query("update messages set body = body || $2, delivery_state = $3 where id = $1")
                .bind(message_id)
                .bind(&append_delta)
                .bind(delivery_state)
                .execute(&mut *transaction)
                .await
                .map_err(to_string)?;
            enqueue_ui_event_in_tx(
                &mut transaction,
                &UiEvent::MessageDelta {
                    reason: "stream_delta",
                    message_id,
                    append: &append_delta,
                    body_length: body_len.max(0) as usize + append_delta.chars().count(),
                    delivery_state,
                },
            )
            .await?;
        }
        transaction.commit().await.map_err(to_string)?;
        if truncated && complete_on_truncation {
            queue_agent_message_mentions(pool, message_id).await?;
        }
        return Ok((message_id, false));
    }

    delete_superseded_empty_run_progress_messages(
        pool,
        agent_id,
        channel_id,
        thread_root_id,
        stream_key,
    )
    .await?;

    let sender = sqlx::query("select display_name, role from agents where id = $1")
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(to_string)?;
    let sender_name: String = sender.get("display_name");
    let sender_role: String = sender.get("role");
    let (initial_body, truncated) = capped_stream_delta(delta, 0);
    let delivery_state = if truncated && complete_on_truncation {
        "complete"
    } else {
        "streaming"
    };

    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let message_id: Uuid = sqlx::query_scalar(
        r#"
        insert into messages (
            channel_id,
            thread_root_id,
            sender_agent_id,
            sender_name,
            sender_role,
            body,
            is_task,
            delivery_state,
            stream_key
        )
        values ($1, $2, $3, $4, $5, $6, false, $7, $8)
        returning id
        "#,
    )
    .bind(channel_id)
    .bind(thread_root_id)
    .bind(agent_id)
    .bind(sender_name)
    .bind(sender_role)
    .bind(initial_body)
    .bind(delivery_state)
    .bind(stream_key)
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;

    let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::MessageUpsert {
            reason: "stream_start",
            message: &message,
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    if truncated && complete_on_truncation {
        queue_agent_message_mentions(pool, message_id).await?;
    }
    Ok((message_id, false))
}

/// Rebuild a partial reply from authoritative blocks, retaining control framing
/// and replaying complete controls through the existing receipt deduplication.
pub(crate) async fn reconcile_streaming_agent_message(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
    blocks: &[String],
) -> CommandResult<()> {
    let context = load_streaming_control_context(pool, stream_key).await?;
    if let Some(delivery) =
        sqlx::query_scalar::<_, String>("select delivery_state from messages where stream_key=$1")
            .bind(stream_key)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?
    {
        if delivery != "streaming" {
            return Ok(());
        }
    }

    let already_silent = match context {
        Some((_, run_id, work_item_id)) => {
            run_consumed_silent_reply(pool, run_id, work_item_id).await?
        }
        None => false,
    };

    // Serialize against any in-flight coalesced delta timer before replacing
    // the buffered state and overwriting the message body.
    let flush_lock = flush_lock_for(pool, stream_key);
    let _guard = flush_lock.lock().await;

    // Replace the partial gate as well as the body. Appending a full block to a
    // pending prefix would corrupt control JSON; appending only a suffix cannot
    // repair lost middle deltas or a block already flushed at a boundary.
    let mut state = PendingStream {
        gate: StreamControlGate::new(true),
        agent_id,
        channel_id,
        thread_root_id,
        silent_reply: already_silent,
        hide_empty_reply: false,
        has_visible_text: false,
        has_persisted_visible: false,
        message_id: None,
        control_context: context,
        pending_visible: String::new(),
        pending_complete_on_truncation: false,
        flush_scheduled: false,
        queued_events: Vec::new(),
    };
    let mut visible = String::new();
    let mut events = Vec::new();
    for (index, block) in blocks.iter().enumerate() {
        if index > 0 {
            let output = state.gate.finish(false);
            state.has_visible_text |= !output.visible.trim().is_empty();
            if state.has_visible_text {
                visible.push_str(&output.visible);
            }
            events.extend(output.events);
            if !visible.is_empty() {
                visible.push_str("\n\n");
            }
            state.gate = StreamControlGate::new(true);
            state.has_visible_text = false;
        }
        let output = state.gate.push(block);
        state.has_visible_text |= !output.visible.trim().is_empty();
        if state.has_visible_text {
            visible.push_str(&output.visible);
        }
        events.extend(output.events);
    }
    state.silent_reply |= events
        .iter()
        .any(|event| control_event_is_silent_reply(event));
    state.hide_empty_reply = events
        .iter()
        .any(|event| control_event_hides_empty_streaming_reply(event));
    let silent_reply = state.silent_reply;
    let hide_empty_reply = state.hide_empty_reply;
    if silent_reply {
        visible.clear();
    }
    if context.is_none() {
        state.queued_events.append(&mut events);
    }

    if silent_reply && context.is_some() {
        stream_buffers()
            .lock()
            .unwrap()
            .insert(stream_buffer_key(pool, stream_key), state);
        drop(_guard);
        if let Some((agent_id, run_id, _)) = context {
            for event in events {
                handle_streaming_agent_event_json(pool, agent_id, run_id, &event).await?;
            }
        }
        let _guard = flush_lock.lock().await;
        if let Some(message_id) =
            sqlx::query_scalar::<_, Uuid>("select id from messages where stream_key = $1")
                .bind(stream_key)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?
        {
            delete_streaming_agent_message_inner(pool, message_id, "silent_reply", false).await?;
        }
        return Ok(());
    }

    let message_id =
        ensure_streaming_agent_message(pool, agent_id, channel_id, thread_root_id, stream_key)
            .await?;
    state.message_id = Some(message_id);
    state.has_persisted_visible = !visible.is_empty();
    stream_buffers()
        .lock()
        .unwrap()
        .insert(stream_buffer_key(pool, stream_key), state);
    let (visible, _) = capped_stream_delta(&visible, 0);
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let stored_len: i64 = sqlx::query_scalar("select length(body) from messages where id = $1")
        .bind(message_id)
        .fetch_one(&mut *transaction)
        .await
        .map_err(to_string)?;
    // Same rule as the live delta path: the reply takes its order from the
    // first visible text, not from the placeholder reserved at run start.
    let updated = if stored_len <= 0 && !visible.trim().is_empty() {
        sqlx::query(
            r#"
            update messages
            set body = $2,
                seq = (select coalesce(max(seq), 0) + 1 from messages),
                created_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
            where id = $1 and delivery_state = 'streaming' and body <> $2
            "#,
        )
        .bind(message_id)
        .bind(&visible)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?
        .rows_affected()
    } else {
        sqlx::query(
            "update messages set body=$2 where id=$1 and delivery_state='streaming' and body<>$2",
        )
        .bind(message_id)
        .bind(&visible)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?
        .rows_affected()
    };
    if updated > 0 {
        let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::MessageUpsert {
                reason: "stream_reconciled",
                message: &message,
            },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)?;
    drop(_guard);

    if let Some((agent_id, run_id, _)) = context {
        // The existing per-run receipts make replay safe for controls already
        // delivered by the stream, including message and memory writes.
        for event in events {
            handle_streaming_agent_event_json(pool, agent_id, run_id, &event).await?;
        }
        if hide_empty_reply && visible.is_empty() {
            delete_streaming_agent_message(pool, message_id, "stream_event_consumed").await?;
        }
    }
    Ok(())
}

/// Keep separate provider blocks from joining a control marker to earlier prose.
pub(crate) async fn start_streaming_agent_text_block(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
) -> CommandResult<()> {
    let context = load_streaming_control_context(pool, stream_key).await?;
    if flush_stream_control_buffer(pool, context, stream_key).await? {
        return Ok(());
    }
    if let Some((_, run_id, work_item_id)) = context {
        if run_consumed_silent_reply(pool, run_id, work_item_id).await? {
            return Ok(());
        }
    }
    if !stored_streaming_message_body_is_empty(pool, stream_key).await? {
        let _ = append_visible_streaming_agent_message(
            pool,
            agent_id,
            channel_id,
            thread_root_id,
            stream_key,
            "\n\n",
            false,
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn ensure_streaming_agent_message(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
) -> CommandResult<Uuid> {
    if stream_key.trim().is_empty() {
        return Err("stream_key is empty".to_owned());
    }

    if let Some(existing) = sqlx::query_scalar("select id from messages where stream_key = $1")
        .bind(stream_key)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?
    {
        return Ok(existing);
    }

    let sender = sqlx::query("select display_name, role from agents where id = $1")
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(to_string)?;
    let sender_name: String = sender.get("display_name");
    let sender_role: String = sender.get("role");
    // Claim the writer before preparing the insert. Concurrent warm starts
    // must wait at BEGIN instead of failing a deferred transaction's upgrade
    // while SQLite prepares the message/FTS trigger writes.
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let message_id: Uuid = sqlx::query_scalar(
        r#"
        insert into messages (
            channel_id,
            thread_root_id,
            sender_agent_id,
            sender_name,
            sender_role,
            body,
            is_task,
            delivery_state,
            stream_key
        )
        values ($1, $2, $3, $4, $5, '', false, 'streaming', $6)
        returning id
        "#,
    )
    .bind(channel_id)
    .bind(thread_root_id)
    .bind(agent_id)
    .bind(sender_name)
    .bind(sender_role)
    .bind(stream_key)
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;

    let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::MessageUpsert {
            reason: "stream_placeholder",
            message: &message,
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(message_id)
}

pub(crate) async fn adopt_streaming_agent_message_key(
    pool: &SqlitePool,
    pending_stream_key: &str,
    stream_key: &str,
) -> CommandResult<Option<Uuid>> {
    if pending_stream_key == stream_key {
        return Ok(None);
    }
    if streaming_message_exists(pool, stream_key).await? {
        return Ok(None);
    }

    let mut transaction = pool.begin().await.map_err(to_string)?;
    let message_id: Option<Uuid> = sqlx::query_scalar(
        r#"
        update messages
        set stream_key = $2,
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where stream_key = $1
          and delivery_state = 'streaming'
          and body = ''
        returning id
        "#,
    )
    .bind(pending_stream_key)
    .bind(stream_key)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;

    if let Some(message_id) = message_id {
        let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::MessageUpsert {
                reason: "stream_key_adopted",
                message: &message,
            },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)?;
    if message_id.is_some() {
        let old_lock = flush_lock_for(pool, pending_stream_key);
        let _guard = old_lock.lock().await;
        let mut buffers = stream_buffers().lock().unwrap();
        if let Some(pending) = buffers.remove(&stream_buffer_key(pool, pending_stream_key)) {
            buffers.insert(stream_buffer_key(pool, stream_key), pending);
        }
        drop(buffers);
        drop(_guard);
        remove_flush_lock(pool, pending_stream_key);
    }
    Ok(message_id)
}

pub(crate) async fn streaming_message_body_is_empty(
    pool: &SqlitePool,
    stream_key: &str,
) -> CommandResult<bool> {
    if stream_buffers()
        .lock()
        .unwrap()
        .contains_key(&stream_buffer_key(pool, stream_key))
    {
        return Ok(false);
    }
    stored_streaming_message_body_is_empty(pool, stream_key).await
}

async fn stored_streaming_message_body_is_empty(
    pool: &SqlitePool,
    stream_key: &str,
) -> CommandResult<bool> {
    let body: Option<String> =
        sqlx::query_scalar("select body from messages where stream_key = $1")
            .bind(stream_key)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
    Ok(body.map(|body| body.is_empty()).unwrap_or(true))
}

async fn delete_streaming_agent_message(
    pool: &SqlitePool,
    message_id: Uuid,
    reason: &str,
) -> CommandResult<()> {
    delete_streaming_agent_message_inner(
        pool,
        message_id,
        reason,
        reason != "stream_event_consumed",
    )
    .await
}

async fn delete_streaming_agent_message_inner(
    pool: &SqlitePool,
    message_id: Uuid,
    reason: &str,
    clear_buffer: bool,
) -> CommandResult<()> {
    let mut key_to_clean = None;
    if clear_buffer {
        if let Some(key) =
            sqlx::query_scalar::<_, String>("select stream_key from messages where id=$1")
                .bind(message_id)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?
        {
            let lock = flush_lock_for(pool, &key);
            let _guard = lock.lock().await;
            stream_buffers()
                .lock()
                .unwrap()
                .remove(&stream_buffer_key(pool, &key));
            key_to_clean = Some(key);
        }
    }
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let affected = sqlx::query("delete from messages where id = $1")
        .bind(message_id)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?
        .rows_affected();
    if affected > 0 {
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::MessageDelete { reason, message_id },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)?;
    if let Some(key) = key_to_clean {
        remove_flush_lock(pool, &key);
    }
    Ok(())
}

pub(crate) async fn delete_streaming_agent_message_by_key(
    pool: &SqlitePool,
    stream_key: &str,
    reason: &str,
) -> CommandResult<()> {
    let lock = flush_lock_for(pool, stream_key);
    let _guard = lock.lock().await;
    stream_buffers()
        .lock()
        .unwrap()
        .remove(&stream_buffer_key(pool, stream_key));
    drop(_guard);
    remove_flush_lock(pool, stream_key);
    let message_id: Option<Uuid> =
        sqlx::query_scalar("select id from messages where stream_key = $1")
            .bind(stream_key)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
    if let Some(message_id) = message_id {
        delete_streaming_agent_message(pool, message_id, reason).await?;
    }
    Ok(())
}

/// A stopped run keeps its reply this long before the sweep may settle it, so
/// a turn that is still finishing its own reply is never overtaken.
const ORPHANED_STREAM_GRACE_SECS: i64 = 120;

/// Settles replies still marked `streaming` whose run stopped without
/// finishing them: a crash, a failed launch, an orphan-closed run or a
/// supervisor restart all skip the turn's own finish. Empty placeholders are
/// deleted and partial replies end as `error`, as after a failed turn. Unlike
/// that finish, nothing is replayed: the turn that wrote the reply is gone, so
/// its controls and mentions must not run now. Returns how many were settled.
pub(crate) async fn settle_orphaned_streaming_messages(pool: &SqlitePool) -> CommandResult<usize> {
    let rows = sqlx::query(
        r#"
        select id, stream_key
        from messages
        where delivery_state = 'streaming'
          and stream_key is not null
          and created_at < strftime('%Y-%m-%dT%H:%M:%f+00:00','now', $1)
        "#,
    )
    .bind(format!("-{ORPHANED_STREAM_GRACE_SECS} seconds"))
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    let mut settled = 0;
    for row in rows {
        let message_id: Uuid = row.get("id");
        let stream_key: String = row.get("stream_key");
        if stream_run_may_still_finish(pool, &stream_key).await? {
            continue;
        }
        if settle_orphaned_streaming_message(pool, message_id, &stream_key).await? {
            settled += 1;
        }
    }
    Ok(settled)
}

/// Whether the run named by the stream key is live or stopped within the
/// grace period. A key without a known run has no turn left to finish it.
async fn stream_run_may_still_finish(pool: &SqlitePool, stream_key: &str) -> CommandResult<bool> {
    let Some(run_id) = stream_key
        .split(':')
        .next()
        .and_then(|prefix| Uuid::parse_str(prefix).ok())
    else {
        return Ok(false);
    };
    sqlx::query_scalar(
        r#"
        select exists (
            select 1 from agent_runs
            where id = $1
              and (stopped_at is null
                   or stopped_at >= strftime('%Y-%m-%dT%H:%M:%f+00:00','now', $2))
        )
        "#,
    )
    .bind(run_id)
    .bind(format!("-{ORPHANED_STREAM_GRACE_SECS} seconds"))
    .fetch_one(pool)
    .await
    .map_err(to_string)
}

async fn settle_orphaned_streaming_message(
    pool: &SqlitePool,
    message_id: Uuid,
    stream_key: &str,
) -> CommandResult<bool> {
    let lock = flush_lock_for(pool, stream_key);
    let _guard = lock.lock().await;
    stream_buffers()
        .lock()
        .unwrap()
        .remove(&stream_buffer_key(pool, stream_key));
    drop(_guard);
    remove_flush_lock(pool, stream_key);
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    // Same guards as the terminal finish: never cascade-delete a task or
    // content that someone attached to, or replied to under, the placeholder.
    let deleted: Option<Uuid> = sqlx::query_scalar(
        r#"
        delete from messages
        where id = $1 and delivery_state = 'streaming' and body = ''
          and is_task = false
          and not exists (select 1 from messages reply where reply.thread_root_id = messages.id)
          and not exists (select 1 from message_attachments a where a.message_id = messages.id)
        returning id
        "#,
    )
    .bind(message_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;
    if deleted.is_some() {
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::MessageDelete {
                reason: "orphaned_stream_settled",
                message_id,
            },
        )
        .await?;
    } else {
        let affected = sqlx::query(
            "update messages set delivery_state = 'error' where id = $1 and delivery_state = 'streaming'",
        )
        .bind(message_id)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?
        .rows_affected();
        if affected == 0 {
            transaction.commit().await.map_err(to_string)?;
            return Ok(false);
        }
        let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::MessageUpsert {
                reason: "orphaned_stream_settled",
                message: &message,
            },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)?;
    Ok(true)
}

async fn delete_superseded_empty_run_progress_messages(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Option<Uuid>,
    stream_key: &str,
) -> CommandResult<()> {
    let Some(run_prefix) = stream_key
        .split(':')
        .next()
        .filter(|value| !value.is_empty())
    else {
        return Ok(());
    };
    if Uuid::parse_str(run_prefix).is_err() {
        return Ok(());
    }

    let superseded_ids: Vec<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from messages
        where sender_agent_id = $1
          and channel_id = $2
          and thread_root_id is not distinct from $3
          and stream_key <> $4
          and stream_key like $5
          and body = ''
          and delivery_state in ('streaming', 'complete')
        "#,
    )
    .bind(agent_id)
    .bind(channel_id)
    .bind(thread_root_id)
    .bind(stream_key)
    .bind(format!("{run_prefix}:%"))
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    for message_id in superseded_ids {
        delete_streaming_agent_message(pool, message_id, "superseded_progress_status").await?;
    }
    Ok(())
}

pub(crate) async fn finish_streaming_agent_message(
    pool: &SqlitePool,
    stream_key: &str,
    delivery_state: &str,
) -> CommandResult<()> {
    finish_streaming_agent_message_inner(pool, stream_key, delivery_state, true).await
}

pub(crate) async fn finish_streaming_agent_message_deferred_mentions(
    pool: &SqlitePool,
    stream_key: &str,
    delivery_state: &str,
) -> CommandResult<()> {
    finish_streaming_agent_message_inner(pool, stream_key, delivery_state, false).await
}

async fn finish_streaming_agent_message_inner(
    pool: &SqlitePool,
    stream_key: &str,
    delivery_state: &str,
    dispatch_mentions: bool,
) -> CommandResult<()> {
    if delivery_state != "streaming" {
        if let Some((agent_id, run_id, work_item_id)) =
            load_streaming_control_context(pool, stream_key).await?
        {
            if consume_streaming_agent_control_lines(
                pool,
                agent_id,
                run_id,
                work_item_id,
                stream_key,
            )
            .await?
            {
                return Ok(());
            }
        } else {
            flush_stream_control_buffer(pool, None, stream_key).await?;
        }

        // Activity-only turns can leave a reserved placeholder after all controls
        // are consumed. Remove it only at the terminal boundary, before freshness
        // handling can turn an empty body into a held reply. Never cascade-delete
        // content that a user attached to, or replied to under, the placeholder.
        let mut transaction = pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(to_string)?;
        let message_id: Option<Uuid> = sqlx::query_scalar(
            r#"
            delete from messages
            where stream_key = $1 and delivery_state = 'streaming' and body = ''
              and is_task = false
              and not exists (select 1 from messages reply where reply.thread_root_id = messages.id)
              and not exists (select 1 from message_attachments a where a.message_id = messages.id)
            returning id
            "#,
        )
        .bind(stream_key)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(to_string)?;
        if let Some(message_id) = message_id {
            enqueue_ui_event_in_tx(
                &mut transaction,
                &UiEvent::MessageDelete {
                    reason: "empty_stream_finished",
                    message_id,
                },
            )
            .await?;
        }
        transaction.commit().await.map_err(to_string)?;
        if message_id.is_some() {
            return Ok(());
        }
    }

    if delivery_state == "complete" {
        if let Some((agent_id, run_id, Some(work_item_id))) =
            load_streaming_control_context(pool, stream_key).await?
        {
            if let Some(message_id) =
                try_complete_streaming_message_if_fresh(pool, agent_id, work_item_id, stream_key)
                    .await?
            {
                attach_linked_files_best_effort(pool, message_id).await;
                if dispatch_mentions {
                    queue_agent_message_mentions(pool, message_id).await?;
                }
                return Ok(());
            }

            if stale_output_for_work_item(pool, agent_id, work_item_id)
                .await?
                .is_some()
            {
                let row = sqlx::query(
                    "select id, body, delivery_state from messages where stream_key = $1",
                )
                .bind(stream_key)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?;
                if let Some(row) = row {
                    let message_id: Uuid = row.get("id");
                    let body: String = row.get("body");
                    let current_delivery_state: String = row.get("delivery_state");
                    if current_delivery_state != "streaming" {
                        return Ok(());
                    }
                    if hold_work_item_output_if_stale(
                        pool,
                        agent_id,
                        run_id,
                        work_item_id,
                        "visible_reply",
                        &body,
                    )
                    .await?
                    {
                        delete_streaming_agent_message(pool, message_id, "freshness_hold").await?;
                        return Ok(());
                    }
                }
            }
        }
    }

    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let affected = sqlx::query(
        r#"
        update messages
        set delivery_state = $2
        where stream_key = $1
          and delivery_state = 'streaming'
        "#,
    )
    .bind(stream_key)
    .bind(delivery_state)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?
    .rows_affected();
    let mut completed_message_id = None;
    if affected > 0 {
        let message_id: Option<Uuid> =
            sqlx::query_scalar("select id from messages where stream_key = $1")
                .bind(stream_key)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(to_string)?;
        if let Some(message_id) = message_id {
            let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
            enqueue_ui_event_in_tx(
                &mut transaction,
                &UiEvent::MessageUpsert {
                    reason: "stream_finish",
                    message: &message,
                },
            )
            .await?;
            completed_message_id = Some(message_id);
        }
    }
    transaction.commit().await.map_err(to_string)?;
    remove_flush_lock(pool, stream_key);
    if delivery_state == "complete" {
        if let Some(message_id) = completed_message_id {
            attach_linked_files_best_effort(pool, message_id).await;
            if dispatch_mentions {
                queue_agent_message_mentions(pool, message_id).await?;
            }
        }
    }
    Ok(())
}

pub(crate) async fn dispatch_streaming_agent_message_mentions(
    pool: &SqlitePool,
    stream_key: &str,
) -> CommandResult<()> {
    let message_id: Option<Uuid> = sqlx::query_scalar(
        "select id from messages where stream_key = $1 and delivery_state = 'complete'",
    )
    .bind(stream_key)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    if let Some(message_id) = message_id {
        queue_agent_message_mentions(pool, message_id).await?;
    }
    Ok(())
}

async fn load_streaming_control_context(
    pool: &SqlitePool,
    stream_key: &str,
) -> CommandResult<Option<(Uuid, Uuid, Option<Uuid>)>> {
    let Some(run_prefix) = stream_key
        .split(':')
        .next()
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    let Ok(run_id) = Uuid::parse_str(run_prefix) else {
        return Ok(None);
    };
    let Some(row) = sqlx::query("select agent_id, work_item_id from agent_runs where id = $1")
        .bind(run_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?
    else {
        return Ok(None);
    };
    let agent_id: Uuid = row.get("agent_id");
    let work_item_id: Option<Uuid> = row.get("work_item_id");
    Ok(Some((agent_id, run_id, work_item_id)))
}

async fn mark_work_item_silent(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    work_item_id: Uuid,
    reason: &str,
) -> CommandResult<()> {
    lifecycle::mark_work_item_silent(pool, work_item_id).await?;
    reconcile_work_item_change(pool, work_item_id, "work_item_silent").await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "decision",
        "No visible reply needed",
        json!({
            "work_item_id": work_item_id,
            "reason": if reason.trim().is_empty() {
                "Agent judged the message as non-actionable."
            } else {
                reason.trim()
            }
        })
        .to_string(),
    )
    .await?;
    Ok(())
}

pub(crate) async fn mark_run_work_item_silent(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    reason: &str,
) -> CommandResult<()> {
    let work_item_id: Option<Uuid> =
        sqlx::query_scalar("select work_item_id from agent_runs where id = $1 and agent_id = $2")
            .bind(run_id)
            .bind(agent_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?
            .flatten();
    if let Some(work_item_id) = work_item_id {
        mark_work_item_silent(pool, agent_id, run_id, work_item_id, reason).await?;
    } else {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "decision",
            "No visible reply needed",
            reason.trim(),
        )
        .await?;
    }
    Ok(())
}

async fn run_consumed_silent_reply(
    pool: &SqlitePool,
    run_id: Uuid,
    work_item_id: Option<Uuid>,
) -> CommandResult<bool> {
    if let Some(work_item_id) = work_item_id {
        let is_silent: bool = sqlx::query_scalar(
            "select exists(select 1 from agent_work_items where id = $1 and status = 'silent')",
        )
        .bind(work_item_id)
        .fetch_one(pool)
        .await
        .map_err(to_string)?;
        if is_silent {
            return Ok(true);
        }
    }
    let receipts: Vec<String> =
        sqlx::query_scalar("select event_json from agent_event_receipts where run_id = $1")
            .bind(run_id)
            .fetch_all(pool)
            .await
            .map_err(to_string)?;
    Ok(receipts
        .iter()
        .any(|json| control_event_is_silent_reply(json)))
}

async fn ensure_legacy_work_item_silent_for_event(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    work_item_id: Option<Uuid>,
    json: &str,
) -> CommandResult<()> {
    let Some(work_item_id) = work_item_id else {
        return Ok(());
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return Ok(());
    };
    if value.get("type").and_then(serde_json::Value::as_str) != Some("silent") {
        return Ok(());
    }
    let already_silent: bool = sqlx::query_scalar(
        "select exists(select 1 from agent_work_items where id = $1 and status = 'silent')",
    )
    .bind(work_item_id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;
    if !already_silent {
        mark_work_item_silent(
            pool,
            agent_id,
            run_id,
            work_item_id,
            value["reason"].as_str().unwrap_or(""),
        )
        .await?;
    }
    Ok(())
}

fn silent_reply_reason_in_body(body: &str) -> Option<String> {
    if let Some(reason) = silent_reply_reason(body) {
        return Some(reason);
    }
    let mut gate = StreamControlGate::new(true);
    let mut events = gate.push(body).events;
    events.extend(gate.finish(false).events);
    events.into_iter().find_map(|json| {
        let value: serde_json::Value = serde_json::from_str(&json).ok()?;
        (value.get("type").and_then(serde_json::Value::as_str) == Some("silent"))
            .then(|| value["reason"].as_str().unwrap_or("").to_owned())
    })
}

pub(crate) async fn maybe_hide_silent_streaming_reply(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    work_item_id: Option<Uuid>,
    stream_key: &str,
) -> CommandResult<bool> {
    if flush_stream_control_buffer(pool, Some((agent_id, run_id, work_item_id)), stream_key).await?
    {
        return Ok(true);
    }
    if run_consumed_silent_reply(pool, run_id, work_item_id).await? {
        delete_streaming_agent_message_by_key(pool, stream_key, "silent_reply").await?;
        return Ok(true);
    }
    let Some(row) = sqlx::query("select id, body from messages where stream_key = $1")
        .bind(stream_key)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?
    else {
        return Ok(false);
    };
    let message_id: Uuid = row.get("id");
    let body: String = row.get("body");
    let Some(reason) = silent_reply_reason_in_body(&body) else {
        return Ok(false);
    };

    delete_streaming_agent_message(pool, message_id, "silent_reply").await?;
    if let Some(work_item_id) = work_item_id {
        mark_work_item_silent(pool, agent_id, run_id, work_item_id, &reason).await?;
    } else {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "decision",
            "No visible reply needed",
            reason.trim(),
        )
        .await?;
    }
    Ok(true)
}

async fn flush_stream_control_buffer(
    pool: &SqlitePool,
    context: Option<(Uuid, Uuid, Option<Uuid>)>,
    stream_key: &str,
) -> CommandResult<bool> {
    let flush_lock = flush_lock_for(pool, stream_key);
    let _guard = flush_lock.lock().await;
    let pending = stream_buffers()
        .lock()
        .unwrap()
        .remove(&stream_buffer_key(pool, stream_key));
    let Some(mut state) = pending else {
        return Ok(false);
    };
    let mut output = state.gate.finish(false);
    state.has_visible_text |= !output.visible.trim().is_empty();
    if !state.has_visible_text {
        output.visible.clear();
    }
    state.silent_reply |= output
        .events
        .iter()
        .any(|json| control_event_is_silent_reply(json));
    state.hide_empty_reply |= output
        .events
        .iter()
        .any(|json| control_event_hides_empty_streaming_reply(json));
    let mut combined_visible = std::mem::take(&mut state.pending_visible);
    if !output.visible.is_empty() {
        combined_visible.push_str(&output.visible);
    }
    if !combined_visible.is_empty() && !state.silent_reply {
        // Avoid recursively completing a capped message while flushing its gate.
        let _ = Box::pin(append_visible_streaming_agent_message(
            pool,
            state.agent_id,
            state.channel_id,
            state.thread_root_id,
            stream_key,
            &combined_visible,
            false,
        ))
        .await?;
    }
    drop(_guard);
    if let Some((agent_id, run_id, work_item_id)) = context {
        for json in state.queued_events.into_iter().chain(output.events) {
            handle_streaming_agent_event_json(pool, agent_id, run_id, &json).await?;
            // Legacy callers supply a work item explicitly even when the run
            // has no work_item_id link. Preserve that silent-reply contract.
            ensure_legacy_work_item_silent_for_event(pool, agent_id, run_id, work_item_id, &json)
                .await?;
        }
    }
    if context.is_some() && state.silent_reply {
        delete_streaming_agent_message_by_key(pool, stream_key, "silent_reply").await?;
        return Ok(true);
    }
    if context.is_some()
        && state.hide_empty_reply
        && stored_streaming_message_body_is_empty(pool, stream_key).await?
    {
        delete_streaming_agent_message_by_key(pool, stream_key, "stream_event_consumed").await?;
        return Ok(true);
    }
    Ok(false)
}

pub(crate) async fn consume_streaming_agent_control_lines(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    work_item_id: Option<Uuid>,
    stream_key: &str,
) -> CommandResult<bool> {
    if flush_stream_control_buffer(pool, Some((agent_id, run_id, work_item_id)), stream_key).await?
    {
        return Ok(true);
    }
    if maybe_hide_silent_streaming_reply(pool, agent_id, run_id, work_item_id, stream_key).await? {
        return Ok(true);
    }

    let Some(row) = sqlx::query("select id, body from messages where stream_key = $1")
        .bind(stream_key)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?
    else {
        return Ok(false);
    };
    let message_id: Uuid = row.get("id");
    let body: String = row.get("body");
    let (visible_body, event_jsons) = split_terminal_streaming_agent_event_lines(&body);
    let body_changed = visible_body != body;
    if event_jsons.is_empty() && !body_changed {
        return Ok(false);
    }

    for json in &event_jsons {
        handle_streaming_agent_event_json(pool, agent_id, run_id, json).await?;
        ensure_legacy_work_item_silent_for_event(pool, agent_id, run_id, work_item_id, json)
            .await?;
    }

    if event_jsons
        .iter()
        .any(|json| control_event_is_silent_reply(json))
    {
        delete_streaming_agent_message(pool, message_id, "silent_reply").await?;
        return Ok(true);
    }

    if visible_body.is_empty()
        && ((body_changed && event_jsons.is_empty())
            || event_jsons
                .iter()
                .any(|json| control_event_hides_empty_streaming_reply(json)))
    {
        delete_streaming_agent_message(pool, message_id, "stream_event_consumed").await?;
        return Ok(true);
    }

    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query("update messages set body = $2 where id = $1")
        .bind(message_id)
        .bind(&visible_body)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    let message = load_message_patch_in_tx(&mut transaction, message_id).await?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::MessageUpsert {
            reason: "stream_event_consumed",
            message: &message,
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(false)
}

pub(crate) async fn streaming_message_exists(
    pool: &SqlitePool,
    stream_key: &str,
) -> CommandResult<bool> {
    let exists: bool =
        sqlx::query_scalar("select exists(select 1 from messages where stream_key = $1)")
            .bind(stream_key)
            .fetch_one(pool)
            .await
            .map_err(to_string)?;
    Ok(exists)
}

#[cfg(test)]
#[path = "../tests/runtime_streaming.rs"]
mod relocated_tests;

#[cfg(test)]
mod tests {
    use super::{capped_stream_delta, STREAMING_MESSAGE_BODY_LIMIT, STREAMING_TRUNCATION_MARKER};

    #[test]
    fn caps_streaming_deltas_with_marker() {
        let remaining = STREAMING_MESSAGE_BODY_LIMIT - 4;
        let delta = "x".repeat(remaining + 16);
        let (capped, truncated) = capped_stream_delta(&delta, 4);
        assert!(truncated);
        assert!(capped.ends_with(STREAMING_TRUNCATION_MARKER));
        assert_eq!(capped.chars().count() + 4, STREAMING_MESSAGE_BODY_LIMIT);
    }
}
