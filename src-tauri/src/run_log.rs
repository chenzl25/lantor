use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime},
};

use sqlx::SqlitePool;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::app::{to_string, CommandResult};

/// Coalescing window for high-frequency provider stdout log lines.
pub(crate) const RUN_LOG_FLUSH_INTERVAL: Duration = Duration::from_millis(150);
/// Flush early once buffered lines for a run reach this size.
pub(crate) const RUN_LOG_FLUSH_BYTES: usize = 16 * 1024;
/// Delete archived `.run-logs/<run_id>.log` files for terminal runs older than this.
pub(crate) const RUN_LOG_RETENTION_DAYS: u64 = 14;
/// Cap total archived terminal `.run-logs` files even within the retention window.
pub(crate) const RUN_LOG_MAX_ARCHIVED_FILES: usize = 500;
/// Retain `agent_activities` rows for this many days before rolling deletion.
pub(crate) const ACTIVITY_RETENTION_DAYS: i64 = 30;
const ACTIVITY_PRUNE_BATCH_SIZE: i64 = 2_000;
const ACTIVITY_PRUNE_MAX_BATCHES_PER_TICK: usize = 10;

type RunLogKey = (PathBuf, Uuid);

struct PendingRunLog {
    buffer: String,
    flush_scheduled: bool,
    flush_lock: Arc<AsyncMutex<()>>,
}

fn run_log_buffers() -> &'static Mutex<HashMap<RunLogKey, PendingRunLog>> {
    static BUFFERS: OnceLock<Mutex<HashMap<RunLogKey, PendingRunLog>>> = OnceLock::new();
    BUFFERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn created_log_dirs() -> &'static Mutex<HashSet<PathBuf>> {
    static DIRS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    DIRS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn run_log_key(pool: &SqlitePool, run_id: Uuid) -> RunLogKey {
    (pool.connect_options().get_filename().to_path_buf(), run_id)
}

/// Immediately appends `line` (along with any earlier buffered lines for this
/// run) to both the on-disk `.run-logs` archive and `agent_runs.log`.
pub(crate) async fn append_run_log(
    pool: &SqlitePool,
    run_id: Uuid,
    line: String,
) -> CommandResult<()> {
    if line.is_empty() {
        return flush_run_log(pool, run_id).await;
    }
    let key = run_log_key(pool, run_id);
    {
        let mut buffers = run_log_buffers().lock().unwrap();
        let entry = buffers.entry(key).or_insert_with(|| PendingRunLog {
            buffer: String::new(),
            flush_scheduled: false,
            flush_lock: Arc::new(AsyncMutex::new(())),
        });
        entry.buffer.push_str(&line);
    }
    flush_run_log(pool, run_id).await
}

/// Buffers high-frequency provider stdout/stderr log lines and flushes them in
/// coalesced batches (every [`RUN_LOG_FLUSH_INTERVAL`] or [`RUN_LOG_FLUSH_BYTES`]),
/// avoiding synchronous per-line file opens and SQLite writes.
pub(crate) async fn append_run_log_buffered(
    pool: &SqlitePool,
    run_id: Uuid,
    line: String,
) -> CommandResult<()> {
    if line.is_empty() {
        return Ok(());
    }
    let key = run_log_key(pool, run_id);
    let (should_flush_now, should_schedule_timer) = {
        let mut buffers = run_log_buffers().lock().unwrap();
        let entry = buffers.entry(key).or_insert_with(|| PendingRunLog {
            buffer: String::new(),
            flush_scheduled: false,
            flush_lock: Arc::new(AsyncMutex::new(())),
        });
        entry.buffer.push_str(&line);
        if entry.buffer.len() >= RUN_LOG_FLUSH_BYTES {
            (true, false)
        } else if !entry.flush_scheduled {
            entry.flush_scheduled = true;
            (false, true)
        } else {
            (false, false)
        }
    };
    if should_flush_now {
        flush_run_log(pool, run_id).await?;
    } else if should_schedule_timer {
        let pool = pool.clone();
        tokio::spawn(async move {
            tokio::time::sleep(RUN_LOG_FLUSH_INTERVAL).await;
            let _ = flush_run_log(&pool, run_id).await;
        });
    }
    Ok(())
}

