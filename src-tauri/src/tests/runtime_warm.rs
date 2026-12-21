use std::{
    process::Stdio,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use sqlx::SqlitePool;
use tokio::{
    process::{Child, Command},
    sync::{Mutex as AsyncMutex, Notify},
};
use uuid::Uuid;

use super::{
    reusable_runtime, settle_work_item_after_failed_start, WarmProvider, WarmRegistry, WarmRuntime,
    WarmState,
};
use crate::lifecycle_commands::start_agent_in_pool;
use crate::runtime::network_retry::StartAttempt;
use crate::test_support::{drop_test_schema, insert_test_agent, insert_test_channel, test_pool};

struct FakeState {
    alive: bool,
    busy: bool,
}

impl WarmState for FakeState {
    fn alive(&self) -> bool {
        self.alive
    }

    fn set_alive(&mut self, alive: bool) {
        self.alive = alive;
    }

    fn touch(&mut self) {}

    fn active_run_id(&self) -> Option<Uuid> {
        None
    }

    fn is_busy(&self) -> bool {
        self.busy
    }
}

struct FakeProvider;

impl WarmProvider for FakeProvider {
    type State = FakeState;
    const RUNTIME: &'static str = "fake";
    const PROCESS_TITLE: &'static str = "Fake warm process";
    const PROCESS_NAME: &'static str = "fake process";

    fn session_thread_id(&self) -> Option<&str> {
        None
    }

    async fn finish_turn_after_exit(
        _pool: &SqlitePool,
        _agent_id: Uuid,
        _runtime: &Arc<WarmRuntime<Self>>,
        _detail: String,
    ) {
    }
}

/// A live process in its own group, not yet registered.
async fn spawn_fake_process(busy: bool) -> Result<(Arc<WarmRuntime<FakeProvider>>, Child), String> {
    let mut child = Command::new("sleep")
        .arg("30")
        .process_group(0)
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| err.to_string())?;
    let stdin = child.stdin.take().ok_or("sleep stdin unavailable")?;
    let runtime = Arc::new(WarmRuntime {
        stdin: AsyncMutex::new(stdin),
        state: AsyncMutex::new(FakeState { alive: true, busy }),
        pid: child.id().map(|pid| pid as i32),
        environment_variables: String::new(),
        provider: FakeProvider,
    });
    Ok((runtime, child))
}

/// A live process in its own group, registered as the agent's warm runtime.
async fn register_process(
    registry: &WarmRegistry<FakeProvider>,
    agent_id: Uuid,
    busy: bool,
) -> Result<(Arc<WarmRuntime<FakeProvider>>, Child), String> {
    let (runtime, child) = spawn_fake_process(busy).await?;
    registry.insert(agent_id, runtime.clone()).await;
    Ok((runtime, child))
}

async fn exits_soon(child: &mut Child) -> bool {
    tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .is_ok()
}

