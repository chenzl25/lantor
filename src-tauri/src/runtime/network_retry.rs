//! Retrying a turn that ended because the connection to the provider failed.
//!
//! The request goes back to the queue with a delay and the next turn continues
//! it in the same session. Only failures on a Mac that is really awake count
//! toward the limit. With the lid closed it only has dark wakes, a few seconds
//! about every 17 minutes, and a request that runs in one is cut off by the
//! next sleep. So a retry waits for a real wake, and a failure caused by sleep
//! costs nothing. When the limit is reached the request fails and the owner
//! gets a card, one per agent at a time. A request that only reminders or loop
//! checks woke fails at its first counted failure, quietly: the schedule asks
//! again, and an outage must not leave the owner a card per tick. A runtime
//! that sleep kept from starting is handled the same way ([`StartAttempt`]).
//! See docs/agent-runtime.md#run-lifecycle.

use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use sqlx::{Row, SqlitePool};
use tokio::process::Command;
use uuid::Uuid;

use crate::agent_work_dispatch::retry_agent_work_in_pool;
use crate::app::{to_string, CommandResult};
use crate::decision_store::{
    create_system_decision_in_tx, notify_decision_changed, update_system_decision_in_tx,
};
use crate::models::DecisionOption;
use crate::provider_auth::card_channel_in_tx;

/// Delay after each counted failure. The request is retried once per entry;
/// the failure after the last one reaches the owner.
const BACKOFF_SECS: [i64; 5] = [60, 180, 300, 600, 900];

/// A failure that sleep caused says nothing about the network, so it costs
/// nothing and waits the shortest delay.
pub(crate) const UNCOUNTED_DELAY_SECS: i64 = BACKOFF_SECS[0];

/// A turn's monotonic clock stops while the Mac sleeps and its wall clock does
/// not. On recorded runs that did not sleep the two differ by well under a
/// second, so this is far above noise.
const SLEEP_GAP: Duration = Duration::from_secs(30);

const PMSET_TIMEOUT: Duration = Duration::from_secs(2);

/// Inbox kinds a schedule raises. A request that only these woke has no one
/// waiting for its answer.
const SCHEDULED_INBOX_KINDS: &str = "'reminder_due', 'loop_check'";

const NETWORK_RETRY_NOTE: &str = "Lantor note: the connection to the model dropped during your previous attempt at this request, and this turn continues it. Carry on from where this conversation stopped. Commands you ran, files you changed and LANTOR_EVENT lines you wrote in that attempt already took effect, so do not repeat them. Its visible text was discarded, so write your whole reply again.";