/// Flushes all buffered log lines for `run_id` in FIFO order. Callers closing a
/// run should call this before appending the final run-closing line.
pub(crate) async fn flush_run_log(pool: &SqlitePool, run_id: Uuid) -> CommandResult<()> {
    let key = run_log_key(pool, run_id);
    let Some(flush_lock) = run_log_buffers()
        .lock()
        .unwrap()
        .get(&key)
        .map(|entry| entry.flush_lock.clone())
    else {
        return Ok(());
    };

    let _guard = flush_lock.lock().await;
    let chunk = {
        let mut buffers = run_log_buffers().lock().unwrap();
        let Some(entry) = buffers.get_mut(&key) else {
            return Ok(());
        };
        entry.flush_scheduled = false;
        let drained = std::mem::take(&mut entry.buffer);
        if drained.is_empty() {
            buffers.remove(&key);
            return Ok(());
        }
        drained
    };

    let write_result = persist_run_log_chunk(pool, run_id, chunk).await;

    {
        let mut buffers = run_log_buffers().lock().unwrap();
        if let Some(entry) = buffers.get(&key) {
            if entry.buffer.is_empty() && !entry.flush_scheduled {
                buffers.remove(&key);
            }
        }
    }

    write_result
}

async fn persist_run_log_chunk(
    pool: &SqlitePool,
    run_id: Uuid,
    chunk: String,
) -> CommandResult<()> {
    // Keep the small database tail for the UI, and the complete provider output
    // beside the database for diagnosis. Archive failure must not drop an event
    // from the runtime reader: keep its text and the failure in the DB fallback.
    let database = pool.connect_options().get_filename().to_path_buf();
    let chunk = if database.as_os_str().is_empty() || database == Path::new(":memory:") {
        chunk
    } else {
        let file_chunk = chunk.clone();
        let archive_result = tokio::task::spawn_blocking(move || {
            append_run_log_file(&database, run_id, &file_chunk)
        })
        .await
        .map_err(to_string)
        .and_then(|res| res);
        match archive_result {
            Ok(()) => chunk,
            Err(error) => format!("{chunk}\n[run log archive unavailable: {error}]\n"),
        }
    };

    sqlx::query("update agent_runs set log = substr(log || $2, -20000) where id = $1")
        .bind(run_id)
        .bind(chunk)
        .execute(pool)
        .await
        .map_err(to_string)?;

    Ok(())
}

fn append_run_log_file(database: &Path, run_id: Uuid, text: &str) -> CommandResult<()> {
    let directory = database.with_extension("run-logs");
    let path = directory.join(format!("{run_id}.log"));
    let dir_cached = created_log_dirs().lock().unwrap().contains(&directory);
    if !dir_cached {
        fs::create_dir_all(&directory).map_err(to_string)?;
        created_log_dirs().lock().unwrap().insert(directory.clone());
    }

    let open_and_write = || {
        let mut options = fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(&path)
            .and_then(|mut file| file.write_all(text.as_bytes()))
    };

    match open_and_write() {
        Ok(()) => Ok(()),
        Err(err)
            if dir_cached
                && matches!(
                    err.kind(),
                    ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::PermissionDenied
                ) =>
        {
            created_log_dirs().lock().unwrap().remove(&directory);
            fs::create_dir_all(&directory).map_err(to_string)?;
            created_log_dirs().lock().unwrap().insert(directory);
            open_and_write().map_err(to_string)
        }
        Err(err) => Err(to_string(err)),
    }
}