async fn restart_requested(pool: &SqlitePool, agent_id: Uuid) -> Result<bool, String> {
    let requested_at: Option<String> =
        sqlx::query_scalar("select runtime_restart_requested_at from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(|err| err.to_string())?;
    Ok(requested_at.is_some())
}

async fn reuse(
    pool: &SqlitePool,
    registry: &WarmRegistry<FakeProvider>,
    agent_id: Uuid,
) -> Result<Option<Arc<WarmRuntime<FakeProvider>>>, String> {
    reusable_runtime(pool, registry, agent_id, "").await
}

#[cfg(unix)]
#[tokio::test]
async fn restart_replaces_an_idle_process_once() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "restart-idle").await?;
        let registry = WarmRegistry::<FakeProvider>::default();
        let (_old, mut old_child) = register_process(&registry, agent_id, false).await?;

        start_agent_in_pool(&pool, agent_id).await?;
        assert!(restart_requested(&pool, agent_id).await?);

        assert!(reuse(&pool, &registry, agent_id).await?.is_none());
        assert!(exits_soon(&mut old_child).await, "the old process stops");
        assert!(registry.get(agent_id).await.is_none());
        assert!(!restart_requested(&pool, agent_id).await?);

        // The new process serves the request; later starts reuse it.
        let (new, _new_child) = register_process(&registry, agent_id, false).await?;
        let reused = reuse(&pool, &registry, agent_id).await?;
        assert!(reused.is_some_and(|runtime| Arc::ptr_eq(&runtime, &new)));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn restart_waits_until_the_process_finishes_its_turn() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "restart-busy").await?;
        let registry = WarmRegistry::<FakeProvider>::default();
        let (busy, mut child) = register_process(&registry, agent_id, true).await?;

        start_agent_in_pool(&pool, agent_id).await?;

        let reused = reuse(&pool, &registry, agent_id).await?;
        assert!(reused.is_some_and(|runtime| Arc::ptr_eq(&runtime, &busy)));
        assert!(child.try_wait().map_err(|err| err.to_string())?.is_none());
        assert!(restart_requested(&pool, agent_id).await?);

        busy.state.lock().await.busy = false;
        assert!(reuse(&pool, &registry, agent_id).await?.is_none());
        assert!(
            exits_soon(&mut child).await,
            "the process stops after its turn"
        );
        assert!(!restart_requested(&pool, agent_id).await?);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn restart_without_a_process_is_served_by_the_next_spawn() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "restart-cold").await?;
        let registry = WarmRegistry::<FakeProvider>::default();

        start_agent_in_pool(&pool, agent_id).await?;
        assert!(restart_requested(&pool, agent_id).await?);

        assert!(reuse(&pool, &registry, agent_id).await?.is_none());
        assert!(!restart_requested(&pool, agent_id).await?);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn stopping_idle_processes_leaves_a_process_in_a_turn_running() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let registry = WarmRegistry::<FakeProvider>::default();
        assert!(!registry.any_busy().await);
        let idle_agent = insert_test_agent(&pool, "update-idle").await?;
        let busy_agent = insert_test_agent(&pool, "update-busy").await?;
        let (idle, mut idle_child) = register_process(&registry, idle_agent, false).await?;
        let (busy, mut busy_child) = register_process(&registry, busy_agent, true).await?;
        assert!(registry.any_busy().await);

        registry
            .stop_idle_processes(&pool, "stopped for a newer Lantor build")
            .await;
        assert!(exits_soon(&mut idle_child).await, "the idle process stops");
        assert!(!idle.state.lock().await.alive);
        assert!(busy.state.lock().await.alive);
        assert!(busy_child
            .try_wait()
            .map_err(|err| err.to_string())?
            .is_none());
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_get_or_spawn_spawns_once_per_agent_without_blocking_other_agents() {
    let Some((pool, schema)) = crate::test_support::test_pool_with_connections(4).await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_a = insert_test_agent(&pool, "spawn-race-a").await?;
        let agent_b = insert_test_agent(&pool, "spawn-race-b").await?;
        let registry = WarmRegistry::<FakeProvider>::default();
        let spawns_a = Arc::new(AtomicUsize::new(0));
        let children = Arc::new(AsyncMutex::new(Vec::<Child>::new()));
        let spawn_entered = Arc::new(Notify::new());
        let release_spawn = Arc::new(Notify::new());

        let first = {
            let pool = pool.clone();
            let registry = registry.clone();
            let spawns_a = spawns_a.clone();
            let children = children.clone();
            let spawn_entered = spawn_entered.clone();
            let release_spawn = release_spawn.clone();
            tokio::spawn(async move {
                registry
                    .get_or_spawn(&pool, agent_a, "", || async move {
                        spawns_a.fetch_add(1, Ordering::SeqCst);
                        spawn_entered.notify_one();
                        release_spawn.notified().await;
                        let (runtime, child) = spawn_fake_process(false).await?;
                        children.lock().await.push(child);
                        Ok(runtime)
                    })
                    .await
            })
        };

        spawn_entered.notified().await;

        let second = {
            let pool = pool.clone();
            let registry = registry.clone();
            let spawns_a = spawns_a.clone();
            let children = children.clone();
            tokio::spawn(async move {
                registry
                    .get_or_spawn(&pool, agent_a, "", || async move {
                        spawns_a.fetch_add(1, Ordering::SeqCst);
                        let (runtime, child) = spawn_fake_process(false).await?;
                        children.lock().await.push(child);
                        Ok(runtime)
                    })
                    .await
            })
        };

        // Another agent spawns immediately while agent_a's spawn is paused.
        let runtime_b = tokio::time::timeout(
            Duration::from_secs(5),
            registry.get_or_spawn(&pool, agent_b, "", || {
                let children = children.clone();
                async move {
                    let (runtime, child) = spawn_fake_process(false).await?;
                    children.lock().await.push(child);
                    Ok(runtime)
                }
            }),
        )
        .await
        .map_err(|_| "other agent spawn was blocked".to_owned())??;
        assert!(runtime_b.state.lock().await.alive);

        release_spawn.notify_one();
        let runtime_a1 = first.await.map_err(|err| err.to_string())??;
        let runtime_a2 = second.await.map_err(|err| err.to_string())??;

        assert_eq!(spawns_a.load(Ordering::SeqCst), 1);
        assert!(Arc::ptr_eq(&runtime_a1, &runtime_a2));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn insert_terminates_displaced_live_runtime() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "displaced-warm").await?;
        let registry = WarmRegistry::<FakeProvider>::default();
        let (old, mut old_child) = register_process(&registry, agent_id, false).await?;
        let (new, mut new_child) = register_process(&registry, agent_id, false).await?;

        assert!(exits_soon(&mut old_child).await, "displaced process exits");
        assert!(!old.state.lock().await.alive);
        assert!(new.state.lock().await.alive);
        assert!(new_child
            .try_wait()
            .map_err(|err| err.to_string())?
            .is_none());
        let current = registry.get(agent_id).await;
        assert!(current.is_some_and(|runtime| Arc::ptr_eq(&runtime, &new)));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    result.unwrap();
}

#[tokio::test]
async fn a_start_that_sleep_cut_off_waits_for_a_full_wake_instead_of_failing() {
    let Some((pool, database_path)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "slept").await?;
        let channel_id = insert_test_channel(&pool, "slept-start").await?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, status)
            values ($1, $2, 'daily report', 'queued')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        // The handshake timed out in a dark wake an hour after it began.
        let attempt = StartAttempt::slept_through(chrono::Duration::hours(1));
        settle_work_item_after_failed_start(&pool, Some(work_item_id), attempt).await?;

        let (status, waits, network_retry, failures): (String, bool, bool, i64) = sqlx::query_as(
            r#"
            select
                status,
                retry_not_before > strftime('%Y-%m-%dT%H:%M:%f+00:00','now'),
                network_requeued_at is not null,
                network_failures
            from agent_work_items
            where id = $1
            "#,
        )
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(status, "queued");
        assert!(waits, "the request must wait before it starts again");
        assert!(!network_retry, "the next start is no network retry");
        assert_eq!(failures, 0, "a start that sleep cut off costs nothing");
        Ok(())
    }
    .await;
    drop_test_schema(pool, database_path).await;
    assert!(result.is_ok(), "{:?}", result.err());
}
