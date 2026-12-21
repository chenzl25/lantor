use std::{
    future::Future,
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

use chrono::{DateTime, Utc};
use sqlx::{Row, SqlitePool};
use tokio::{sync::Semaphore, time::sleep};
use uuid::Uuid;

use super::{
    antigravity::{self, WarmAntigravityRegistry, ANTIGRAVITY_RUNTIME},
    claude::{self, WarmClaudeRegistry},
    codex::{self, WarmCodexRegistry},
    lifecycle::{
        cancel_run_without_process, cancel_unfinished_work_item, close_orphaned_run,
        close_orphaned_runs_at_startup, fail_work_item_before_run,
        idle_agent_after_start_command_in_tx, idle_agent_waiting_for_login, mark_run_stopping,
    },
    network_retry::{system_in_dark_wake, with_network_retry_note},
    process::{
        effective_launch_command, start_process_agent, terminate_process_group, ProcessAgentLaunch,
    },
    self_update::SelfUpdate,
    session_context::{SurfaceContextDelta, SurfaceDelivery},
    streaming::settle_orphaned_streaming_messages,
    surface::{render_surface_context, same_codex_surface, CodexActiveTurnScheduleState},
    wake::SupervisorWake,
};
use crate::events::rejections::take_rejection_notice;
use crate::{
    agent_inbox_wake::{
        agent_has_active_or_pending_start, agent_runtime, enqueue_agent_work_if_available,
    },
    app::{to_string, CommandResult},
    db::{acquire_supervisor_lock, db_connect_with_url, db_url, migrate},
    events::activity::record_agent_activity,
    models::{SupervisorCommand, SupervisorStatus},
    prompts::{
        build_streaming_work_item_prompt, build_work_item_prompt, load_agent_memory_context,
        prepend_memory_context,
    },
    provider_auth::{provider_needs_login, start_due_provider_probes},
    run_log::{append_run_log, prune_old_agent_activities, prune_old_run_logs},
    ui_notifications::{enqueue_ui_event, reconcile_work_item_change, UiEvent},
    usage::agent_budget_exhausted,
};

const SUPERVISOR_COMMAND_CONCURRENCY: usize = 4;
const SUPERVISOR_IDLE_SLEEP: Duration = Duration::from_secs(2);
const SUPERVISOR_ERROR_BACKOFF_INITIAL: Duration = Duration::from_secs(1);
const SUPERVISOR_ERROR_BACKOFF_MAX: Duration = Duration::from_secs(10);
const SUPERVISOR_MAINTENANCE_INTERVAL: Duration = Duration::from_secs(30);
/// A run younger than this may still be starting its process; the orphan
/// sweep leaves it alone.
const ORPHAN_RUN_GRACE_SECS: i64 = 120;
/// How long a supervisor about to replace itself waits for its stopped warm
/// processes to exit. Their SIGKILL escalation comes after 10 seconds.
const SELF_UPDATE_PROCESS_EXIT_WAIT: Duration = Duration::from_secs(15);

pub(crate) async fn load_supervisor_status(pool: &SqlitePool) -> CommandResult<SupervisorStatus> {
    let row = sqlx::query(
        r#"
        select pid, status, updated_at, started_at, build_modified_at,
               update_build_modified_at, update_waiting_since, update_error
        from supervisor_state
        where id = 1
        "#,
    )
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;

    let Some(row) = row else {
        return Ok(SupervisorStatus {
            pid: None,
            status: "offline".to_owned(),
            updated_at: None,
            started_at: None,
            build_modified_at: None,
            update_build_modified_at: None,
            update_waiting_since: None,
            update_error: String::new(),
        });
    };

    let updated_at: DateTime<Utc> = row.get("updated_at");
    let status = if Utc::now().signed_duration_since(updated_at).num_seconds() > 10 {
        "stale".to_owned()
    } else {
        row.get("status")
    };

    Ok(SupervisorStatus {
        pid: row.get("pid"),
        status,
        updated_at: Some(updated_at),
        started_at: row.get("started_at"),
        build_modified_at: row.get("build_modified_at"),
        update_build_modified_at: row.get("update_build_modified_at"),
        update_waiting_since: row.get("update_waiting_since"),
        update_error: row.get("update_error"),
    })
}

/// The warm processes of every streaming runtime, one registry each.
#[derive(Clone, Default)]
pub(crate) struct WarmRegistries {
    pub(crate) codex: WarmCodexRegistry,
    pub(crate) claude: WarmClaudeRegistry,
    pub(crate) antigravity: WarmAntigravityRegistry,
}

impl WarmRegistries {
    /// Whether the agent's warm process for `runtime` has a turn in progress.
    async fn owns_turn(&self, runtime: &str, agent_id: Uuid) -> bool {
        if runtime.eq_ignore_ascii_case("claude") {
            self.claude.owns_turn(agent_id).await
        } else if runtime.eq_ignore_ascii_case(ANTIGRAVITY_RUNTIME) {
            self.antigravity.owns_turn(agent_id).await
        } else {
            self.codex.owns_turn(agent_id).await
        }
    }

    async fn any_busy(&self) -> bool {
        self.codex.any_busy().await
            || self.claude.any_busy().await
            || self.antigravity.any_busy().await
    }

    async fn is_empty(&self) -> bool {
        self.codex.is_empty().await
            && self.claude.is_empty().await
            && self.antigravity.is_empty().await
    }

    async fn stop_idle_processes(&self, pool: &SqlitePool, reason: &str) {
        self.codex.stop_idle_processes(pool, reason).await;
        self.claude.stop_idle_processes(pool, reason).await;
        self.antigravity.stop_idle_processes(pool, reason).await;
    }
}

/// The startup sweep, per run and while running: a run still marked live
/// whose agent has no warm process owning a turn will never be finished by
/// anyone (its finalization failed, or its process vanished). Close it so the
/// agent's queue moves again instead of waiting for a supervisor restart.
pub(crate) async fn close_orphaned_agent_runs(
    pool: &SqlitePool,
    registries: &WarmRegistries,
) -> CommandResult<()> {
    let rows = sqlx::query(
        r#"
        select r.id, r.agent_id, lower(a.runtime) as runtime
        from agent_runs r
        join agents a on a.id = r.agent_id
        where r.stopped_at is null
          and r.status in ('starting', 'running', 'stopping')
          and lower(a.runtime) in ('claude', 'codex', 'antigravity')
          and r.started_at < strftime('%Y-%m-%dT%H:%M:%f+00:00','now', $1)
          and not exists (
              select 1 from supervisor_commands c
              where c.agent_id = r.agent_id and c.status = 'running'
          )
        "#,
    )
    .bind(format!("-{ORPHAN_RUN_GRACE_SECS} seconds"))
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    for row in rows {
        let run_id: Uuid = row.get("id");
        let agent_id: Uuid = row.get("agent_id");
        let runtime: String = row.get("runtime");
        if !registries.owns_turn(&runtime, agent_id).await {
            close_orphaned_agent_run(pool, agent_id, run_id).await?;
        }
    }
    Ok(())
}

async fn close_orphaned_agent_run(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
) -> CommandResult<()> {
    let Some(work_items) = close_orphaned_run(pool, agent_id, run_id).await? else {
        return Ok(());
    };
    for (work_item_id, status) in &work_items {
        let _ = crate::mark_task_after_work_item_finished(
            pool,
            *work_item_id,
            agent_id,
            run_id,
            status,
        )
        .await;
        reconcile_work_item_change(pool, *work_item_id, "work_item_finished").await?;
    }
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "run_error",
        "Closed a run no process owned",
        format!("run={run_id}; its request was marked failed so the queue can move on"),
    )
    .await?;
    Ok(())
}