/// Removes expired or excess `.run-logs/<uuid>.log` archive files belonging to
/// terminal runs while preserving all active runs and recent archives.
pub(crate) async fn prune_old_run_logs(pool: &SqlitePool) -> CommandResult<usize> {
    prune_old_run_logs_with_limits(
        pool,
        Duration::from_secs(RUN_LOG_RETENTION_DAYS * 24 * 60 * 60),
        RUN_LOG_MAX_ARCHIVED_FILES,
    )
    .await
}

pub(crate) async fn prune_old_run_logs_with_limits(
    pool: &SqlitePool,
    max_age: Duration,
    max_archived_files: usize,
) -> CommandResult<usize> {
    let database = pool.connect_options().get_filename().to_path_buf();
    if database.as_os_str().is_empty() || database == Path::new(":memory:") {
        return Ok(0);
    }
    let directory = database.with_extension("run-logs");
    let active_run_ids: HashSet<Uuid> =
        sqlx::query_scalar("select id from agent_runs where stopped_at is null")
            .fetch_all(pool)
            .await
            .map_err(to_string)?
            .into_iter()
            .collect();

    tokio::task::spawn_blocking(move || {
        prune_run_log_dir(&directory, &active_run_ids, max_age, max_archived_files)
    })
    .await
    .map_err(to_string)?
}

fn prune_run_log_dir(
    directory: &Path,
    active_run_ids: &HashSet<Uuid>,
    max_age: Duration,
    max_archived_files: usize,
) -> CommandResult<usize> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(to_string(err)),
    };

    let cutoff = SystemTime::now().checked_sub(max_age);
    let mut deleted = 0usize;
    let mut survivors: Vec<(SystemTime, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(stem) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".log"))
        else {
            continue;
        };
        let Ok(run_id) = Uuid::parse_str(stem) else {
            continue;
        };
        if active_run_ids.contains(&run_id) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if cutoff.is_some_and(|limit| modified < limit) {
            if fs::remove_file(&path).is_ok() {
                deleted += 1;
            }
        } else {
            survivors.push((modified, path));
        }
    }

    if survivors.len() > max_archived_files {
        // Delete oldest inactive logs first so the newest diagnostics remain.
        survivors.sort_by_key(|(modified, _)| *modified);
        let excess = survivors.len() - max_archived_files;
        for (_, path) in survivors.into_iter().take(excess) {
            if fs::remove_file(&path).is_ok() {
                deleted += 1;
            }
        }
    }

    Ok(deleted)
}

/// Removes `agent_activities` rows older than [`ACTIVITY_RETENTION_DAYS`] in
/// bounded transactions so maintenance never stalls live agent writers.
pub(crate) async fn prune_old_agent_activities(pool: &SqlitePool) -> CommandResult<u64> {
    prune_old_agent_activities_older_than_days(pool, ACTIVITY_RETENTION_DAYS).await
}

pub(crate) async fn prune_old_agent_activities_older_than_days(
    pool: &SqlitePool,
    retention_days: i64,
) -> CommandResult<u64> {
    let modifier = format!("-{} days", retention_days.max(0));
    let mut total_deleted = 0u64;
    for _ in 0..ACTIVITY_PRUNE_MAX_BATCHES_PER_TICK {
        let mut transaction = pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(to_string)?;
        let affected = sqlx::query(
            r#"
            delete from agent_activities
            where rowid in (
                select rowid from agent_activities
                where created_at < strftime('%Y-%m-%dT%H:%M:%f+00:00','now', $1)
                limit $2
            )
            "#,
        )
        .bind(&modifier)
        .bind(ACTIVITY_PRUNE_BATCH_SIZE)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?
        .rows_affected();
        transaction.commit().await.map_err(to_string)?;
        total_deleted += affected;
        if (affected as i64) < ACTIVITY_PRUNE_BATCH_SIZE {
            break;
        }
    }
    Ok(total_deleted)
}

#[cfg(test)]
#[path = "tests/run_log.rs"]
mod relocated_tests;