pub(crate) fn with_network_retry_note(prompt: String) -> String {
    format!("{NETWORK_RETRY_NOTE}\n\n{prompt}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NetworkRetry {
    /// Counted failures of the request so far, this one included if it counts.
    pub(crate) failures: i64,
    pub(crate) delay_secs: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NetworkRetryPlan {
    Retry(NetworkRetry),
    /// Only reminders or loop checks woke the request: it fails at once, with
    /// no reply and no card. The next tick or reminder asks again.
    DropScheduled,
    GiveUp {
        failures: i64,
    },
}

impl NetworkRetryPlan {
    pub(crate) fn retry(&self) -> Option<&NetworkRetry> {
        match self {
            Self::Retry(retry) => Some(retry),
            Self::DropScheduled | Self::GiveUp { .. } => None,
        }
    }

    pub(crate) fn drops_scheduled_request(&self) -> bool {
        matches!(self, Self::DropScheduled)
    }

    /// The failed attempt's partial reply answers nobody: the request either
    /// runs again or was scheduled.
    pub(crate) fn discards_reply(&self) -> bool {
        matches!(self, Self::Retry(_) | Self::DropScheduled)
    }
}

fn next_network_retry(failures_so_far: i64, counted: bool, scheduled: bool) -> NetworkRetryPlan {
    if !counted {
        return NetworkRetryPlan::Retry(NetworkRetry {
            failures: failures_so_far,
            delay_secs: UNCOUNTED_DELAY_SECS,
        });
    }
    if scheduled {
        return NetworkRetryPlan::DropScheduled;
    }
    match usize::try_from(failures_so_far)
        .ok()
        .and_then(|index| BACKOFF_SECS.get(index))
    {
        Some(delay_secs) => NetworkRetryPlan::Retry(NetworkRetry {
            failures: failures_so_far + 1,
            delay_secs: *delay_secs,
        }),
        None => NetworkRetryPlan::GiveUp {
            failures: failures_so_far + 1,
        },
    }
}

fn overlapped_sleep(wall_elapsed: Duration, awake_elapsed: Duration) -> bool {
    wall_elapsed.saturating_sub(awake_elapsed) > SLEEP_GAP
}

/// Both clocks when a warm runtime starts to spawn. A spawn or handshake that
/// fails in a dark wake, or after the Mac slept through it, says nothing about
/// the runtime: with the lid closed there is no time to finish the handshake
/// or load the provider's configuration.
#[derive(Clone, Copy, Debug)]
pub(crate) struct StartAttempt {
    wall: DateTime<Utc>,
    awake: Instant,
}

impl StartAttempt {
    pub(crate) fn begin() -> Self {
        Self {
            wall: Utc::now(),
            awake: Instant::now(),
        }
    }

    /// An attempt that began `ago` on the wall clock and just now on the
    /// monotonic clock, as after the Mac slept through it.
    #[cfg(test)]
    pub(crate) fn slept_through(ago: chrono::Duration) -> Self {
        Self {
            wall: Utc::now() - ago,
            awake: Instant::now(),
        }
    }

    fn slept(&self) -> bool {
        let wall_elapsed = (Utc::now() - self.wall).to_std().unwrap_or_default();
        overlapped_sleep(wall_elapsed, self.awake.elapsed())
    }

    /// Whether the failed start should wait for a full wake instead of failing
    /// its request.
    pub(crate) async fn cut_off_by_sleep(&self) -> bool {
        self.slept() || system_in_dark_wake().await
    }
}

/// `pmset -g systemstate` lists the current capabilities; a dark wake has no
/// graphics (`pmset -g log` shows `[CDNP]` there and `[CDNVA]` on a full wake).
fn pmset_reports_dark_wake(output: &str) -> bool {
    output
        .lines()
        .find(|line| line.starts_with("Current System Capabilities"))
        .is_some_and(|line| !line.contains("Graphics"))
}

/// False whenever the state cannot be read, as on other platforms: a retry
/// must not wait for a wake nobody can see.
pub(crate) async fn system_in_dark_wake() -> bool {
    let mut command = Command::new("pmset");
    command.args(["-g", "systemstate"]).kill_on_drop(true);
    match tokio::time::timeout(PMSET_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            pmset_reports_dark_wake(&String::from_utf8_lossy(&output.stdout))
        }
        _ => false,
    }
}

/// What to do with a turn that lost its connection. `None` when the request
/// cannot be retried: it has no work item, or it is no longer simply running.
pub(crate) async fn plan_network_retry(
    pool: &SqlitePool,
    work_item_id: Option<Uuid>,
    current_status: Option<&str>,
    run_id: Uuid,
    awake_elapsed: Duration,
) -> CommandResult<Option<NetworkRetryPlan>> {
    let Some(work_item_id) = work_item_id else {
        return Ok(None);
    };
    if current_status != Some("running") {
        return Ok(None);
    }
    let row = sqlx::query(&format!(
        r#"
        select w.network_failures, r.started_at,
            exists (select 1 from agent_inbox_items i where i.work_item_id = w.id)
            and not exists (
                select 1 from agent_inbox_items i
                where i.work_item_id = w.id and i.kind not in ({SCHEDULED_INBOX_KINDS})
            ) as scheduled
        from agent_work_items w
        join agent_runs r on r.id = $2
        where w.id = $1
        "#
    ))
    .bind(work_item_id)
    .bind(run_id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;
    let wall_elapsed = DateTime::parse_from_rfc3339(&row.get::<String, _>("started_at"))
        .ok()
        .and_then(|started_at| (Utc::now() - started_at.to_utc()).to_std().ok())
        .unwrap_or_default();
    let counted = !overlapped_sleep(wall_elapsed, awake_elapsed) && !system_in_dark_wake().await;
    Ok(Some(next_network_retry(
        row.get("network_failures"),
        counted,
        row.get("scheduled"),
    )))
}

/// The retries ran out: tell the owner, who can run the request again. An
/// agent has at most one such card open; a later request joins it, so an
/// outage leaves one card per agent, not one per request.
pub(crate) async fn raise_network_failure_card(
    pool: &SqlitePool,
    work_item_id: Uuid,
    failures: i64,
    detail: &str,
) -> CommandResult<()> {
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let row = sqlx::query(
        r#"
        select w.agent_id, w.channel_id, a.handle
        from agent_work_items w
        join agents a on a.id = w.agent_id
        where w.id = $1
        "#,
    )
    .bind(work_item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(to_string)?;
    let agent_id: Uuid = row.get("agent_id");
    let handle: String = row.get("handle");
    let open_card: Option<Uuid> = sqlx::query_scalar(
        r#"
        select d.id
        from decisions d
        join agent_work_items w on w.network_card_id = d.id or w.id = d.retry_work_item_id
        where d.status = 'open'
          and d.requester_agent_id is null
          and d.retry_work_item_id is not null
          and w.agent_id = $1
        order by d.created_at desc
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(to_string)?;
    let card_id = match open_card {
        Some(card_id) => card_id,
        None => {
            let Some(channel_id) = card_channel_in_tx(&mut tx, row.get("channel_id")).await? else {
                return Ok(());
            };
            let (card_id, _) = create_system_decision_in_tx(
                &mut tx,
                channel_id,
                &network_failure_card_title(&handle, 1),
                "",
                network_failure_card_options(1),
            )
            .await?;
            sqlx::query("update decisions set retry_work_item_id = $2 where id = $1")
                .bind(card_id)
                .bind(work_item_id)
                .execute(&mut *tx)
                .await
                .map_err(to_string)?;
            card_id
        }
    };
    sqlx::query("update agent_work_items set network_card_id = $2 where id = $1")
        .bind(work_item_id)
        .bind(card_id)
        .execute(&mut *tx)
        .await
        .map_err(to_string)?;
    let requests: Vec<String> = sqlx::query_scalar(
        r#"
        select title
        from agent_work_items
        where network_card_id = $1
           or id = (select retry_work_item_id from decisions where id = $1)
        order by created_at
        "#,
    )
    .bind(card_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(to_string)?;
    update_system_decision_in_tx(
        &mut tx,
        card_id,
        &network_failure_card_title(&handle, requests.len()),
        &network_failure_card_context(failures, &requests, detail),
        network_failure_card_options(requests.len()),
    )
    .await?;
    tx.commit().await.map_err(to_string)?;
    notify_decision_changed(pool).await
}

fn network_failure_card_title(handle: &str, requests: usize) -> String {
    // No `@`: the owner's answer repeats the title, and a mention would wake the agent.
    if requests > 1 {
        format!("{handle} could not finish {requests} requests: the connection kept failing")
    } else {
        format!("{handle} could not finish a request: the connection kept failing")
    }
}

fn network_failure_card_context(failures: i64, requests: &[String], detail: &str) -> String {
    let requests = match requests {
        [request] => format!("Request: {request}"),
        _ => format!(
            "Requests:\n{}",
            requests
                .iter()
                .map(|request| format!("- {request}"))
                .collect::<Vec<_>>()
                .join("\n")
        ),
    };
    format!(
        "Lantor stopped retrying after {failures} failed attempts on an awake Mac.\n\n{requests}\n\nLast error: {}",
        detail.trim()
    )
}

fn network_failure_card_options(requests: usize) -> Vec<DecisionOption> {
    let (label, detail) = if requests > 1 {
        (
            "Run the requests again",
            "Each continues in the same session, so work already done is not repeated. Dismiss this card to drop them.",
        )
    } else {
        (
            "Run the request again",
            "It continues in the same session, so work already done is not repeated. Dismiss this card to drop the request.",
        )
    };
    vec![DecisionOption {
        id: "a".to_owned(),
        label: label.to_owned(),
        detail: detail.to_owned(),
        recommended: true,
    }]
}

/// The owner answered a card from [`raise_network_failure_card`]: every
/// request on it runs again.
pub(crate) async fn retry_after_owner_answer(
    pool: &SqlitePool,
    decision_id: Uuid,
) -> CommandResult<()> {
    let work_item_ids: Vec<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from agent_work_items
        where network_card_id = $1
           or id = (select retry_work_item_id from decisions where id = $1)
        order by created_at
        "#,
    )
    .bind(decision_id)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    // One request that cannot run again must not keep the others from it.
    let mut first_error = None;
    for work_item_id in work_item_ids {
        if let Err(error) = retry_agent_work_in_pool(pool, work_item_id).await {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counted_failures_back_off_and_then_give_up() {
        let mut failures = 0;
        for expected_delay in BACKOFF_SECS {
            let NetworkRetryPlan::Retry(retry) = next_network_retry(failures, true, false) else {
                panic!("retries end early, at {failures} failures");
            };
            assert_eq!(retry.delay_secs, expected_delay);
            assert_eq!(retry.failures, failures + 1);
            failures = retry.failures;
        }
        assert_eq!(failures, 5);
        assert_eq!(
            next_network_retry(failures, true, false),
            NetworkRetryPlan::GiveUp { failures: 6 }
        );
    }

    #[test]
    fn failures_from_sleep_cost_nothing_even_after_the_limit() {
        for failures in [0, 3, 5] {
            assert_eq!(
                next_network_retry(failures, false, false),
                NetworkRetryPlan::Retry(NetworkRetry {
                    failures,
                    delay_secs: UNCOUNTED_DELAY_SECS,
                })
            );
        }
    }

    #[test]
    fn a_scheduled_request_fails_at_its_first_counted_failure() {
        assert_eq!(
            next_network_retry(0, true, true),
            NetworkRetryPlan::DropScheduled
        );
        assert_eq!(
            next_network_retry(0, false, true),
            NetworkRetryPlan::Retry(NetworkRetry {
                failures: 0,
                delay_secs: UNCOUNTED_DELAY_SECS,
            }),
            "sleep still costs a scheduled request nothing"
        );
    }

    #[test]
    fn the_card_lists_every_request_it_runs_again() {
        let one = network_failure_card_context(6, &["a".to_owned()], " boom ");
        assert!(one.contains("Request: a\n\nLast error: boom"), "{one}");
        let two = network_failure_card_context(6, &["a".to_owned(), "b".to_owned()], "boom");
        assert!(two.contains("Requests:\n- a\n- b\n"), "{two}");
    }

    #[test]
    fn a_turn_slept_when_its_wall_clock_outran_its_monotonic_clock() {
        let hour = Duration::from_secs(3600);
        assert!(!overlapped_sleep(hour, hour));
        assert!(!overlapped_sleep(hour + Duration::from_millis(40), hour));
        assert!(!overlapped_sleep(Duration::from_secs(1), hour));
        assert!(overlapped_sleep(hour * 4, Duration::from_secs(60)));
    }

    #[test]
    fn a_start_attempt_slept_when_its_wall_clock_outran_its_monotonic_clock() {
        assert!(!StartAttempt::begin().slept());
        assert!(StartAttempt::slept_through(chrono::Duration::hours(1)).slept());
    }

    #[test]
    fn pmset_output_tells_a_dark_wake_from_a_full_wake() {
        assert!(!pmset_reports_dark_wake(
            "Current System Capabilities are: CPU Graphics Audio Network \nCurrent Power State: 4\n"
        ));
        assert!(pmset_reports_dark_wake(
            "Current System Capabilities are: CPU Network Disk \nCurrent Power State: 4\n"
        ));
        assert!(!pmset_reports_dark_wake(""));
    }

    #[test]
    fn the_retry_note_comes_before_the_request() {
        let prompt = with_network_retry_note("the request".to_owned());
        assert!(prompt.starts_with("Lantor note: the connection"));
        assert!(prompt.ends_with("\n\nthe request"));
    }
}