/// Closes everything a previous supervisor left live, then updates the tasks,
/// threads and activity log of what it closed, as the periodic sweep does.
async fn close_runs_left_by_restart(pool: &SqlitePool) -> CommandResult<()> {
    let sweep = close_orphaned_runs_at_startup(pool).await?;
    for work_item in &sweep.work_items {
        if let Some(run_id) = work_item.run_id {
            let _ = crate::mark_task_after_work_item_finished(
                pool,
                work_item.id,
                work_item.agent_id,
                run_id,
                &work_item.status,
            )
            .await;
        }
        reconcile_work_item_change(pool, work_item.id, "work_item_finished").await?;
    }
    for (run_id, agent_id) in &sweep.runs {
        record_agent_activity(
            pool,
            Some(*agent_id),
            Some(*run_id),
            "run_error",
            "Closed a run the supervisor restart interrupted",
            format!("run={run_id}; its request was closed so the queue can move on"),
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn recover_supervisor_commands_at_startup(pool: &SqlitePool) -> CommandResult<()> {
    sqlx::query(
        r#"
        update supervisor_commands
        set status = 'done',
            error = 'skipped stale command for terminal work item',
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where status in ('pending', 'running')
          and exists (
              select 1
              from agent_work_items w
              where w.id = supervisor_commands.work_item_id
          and w.status in ('cancelled', 'failed', 'done', 'silent', 'held')
          )
        "#,
    )
    .execute(pool)
    .await
    .map_err(to_string)?;

    sqlx::query(
        r#"
        update supervisor_commands
        set status = 'pending',
            error = 'requeued after supervisor restart',
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where status = 'running'
        "#,
    )
    .execute(pool)
    .await
    .map_err(to_string)?;

    Ok(())
}

pub(crate) async fn write_supervisor_heartbeat(pool: &SqlitePool) -> CommandResult<()> {
    sqlx::query(
        r#"
        insert into supervisor_state (id, pid, status, updated_at)
        values (1, $1, 'running', strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
        on conflict (id) do update set
            pid = excluded.pid,
            status = excluded.status,
            updated_at = excluded.updated_at
        "#,
    )
    .bind(std::process::id() as i32)
    .execute(pool)
    .await
    .map_err(to_string)?;

    Ok(())
}

fn timestamp(time: SystemTime) -> DateTime<Utc> {
    DateTime::<Utc>::from(time)
}

/// Records which build this supervisor runs, clearing what an earlier one
/// left about newer builds.
async fn record_supervisor_start(
    pool: &SqlitePool,
    self_update: Option<&SelfUpdate>,
) -> CommandResult<()> {
    write_supervisor_heartbeat(pool).await?;
    sqlx::query(
        r#"
        update supervisor_state
        set started_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now'),
            build_modified_at = $1,
            update_build_modified_at = null,
            update_waiting_since = null,
            update_error = ''
        where id = 1
        "#,
    )
    .bind(self_update.map(|update| timestamp(update.running().modified())))
    .execute(pool)
    .await
    .map_err(to_string)?;
    enqueue_ui_event(
        pool,
        &UiEvent::Refresh {
            reason: "supervisor_update",
        },
    )
    .await
}

/// Records the newer build that waits to take over, or that none does.
async fn record_pending_update(pool: &SqlitePool, self_update: &SelfUpdate) -> CommandResult<()> {
    let pending = self_update.pending().map(|file| timestamp(file.modified()));
    sqlx::query(
        r#"
        update supervisor_state
        set update_build_modified_at = $1,
            update_waiting_since = case
                when $1 is null then null
                else strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
            end
        where id = 1
        "#,
    )
    .bind(pending)
    .execute(pool)
    .await
    .map_err(to_string)?;
    enqueue_ui_event(
        pool,
        &UiEvent::Refresh {
            reason: "supervisor_update",
        },
    )
    .await
}

async fn record_failed_update(pool: &SqlitePool, error: &str) -> CommandResult<()> {
    sqlx::query(
        r#"
        update supervisor_state
        set status = 'running',
            update_build_modified_at = null,
            update_waiting_since = null,
            update_error = $1
        where id = 1
        "#,
    )
    .bind(error)
    .execute(pool)
    .await
    .map_err(to_string)?;
    enqueue_ui_event(
        pool,
        &UiEvent::Refresh {
            reason: "supervisor_update",
        },
    )
    .await
}

pub(crate) async fn claim_next_supervisor_command(
    pool: &SqlitePool,
) -> CommandResult<Option<SupervisorCommand>> {
    let row = sqlx::query(
        r#"
        update supervisor_commands
        set status = 'running',
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where id = (
            select id
            from supervisor_commands
            where status = 'pending'
            order by created_at asc
            limit 1
        )
        returning id, command_type, agent_id, run_id, work_item_id
        "#,
    )
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;

    let Some(row) = row else {
        return Ok(None);
    };

    let command = SupervisorCommand {
        id: row.get("id"),
        command_type: row.get("command_type"),
        agent_id: row.get("agent_id"),
        run_id: row.get("run_id"),
        work_item_id: row.get("work_item_id"),
    };

    Ok(Some(command))
}

pub(crate) async fn finish_supervisor_command(
    pool: &SqlitePool,
    command_id: Uuid,
    error: Option<String>,
) -> CommandResult<()> {
    let (status, error) = match error {
        Some(error) => ("failed", error),
        None => ("done", String::new()),
    };

    let mut transaction = pool.begin().await.map_err(to_string)?;
    let finished = sqlx::query(
        r#"
        update supervisor_commands
        set status = $2, error = $3, updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        where id = $1
        returning command_type, agent_id
        "#,
    )
    .bind(command_id)
    .bind(status)
    .bind(error)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(to_string)?;
    // A start can end without a run (its request already finished, the budget
    // is spent, the runtime would not start); its agent must not stay queued.
    if let Some(row) = finished {
        let command_type: String = row.get("command_type");
        let agent_id: Option<Uuid> = row.get("agent_id");
        if let (Some(agent_id), "start_agent") = (agent_id, command_type.as_str()) {
            idle_agent_after_start_command_in_tx(&mut transaction, agent_id).await?;
        }
    }
    transaction.commit().await.map_err(to_string)
}

pub(crate) async fn cleanup_supervisor_commands(pool: &SqlitePool) -> CommandResult<()> {
    sqlx::query(
        r#"
        delete from supervisor_commands
        where status in ('done', 'failed')
          and updated_at < strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-7 days')
        "#,
    )
    .execute(pool)
    .await
    .map_err(to_string)?;
    // Event receipts only need to cover a run's replay window for idempotent
    // ingestion; without a retention window the table grows forever.
    sqlx::query(
        r#"
        delete from agent_event_receipts
        where created_at < strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-30 days')
        "#,
    )
    .execute(pool)
    .await
    .map_err(to_string)?;
    sqlx::query(
        r#"
        delete from agent_control_rejections
        where created_at < strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-30 days')
        "#,
    )
    .execute(pool)
    .await
    .map_err(to_string)?;
    Ok(())
}

pub(crate) async fn run_supervisor() -> CommandResult<()> {
    let database_url = db_url();
    let _supervisor_lock = acquire_supervisor_lock(&database_url)?;
    let pool = db_connect_with_url(&database_url, 5)
        .await
        .map_err(to_string)?;
    migrate(&pool).await.map_err(to_string)?;

    close_runs_left_by_restart(&pool).await?;
    settle_orphaned_streaming_messages(&pool).await?;
    recover_supervisor_commands_at_startup(&pool).await?;
    let mut self_update = SelfUpdate::for_current_executable();
    record_supervisor_start(&pool, self_update.as_ref()).await?;
    // Run the reminder/loop worker in the supervisor too so scheduled reminders
    // and loops keep firing when the desktop app is closed.
    crate::domain::spawn_reminder_worker(pool.clone());
    let registries = WarmRegistries::default();
    let command_semaphore = Arc::new(Semaphore::new(SUPERVISOR_COMMAND_CONCURRENCY));
    let mut last_command_cleanup = Instant::now() - Duration::from_secs(3600);
    let mut last_maintenance = Instant::now();
    let mut error_backoff = SUPERVISOR_ERROR_BACKOFF_INITIAL;
    let mut wake = SupervisorWake::connect(&pool).await;

    loop {
        match run_supervisor_iteration(
            &pool,
            &registries,
            &command_semaphore,
            self_update.as_mut(),
            &mut last_command_cleanup,
            &mut last_maintenance,
        )
        .await
        {
            Ok(SupervisorIteration::ClaimedCommands) => {
                error_backoff = SUPERVISOR_ERROR_BACKOFF_INITIAL;
            }
            Ok(SupervisorIteration::Waiting) => {
                error_backoff = SUPERVISOR_ERROR_BACKOFF_INITIAL;
                // The next pass starts as soon as there is something for it,
                // and after the idle interval at the latest.
                wake.wait(SUPERVISOR_IDLE_SLEEP).await;
            }
            Ok(SupervisorIteration::NewerBuildCanTakeOver) => {
                error_backoff = SUPERVISOR_ERROR_BACKOFF_INITIAL;
                if let Some(self_update) = self_update.as_mut() {
                    if let Err(err) = hand_over_to_newer_build(
                        &pool,
                        &registries,
                        &command_semaphore,
                        self_update,
                    )
                    .await
                    {
                        eprintln!("Lantor supervisor could not hand over to a newer build: {err}");
                    }
                }
                sleep(SUPERVISOR_IDLE_SLEEP).await;
            }
            Err(err) => {
                eprintln!(
                    "Lantor supervisor loop failed; retrying in {:?}: {err}",
                    error_backoff
                );
                sleep(error_backoff).await;
                error_backoff = error_backoff
                    .saturating_mul(2)
                    .min(SUPERVISOR_ERROR_BACKOFF_MAX);
            }
        }
    }
}

enum SupervisorIteration {
    /// Commands were claimed; look for more right away.
    ClaimedCommands,
    /// Nothing more to start until the next pass.
    Waiting,
    /// Nothing is working and a newer build waits to take over. No work was
    /// scheduled in this pass.
    NewerBuildCanTakeOver,
}

async fn run_supervisor_iteration(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    command_semaphore: &Arc<Semaphore>,
    mut self_update: Option<&mut SelfUpdate>,
    last_command_cleanup: &mut Instant,
    last_maintenance: &mut Instant,
) -> CommandResult<SupervisorIteration> {
    write_supervisor_heartbeat(pool).await?;
    if last_command_cleanup.elapsed() >= Duration::from_secs(3600) {
        cleanup_supervisor_commands(pool).await?;
        if let Err(err) = prune_old_run_logs(pool).await {
            eprintln!("Lantor run log retention cleanup failed: {err}");
        }
        if let Err(err) = prune_old_agent_activities(pool).await {
            eprintln!("Lantor activity retention cleanup failed: {err}");
        }
        *last_command_cleanup = Instant::now();
    }
    if last_maintenance.elapsed() >= SUPERVISOR_MAINTENANCE_INTERVAL {
        *last_maintenance = Instant::now();
        start_due_provider_probes(pool).await?;
        close_orphaned_agent_runs(pool, registries).await?;
        settle_orphaned_streaming_messages(pool).await?;
        if let Some(self_update) = self_update.as_deref_mut() {
            if self_update.check() {
                record_pending_update(pool, self_update).await?;
            }
        }
    }
    // Checked before scheduling, so that nothing starts between the check and
    // the handover: only this loop starts work.
    if self_update
        .as_deref()
        .is_some_and(|self_update| self_update.pending().is_some())
        && supervisor_is_idle(pool, registries, command_semaphore).await?
    {
        return Ok(SupervisorIteration::NewerBuildCanTakeOver);
    }
    schedule_queued_work_items(pool, registries).await?;
    let mut processed_command = false;
    loop {
        let Ok(permit) = command_semaphore.clone().try_acquire_owned() else {
            break;
        };
        let Some(command) = claim_next_supervisor_command(pool).await? else {
            drop(permit);
            break;
        };
        processed_command = true;
        let pool = pool.clone();
        let registries = registries.clone();
        tokio::spawn(async move {
            let _permit = permit;
            run_supervisor_command(&pool, &registries, command).await;
        });
    }

    Ok(if processed_command {
        SupervisorIteration::ClaimedCommands
    } else {
        SupervisorIteration::Waiting
    })
}

/// Whether nothing is working: no run or request in progress, no command
/// being carried out, no warm process in a turn, and no reminder loop check in
/// flight. Queued requests do not count; the next supervisor starts them.
async fn supervisor_is_idle(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    command_semaphore: &Semaphore,
) -> CommandResult<bool> {
    if command_semaphore.available_permits() < SUPERVISOR_COMMAND_CONCURRENCY
        || registries.any_busy().await
        || crate::domain::reminder_checks::has_running_reminder_checks()
    {
        return Ok(false);
    }
    let working: bool = sqlx::query_scalar(
        r#"
        select exists (
                   select 1 from agent_work_items where status in ('running', 'cancelling')
               )
            or exists (
                   select 1 from supervisor_commands where status = 'running'
               )
            or exists (
                   select 1 from agent_runs
                   where stopped_at is null and status in ('starting', 'running', 'stopping')
               )
        "#,
    )
    .fetch_one(pool)
    .await
    .map_err(to_string)?;
    Ok(!working)
}

/// Replaces this process with the newer build of its executable, which then
/// starts as a new supervisor with the same process id. Warm processes are
/// stopped first, as the idle reaper would; their next turn resumes the same
/// session in a new process. Returns only when the handover did not happen:
/// something started working, the file changed again, or the exec failed.
async fn hand_over_to_newer_build(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    command_semaphore: &Semaphore,
    self_update: &mut SelfUpdate,
) -> CommandResult<()> {
    if !self_update.pending_is_current() {
        if self_update.check() {
            record_pending_update(pool, self_update).await?;
        }
        return Ok(());
    }
    sqlx::query("update supervisor_state set status = 'restarting' where id = 1")
        .execute(pool)
        .await
        .map_err(to_string)?;
    registries
        .stop_idle_processes(pool, "stopped for a newer Lantor build")
        .await;
    let deadline = Instant::now() + SELF_UPDATE_PROCESS_EXIT_WAIT;
    while !registries.is_empty().await && Instant::now() < deadline {
        sleep(Duration::from_millis(100)).await;
    }
    // The next heartbeat sets the status back if this stops here.
    if !supervisor_is_idle(pool, registries, command_semaphore).await? {
        return Ok(());
    }
    let error = self_update.exec_pending();
    record_failed_update(pool, &error.to_string()).await
}

/// Runs a claimed command and records how it ended.
async fn run_supervisor_command(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    command: SupervisorCommand,
) {
    let command_id = command.id;
    let result = process_supervisor_command(pool, registries, command).await;
    if let Err(err) = finish_supervisor_command(pool, command_id, result.err()).await {
        eprintln!("failed to finish supervisor command {command_id}: {err}");
    }
}

async fn should_schedule_queued_work_item(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    agent_id: Uuid,
    channel_id: Option<Uuid>,
    thread_root_id: Option<Uuid>,
) -> CommandResult<bool> {
    let runtime = agent_runtime(pool, agent_id).await?;
    if runtime
        .as_deref()
        .is_some_and(|runtime| runtime.eq_ignore_ascii_case("claude"))
    {
        // A follow-up for the running turn's surface joins it; others wait.
        if let Some((active_channel_id, active_thread_root_id)) =
            claude::steerable_claude_turn_surface(&registries.claude, agent_id).await
        {
            if same_codex_surface(
                pool,
                channel_id,
                thread_root_id,
                active_channel_id,
                active_thread_root_id,
            )
            .await?
            {
                return Ok(true);
            }
        }
        return Ok(!agent_has_active_or_pending_start(pool, agent_id).await?);
    }
    if runtime
        .as_deref()
        .is_some_and(|runtime| runtime.eq_ignore_ascii_case(ANTIGRAVITY_RUNTIME))
    {
        if let Some((active_channel_id, active_thread_root_id)) =
            antigravity::steerable_antigravity_turn_surface(&registries.antigravity, agent_id).await
        {
            if same_codex_surface(
                pool,
                channel_id,
                thread_root_id,
                active_channel_id,
                active_thread_root_id,
            )
            .await?
            {
                return Ok(true);
            }
        }
        return Ok(!agent_has_active_or_pending_start(pool, agent_id).await?);
    }
    if !runtime
        .as_deref()
        .is_some_and(|runtime| runtime.eq_ignore_ascii_case("codex"))
    {
        return Ok(!agent_has_active_or_pending_start(pool, agent_id).await?);
    }

    let Some((active_channel_id, active_thread_root_id, schedule_state)) =
        codex::active_codex_turn_surface(&registries.codex, agent_id).await
    else {
        return Ok(!agent_has_active_or_pending_start(pool, agent_id).await?);
    };
    match schedule_state {
        CodexActiveTurnScheduleState::ReadyForSteer => {}
        CodexActiveTurnScheduleState::WaitingForTurnId => return Ok(false),
        CodexActiveTurnScheduleState::StuckBeforeTurnId => {
            codex::reap_stuck_codex_turn(pool, &registries.codex, agent_id, "scheduler").await?;
            return Ok(!agent_has_active_or_pending_start(pool, agent_id).await?);
        }
    }
    same_codex_surface(
        pool,
        channel_id,
        thread_root_id,
        active_channel_id,
        active_thread_root_id,
    )
    .await
}

async fn schedule_queued_work_items(
    pool: &SqlitePool,
    registries: &WarmRegistries,
) -> CommandResult<()> {
    schedule_queued_work_items_when(pool, registries, system_in_dark_wake).await
}

async fn schedule_queued_work_items_when<F, Fut>(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    in_dark_wake: F,
) -> CommandResult<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = bool>,
{
    let rows = sqlx::query(
        r#"
        select
            w.id,
            w.agent_id,
            w.channel_id,
            w.thread_root_id,
            w.network_requeued_at is not null or w.retry_not_before is not null as is_retry
        from agent_work_items w
        where w.status = 'queued'
          and (
              w.retry_not_before is null
              or w.retry_not_before <= strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
          )
          and not exists (
              select 1
              from supervisor_commands c
              where c.command_type = 'start_agent'
                and c.work_item_id = w.id
                and c.status in ('pending', 'running')
          )
          -- A long login outage must not starve other runtimes of the batch.
          and not exists (
              select 1
              from agents a
              join provider_auth_state p on p.runtime = lower(a.runtime)
              where a.id = w.agent_id and p.status = 'needs_login'
          )
        order by w.created_at asc
        limit 16
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    let mut dark_wake = None;
    for row in rows {
        let work_item_id: Uuid = row.get("id");
        let agent_id: Uuid = row.get("agent_id");
        let channel_id: Option<Uuid> = row.get("channel_id");
        let thread_root_id: Option<Uuid> = row.get("thread_root_id");
        if !should_schedule_queued_work_item(pool, registries, agent_id, channel_id, thread_root_id)
            .await?
        {
            continue;
        }
        // A retry, or a start that sleep cut off, would only be cut off again
        // by the next sleep if it started in a dark wake.
        if row.get::<bool, _>("is_retry") {
            let dark = match dark_wake {
                Some(dark) => dark,
                None => *dark_wake.insert(in_dark_wake().await),
            };
            if dark {
                continue;
            }
        }
        if enqueue_agent_work_if_available(pool, agent_id, work_item_id).await? {
            record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "dispatch",
                "Backlog agent request scheduled",
                work_item_id.to_string(),
            )
            .await?;
        }
    }

    Ok(())
}

async fn process_supervisor_command(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    command: SupervisorCommand,
) -> CommandResult<()> {
    match command.command_type.as_str() {
        "start_agent" => {
            let Some(agent_id) = command.agent_id else {
                return Err("start_agent command missing agent_id".to_owned());
            };
            supervisor_start_agent(pool, registries, agent_id, command.work_item_id).await
        }
        "stop_run" => {
            let Some(run_id) = command.run_id else {
                return Err("stop_run command missing run_id".to_owned());
            };
            supervisor_stop_run(pool, registries, run_id, command.work_item_id).await
        }
        other => Err(format!("unknown supervisor command: {other}")),
    }
}

async fn supervisor_start_agent(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    agent_id: Uuid,
    work_item_id: Option<Uuid>,
) -> CommandResult<()> {
    if let Some(work_item_id) = work_item_id {
        let status: Option<String> =
            sqlx::query_scalar("select status from agent_work_items where id = $1")
                .bind(work_item_id)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?;
        if matches!(
            status.as_deref(),
            Some("cancelled" | "failed" | "done" | "silent" | "held")
        ) {
            record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "dispatch",
                "Terminal agent request skipped",
                work_item_id.to_string(),
            )
            .await?;
            return Ok(());
        }
    }

    if let Some(reason) = agent_budget_exhausted(pool, agent_id).await? {
        if let Some(work_item_id) = work_item_id {
            fail_work_item_before_run(pool, work_item_id, "budget_exhausted").await?;
            reconcile_work_item_change(pool, work_item_id, "budget_exhausted").await?;
        }
        record_agent_activity(
            pool,
            Some(agent_id),
            None,
            "usage",
            "Budget reached",
            reason,
        )
        .await?;
        return Ok(());
    }

    let row = sqlx::query(
        r#"
        select handle, runtime, model, reasoning_effort, service_tier, execution_mode,
               launch_command, environment_variables, working_directory, avatar,
               context_limit_tokens
        from agents
        where id = $1
        "#,
    )
    .bind(agent_id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;

    let handle: String = row.get("handle");
    let runtime: String = row.get("runtime");
    let model: String = row.get("model");
    let reasoning_effort: String = row.get("reasoning_effort");
    let service_tier: String = row.get("service_tier");
    let execution_mode: String = row.get("execution_mode");
    let launch_command: String = row.get("launch_command");
    let environment_variables: String = row.get("environment_variables");
    let working_directory: String = row.get::<String, _>("working_directory").trim().to_owned();
    let avatar: Option<String> = row.get("avatar");
    let context_limit_tokens: i64 = row.get("context_limit_tokens");
    // Queued before the login broke: leave the request queued for the resume.
    if let Some(work_item_id) = work_item_id {
        if provider_needs_login(pool, Some(&runtime)).await? {
            idle_agent_waiting_for_login(pool, agent_id).await?;
            record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "dispatch",
                "Waiting for provider login",
                work_item_id.to_string(),
            )
            .await?;
            return Ok(());
        }
    }
    let is_warm_streaming_runtime = runtime.eq_ignore_ascii_case("codex")
        || runtime.eq_ignore_ascii_case("claude")
        || runtime.eq_ignore_ascii_case(ANTIGRAVITY_RUNTIME);
    let memory_context = match load_agent_memory_context(&working_directory) {
        Ok(memory_context) => memory_context,
        Err(err) => {
            record_agent_activity(
                pool,
                Some(agent_id),
                None,
                "profile",
                "Memory context skipped",
                err,
            )
            .await?;
            None
        }
    };
    let mut rendered_context_max_seq = 0;
    let mut surface_delivery = SurfaceDelivery::default();
    let work_item_prompt = match work_item_id {
        Some(work_item_id) => {
            let row = sqlx::query(
                r#"
                select
                    w.channel_id,
                    w.title,
                    w.context,
                    w.network_requeued_at,
                    c.name as channel_name,
                    t.number as task_number,
                    w.thread_root_id
                from agent_work_items w
                left join channels c on c.id = w.channel_id
                left join tasks t on t.id = w.task_id
                where w.id = $1 and w.agent_id = $2
                "#,
            )
            .bind(work_item_id)
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?;
            let title: String = row.get("title");
            let context: String = row.get("context");
            let channel_id: Option<Uuid> = row.get("channel_id");
            let channel_name: Option<String> = row.get("channel_name");
            let task_number: Option<i64> = row.get("task_number");
            let thread_root_id: Option<Uuid> = row.get("thread_root_id");
            let rendered = render_surface_context(
                pool,
                &context,
                Some(agent_id),
                channel_id,
                channel_name.as_deref(),
                thread_root_id,
            )
            .await?;
            rendered_context_max_seq = rendered.max_seq;
            surface_delivery.delivered_seq = rendered.delivered_seq;
            let context = rendered.context;
            let available_agents = load_channel_agent_roster(pool, channel_id, agent_id).await?;
            let github_reference_lines =
                crate::github::load_agent_github_reference_lines(pool, channel_id).await?;
            let topic_title_hint =
                crate::topics::load_thread_topic_prompt_line(pool, thread_root_id).await?;
            let agent_profile_hint = avatar
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .is_none()
                .then(|| {
                    format!(
                        "Your agent profile currently has no avatar. If your handle or MEMORY.md gives you a stable identity, you may emit one standalone LANTOR_EVENT profile_update with an avatar like `dicebear:dylan:{handle}`. Keep handling the user's request normally and do not send visible chat only for avatar setup."
                    )
                });
            let network_retry = row
                .get::<Option<String>, _>("network_requeued_at")
                .is_some();
            let prompt_with = |context: &str| {
                let prompt = if is_warm_streaming_runtime {
                    build_streaming_work_item_prompt(
                        work_item_id,
                        &title,
                        context,
                        channel_name.as_deref(),
                        &github_reference_lines,
                        task_number,
                        thread_root_id,
                        topic_title_hint.as_deref(),
                        &available_agents,
                        agent_profile_hint.as_deref(),
                    )
                } else {
                    build_work_item_prompt(
                        work_item_id,
                        &title,
                        context,
                        channel_name.as_deref(),
                        &github_reference_lines,
                        task_number,
                        thread_root_id,
                        topic_title_hint.as_deref(),
                        &available_agents,
                        agent_profile_hint.as_deref(),
                    )
                };
                if network_retry {
                    with_network_retry_note(prompt)
                } else {
                    prompt
                }
            };
            // Control lines rejected in earlier turns come first, in both forms.
            let rejection_notice = take_rejection_notice(pool, agent_id, work_item_id).await?;
            let with_notice = |prompt: String| match &rejection_notice {
                Some(notice) => format!("{notice}\n\n{prompt}"),
                None => prompt,
            };
            surface_delivery.delta =
                rendered
                    .delta
                    .map(|(thread_id, context)| SurfaceContextDelta {
                        thread_id,
                        prompt: with_notice(prompt_with(&context)),
                    });
            with_notice(prompt_with(&context))
        }
        None => String::new(),
    };
    if runtime.eq_ignore_ascii_case("codex") {
        return codex::supervisor_start_codex_streaming_agent(
            pool,
            &registries.codex,
            agent_id,
            work_item_id,
            handle,
            model,
            reasoning_effort,
            service_tier,
            working_directory,
            environment_variables,
            work_item_prompt,
            rendered_context_max_seq,
            surface_delivery,
            memory_context,
        )
        .await;
    }
    if runtime.eq_ignore_ascii_case("claude") {
        let claude_env = crate::agent_environment::effective_claude_environment(
            &environment_variables,
            context_limit_tokens,
        );
        return claude::supervisor_start_claude_streaming_agent(
            pool,
            &registries.claude,
            agent_id,
            work_item_id,
            handle,
            model,
            reasoning_effort,
            working_directory,
            claude_env,
            work_item_prompt,
            rendered_context_max_seq,
            surface_delivery,
            memory_context,
        )
        .await;
    }
    if runtime.eq_ignore_ascii_case(ANTIGRAVITY_RUNTIME) {
        return antigravity::supervisor_start_antigravity_streaming_agent(
            pool,
            &registries.antigravity,
            agent_id,
            work_item_id,
            handle,
            model,
            reasoning_effort,
            execution_mode,
            working_directory,
            environment_variables,
            work_item_prompt,
            rendered_context_max_seq,
            surface_delivery,
            memory_context,
        )
        .await;
    }
    let work_item_prompt = prepend_memory_context(work_item_prompt, memory_context.as_deref());
    let command_text = effective_launch_command(launch_command, runtime, model, handle.clone());
    start_process_agent(
        pool,
        ProcessAgentLaunch {
            agent_id,
            work_item_id,
            handle,
            working_directory,
            command_text,
            environment_variables,
            work_item_prompt,
            rendered_context_max_seq,
        },
    )
    .await
}

/// Finalize a work item whose cancel request can no longer be completed by a
/// live stop path (run already gone or never got a pid). Without this the item
/// would stay in `cancelling` forever, blocking retry and task redispatch.
async fn finalize_unstoppable_work_item(
    pool: &SqlitePool,
    work_item_id: Option<Uuid>,
    run_id: Uuid,
    reason: &str,
) -> CommandResult<()> {
    let Some(work_item_id) = work_item_id else {
        return Ok(());
    };
    let row = sqlx::query("select agent_id, status from agent_work_items where id = $1")
        .bind(work_item_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    let Some(row) = row else {
        return Ok(());
    };
    let status: String = row.get("status");
    if !matches!(status.as_str(), "queued" | "running" | "cancelling") {
        return Ok(());
    }
    let agent_id: Uuid = row.get("agent_id");
    cancel_unfinished_work_item(pool, work_item_id).await?;
    let _ = crate::mark_task_after_work_item_finished(
        pool,
        work_item_id,
        agent_id,
        run_id,
        "cancelled",
    )
    .await;
    reconcile_work_item_change(pool, work_item_id, "work_item_cancelled").await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "dispatch",
        "Agent request cancelled",
        format!("{reason}: {work_item_id}"),
    )
    .await?;
    Ok(())
}

async fn supervisor_stop_run(
    pool: &SqlitePool,
    registries: &WarmRegistries,
    run_id: Uuid,
    command_work_item_id: Option<Uuid>,
) -> CommandResult<()> {
    let row = sqlx::query(
        r#"
        select r.agent_id, r.pid, r.work_item_id, a.runtime
        from agent_runs r
        join agents a on a.id = r.agent_id
        where r.id = $1 and r.stopped_at is null
        "#,
    )
    .bind(run_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;

    let Some(row) = row else {
        // The run already finished or never existed; make sure the cancel
        // request does not leave its work item stuck in `cancelling`.
        finalize_unstoppable_work_item(pool, command_work_item_id, run_id, "run already stopped")
            .await?;
        return Ok(());
    };

    let agent_id: Uuid = row.get("agent_id");
    let mut pid: Option<i32> = row.get("pid");
    let work_item_id: Option<Uuid> = row
        .get::<Option<Uuid>, _>("work_item_id")
        .or(command_work_item_id);
    let runtime: String = row.get("runtime");
    if pid.is_none() {
        // A run briefly has no pid while its start path is publishing it.
        // Give that window a moment before treating the run as unstoppable.
        sleep(Duration::from_millis(300)).await;
        pid = sqlx::query_scalar::<_, Option<i32>>(
            "select pid from agent_runs where id = $1 and stopped_at is null",
        )
        .bind(run_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?
        .flatten();
    }
    let Some(pid) = pid else {
        // No process to signal: finalize run + work item instead of failing,
        // so cancel never leaves them stuck.
        cancel_run_without_process(pool, agent_id, run_id).await?;
        finalize_unstoppable_work_item(pool, work_item_id, run_id, "run had no process").await?;
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "run",
            "Stop finalized without process",
            "agent run never published a pid",
        )
        .await?;
        return Ok(());
    };

    mark_run_stopping(pool, agent_id, run_id, work_item_id).await?;
    if let Some(work_item_id) = work_item_id {
        reconcile_work_item_change(pool, work_item_id, "work_item_cancelling").await?;
    }

    if runtime.eq_ignore_ascii_case("codex")
        && codex::interrupt_warm_codex_run(pool, &registries.codex, agent_id, run_id).await?
    {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "run",
            "Stop requested",
            "Codex accepted stop request",
        )
        .await?;
        return Ok(());
    }

    if runtime.eq_ignore_ascii_case("claude")
        && claude::interrupt_warm_claude_run(pool, &registries.claude, agent_id, run_id).await?
    {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "run",
            "Stop requested",
            "Claude accepted interrupt request",
        )
        .await?;
        return Ok(());
    }

    if runtime.eq_ignore_ascii_case(ANTIGRAVITY_RUNTIME)
        && antigravity::interrupt_warm_antigravity_run(
            pool,
            &registries.antigravity,
            agent_id,
            run_id,
        )
        .await?
    {
        record_agent_activity(
            pool,
            Some(agent_id),
            Some(run_id),
            "run",
            "Stop requested",
            "Antigravity accepted cancel request",
        )
        .await?;
        return Ok(());
    }

    terminate_process_group(pid).await?;

    append_run_log(
        pool,
        run_id,
        format!("sent SIGTERM to process group {pid}\n"),
    )
    .await?;
    record_agent_activity(
        pool,
        Some(agent_id),
        Some(run_id),
        "run",
        "Stop requested",
        format!("process_group={pid}"),
    )
    .await?;
    Ok(())
}

async fn load_channel_agent_roster(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
    current_agent_id: Uuid,
) -> CommandResult<Vec<String>> {
    let Some(channel_id) = channel_id else {
        return Ok(vec![]);
    };
    let rows = sqlx::query(
        r#"
        select a.handle
        from channels c
        join channel_members cm on cm.channel_id = c.id
        join agents a on a.id = cm.agent_id
        where c.id = $1
          and c.kind = 'channel'
          and a.id <> $2
        order by lower(a.handle)
        "#,
    )
    .bind(channel_id)
    .bind(current_agent_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let handle: String = row.get("handle");
            format!("@{handle}")
        })
        .collect())
}

#[cfg(test)]
#[path = "../tests/supervisor_self_update.rs"]
mod self_update_tests;

#[cfg(test)]
mod tests {
    use std::fs as std_fs;

    use sqlx::SqlitePool;
    use uuid::Uuid;

    use super::{
        claim_next_supervisor_command, close_orphaned_agent_runs, load_channel_agent_roster,
        recover_supervisor_commands_at_startup, run_supervisor_command, supervisor_stop_run,
        WarmRegistries,
    };
    use crate::db::{db_connect_with_url, migrate};
    use crate::runtime::lifecycle::close_orphaned_runs_at_startup;
    use crate::runtime::{claude::WarmClaudeRegistry, codex::WarmCodexRegistry};

    #[tokio::test]
    async fn the_next_turn_starts_with_the_lines_lantor_rejected() {
        // Process runtimes launch through /bin/zsh, which Linux CI runners lack.
        if !std::path::Path::new("/bin/zsh").exists() {
            eprintln!("skipping process launch test: /bin/zsh is missing");
            return;
        }
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let directory = std::env::temp_dir().join(format!("lantor-rejection-{}", Uuid::new_v4()));
        std_fs::create_dir_all(&directory).unwrap();
        let prompt_file = directory.join("prompt.txt");
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "rejection-notice").await?;
            sqlx::query(
                "update agents set runtime = 'command', launch_command = $2, working_directory = $3 where id = $1",
            )
            .bind(agent_id)
            .bind(format!(
                "printf '%s' \"$LANTOR_WORK_ITEM_PROMPT\" > '{}'",
                prompt_file.display()
            ))
            .bind(directory.to_string_lossy().into_owned())
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let earlier_run: Uuid = sqlx::query_scalar(
                "insert into agent_runs (agent_id, command, status, stopped_at) values ($1, 'earlier', 'exited', strftime('%Y-%m-%dT%H:%M:%f+00:00','now')) returning id",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            crate::events::control::handle_streaming_agent_event_json(
                &pool,
                agent_id,
                earlier_run,
                r##"{"type":"memory_compact","body":"# Rewritten memory"}"##,
            )
            .await?;
            let work_item_id: Uuid = sqlx::query_scalar(
                "insert into agent_work_items (agent_id, title, context, status) values ($1, 'next request', 'context', 'queued') returning id",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            super::supervisor_start_agent(
                &pool,
                &WarmRegistries::default(),
                agent_id,
                Some(work_item_id),
            )
            .await?;
            let mut prompt = String::new();
            for _ in 0..200 {
                prompt = std_fs::read_to_string(&prompt_file).unwrap_or_default();
                if !prompt.is_empty() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert!(
                prompt.starts_with("Lantor rejected control lines from your earlier replies"),
                "{prompt}"
            );
            assert!(prompt.contains("`memory_compact`"), "{prompt}");
            assert!(prompt.contains("# Rewritten memory"), "{prompt}");
            assert!(prompt.contains("next request"), "{prompt}");
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        let _ = std_fs::remove_dir_all(&directory);
        result.unwrap();
    }

    #[tokio::test]
    async fn orphan_sweep_closes_live_runs_no_process_owns() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "orphaned").await?;
            sqlx::query("update agents set runtime = 'claude', status = 'running' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let mut runs = Vec::new();
            for (started_at, work_status) in [
                ("2000-01-01T00:00:00.000+00:00", "running"),
                ("2000-01-01T00:00:01.000+00:00", "cancelling"),
                ("2999-01-01T00:00:00.000+00:00", "running"),
            ] {
                let run_id: Uuid = sqlx::query_scalar(
                    "insert into agent_runs (agent_id, command, status, started_at) values ($1, 'claude', 'running', $2) returning id",
                )
                .bind(agent_id)
                .bind(started_at)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                let work_item_id: Uuid = sqlx::query_scalar(
                    "insert into agent_work_items (agent_id, title, status, run_id) values ($1, 'stuck', $2, $3) returning id",
                )
                .bind(agent_id)
                .bind(work_status)
                .bind(run_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                runs.push((run_id, work_item_id));
            }

            close_orphaned_agent_runs(
                &pool,
                &WarmRegistries::default(),
            )
            .await?;

            let mut states = Vec::new();
            for (run_id, work_item_id) in &runs {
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
                states.push((run_status, work_status));
            }
            assert_eq!(
                states,
                [
                    ("unknown".to_owned(), "failed".to_owned()),
                    ("unknown".to_owned(), "cancelled".to_owned()),
                    // Young runs may still be starting their process.
                    ("running".to_owned(), "running".to_owned()),
                ]
            );
            let agent_status: String = sqlx::query_scalar("select status from agents where id = $1")
                .bind(agent_id)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
            assert_eq!(agent_status, "idle");
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn startup_sweep_finalizes_work_items_stuck_in_cancelling() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "cancelling-agent").await?;
            let channel_id = insert_test_channel(&pool, "cancelling").await?;
            let cancelling_work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, context, status)
                values ($1, $2, 'stuck cancel', 'context', 'cancelling')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            close_orphaned_runs_at_startup(&pool).await?;

            let (status, completed): (String, Option<String>) =
                sqlx::query_as("select status, completed_at from agent_work_items where id = $1")
                    .bind(cancelling_work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(status, "cancelled");
            assert!(completed.is_some());
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn startup_sweep_reports_what_it_closed() {
        use crate::test_support::run_and_work_item_events;
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "restarted").await?;
            let channel_id = insert_test_channel(&pool, "restarted").await?;
            sqlx::query("update agents set runtime = 'claude', status = 'running' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let run_id: Uuid = sqlx::query_scalar(
                "insert into agent_runs (agent_id, command, status) values ($1, 'claude', 'running') returning id",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let insert_work_item = |status: &'static str, run_id: Option<Uuid>| {
                let pool = pool.clone();
                async move {
                    sqlx::query_scalar::<_, Uuid>(
                        r#"
                        insert into agent_work_items (agent_id, channel_id, title, context, status, run_id)
                        values ($1, $2, 'left behind', 'context', $3, $4)
                        returning id
                        "#,
                    )
                    .bind(agent_id)
                    .bind(channel_id)
                    .bind(status)
                    .bind(run_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())
                }
            };
            let interrupted = insert_work_item("running", Some(run_id)).await?;
            insert_work_item("cancelling", None).await?;
            let inbox_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_inbox_items (
                    agent_id, channel_id, kind, state, title, body_preview, work_item_id
                )
                values ($1, $2, 'dm', 'processing', 'hello', 'hi', $3)
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .bind(interrupted)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let cursor: i64 = sqlx::query_scalar("select coalesce(max(id), 0) from ui_events")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;

            super::close_runs_left_by_restart(&pool).await?;

            // The UI hears about every run, request and agent it closed, as
            // with the periodic sweep.
            let mut events = run_and_work_item_events(&pool, cursor).await?;
            events.sort();
            assert_eq!(
                events,
                [
                    "agent_run_upsert:orphaned_run_closed:unknown",
                    "work_item_upsert:work_item_finished:cancelled",
                    "work_item_upsert:work_item_finished:failed",
                ]
            );
            let agent_refreshes: i64 = sqlx::query_scalar(
                r#"
                select count(*) from ui_events
                where id > $1
                  and json_extract(event_json, '$.type') = 'refresh'
                  and json_extract(event_json, '$.reason') = 'agent_updated'
                "#,
            )
            .bind(cursor)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(agent_refreshes, 1);
            // The interrupted request's inbox item is archived, and the
            // activity log says why its run ended.
            let inbox_state: String =
                sqlx::query_scalar("select state from agent_inbox_items where id = $1")
                    .bind(inbox_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(inbox_state, "archived");
            let run_errors: i64 = sqlx::query_scalar(
                "select count(*) from agent_activities where run_id = $1 and kind = 'run_error'",
            )
            .bind(run_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(run_errors, 1);
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn startup_recovery_requeues_running_supervisor_commands_and_skips_terminal_work() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "recovery-agent").await?;
            let channel_id = insert_test_channel(&pool, "recovery").await?;
            let queued_work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, context, status)
                values ($1, $2, 'queued request', 'context', 'queued')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let cancelled_work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, context, status)
                values ($1, $2, 'cancelled request', 'context', 'cancelled')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let running_command_id: Uuid = sqlx::query_scalar(
                r#"
                insert into supervisor_commands (command_type, agent_id, work_item_id, status)
                values ('start_agent', $1, $2, 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(queued_work_item_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let terminal_command_id: Uuid = sqlx::query_scalar(
                r#"
                insert into supervisor_commands (command_type, agent_id, work_item_id, status)
                values ('start_agent', $1, $2, 'pending')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(cancelled_work_item_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            recover_supervisor_commands_at_startup(&pool).await?;

            let running_status: String =
                sqlx::query_scalar("select status from supervisor_commands where id = $1")
                    .bind(running_command_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            let terminal_status: String =
                sqlx::query_scalar("select status from supervisor_commands where id = $1")
                    .bind(terminal_command_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;

            assert_eq!(running_status, "pending");
            assert_eq!(terminal_status, "done");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn supervisor_command_claim_is_single_consumer() {
        let Some((pool, schema)) = test_pool_with_connections(8).await else {
            return;
        };
        let result: Result<(), String> = async {
            let command_id: Uuid = sqlx::query_scalar(
                r#"
                insert into supervisor_commands (command_type)
                values ('start_agent')
                returning id
                "#,
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let (r1, r2, r3, r4) = tokio::join!(
                claim_next_supervisor_command(&pool),
                claim_next_supervisor_command(&pool),
                claim_next_supervisor_command(&pool),
                claim_next_supervisor_command(&pool)
            );
            let mut claimed = Vec::new();
            for result in [r1, r2, r3, r4] {
                if let Some(command) = result? {
                    claimed.push(command.id);
                }
            }

            assert_eq!(claimed, vec![command_id]);
            let status: String =
                sqlx::query_scalar("select status from supervisor_commands where id = $1")
                    .bind(command_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(status, "running");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn channel_agent_roster_excludes_current_agent() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let current_id = insert_test_agent(&pool, "current").await?;
            let peer_id = insert_test_agent(&pool, "peer").await?;
            let channel_id = insert_test_channel(&pool, "roster").await?;
            sqlx::query(
                r#"
                insert into channel_members (channel_id, agent_id)
                values ($1, $2), ($1, $3)
                "#,
            )
            .bind(channel_id)
            .bind(current_id)
            .bind(peer_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let roster = load_channel_agent_roster(&pool, Some(channel_id), current_id).await?;
            assert_eq!(roster, vec!["@peer"]);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    /// Inserts a live run of `agent_id` and its running work item.
    async fn insert_live_run(
        pool: &SqlitePool,
        agent_id: Uuid,
        pid: Option<i32>,
    ) -> Result<(Uuid, Uuid), String> {
        let work_item_id: Uuid = sqlx::query_scalar(
            "insert into agent_work_items (agent_id, title, status) values ($1, 'stop me', 'running') returning id",
        )
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            "insert into agent_runs (agent_id, work_item_id, command, status, pid) values ($1, $2, 'sleep', 'running', $3) returning id",
        )
        .bind(agent_id)
        .bind(work_item_id)
        .bind(pid)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query("update agent_work_items set run_id = $2 where id = $1")
            .bind(work_item_id)
            .bind(run_id)
            .execute(pool)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query("update agents set runtime = 'custom', status = 'running' where id = $1")
            .bind(agent_id)
            .execute(pool)
            .await
            .map_err(|err| err.to_string())?;
        Ok((run_id, work_item_id))
    }

    /// Run status, agent status, work item status, and whether the run and
    /// the work item recorded when they stopped.
    async fn stop_state(
        pool: &SqlitePool,
        agent_id: Uuid,
        run_id: Uuid,
        work_item_id: Uuid,
    ) -> Result<(String, String, String, bool, bool), String> {
        let (run_status, run_stopped): (String, bool) =
            sqlx::query_as("select status, stopped_at is not null from agent_runs where id = $1")
                .bind(run_id)
                .fetch_one(pool)
                .await
                .map_err(|err| err.to_string())?;
        let agent_status: String = sqlx::query_scalar("select status from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(|err| err.to_string())?;
        let (work_status, work_completed): (String, bool) = sqlx::query_as(
            "select status, completed_at is not null from agent_work_items where id = $1",
        )
        .bind(work_item_id)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())?;
        Ok((
            run_status,
            agent_status,
            work_status,
            run_stopped,
            work_completed,
        ))
    }

    #[tokio::test]
    async fn stopping_a_run_without_a_process_cancels_it_and_its_request() {
        use crate::test_support::{run_and_work_item_events, ui_event_cursor};
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "stop-no-pid").await?;
            let (run_id, work_item_id) = insert_live_run(&pool, agent_id, None).await?;
            let cursor = ui_event_cursor(&pool).await?;

            supervisor_stop_run(&pool, &WarmRegistries::default(), run_id, None).await?;

            assert_eq!(
                stop_state(&pool, agent_id, run_id, work_item_id).await?,
                (
                    "cancelled".to_owned(),
                    "idle".to_owned(),
                    "cancelled".to_owned(),
                    true,
                    true
                )
            );
            assert_eq!(
                run_and_work_item_events(&pool, cursor).await?,
                [
                    "agent_run_upsert:run_finished:cancelled",
                    "work_item_upsert:work_item_cancelled:cancelled",
                ]
            );
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn stopping_a_finished_run_cancels_the_request_left_cancelling() {
        use crate::test_support::{run_and_work_item_events, ui_event_cursor};
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "stop-finished").await?;
            let (run_id, work_item_id) = insert_live_run(&pool, agent_id, None).await?;
            sqlx::query(
                "update agent_runs set status = 'exited', stopped_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now') where id = $1",
            )
            .bind(run_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            sqlx::query("update agent_work_items set status = 'cancelling' where id = $1")
                .bind(work_item_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let cursor = ui_event_cursor(&pool).await?;

            supervisor_stop_run(
                &pool,
                &WarmRegistries::default(),
                run_id,
                Some(work_item_id),
            )
            .await?;

            assert_eq!(
                stop_state(&pool, agent_id, run_id, work_item_id).await?,
                (
                    "exited".to_owned(),
                    "running".to_owned(),
                    "cancelled".to_owned(),
                    true,
                    true
                )
            );
            assert_eq!(
                run_and_work_item_events(&pool, cursor).await?,
                ["work_item_upsert:work_item_cancelled:cancelled"]
            );
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_a_run_with_a_process_marks_it_stopping_and_signals_it() {
        use crate::test_support::{run_and_work_item_events, ui_event_cursor};
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let mut child = tokio::process::Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .expect("spawn sleep");
        let pid = child.id().map(|pid| pid as i32);
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "stop-with-pid").await?;
            let (run_id, work_item_id) = insert_live_run(&pool, agent_id, pid).await?;
            let cursor = ui_event_cursor(&pool).await?;

            supervisor_stop_run(
                &pool,
                &WarmRegistries::default(),
                run_id,
                Some(work_item_id),
            )
            .await?;

            // The run's own exit path finishes it once the process is gone.
            assert_eq!(
                stop_state(&pool, agent_id, run_id, work_item_id).await?,
                (
                    "stopping".to_owned(),
                    "stopping".to_owned(),
                    "cancelling".to_owned(),
                    false,
                    false
                )
            );
            assert_eq!(
                run_and_work_item_events(&pool, cursor).await?,
                [
                    "agent_run_upsert:run_stopping:stopping",
                    "work_item_upsert:work_item_cancelling:cancelling",
                ]
            );
            Ok(())
        }
        .await;
        let exit = tokio::time::timeout(std::time::Duration::from_secs(10), child.wait()).await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
        assert!(matches!(exit, Ok(Ok(status)) if !status.success()));
    }

    #[tokio::test]
    async fn a_warm_runtime_that_cannot_spawn_flags_its_agent_in_the_ui() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            // No process can start in a directory that does not exist.
            let missing_directory = std::env::temp_dir()
                .join(format!("lantor-missing-{}", Uuid::new_v4().simple()))
                .to_string_lossy()
                .into_owned();
            for runtime in ["claude", "codex", "antigravity"] {
                let agent_id = insert_test_agent(&pool, &format!("{runtime}-spawn")).await?;
                sqlx::query("update agents set runtime = $2 where id = $1")
                    .bind(agent_id)
                    .bind(runtime)
                    .execute(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
                let cursor: i64 = sqlx::query_scalar("select coalesce(max(id), 0) from ui_events")
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
                let started = if runtime == "claude" {
                    crate::runtime::claude::supervisor_start_claude_streaming_agent(
                        &pool,
                        &WarmClaudeRegistry::default(),
                        agent_id,
                        None,
                        runtime.to_owned(),
                        String::new(),
                        String::new(),
                        missing_directory.clone(),
                        String::new(),
                        String::new(),
                        0,
                        super::SurfaceDelivery::default(),
                        None,
                    )
                    .await
                } else if runtime == "antigravity" {
                    crate::runtime::antigravity::supervisor_start_antigravity_streaming_agent(
                        &pool,
                        &WarmRegistries::default().antigravity,
                        agent_id,
                        None,
                        runtime.to_owned(),
                        String::new(),
                        String::new(),
                        String::new(),
                        missing_directory.clone(),
                        String::new(),
                        String::new(),
                        0,
                        super::SurfaceDelivery::default(),
                        None,
                    )
                    .await
                } else {
                    crate::runtime::codex::supervisor_start_codex_streaming_agent(
                        &pool,
                        &WarmCodexRegistry::default(),
                        agent_id,
                        None,
                        runtime.to_owned(),
                        String::new(),
                        String::new(),
                        String::new(),
                        missing_directory.clone(),
                        String::new(),
                        String::new(),
                        0,
                        super::SurfaceDelivery::default(),
                        None,
                    )
                    .await
                };
                assert!(started.is_err(), "{runtime} started in a missing directory");

                let status: String = sqlx::query_scalar("select status from agents where id = $1")
                    .bind(agent_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
                assert_eq!(status, "error", "{runtime}");
                let refreshes: Vec<String> = sqlx::query_scalar(
                    r#"
                    select json_extract(event_json, '$.reason')
                    from ui_events
                    where id > $1 and json_extract(event_json, '$.type') = 'refresh'
                    "#,
                )
                .bind(cursor)
                .fetch_all(&pool)
                .await
                .map_err(|err| err.to_string())?;
                assert_eq!(refreshes, ["agent_updated"], "{runtime}");
            }
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn a_start_that_ends_without_a_run_returns_its_queued_agent_to_idle() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            // A request cancelled after its start was queued is skipped.
            let skipped = insert_test_agent(&pool, "skipped").await?;
            queue_test_start(&pool, skipped, "cancelled").await?;
            // A request whose agent spent its daily budget fails before a run.
            let spent = insert_test_agent(&pool, "spent").await?;
            sqlx::query("update agents set daily_budget_micros = 1 where id = $1")
                .bind(spent)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            sqlx::query(
                r#"
                insert into agent_runs (agent_id, command, status, cost_micros, stopped_at)
                values ($1, 'codex', 'exited', 1, strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
                "#,
            )
            .bind(spent)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let over_budget = queue_test_start(&pool, spent, "queued").await?;
            let cursor = latest_ui_event(&pool).await?;

            run_pending_commands(&pool).await?;

            for agent_id in [skipped, spent] {
                assert_eq!(agent_status(&pool, agent_id).await?, "idle");
            }
            let work_status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(over_budget)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(work_status, "failed");
            assert_eq!(
                refresh_reasons_since(&pool, cursor).await?,
                ["agent_updated", "agent_updated"]
            );
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn network_retries_wait_out_their_delay_and_dark_wakes() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let channel_id = insert_test_channel(&pool, "network-retry-schedule").await?;
            let mut items = Vec::new();
            for (handle, requeued_at, retry_not_before) in [
                ("fresh", None, None),
                ("due", Some("-5 minutes"), Some("-1 seconds")),
                ("backing-off", Some("-5 minutes"), Some("+1 hours")),
                // A start that sleep cut off is no network retry, but waits too.
                ("slept-start", None, Some("-1 seconds")),
            ] {
                let agent_id = insert_test_agent(&pool, handle).await?;
                sqlx::query("update agents set runtime = 'claude' where id = $1")
                    .bind(agent_id)
                    .execute(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
                let work_item_id: Uuid = sqlx::query_scalar(
                    r#"
                    insert into agent_work_items (
                        agent_id, channel_id, title, status, network_requeued_at, retry_not_before
                    )
                    values (
                        $1, $2, 'request', 'queued',
                        strftime('%Y-%m-%dT%H:%M:%f+00:00','now', $3),
                        strftime('%Y-%m-%dT%H:%M:%f+00:00','now', $4)
                    )
                    returning id
                    "#,
                )
                .bind(agent_id)
                .bind(channel_id)
                .bind(requeued_at)
                .bind(retry_not_before)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                items.push(work_item_id);
            }
            let (fresh, due, backing_off, slept_start) = (items[0], items[1], items[2], items[3]);
            let started = |work_item_id: Uuid| {
                let pool = pool.clone();
                async move {
                    sqlx::query_scalar::<_, i64>(
                        "select count(*) from supervisor_commands where work_item_id = $1",
                    )
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())
                }
            };
            let registries = WarmRegistries::default();

            // A dark wake: new requests may still try, retries wait.
            super::schedule_queued_work_items_when(&pool, &registries, || async { true }).await?;
            assert_eq!(started(fresh).await?, 1);
            assert_eq!(started(due).await?, 0);
            assert_eq!(started(backing_off).await?, 0);
            assert_eq!(started(slept_start).await?, 0);

            // The Mac is really awake: the retries that are due start.
            super::schedule_queued_work_items_when(&pool, &registries, || async { false }).await?;
            assert_eq!(started(due).await?, 1);
            assert_eq!(started(backing_off).await?, 0);
            assert_eq!(started(slept_start).await?, 1);
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    /// The whole path with a stand-in `agy`: a turn streams progress, runs a
    /// tool and ends with its final answer; the next process resumes the
    /// conversation, and a conversation agy no longer has starts over.
    #[cfg(unix)]
    #[cfg(unix)]
    #[tokio::test]
    async fn an_antigravity_turn_streams_its_answer_and_the_next_process_resumes_it() {
        use std::os::unix::fs::PermissionsExt;

        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let directory = std::env::temp_dir().join(format!("lantor-agy-{}", Uuid::new_v4()));
        let result: Result<(), String> = async {
            let bin = directory.join("bin");
            std_fs::create_dir_all(&bin).map_err(|err| err.to_string())?;
            // Pre-populate a legacy Lantor-managed GEMINI.md to confirm ACP startup removes it.
            std_fs::write(
                directory.join(crate::prompts::ANTIGRAVITY_INSTRUCTIONS_FILE),
                format!(
                    "{}\n\nlegacy stream-json instructions\n",
                    crate::prompts::ANTIGRAVITY_INSTRUCTIONS_MARKER
                ),
            )
            .map_err(|err| err.to_string())?;
            // Fake ACP server:
            // - Process 1 creates session aaaa..., accepts set_config_option, and serves turns.
            // - Process 2 rejects session/resume for aaaa... (-32603) and creates bbbb... on session/new.
            let script = r#"#!/bin/sh
if [ "$1" = "usage" ]; then
  echo 'Error: no quota summary is available for this account' >&2
  exit 1
fi
dir="$(dirname "$0")/.."
count=$(cat "$dir/count" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$dir/count"
printf '%s\n' "$*" > "$dir/args-$count"
if [ "$count" = 1 ]; then id=aaaaaaaa-1111-4111-8111-111111111111; else id=bbbbbbbb-2222-4222-8222-222222222222; fi
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/input-$count"
  req_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"protocolVersion\":1}}"
      ;;
    *'"method":"session/resume"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"error\":{\"code\":-32603,\"message\":\"Failed to read session\"}}"
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"sessionId\":\"$id\",\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-carbon\"},{\"id\":\"thought_level\",\"currentValue\":\"medium\"}]}}"
      ;;
    *'"method":"session/set_config_option"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-neon\"},{\"id\":\"thought_level\",\"currentValue\":\"high\"}]}}"
      ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"usage_update\",\"used\":0,\"size\":1048576}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"Checking the logs first.\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"call_1\",\"name\":\"run_command\",\"kind\":\"execute\",\"title\":\"tail app.log\",\"args\":{\"CommandLine\":\"tail app.log\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"call_1\",\"status\":\"completed\"}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"The logs \"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"are clean.\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"usage_update\",\"used\":14200,\"size\":1048576}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":120,\"outputTokens\":20,\"cachedReadTokens\":90,\"cachedWriteTokens\":0,\"thoughtTokens\":6,\"totalTokens\":230}}}"
      ;;
  esac
done
"#;
            let agy = bin.join("agy");
            std_fs::write(&agy, script).map_err(|err| err.to_string())?;
            std_fs::set_permissions(&agy, std_fs::Permissions::from_mode(0o755))
                .map_err(|err| err.to_string())?;

            let agent_id = insert_test_agent(&pool, "agy-end-to-end").await?;
            sqlx::query(
                r#"
                update agents
                set runtime = 'antigravity', model = 'gemini-4-carbon', reasoning_effort = 'high',
                    working_directory = $2, environment_variables = $3
                where id = $1
                "#,
            )
            .bind(agent_id)
            .bind(directory.to_string_lossy().into_owned())
            .bind(format!("PATH={}:/usr/bin:/bin", bin.display()))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "agy-end-to-end").await?;
            let new_request = |title: &'static str| {
                let pool = pool.clone();
                async move {
                    sqlx::query_scalar::<_, Uuid>(
                        r#"
                        insert into agent_work_items (agent_id, channel_id, title, context, status)
                        values ($1, $2, $3, 'context', 'queued')
                        returning id
                        "#,
                    )
                    .bind(agent_id)
                    .bind(channel_id)
                    .bind(title)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())
                }
            };
            let wait_until_done = |work_item_id: Uuid| {
                let pool = pool.clone();
                async move {
                    for _ in 0..200 {
                        let status: String =
                            sqlx::query_scalar("select status from agent_work_items where id = $1")
                                .bind(work_item_id)
                                .fetch_one(&pool)
                                .await
                                .map_err(|err| err.to_string())?;
                        if status == "done" {
                            return Ok(());
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    Err("the request never finished".to_owned())
                }
            };
            let registries = WarmRegistries::default();

            let first = new_request("look at the logs").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(first)).await?;
            wait_until_done(first).await?;

            // Only the final answer stays in the reply; the note before the
            // tool call became progress.
            let replies: Vec<(String, String)> = sqlx::query_as(
                "select body, delivery_state from messages where sender_agent_id = $1 order by seq",
            )
            .bind(agent_id)
            .fetch_all(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(
                replies,
                [("The logs are clean.".to_owned(), "complete".to_owned())]
            );
            let (input_tokens, output_tokens, current_input_tokens, cost_micros): (
                i64,
                i64,
                i64,
                i64,
            ) = sqlx::query_as(
                "select input_tokens, output_tokens, current_input_tokens, cost_micros from agent_runs where work_item_id = $1",
            )
            .bind(first)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(
                (input_tokens, output_tokens, current_input_tokens, cost_micros),
                (210, 20, 14200, 0)
            );
            let conversation: String = sqlx::query_scalar(
                "select provider_thread_id from runtime_sessions where agent_id = $1 and runtime = 'antigravity'",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(conversation, "aaaaaaaa-1111-4111-8111-111111111111");
            let args =
                std_fs::read_to_string(directory.join("args-1")).map_err(|err| err.to_string())?;
            assert!(args.contains("acp --stdio --dangerously-skip-permissions"), "{args}");
            assert!(
                !directory.join("GEMINI.md").exists(),
                "ACP startup must clean up legacy Lantor-managed GEMINI.md"
            );
            let first_input =
                std_fs::read_to_string(directory.join("input-1")).map_err(|err| err.to_string())?;
            assert!(
                first_input.contains("\"method\":\"session/new\"")
                    && first_input.contains("You are @agy-end-to-end"),
                "{first_input}"
            );
            assert!(
                first_input.lines().any(|line| {
                    line.contains("\"configId\":\"thought_level\"")
                        && line.contains("\"value\":\"high\"")
                }),
                "{first_input}"
            );

            // Switch model live on the same warm process without restarting it.
            sqlx::query("update agents set model = 'gemini-4-neon', reasoning_effort = 'xhigh' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            let switched = new_request("live switch").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(switched)).await?;
            wait_until_done(switched).await?;
            let spawn_count =
                std_fs::read_to_string(directory.join("count")).map_err(|err| err.to_string())?;
            assert_eq!(spawn_count.trim(), "1", "model switch must reuse warm ACP process");
            let first_input =
                std_fs::read_to_string(directory.join("input-1")).map_err(|err| err.to_string())?;
            assert!(
                first_input.lines().any(|line| {
                    line.contains("\"configId\":\"model\"")
                        && line.contains("\"value\":\"gemini-4-neon\"")
                }),
                "{first_input}"
            );
            assert!(
                first_input.lines().any(|line| {
                    line.contains("\"configId\":\"thought_level\"")
                        && line.contains("\"value\":\"xhigh\"")
                }),
                "{first_input}"
            );

            // A new process tries session/resume; agy no longer has it and
            // Lantor falls back to session/new and records the new conversation.
            registries
                .antigravity
                .stop_idle_processes(&pool, "test restart")
                .await;
            for _ in 0..200 {
                if registries.antigravity.get(agent_id).await.is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let second = new_request("and now?").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(second)).await?;
            wait_until_done(second).await?;
            let second_input =
                std_fs::read_to_string(directory.join("input-2")).map_err(|err| err.to_string())?;
            assert!(
                second_input.contains("\"method\":\"session/resume\"")
                    && second_input.contains("aaaaaaaa-1111-4111-8111-111111111111"),
                "{second_input}"
            );
            let conversation: String = sqlx::query_scalar(
                "select provider_thread_id from runtime_sessions where agent_id = $1 and runtime = 'antigravity'",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(conversation, "bbbbbbbb-2222-4222-8222-222222222222");
            let restarted: i64 = sqlx::query_scalar(
                "select count(*) from agent_activities where agent_id = $1 and title = 'Started a new Antigravity conversation'",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(restarted, 1);
            registries
                .antigravity
                .stop_idle_processes(&pool, "test done")
                .await;
            Ok(())
        }
        .await;
        let _ = std_fs::remove_dir_all(&directory);
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_acp_steers_live_followup_and_cancels_without_killing_process() {
        use std::os::unix::fs::PermissionsExt;

        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let directory = std::env::temp_dir().join(format!("lantor-agy-steer-{}", Uuid::new_v4()));
        let result: Result<(), String> = async {
            let bin = directory.join("bin");
            std_fs::create_dir_all(&bin).map_err(|err| err.to_string())?;
            // Fake ACP server supporting:
            // - Prompt containing "STEER_ME": waits for second prompt, replies to first early + streams "BANANA" on second.
            // - Prompt containing "CANCEL_ME": waits for session/cancel, returns stopReason=cancelled and stays alive.
            // - Prompt containing "AFTER_CANCEL": replies "STILL_ALIVE" on the SAME process.
            let script = r#"#!/bin/sh
if [ "$1" = "usage" ]; then
  echo 'Error: no quota summary is available for this account' >&2
  exit 1
fi
dir="$(dirname "$0")/.."
count=$(cat "$dir/count" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$dir/count"
id=cccccccc-3333-4333-8333-333333333333
pending_steer_id=""
pending_cancel_id=""
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/input"
  req_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"protocolVersion\":1}}"
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"sessionId\":\"$id\",\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-carbon\"},{\"id\":\"thought_level\",\"currentValue\":\"medium\"}]}}"
      ;;
    *'"method":"session/set_config_option"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{}}"
      ;;
    *'"method":"session/cancel"'*)
      if [ -n "$pending_cancel_id" ]; then
        printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$pending_cancel_id,\"result\":{\"stopReason\":\"cancelled\",\"usage\":{\"inputTokens\":50,\"outputTokens\":5,\"cachedReadTokens\":0}}}"
        pending_cancel_id=""
      fi
      ;;
    *'"method":"session/prompt"'*)
      case "$line" in
        *STEER_ME*)
          pending_steer_id="$req_id"
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"Starting original task.\"}}}}"
          ;;
        *CANCEL_ME*)
          pending_cancel_id="$req_id"
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"slow_1\",\"name\":\"run_command\",\"kind\":\"execute\",\"args\":{\"CommandLine\":\"sleep 10\"}}}}"
          ;;
        *AFTER_CANCEL*)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"STILL_ALIVE\"}}}}"
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":30,\"outputTokens\":2,\"cachedReadTokens\":10}}}"
          ;;
        *)
          if [ -n "$pending_steer_id" ]; then
            printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$pending_steer_id,\"result\":{\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":100,\"outputTokens\":10,\"cachedReadTokens\":20}}}"
            pending_steer_id=""
            printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"BANANA\"}}}}"
            printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":40,\"outputTokens\":4,\"cachedReadTokens\":80}}}"
          fi
          ;;
      esac
      ;;
  esac
done
"#;
            let agy = bin.join("agy");
            std_fs::write(&agy, script).map_err(|err| err.to_string())?;
            std_fs::set_permissions(&agy, std_fs::Permissions::from_mode(0o755))
                .map_err(|err| err.to_string())?;

            let agent_id = insert_test_agent(&pool, "agy-steer").await?;
            sqlx::query(
                r#"
                update agents
                set runtime = 'antigravity', model = 'gemini-4-carbon', reasoning_effort = 'medium',
                    working_directory = $2, environment_variables = $3
                where id = $1
                "#,
            )
            .bind(agent_id)
            .bind(directory.to_string_lossy().into_owned())
            .bind(format!("PATH={}:/usr/bin:/bin", bin.display()))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "agy-steer").await?;
            let registries = WarmRegistries::default();

            let create_item = |title: &'static str, context: &'static str| {
                let pool = pool.clone();
                async move {
                    sqlx::query_scalar::<_, Uuid>(
                        r#"
                        insert into agent_work_items (agent_id, channel_id, title, context, status)
                        values ($1, $2, $3, $4, 'queued')
                        returning id
                        "#,
                    )
                    .bind(agent_id)
                    .bind(channel_id)
                    .bind(title)
                    .bind(context)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())
                }
            };
            let wait_status = |work_item_id: Uuid, expected: &'static str| {
                let pool = pool.clone();
                async move {
                    for _ in 0..200 {
                        let status: String =
                            sqlx::query_scalar("select status from agent_work_items where id = $1")
                                .bind(work_item_id)
                                .fetch_one(&pool)
                                .await
                                .map_err(|err| err.to_string())?;
                        if status == expected {
                            return Ok(());
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    Err(format!("work item never reached {expected}"))
                }
            };

            // 1. Start initial turn, then steer it mid-turn on the same channel.
            let first = create_item("first", "STEER_ME").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(first)).await?;
            wait_status(first, "running").await?;
            assert!(
                super::should_schedule_queued_work_item(
                    &pool,
                    &registries,
                    agent_id,
                    Some(channel_id),
                    None
                )
                .await?,
                "same-surface follow-up must be schedulable while Antigravity turn is running"
            );

            let followup = create_item("steer", "Change to BANANA").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(followup)).await?;
            wait_status(first, "done").await?;
            wait_status(followup, "done").await?;

            let replies: Vec<String> = sqlx::query_scalar(
                "select body from messages where sender_agent_id = $1 order by seq",
            )
            .bind(agent_id)
            .fetch_all(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(replies, vec!["BANANA".to_owned()]);
            let (in_toks, out_toks): (i64, i64) = sqlx::query_as(
                "select input_tokens, output_tokens from agent_runs where work_item_id = $1",
            )
            .bind(first)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!((in_toks, out_toks), (240, 14));

            // 2. Start a cancellable turn and cancel via ACP session/cancel.
            let cancel_item = create_item("slow", "CANCEL_ME").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(cancel_item)).await?;
            wait_status(cancel_item, "running").await?;
            let cancel_run_id: Uuid =
                sqlx::query_scalar("select id from agent_runs where work_item_id = $1")
                    .bind(cancel_item)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            super::supervisor_stop_run(&pool, &registries, cancel_run_id, Some(cancel_item))
                .await?;
            wait_status(cancel_item, "cancelled").await?;

            // 3. Process stayed alive after cancel: next turn runs on the same process.
            let after_cancel = create_item("ping", "AFTER_CANCEL").await?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(after_cancel))
                .await?;
            wait_status(after_cancel, "done").await?;
            let spawn_count =
                std_fs::read_to_string(directory.join("count")).map_err(|err| err.to_string())?;
            assert_eq!(
                spawn_count.trim(),
                "1",
                "session/cancel must keep the warm ACP process alive"
            );

            registries
                .antigravity
                .stop_idle_processes(&pool, "test done")
                .await;
            Ok(())
        }
        .await;
        let _ = std_fs::remove_dir_all(&directory);
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_acp_pauses_on_auth_failure_and_retries_transient_network_drop() {
        use std::os::unix::fs::PermissionsExt;

        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let directory = std::env::temp_dir().join(format!("lantor-agy-fault-{}", Uuid::new_v4()));
        let result: Result<(), String> = async {
            let bin = directory.join("bin");
            std_fs::create_dir_all(&bin).map_err(|err| err.to_string())?;
            // Mode controlled by `$dir/mode`: "auth" fails session/new with -32000;
            // "network" fails session/prompt with a transient connection drop.
            let script = r#"#!/bin/sh
if [ "$1" = "usage" ]; then
  echo 'Error: no quota summary is available for this account' >&2
  exit 1
fi
dir="$(dirname "$0")/.."
mode=$(cat "$dir/mode" 2>/dev/null || echo auth)
id=dddddddd-4444-4444-8444-444444444444
while IFS= read -r line; do
  req_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"protocolVersion\":1}}"
      ;;
    *'"method":"session/new"'*)
      if [ "$mode" = "auth" ]; then
        printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"error\":{\"code\":-32000,\"message\":\"Authentication required\"}}"
      else
        printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"sessionId\":\"$id\",\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-carbon\"},{\"id\":\"thought_level\",\"currentValue\":\"medium\"}]}}"
      fi
      ;;
    *'"method":"session/set_config_option"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{}}"
      ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"error\":{\"code\":-32603,\"message\":\"API error: connection reset by peer\"}}"
      ;;
  esac
done
"#;
            let agy = bin.join("agy");
            std_fs::write(&agy, script).map_err(|err| err.to_string())?;
            std_fs::set_permissions(&agy, std_fs::Permissions::from_mode(0o755))
                .map_err(|err| err.to_string())?;

            let _all = insert_test_channel(&pool, "all").await?;
            let channel_id = insert_test_channel(&pool, "agy-fault").await?;
            let agent_id = insert_test_agent(&pool, "agy-fault").await?;
            sqlx::query(
                r#"
                update agents
                set runtime = 'antigravity', model = 'gemini-4-carbon', reasoning_effort = 'medium',
                    working_directory = $2, environment_variables = $3
                where id = $1
                "#,
            )
            .bind(agent_id)
            .bind(directory.to_string_lossy().into_owned())
            .bind(format!("PATH={}:/usr/bin:/bin", bin.display()))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let registries = WarmRegistries::default();

            // 1. Auth required during session/new keeps work item queued & pauses antigravity.
            std_fs::write(directory.join("mode"), "auth").map_err(|err| err.to_string())?;
            let auth_item: Uuid = sqlx::query_scalar(
                "insert into agent_work_items (agent_id, channel_id, title, context, status) values ($1, $2, 'need auth', 'hi', 'queued') returning id",
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(auth_item)).await?;
            let auth_item_status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(auth_item)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(auth_item_status, "queued");
            let provider_status: String = sqlx::query_scalar(
                "select status from provider_auth_state where runtime = 'antigravity'",
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(provider_status, "needs_login");

            // Clear auth state and test transient network drop during session/prompt.
            sqlx::query("delete from provider_auth_state where runtime = 'antigravity'")
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            std_fs::write(directory.join("mode"), "network").map_err(|err| err.to_string())?;
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(auth_item)).await?;
            for _ in 0..200 {
                let (status, retry_not_before): (String, Option<String>) = sqlx::query_as(
                    "select status, retry_not_before from agent_work_items where id = $1",
                )
                .bind(auth_item)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
                if status == "queued" && retry_not_before.is_some() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let (status, retry_not_before): (String, Option<String>) = sqlx::query_as(
                "select status, retry_not_before from agent_work_items where id = $1",
            )
            .bind(auth_item)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(status, "queued");
            assert!(
                retry_not_before.is_some(),
                "transient network error should schedule a backoff retry"
            );

            registries
                .antigravity
                .stop_idle_processes(&pool, "test done")
                .await;
            Ok(())
        }
        .await;
        let _ = std_fs::remove_dir_all(&directory);
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_acp_m2_sends_multimodal_blocks_slash_commands_mode_and_rich_activities() {
        use std::os::unix::fs::PermissionsExt;

        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let directory = std::env::temp_dir().join(format!("lantor-agy-m2-{}", Uuid::new_v4()));
        let result: Result<(), String> = async {
            let bin = directory.join("bin");
            std_fs::create_dir_all(&bin).map_err(|err| err.to_string())?;
            let script = r#"#!/bin/sh
if [ "$1" = "usage" ]; then
  echo 'Error: no quota summary is available for this account' >&2
  exit 1
fi
dir="$(dirname "$0")/.."
id=eeeeeeee-5555-4555-8555-555555555555
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/input"
  req_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"protocolVersion\":1}}"
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"sessionId\":\"$id\",\"models\":{\"availableModels\":[{\"modelId\":\"gemini-4-neon-high\",\"name\":\"Gemini 4 Neon (High)\"},{\"modelId\":\"gemini-pro-orchestrator\",\"name\":\"Orchestrator\"}]},\"modes\":{\"availableModes\":[{\"id\":\"auto\",\"name\":\"Auto\",\"description\":\"Auto mode\"},{\"id\":\"plan\",\"name\":\"Plan\",\"description\":\"Plan mode\"}]},\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-carbon\"},{\"id\":\"thought_level\",\"currentValue\":\"medium\"},{\"id\":\"mode\",\"currentValue\":\"default\"}]}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"available_commands_update\",\"availableCommands\":[{\"name\":\"plan\",\"description\":\"Plan carefully\"},{\"name\":\"my-skill\",\"description\":\"Custom local skill\"}]}}}"
      ;;
    *'"method":"session/set_config_option"'*)
      case "$line" in
        *'"configId":"model"'*)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-neon\"},{\"id\":\"thought_level\",\"currentValue\":\"medium\"},{\"id\":\"mode\",\"currentValue\":\"default\"}]}}"
          ;;
        *'"configId":"thought_level"'*)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-neon\"},{\"id\":\"thought_level\",\"currentValue\":\"high\"},{\"id\":\"mode\",\"currentValue\":\"default\"}]}}"
          ;;
        *)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"gemini-4-neon\"},{\"id\":\"thought_level\",\"currentValue\":\"high\"},{\"id\":\"mode\",\"currentValue\":\"plan\"}]}}"
          ;;
      esac
      ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"plan_1\",\"name\":\"update_steps\",\"kind\":\"other\",\"args\":{\"steps\":[{\"title\":\"Inspect\",\"status\":\"done\"},{\"title\":\"Edit file\",\"status\":\"in_progress\"}]}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"edit_1\",\"name\":\"edit_file\",\"kind\":\"edit\",\"args\":{\"Path\":\"$dir/a.rs\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"edit_1\",\"status\":\"completed\",\"content\":[{\"type\":\"diff\",\"path\":\"$dir/a.rs\",\"oldText\":\"let x = 1;\\n\",\"newText\":\"let x = 2;\\n\"}]}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"cmd_1\",\"name\":\"run_command\",\"kind\":\"execute\",\"args\":{\"CommandLine\":\"cargo test\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"cmd_1\",\"status\":\"completed\",\"rawOutput\":{\"exit_code\":0,\"output\":\"all tests passed\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$id\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"Done!\"}}}}"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$req_id,\"result\":{\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":200,\"outputTokens\":40,\"cachedReadTokens\":0,\"cachedWriteTokens\":0}}}"
      ;;
  esac
done
"#;
            let agy = bin.join("agy");
            std_fs::write(&agy, script).map_err(|err| err.to_string())?;
            std_fs::set_permissions(&agy, std_fs::Permissions::from_mode(0o755))
                .map_err(|err| err.to_string())?;

            let channel_id = insert_test_channel(&pool, "agy-m2").await?;
            let agent_id = insert_test_agent(&pool, "agy-m2").await?;
            sqlx::query(
                r#"
                update agents
                set runtime = 'antigravity', model = 'gemini-4-neon', reasoning_effort = 'high',
                    execution_mode = 'plan', working_directory = $2, environment_variables = $3
                where id = $1
                "#,
            )
            .bind(agent_id)
            .bind(directory.to_string_lossy().into_owned())
            .bind(format!("PATH={}:/usr/bin:/bin", bin.display()))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let png_path = directory.join("screen.png");
            std_fs::write(&png_path, b"\x89PNG\r\n\x1a\nfake").map_err(|err| err.to_string())?;
            let code_path = directory.join("snippet.rs");
            std_fs::write(&code_path, "fn ok() {}").map_err(|err| err.to_string())?;

            let message_id: Uuid = sqlx::query_scalar(
                r#"
                insert into messages (channel_id, sender_name, sender_role, body)
                values ($1, 'Dylan', 'owner', '@agy-m2 /plan check screenshot and note')
                returning id
                "#,
            )
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            for (name, mime, size, path) in [
                ("screen.png", "image/png", 12_i64, &png_path),
                (
                    "snippet.rs",
                    "application/octet-stream",
                    10_i64,
                    &code_path,
                ),
            ] {
                sqlx::query(
                    r#"
                    insert into message_attachments (message_id, original_name, mime_type, size_bytes, storage_path)
                    values ($1, $2, $3, $4, $5)
                    "#,
                )
                .bind(message_id)
                .bind(name)
                .bind(mime)
                .bind(size)
                .bind(path.to_string_lossy().into_owned())
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            }

            let work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, source_message_id, title, context, status)
                values ($1, $2, $3, 'm2 turn', 'inspect attachments', 'queued')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .bind(message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let registries = WarmRegistries::default();
            super::supervisor_start_agent(&pool, &registries, agent_id, Some(work_item_id)).await?;
            for _ in 0..200 {
                let status: String =
                    sqlx::query_scalar("select status from agent_work_items where id = $1")
                        .bind(work_item_id)
                        .fetch_one(&pool)
                        .await
                        .map_err(|err| err.to_string())?;
                if status == "done" {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let status: String =
                sqlx::query_scalar("select status from agent_work_items where id = $1")
                    .bind(work_item_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(status, "done");

            // 1. Inspect sent JSON-RPC lines: live mode switch + 4-block multimodal/slash prompt.
            let input_lines = std_fs::read_to_string(directory.join("input"))
                .map_err(|err| err.to_string())?;
            let rpc_msgs: Vec<serde_json::Value> = input_lines
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect();
            assert!(
                rpc_msgs.iter().any(|msg| {
                    msg["method"] == "session/set_config_option"
                        && msg["params"]["configId"] == "mode"
                        && msg["params"]["value"] == "plan"
                }),
                "expected session/set_config_option mode=plan: {input_lines}"
            );
            let prompt_msg = rpc_msgs
                .iter()
                .find(|msg| msg["method"] == "session/prompt")
                .ok_or("missing session/prompt")?;
            let blocks = prompt_msg["params"]["prompt"]
                .as_array()
                .ok_or("prompt blocks missing")?;
            assert_eq!(blocks.len(), 4, "expected slash + prompt + image + resource");
            assert_eq!(blocks[0]["type"], "text");
            assert_eq!(blocks[0]["text"], "/plan check screenshot and note");
            assert_eq!(blocks[1]["type"], "text");
            assert!(blocks[1]["text"]
                .as_str()
                .unwrap_or("")
                .contains("screen.png, snippet.rs"));
            assert_eq!(blocks[2]["type"], "image");
            assert_eq!(blocks[2]["mimeType"], "image/png");
            assert_eq!(blocks[3]["type"], "resource");
            assert_eq!(blocks[3]["resource"]["text"], "fn ok() {}");

            // 2. Live capabilities persisted to SQLite.
            let caps = crate::application::antigravity::load(&pool, false).await?;
            assert!(caps.commands.iter().any(|cmd| cmd.name == "my-skill"));
            assert!(caps.modes.iter().any(|mode| mode.id == "plan"));
            assert!(caps
                .models
                .iter()
                .any(|model| model.id == "gemini-pro-orchestrator"));

            // 3. Rich activities recorded with exact tool counts (no double-counting).
            let activities: Vec<(String, String, String)> = sqlx::query_as(
                "select kind, title, metadata from agent_activities where agent_id = $1 order by created_at asc",
            )
            .bind(agent_id)
            .fetch_all(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let parsed_activities: Vec<(String, String, serde_json::Value)> = activities
                .into_iter()
                .map(|(kind, title, meta)| {
                    (kind, title, serde_json::from_str(&meta).unwrap_or_default())
                })
                .collect();
            assert!(
                parsed_activities.iter().any(|(_, title, meta)| {
                    title == "Plan 1/2 · Edit file"
                        && meta["steps_done"] == 1
                        && meta["steps_total"] == 2
                }),
                "missing plan activity: {parsed_activities:?}"
            );
            assert!(
                parsed_activities.iter().any(|(kind, title, meta)| {
                    kind == "file_edit"
                        && title == "File edit finished"
                        && meta["diff_summary"] == "+1 -1"
                        && meta["diff"].as_str().unwrap_or("").contains("+let x = 2;")
                }),
                "missing diff activity: {parsed_activities:?}"
            );
            let cmd_done = parsed_activities
                .iter()
                .find(|(kind, title, _)| kind == "command" && title == "Command finished")
                .ok_or("missing command completion activity")?;
            assert_eq!(cmd_done.2["exit_code"], 0);
            assert_eq!(cmd_done.2["output"], "all tests passed");
            assert_eq!(cmd_done.2["run_command_count"], 1);
            assert_eq!(cmd_done.2["run_file_edit_count"], 1);

            registries
                .antigravity
                .stop_idle_processes(&pool, "test done")
                .await;
            Ok(())
        }
        .await;
        let _ = std_fs::remove_dir_all(&directory);
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    /// The whole path with a stand-in `claude`: the first process loses its
    /// connection, the second resumes its session and finishes the request.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_lost_connection_continues_in_the_same_session_after_its_delay() {
        use std::os::unix::fs::PermissionsExt;

        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let directory =
            std::env::temp_dir().join(format!("lantor-network-retry-{}", Uuid::new_v4()));
        let result: Result<(), String> = async {
            let bin = directory.join("bin");
            std_fs::create_dir_all(&bin).map_err(|err| err.to_string())?;
            let script = r#"#!/bin/sh
dir="$(dirname "$0")/.."
count=$(cat "$dir/count" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$dir/count"
printf '%s\n' "$*" > "$dir/args-$count"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111"}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/input-$count"
  if [ "$count" = 1 ]; then
    printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Half an answer\n"}},"session_id":"11111111-1111-4111-8111-111111111111"}'
    printf '%s\n' '{"type":"result","subtype":"success","is_error":true,"api_error_status":null,"terminal_reason":"api_error","result":"API Error: Connection dropped (ECONNRESET)","session_id":"11111111-1111-4111-8111-111111111111"}'
  else
    printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The whole answer"}},"session_id":"11111111-1111-4111-8111-111111111111"}'
    printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"The whole answer","session_id":"11111111-1111-4111-8111-111111111111"}'
  fi
done
"#;
            let claude = bin.join("claude");
            std_fs::write(&claude, script).map_err(|err| err.to_string())?;
            std_fs::set_permissions(&claude, std_fs::Permissions::from_mode(0o755))
                .map_err(|err| err.to_string())?;

            let agent_id = insert_test_agent(&pool, "network-retry-end-to-end").await?;
            sqlx::query(
                r#"
                update agents
                set runtime = 'claude', model = 'sonnet', working_directory = $2,
                    environment_variables = $3
                where id = $1
                "#,
            )
            .bind(agent_id)
            .bind(directory.to_string_lossy().into_owned())
            .bind(format!("PATH={}:/usr/bin:/bin", bin.display()))
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let channel_id = insert_test_channel(&pool, "network-retry-end-to-end").await?;
            let work_item_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_work_items (agent_id, channel_id, title, context, status)
                values ($1, $2, 'look at the logs', 'context', 'queued')
                returning id
                "#,
            )
            .bind(agent_id)
            .bind(channel_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let registries = WarmRegistries::default();
            let wait_for_status = |wanted: &'static str| {
                let pool = pool.clone();
                async move {
                    for _ in 0..200 {
                        let status: String =
                            sqlx::query_scalar("select status from agent_work_items where id = $1")
                                .bind(work_item_id)
                                .fetch_one(&pool)
                                .await
                                .map_err(|err| err.to_string())?;
                        if status == wanted {
                            return Ok(());
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    Err(format!("the request never became {wanted}"))
                }
            };

            super::supervisor_start_agent(
                &pool,
                &registries,
                agent_id,
                Some(work_item_id),
            )
            .await?;
            wait_for_status("queued").await?;
            let replies = |pool: SqlitePool| async move {
                sqlx::query_as::<_, (String, String)>(
                    "select body, delivery_state from messages where sender_agent_id = $1",
                )
                .bind(agent_id)
                .fetch_all(&pool)
                .await
                .map_err(|err| err.to_string())
            };
            assert_eq!(replies(pool.clone()).await?, []);
            for _ in 0..200 {
                if registries.claude.get(agent_id).await.is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }

            // Still inside its delay: nothing starts.
            super::schedule_queued_work_items_when(&pool, &registries, || async {
                false
            })
            .await?;
            let delayed = claim_next_supervisor_command(&pool).await?;
            assert!(delayed.is_none(), "the retry must wait for its delay");

            sqlx::query(
                r#"
                update agent_work_items
                set retry_not_before = strftime('%Y-%m-%dT%H:%M:%f+00:00','now','-1 seconds')
                where id = $1
                "#,
            )
            .bind(work_item_id)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            super::schedule_queued_work_items_when(&pool, &registries, || async {
                false
            })
            .await?;
            let command = claim_next_supervisor_command(&pool)
                .await?
                .ok_or("the retry must start once its delay passed")?;
            run_supervisor_command(&pool, &registries, command).await;
            wait_for_status("done").await?;

            assert_eq!(
                replies(pool.clone()).await?,
                [("The whole answer".to_owned(), "complete".to_owned())]
            );
            let read = |name: &str| {
                std_fs::read_to_string(directory.join(name)).map_err(|err| format!("{name}: {err}"))
            };
            assert!(!read("args-1")?.contains("--resume"));
            assert!(read("args-2")?.contains("--resume 11111111-1111-4111-8111-111111111111"));
            const NOTE: &str = "the connection to the model dropped";
            assert!(!read("input-1")?.contains(NOTE));
            assert!(read("input-2")?.contains(NOTE));
            Ok(())
        }
        .await;
        let _ = std_fs::remove_dir_all(&directory);
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn a_start_that_ends_without_a_run_keeps_an_agent_another_start_or_run_needs() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let registries = WarmRegistries::default();
            // Two starts are queued; the first ending leaves the second.
            let twice = insert_test_agent(&pool, "twice").await?;
            queue_test_start(&pool, twice, "cancelled").await?;
            queue_test_start(&pool, twice, "cancelled").await?;
            let first = claim_next_supervisor_command(&pool)
                .await?
                .ok_or("no first command")?;
            run_supervisor_command(&pool, &registries, first).await;
            assert_eq!(agent_status(&pool, twice).await?, "queued");
            let second = claim_next_supervisor_command(&pool)
                .await?
                .ok_or("no second command")?;
            run_supervisor_command(&pool, &registries, second).await;
            assert_eq!(agent_status(&pool, twice).await?, "idle");

            // A live run settles its agent's status itself when it ends.
            let busy = insert_test_agent(&pool, "busy").await?;
            sqlx::query("insert into agent_runs (agent_id, command, status) values ($1, 'codex', 'running')")
                .bind(busy)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            queue_test_start(&pool, busy, "cancelled").await?;
            run_pending_commands(&pool).await?;
            assert_eq!(agent_status(&pool, busy).await?, "queued");
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn schedule_queued_work_items_queues_only_one_start_for_idle_codex_agent() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let registries = WarmRegistries::default();
            let agent_id = insert_test_agent(&pool, "codex-backlog-once").await?;
            let channel_a = insert_test_channel(&pool, "codex-backlog-a").await?;
            let channel_b = insert_test_channel(&pool, "codex-backlog-b").await?;
            for (channel_id, title) in [(channel_a, "first"), (channel_b, "second")] {
                sqlx::query(
                    r#"
                    insert into agent_work_items (agent_id, channel_id, title, context, status)
                    values ($1, $2, $3, $3, 'queued')
                    "#,
                )
                .bind(agent_id)
                .bind(channel_id)
                .bind(title)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
            }

            super::schedule_queued_work_items_when(&pool, &registries, || async { false }).await?;

            let pending_starts: i64 = sqlx::query_scalar(
                r#"
                select count(*)
                from supervisor_commands
                where agent_id = $1
                  and command_type = 'start_agent'
                  and status in ('pending', 'running')
                "#,
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(pending_starts, 1);
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[tokio::test]
    async fn supervisor_is_not_idle_while_a_reminder_loop_check_is_running() {
        let Some((pool, database_path)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let registries = WarmRegistries::default();
            let semaphore = super::Semaphore::new(super::SUPERVISOR_COMMAND_CONCURRENCY);
            let guard = crate::domain::reminder_checks::RunningCheck::acquire(Uuid::new_v4())
                .ok_or("could not acquire test reminder check guard")?;
            assert!(
                !super::supervisor_is_idle(&pool, &registries, &semaphore).await?,
                "self-update handover must wait for in-flight loop checks"
            );
            drop(guard);
            assert!(super::supervisor_is_idle(&pool, &registries, &semaphore).await?);
            Ok(())
        }
        .await;
        drop_test_schema(pool, database_path).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    /// Queues a start for a work item with `work_status`, as an inbox wake does.
    async fn queue_test_start(
        pool: &SqlitePool,
        agent_id: Uuid,
        work_status: &str,
    ) -> Result<Uuid, String> {
        let work_item_id: Uuid = sqlx::query_scalar(
            "insert into agent_work_items (agent_id, title, status) values ($1, 'request', $2) returning id",
        )
        .bind(agent_id)
        .bind(work_status)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            "insert into supervisor_commands (command_type, agent_id, work_item_id) values ('start_agent', $1, $2)",
        )
        .bind(agent_id)
        .bind(work_item_id)
        .execute(pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query("update agents set status = 'queued' where id = $1")
            .bind(agent_id)
            .execute(pool)
            .await
            .map_err(|err| err.to_string())?;
        Ok(work_item_id)
    }

    async fn run_pending_commands(pool: &SqlitePool) -> Result<(), String> {
        let registries = WarmRegistries::default();
        while let Some(command) = claim_next_supervisor_command(pool).await? {
            run_supervisor_command(pool, &registries, command).await;
        }
        Ok(())
    }

    async fn agent_status(pool: &SqlitePool, agent_id: Uuid) -> Result<String, String> {
        sqlx::query_scalar("select status from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(|err| err.to_string())
    }

    async fn latest_ui_event(pool: &SqlitePool) -> Result<i64, String> {
        sqlx::query_scalar("select coalesce(max(id), 0) from ui_events")
            .fetch_one(pool)
            .await
            .map_err(|err| err.to_string())
    }

    async fn refresh_reasons_since(pool: &SqlitePool, cursor: i64) -> Result<Vec<String>, String> {
        sqlx::query_scalar(
            r#"
            select json_extract(event_json, '$.reason')
            from ui_events
            where id > $1 and json_extract(event_json, '$.type') = 'refresh'
            order by id
            "#,
        )
        .bind(cursor)
        .fetch_all(pool)
        .await
        .map_err(|err| err.to_string())
    }

    async fn test_pool() -> Option<(SqlitePool, String)> {
        test_pool_with_connections(1).await
    }

    async fn test_pool_with_connections(max_connections: u32) -> Option<(SqlitePool, String)> {
        let database_path =
            std::env::temp_dir().join(format!("lantor-test-{}.sqlite", Uuid::new_v4().simple()));
        let database_path = database_path.to_string_lossy().into_owned();
        let database_url = format!("sqlite://{database_path}");
        let pool = match db_connect_with_url(&database_url, max_connections).await {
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
