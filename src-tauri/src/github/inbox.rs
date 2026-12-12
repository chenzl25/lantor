//! The owner's GitHub inbox: their participating notifications across every
//! repository, read from the GitHub notifications API through `gh`.
//!
//! A sync reads every participating thread GitHub lists, read or not, so a
//! thread stays listed until it is done, as on GitHub. Marking a thread
//! read or done in Lantor writes it back to GitHub first, then locally; the
//! GitHub `updated_at` at that moment is kept, so a sync that started earlier
//! cannot undo it, while new activity on the thread brings it back.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{LazyLock, Mutex as StdMutex},
    time::Duration,
};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use tokio::{sync::Mutex, time::sleep};
use uuid::Uuid;

use super::{
    inbox_details::{
        load_cached_github_inbox_details, spawn_github_inbox_detail_prewarm, GithubInboxDetail,
        GithubInboxDetailKey,
    },
    parse_json, refresh_github_channel_overview, refresh_github_issue_overview, run_github_cli,
};
use crate::{
    app::{to_string, CommandResult},
    ui_notifications::{enqueue_ui_event, enqueue_ui_event_in_tx, UiEvent},
};

/// GitHub asks clients to poll notifications at most once a minute.
const POLL_INTERVAL: Duration = Duration::from_secs(60);
const ERROR_RETRY_INTERVAL: Duration = Duration::from_secs(5 * 60);
const POLL_TICK: Duration = Duration::from_secs(15);
const ACCOUNT_RECHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// GitHub returns at most 50 notifications a page, whatever `per_page` asks.
const PAGE_SIZE: usize = 50;
/// Pages read per sync: the newest 1,000 threads.
const PAGE_LIMIT: usize = 20;
const UPDATED_REASON: &str = "github_inbox_updated";
const CHANNEL_QUEUE_REFRESHED_REASON: &str = "github_channel_queue_refreshed";
/// Least time between two background refreshes of one channel queue. A full
/// pull request refresh of a busy repository costs about a hundred GraphQL
/// points, so a refresh per minute could use up the account's hourly budget.
const CHANNEL_QUEUE_REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// One sync at a time, so the poller and a manual refresh do not both call GitHub.
static SYNC_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
/// Channel queues being refreshed in the background.
static REFRESHING_QUEUES: LazyLock<StdMutex<HashSet<(Uuid, ChannelQueue)>>> =
    LazyLock::new(StdMutex::default);

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct GithubInboxItem {
    pub(crate) thread_id: String,
    pub(crate) repository: String,
    /// GitHub's subject type: `PullRequest`, `Issue`, `Release`, `Discussion`, ...
    pub(crate) subject_type: String,
    pub(crate) title: String,
    pub(crate) number: Option<i64>,
    /// Web page of the subject, at its latest comment when GitHub names one.
    pub(crate) url: String,
    /// Why the owner gets it: `review_requested`, `mention`, `author`, ...
    pub(crate) reason: String,
    pub(crate) unread: bool,
    pub(crate) updated_at: String,
    /// The Lantor thread of a review or issue task for this PR or issue.
    pub(crate) thread_root_id: Option<Uuid>,
    /// The channel bound to the repository, preferring one that reviews as the
    /// inbox's account.
    pub(crate) channel_id: Option<Uuid>,
    /// Channel owning the linked pull request review task (when eligible for re-review).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) review_channel_id: Option<Uuid>,
    /// Last reviewed PR head commit SHA when the linked review task has a live assignee.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) review_anchor_sha: Option<String>,
    /// Linked Lantor task number for this PR or issue, when a task exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) linked_task_number: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) linked_task_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) linked_assignee_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum GithubInboxRepositoryFilterMode {
    #[default]
    All,
    Watched,
}

impl GithubInboxRepositoryFilterMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Watched => "watched",
        }
    }

    fn from_db(value: &str) -> Self {
        match value.trim() {
            "watched" => Self::Watched,
            _ => Self::All,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct GithubInbox {
    /// Off until the owner first opens the inbox; only then does Lantor poll GitHub.
    pub(crate) enabled: bool,
    pub(crate) account_login: String,
    pub(crate) synced_at: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) items: Vec<GithubInboxItem>,
    /// Cached rich details already in local SQLite for visible inbox items.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) details: Vec<GithubInboxDetail>,
    /// Whether the inbox shows all repositories except `hidden_repositories`
    /// (`all`), or only `watched_repositories` (`watched`).
    pub(crate) repository_filter_mode: GithubInboxRepositoryFilterMode,
    /// Repositories muted while `repository_filter_mode` is `all`.
    #[serde(default)]
    pub(crate) hidden_repositories: Vec<String>,
    /// Repositories shown while `repository_filter_mode` is `watched`.
    #[serde(default)]
    pub(crate) watched_repositories: Vec<String>,
    /// Distinct repositories currently bound to channels, for one-click scoping.
    #[serde(default)]
    pub(crate) bound_repositories: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct NotificationCli {
    id: String,
    unread: bool,
    reason: String,
    updated_at: String,
    subject: SubjectCli,
    repository: RepositoryCli,
}

#[derive(Debug, Deserialize)]
struct SubjectCli {
    title: String,
    url: Option<String>,
    latest_comment_url: Option<String>,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Debug, Deserialize)]
struct RepositoryCli {
    full_name: String,
    html_url: String,
}

#[derive(Debug, Clone, PartialEq)]
struct InboxThread {
    thread_id: String,
    repository: String,
    subject_type: String,
    title: String,
    number: Option<i64>,
    url: String,
    reason: String,
    unread: bool,
    updated_at: String,
}

#[derive(Debug, Deserialize)]
struct AccountCli {
    login: String,
}

impl From<NotificationCli> for InboxThread {
    fn from(notification: NotificationCli) -> Self {
        let (url, number) = subject_page(&notification);
        Self {
            thread_id: notification.id,
            repository: notification.repository.full_name,
            subject_type: notification.subject.kind,
            title: notification.subject.title,
            number,
            url,
            reason: notification.reason,
            unread: notification.unread,
            updated_at: notification.updated_at,
        }
    }
}

/// The web page of a notification's subject, and its PR, issue or discussion
/// number. The API gives `api.github.com` URLs, and none for some subjects.
fn subject_page(notification: &NotificationCli) -> (String, Option<i64>) {
    let repository_url = notification.repository.html_url.trim_end_matches('/');
    let api_prefix = format!(
        "https://api.github.com/repos/{}/",
        notification.repository.full_name
    );
    let path = notification
        .subject
        .url
        .as_deref()
        .and_then(|url| url.strip_prefix(&api_prefix));
    let mut segments = path.map(|path| path.split('/')).into_iter().flatten();
    let (kind, id) = (segments.next(), segments.next());
    let number = id.and_then(|id| id.parse::<i64>().ok());
    let page = match (kind, id, number) {
        (Some("pulls"), _, Some(number)) => format!("{repository_url}/pull/{number}"),
        (Some("issues"), _, Some(number)) => format!("{repository_url}/issues/{number}"),
        (Some("discussions"), _, Some(number)) => {
            format!("{repository_url}/discussions/{number}")
        }
        (Some("commits"), Some(sha), _) => format!("{repository_url}/commit/{sha}"),
        (Some("releases"), ..) => format!("{repository_url}/releases"),
        _ => match notification.subject.kind.as_str() {
            "RepositoryAdvisory" | "RepositoryVulnerabilityAlert" => {
                format!("{repository_url}/security")
            }
            "CheckSuite" | "WorkflowRun" => format!("{repository_url}/actions"),
            "Discussion" => format!("{repository_url}/discussions"),
            _ => repository_url.to_owned(),
        },
    };
    let number = match kind {
        Some("pulls" | "issues" | "discussions") => number,
        _ => None,
    };
    let anchor = notification
        .subject
        .latest_comment_url
        .as_deref()
        .and_then(|url| url.strip_prefix(&api_prefix))
        .and_then(|path| {
            let (kind, id) = path.rsplit_once('/')?;
            id.parse::<u64>().ok()?;
            match kind {
                "issues/comments" => Some(format!("#issuecomment-{id}")),
                "pulls/comments" => Some(format!("#discussion_r{id}")),
                _ => None,
            }
        });
    match (anchor, number) {
        (Some(anchor), Some(_)) => (format!("{page}{anchor}"), number),
        _ => (page, number),
    }
}

fn parse_notifications(bytes: &[u8]) -> CommandResult<Vec<InboxThread>> {
    let notifications: Vec<NotificationCli> = parse_json(bytes, "GitHub notifications")?;
    Ok(notifications.into_iter().map(InboxThread::from).collect())
}

fn is_thread_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 32 && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn duration_since(now: DateTime<Utc>, value: Option<&str>) -> Option<Duration> {
    let then = DateTime::parse_from_rfc3339(value?)
        .ok()?
        .with_timezone(&Utc);
    (now - then).to_std().ok().or(Some(Duration::ZERO))
}

struct InboxState {
    enabled: bool,
    account_login: String,
    account_checked_at: Option<String>,
    synced_at: Option<String>,
    attempted_at: Option<String>,
    error: Option<String>,
    repository_filter_mode: GithubInboxRepositoryFilterMode,
    hidden_repositories: Vec<String>,
    watched_repositories: Vec<String>,
}

fn parse_repository_list_json(raw: &str) -> Vec<String> {
    let parsed: Vec<String> = serde_json::from_str(raw).unwrap_or_default();
    normalize_repository_list(&parsed).unwrap_or_default()
}

fn is_valid_repo_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn normalize_repository_list(entries: &[String]) -> CommandResult<Vec<String>> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for raw in entries {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split('/');
        let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
            return Err(format!(
                "Invalid repository \"{trimmed}\": expected owner/repo."
            ));
        };
        if !is_valid_repo_segment(owner) || !is_valid_repo_segment(name) {
            return Err(format!(
                "Invalid repository \"{trimmed}\": expected owner/repo."
            ));
        }
        let key = trimmed.to_ascii_lowercase();
        if seen.insert(key) {
            normalized.push(trimmed.to_owned());
        }
    }
    normalized.sort_by(|left, right| {
        left.to_ascii_lowercase()
            .cmp(&right.to_ascii_lowercase())
            .then_with(|| left.cmp(right))
    });
    Ok(normalized)
}

fn is_repository_visible(
    repository: &str,
    mode: GithubInboxRepositoryFilterMode,
    hidden_keys: &HashSet<String>,
    watched_keys: &HashSet<String>,
) -> bool {
    let key = repository.to_ascii_lowercase();
    match mode {
        GithubInboxRepositoryFilterMode::All => !hidden_keys.contains(&key),
        GithubInboxRepositoryFilterMode::Watched => watched_keys.contains(&key),
    }
}

async fn load_state(pool: &SqlitePool) -> CommandResult<InboxState> {
    let row = sqlx::query(
        r#"
        select enabled, account_login, account_checked_at, synced_at, attempted_at, error,
               repository_filter_mode, hidden_repositories_json, watched_repositories_json
        from github_inbox_state
        where id = 1
        "#,
    )
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    Ok(match row {
        Some(row) => {
            let mode_raw: String = row.get("repository_filter_mode");
            let hidden_raw: String = row.get("hidden_repositories_json");
            let watched_raw: String = row.get("watched_repositories_json");
            InboxState {
                enabled: row.get("enabled"),
                account_login: row.get("account_login"),
                account_checked_at: row.get("account_checked_at"),
                synced_at: row.get("synced_at"),
                attempted_at: row.get("attempted_at"),
                error: row.get("error"),
                repository_filter_mode: GithubInboxRepositoryFilterMode::from_db(&mode_raw),
                hidden_repositories: parse_repository_list_json(&hidden_raw),
                watched_repositories: parse_repository_list_json(&watched_raw),
            }
        }
        None => InboxState {
            enabled: false,
            account_login: String::new(),
            account_checked_at: None,
            synced_at: None,
            attempted_at: None,
            error: None,
            repository_filter_mode: GithubInboxRepositoryFilterMode::All,
            hidden_repositories: Vec::new(),
            watched_repositories: Vec::new(),
        },
    })
}

async fn load_bound_repositories(pool: &SqlitePool) -> CommandResult<Vec<String>> {
    let rows: Vec<String> = sqlx::query_scalar(
        r#"
        select distinct name_with_owner
        from channel_github_repositories
        where trim(name_with_owner) != ''
        order by lower(name_with_owner), name_with_owner
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    Ok(normalize_repository_list(&rows).unwrap_or(rows))
}

const VISIBLE_THREADS: &str = r#"
    with visible as (
        select n.thread_id, n.repository, n.subject_type, n.title, n.number, n.url, n.reason,
            n.unread, n.github_updated_at,
            (
                select t.id
                from github_resource_threads t
                join channel_github_repositories b
                    on b.channel_id = t.channel_id and b.repository_id = t.repository_id
                where lower(b.name_with_owner) = lower(n.repository)
                    and t.resource_number = n.number
                    and t.resource_kind = case n.subject_type
                        when 'PullRequest' then 'pull_request'
                        when 'Issue' then 'issue'
                    end
                order by t.updated_at desc
                limit 1
            ) as linked_resource_id,
            (
                select b.channel_id
                from channel_github_repositories b
                where lower(b.name_with_owner) = lower(n.repository)
                order by lower(b.review_login) = lower(coalesce(
                        (select s.account_login from github_inbox_state s where s.id = 1),
                        ''
                    )) desc,
                    b.created_at, b.channel_id
                limit 1
            ) as channel_id
        from github_inbox_threads n
        where n.done_updated_at is null or n.github_updated_at > n.done_updated_at
    )
    select
        v.thread_id, v.repository, v.subject_type, v.title, v.number, v.url, v.reason,
        v.unread, v.github_updated_at,
        t.thread_root_id as thread_root_id,
        v.channel_id as channel_id,
        case when v.subject_type = 'PullRequest'
            and t.head_sha is not null
            and t.head_sha != ''
            and ag.id is not null
            then t.channel_id
            else null
        end as review_channel_id,
        case when v.subject_type = 'PullRequest'
            and t.head_sha is not null
            and t.head_sha != ''
            and ag.id is not null
            then t.head_sha
            else null
        end as review_anchor_sha,
        tk.number as linked_task_number,
        tk.status as linked_task_status,
        ag.display_name as linked_assignee_name
    from visible v
    left join github_resource_threads t on t.id = v.linked_resource_id
    left join tasks tk on tk.id = t.task_id
    left join agents ag on ag.id = tk.assignee_agent_id
    order by v.github_updated_at desc, v.thread_id desc
"#;

async fn load_items<'e, E>(executor: E) -> CommandResult<Vec<GithubInboxItem>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let rows = sqlx::query(VISIBLE_THREADS)
        .fetch_all(executor)
        .await
        .map_err(to_string)?;
    Ok(rows
        .into_iter()
        .map(|row| GithubInboxItem {
            thread_id: row.get("thread_id"),
            repository: row.get("repository"),
            subject_type: row.get("subject_type"),
            title: row.get("title"),
            number: row.get("number"),
            url: row.get("url"),
            reason: row.get("reason"),
            unread: row.get("unread"),
            updated_at: row.get("github_updated_at"),
            thread_root_id: row.get("thread_root_id"),
            channel_id: row.get("channel_id"),
            review_channel_id: row.get("review_channel_id"),
            review_anchor_sha: row.get("review_anchor_sha"),
            linked_task_number: row.get("linked_task_number"),
            linked_task_status: row.get("linked_task_status"),
            linked_assignee_name: row.get("linked_assignee_name"),
        })
        .collect())
}

fn detail_keys_for_inbox_items(
    items: &[GithubInboxItem],
    mode: GithubInboxRepositoryFilterMode,
    hidden_repositories: &[String],
    watched_repositories: &[String],
) -> Vec<GithubInboxDetailKey> {
    let hidden_keys: HashSet<String> = hidden_repositories
        .iter()
        .map(|repo| repo.to_ascii_lowercase())
        .collect();
    let watched_keys: HashSet<String> = watched_repositories
        .iter()
        .map(|repo| repo.to_ascii_lowercase())
        .collect();
    let to_key = |item: &GithubInboxItem| {
        if !matches!(item.subject_type.as_str(), "PullRequest" | "Issue") {
            return None;
        }
        let number = item.number?;
        Some(GithubInboxDetailKey {
            name_with_owner: item.repository.clone(),
            number,
            updated_at: (!item.updated_at.is_empty()).then(|| item.updated_at.clone()),
        })
    };
    let visible = |item: &&GithubInboxItem| {
        is_repository_visible(&item.repository, mode, &hidden_keys, &watched_keys)
    };
    items
        .iter()
        .filter(|item| visible(item) && item.unread)
        .filter_map(to_key)
        .chain(
            items
                .iter()
                .filter(|item| visible(item) && !item.unread)
                .filter_map(to_key),
        )
        .chain(
            items
                .iter()
                .filter(|item| !visible(item) && item.unread)
                .filter_map(to_key),
        )
        .chain(
            items
                .iter()
                .filter(|item| !visible(item) && !item.unread)
                .filter_map(to_key),
        )
        .collect()
}

pub(crate) async fn load_github_inbox(pool: &SqlitePool) -> CommandResult<GithubInbox> {
    let state = load_state(pool).await?;
    let items = load_items(pool).await?;
    let bound_repositories = load_bound_repositories(pool).await?;
    let details = if items.is_empty() {
        Vec::new()
    } else {
        load_cached_github_inbox_details(
            pool,
            detail_keys_for_inbox_items(
                &items,
                state.repository_filter_mode,
                &state.hidden_repositories,
                &state.watched_repositories,
            ),
        )
        .await?
    };
    Ok(GithubInbox {
        enabled: state.enabled,
        account_login: state.account_login,
        synced_at: state.synced_at,
        error: state.error,
        items,
        details,
        repository_filter_mode: state.repository_filter_mode,
        hidden_repositories: state.hidden_repositories,
        watched_repositories: state.watched_repositories,
        bound_repositories,
    })
}

/// Persists the owner's GitHub inbox repository filter preferences locally
/// (without changing remote GitHub watch subscriptions) and broadcasts a UI
/// refresh so all open views and sidebar badges update immediately.
pub(crate) async fn update_github_inbox_preferences(
    pool: &SqlitePool,
    mode: GithubInboxRepositoryFilterMode,
    hidden_repositories: &[String],
    watched_repositories: &[String],
) -> CommandResult<GithubInbox> {
    let hidden = normalize_repository_list(hidden_repositories)?;
    let watched = normalize_repository_list(watched_repositories)?;
    let hidden_json = serde_json::to_string(&hidden).map_err(to_string)?;
    let watched_json = serde_json::to_string(&watched).map_err(to_string)?;

    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    sqlx::query("insert or ignore into github_inbox_state (id) values (1)")
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    let changed = sqlx::query(
        r#"
        update github_inbox_state
        set repository_filter_mode = $1,
            hidden_repositories_json = $2,
            watched_repositories_json = $3
        where id = 1
          and (
              repository_filter_mode is not $1
              or hidden_repositories_json is not $2
              or watched_repositories_json is not $3
          )
        "#,
    )
    .bind(mode.as_str())
    .bind(&hidden_json)
    .bind(&watched_json)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?
    .rows_affected()
        > 0;
    if changed {
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::Refresh {
                reason: UPDATED_REASON,
            },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)?;
    load_github_inbox(pool).await
}

/// Reads the owner's notifications from GitHub and stores them. Also turns the
/// inbox on, so the poller keeps it current from then on.
pub(crate) async fn refresh_github_inbox(pool: &SqlitePool) -> CommandResult<GithubInbox> {
    let activity = sync_with(pool, Utc::now(), run_github_cli).await?;
    spawn_channel_queue_refreshes(pool.clone(), activity);
    let inbox = load_github_inbox(pool).await?;
    spawn_github_inbox_detail_prewarm(
        pool.clone(),
        detail_keys_for_inbox_items(
            &inbox.items,
            inbox.repository_filter_mode,
            &inbox.hidden_repositories,
            &inbox.watched_repositories,
        ),
    );
    Ok(inbox)
}

/// Repositories whose pull requests or issues have new activity since the
/// previous sync, by lowercase `owner/repo`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct RepositoryActivity {
    pull_requests: bool,
    issues: bool,
}

type InboxActivity = HashMap<String, RepositoryActivity>;

async fn sync_with<F, Fut>(
    pool: &SqlitePool,
    now: DateTime<Utc>,
    run: F,
) -> CommandResult<InboxActivity>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let _guard = SYNC_LOCK.lock().await;
    let attempted_at = now.to_rfc3339();
    sqlx::query(
        r#"
        insert into github_inbox_state (id, enabled, attempted_at) values (1, 1, $1)
        on conflict(id) do update set enabled = 1, attempted_at = excluded.attempted_at
        "#,
    )
    .bind(&attempted_at)
    .execute(pool)
    .await
    .map_err(to_string)?;
    match fetch_snapshot(pool, now, &run).await {
        Ok(snapshot) => apply_snapshot(pool, snapshot, &attempted_at).await,
        Err(error) => {
            record_error(pool, &error).await?;
            Err(error)
        }
    }
}

struct Snapshot {
    /// Set when the account was checked during this sync.
    account_login: Option<String>,
    threads: Vec<InboxThread>,
    /// GitHub listed nothing past `threads`; false when the page limit cut
    /// the list short.
    complete: bool,
}

async fn fetch_snapshot<F, Fut>(
    pool: &SqlitePool,
    now: DateTime<Utc>,
    run: &F,
) -> CommandResult<Snapshot>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let state = load_state(pool).await?;
    let account_due = state.account_login.is_empty()
        || duration_since(now, state.account_checked_at.as_deref())
            .is_none_or(|elapsed| elapsed >= ACCOUNT_RECHECK_INTERVAL);
    let account_login = if account_due {
        let output = run(vec!["api".to_owned(), "user".to_owned()]).await?;
        let account: AccountCli = parse_json(&output, "GitHub account")?;
        Some(account.login)
    } else {
        None
    };

    // Every thread GitHub lists, read or not, newest first: unread ones so the
    // counts match GitHub's, read ones so they stay listed until done.
    let mut threads = Vec::new();
    let mut seen = HashSet::new();
    let mut complete = false;
    for page in 1..=PAGE_LIMIT {
        let output = run(vec![
            "api".to_owned(),
            format!("notifications?participating=true&all=true&per_page={PAGE_SIZE}&page={page}"),
        ])
        .await?;
        let listed = parse_notifications(&output)?;
        let last_page = listed.len() < PAGE_SIZE;
        // A thread updated between two page reads can show up on both.
        threads.extend(
            listed
                .into_iter()
                .filter(|thread| seen.insert(thread.thread_id.clone())),
        );
        if last_page {
            complete = true;
            break;
        }
    }
    Ok(Snapshot {
        account_login,
        threads,
        complete,
    })
}

struct StoredThread {
    github_updated_at: String,
    read_updated_at: Option<String>,
    done_updated_at: Option<String>,
}

async fn apply_snapshot(
    pool: &SqlitePool,
    snapshot: Snapshot,
    synced_at: &str,
) -> CommandResult<InboxActivity> {
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let state_row = sqlx::query("select account_login, error from github_inbox_state where id = 1")
        .fetch_one(&mut *transaction)
        .await
        .map_err(to_string)?;
    let previous_login: String = state_row.get("account_login");
    let previous_error: Option<String> = state_row.get("error");
    let account_login = snapshot
        .account_login
        .clone()
        .unwrap_or_else(|| previous_login.clone());
    let before = load_items(&mut *transaction).await?;
    if !previous_login.is_empty() && previous_login != account_login {
        sqlx::query("delete from github_inbox_threads")
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
    }

    let marks: HashMap<String, StoredThread> = sqlx::query(
        "select thread_id, github_updated_at, read_updated_at, done_updated_at \
         from github_inbox_threads",
    )
    .fetch_all(&mut *transaction)
    .await
    .map_err(to_string)?
    .into_iter()
    .map(|row| {
        (
            row.get("thread_id"),
            StoredThread {
                github_updated_at: row.get("github_updated_at"),
                read_updated_at: row.get("read_updated_at"),
                done_updated_at: row.get("done_updated_at"),
            },
        )
    })
    .collect();

    let mut activity = InboxActivity::new();
    let mut kept = HashSet::new();
    for thread in &snapshot.threads {
        kept.insert(thread.thread_id.as_str());
        let local = marks.get(&thread.thread_id);
        let is_new_activity = local
            .is_none_or(|stored| thread.updated_at.as_str() > stored.github_updated_at.as_str());
        if is_new_activity {
            let pull_request = thread.subject_type == "PullRequest";
            let issue = thread.subject_type == "Issue";
            if pull_request || issue {
                let entry = activity
                    .entry(thread.repository.to_lowercase())
                    .or_default();
                entry.pull_requests |= pull_request;
                entry.issues |= issue;
            }
        }
        // Read in Lantor since its last activity, though this sync may have
        // started before GitHub took the write.
        let read_locally = local
            .and_then(|marks| marks.read_updated_at.as_deref())
            .is_some_and(|read_at| thread.updated_at.as_str() <= read_at);
        let done_locally = local
            .and_then(|marks| marks.done_updated_at.as_deref())
            .is_some_and(|done_at| thread.updated_at.as_str() <= done_at);
        sqlx::query(
            r#"
            insert into github_inbox_threads (
                thread_id, repository, subject_type, title, number, url, reason, unread,
                github_updated_at
            )
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            on conflict(thread_id) do update set
                repository = excluded.repository,
                subject_type = excluded.subject_type,
                title = excluded.title,
                number = excluded.number,
                url = excluded.url,
                reason = excluded.reason,
                unread = excluded.unread,
                github_updated_at = excluded.github_updated_at
            "#,
        )
        .bind(&thread.thread_id)
        .bind(&thread.repository)
        .bind(&thread.subject_type)
        .bind(&thread.title)
        .bind(thread.number)
        .bind(&thread.url)
        .bind(&thread.reason)
        .bind(thread.unread && !read_locally && !done_locally)
        .bind(&thread.updated_at)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    }
    // A thread GitHub no longer lists is done (on GitHub or elsewhere). When the
    // page limit cut the list short, threads older than its end are kept.
    let listed_since = snapshot
        .threads
        .iter()
        .map(|thread| thread.updated_at.as_str())
        .min();
    let gone = marks.iter().filter(|(id, stored)| {
        !kept.contains(id.as_str())
            && (snapshot.complete
                || listed_since.is_some_and(|since| stored.github_updated_at.as_str() >= since))
    });
    for (thread_id, _) in gone {
        sqlx::query("delete from github_inbox_threads where thread_id = $1")
            .bind(thread_id)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
    }

    sqlx::query(
        r#"
        update github_inbox_state
        set account_login = $1,
            account_checked_at = coalesce($2, account_checked_at),
            synced_at = $3,
            error = null
        where id = 1
        "#,
    )
    .bind(&account_login)
    .bind(snapshot.account_login.as_ref().map(|_| synced_at))
    .bind(synced_at)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;

    let after = load_items(&mut *transaction).await?;
    if before != after || previous_error.is_some() || previous_login != account_login {
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::Refresh {
                reason: UPDATED_REASON,
            },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)?;
    Ok(activity)
}

async fn record_error(pool: &SqlitePool, error: &str) -> CommandResult<()> {
    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let changed =
        sqlx::query("update github_inbox_state set error = $1 where id = 1 and error is not $1")
            .bind(error)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?
            .rows_affected()
            > 0;
    if changed {
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::Refresh {
                reason: UPDATED_REASON,
            },
        )
        .await?;
    }
    transaction.commit().await.map_err(to_string)
}

/// Marks a thread read on GitHub, then in Lantor.
pub(crate) async fn mark_github_inbox_read(
    pool: &SqlitePool,
    thread_id: &str,
) -> CommandResult<GithubInbox> {
    mark_with(pool, thread_id, Mark::Read, run_github_cli).await?;
    load_github_inbox(pool).await
}

/// Marks a thread done on GitHub, then hides it in Lantor until new activity.
pub(crate) async fn mark_github_inbox_done(
    pool: &SqlitePool,
    thread_id: &str,
) -> CommandResult<GithubInbox> {
    mark_with(pool, thread_id, Mark::Done, run_github_cli).await?;
    load_github_inbox(pool).await
}

#[derive(Clone, Copy)]
enum Mark {
    Read,
    Done,
}

async fn mark_with<F, Fut>(
    pool: &SqlitePool,
    thread_id: &str,
    mark: Mark,
    run: F,
) -> CommandResult<()>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    if !is_thread_id(thread_id) {
        return Err("invalid GitHub notification thread id".to_owned());
    }
    let exists: Option<i64> =
        sqlx::query_scalar("select 1 from github_inbox_threads where thread_id = $1")
            .bind(thread_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
    if exists.is_none() {
        return Err("GitHub notification not found".to_owned());
    }
    let method = match mark {
        Mark::Read => "PATCH",
        Mark::Done => "DELETE",
    };
    run(vec![
        "api".to_owned(),
        "--method".to_owned(),
        method.to_owned(),
        format!("notifications/threads/{thread_id}"),
    ])
    .await?;

    let mut transaction = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let statement = match mark {
        Mark::Read => {
            "update github_inbox_threads set unread = 0, read_updated_at = github_updated_at \
             where thread_id = $1"
        }
        Mark::Done => {
            "update github_inbox_threads set unread = 0, read_updated_at = github_updated_at, \
             done_updated_at = github_updated_at where thread_id = $1"
        }
    };
    sqlx::query(statement)
        .bind(thread_id)
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: UPDATED_REASON,
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)
}

/// Marks every unread pull request and issue thread of a repository read, on
/// GitHub and then in Lantor: what a channel bound to it counts as unread.
pub(crate) async fn mark_github_inbox_repository_read(
    pool: &SqlitePool,
    repository: &str,
) -> CommandResult<GithubInbox> {
    mark_repository_read_with(pool, repository, run_github_cli).await?;
    load_github_inbox(pool).await
}

async fn mark_repository_read_with<F, Fut>(
    pool: &SqlitePool,
    repository: &str,
    run: F,
) -> CommandResult<()>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let repository = repository.trim();
    if repository.is_empty() {
        return Err("repository is required".to_owned());
    }
    let thread_ids: Vec<String> = sqlx::query_scalar(
        r#"
        select thread_id from github_inbox_threads
        where lower(repository) = lower($1)
          and unread
          and subject_type in ('PullRequest', 'Issue')
        order by github_updated_at desc, thread_id desc
        "#,
    )
    .bind(repository)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    // GitHub asks for writes one at a time. Threads GitHub took stay read
    // here even when a later one fails.
    let mut marked = Vec::with_capacity(thread_ids.len());
    let mut failure = None;
    for thread_id in thread_ids.iter().filter(|id| is_thread_id(id)) {
        match run(vec![
            "api".to_owned(),
            "--method".to_owned(),
            "PATCH".to_owned(),
            format!("notifications/threads/{thread_id}"),
        ])
        .await
        {
            Ok(_) => marked.push(thread_id),
            Err(error) => {
                failure = Some(error);
                break;
            }
        }
    }

    if !marked.is_empty() {
        let mut transaction = pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(to_string)?;
        for thread_id in marked {
            sqlx::query(
                "update github_inbox_threads set unread = 0, read_updated_at = github_updated_at \
                 where thread_id = $1",
            )
            .bind(thread_id)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
        }
        enqueue_ui_event_in_tx(
            &mut transaction,
            &UiEvent::Refresh {
                reason: UPDATED_REASON,
            },
        )
        .await?;
        transaction.commit().await.map_err(to_string)?;
    }
    failure.map_or(Ok(()), Err)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ChannelQueue {
    PullRequests,
    Issues,
}

/// The channel queues to refresh for new inbox activity: those of channels
/// bound to an active repository, unless synced in the last five minutes.
async fn channel_queues_due(
    pool: &SqlitePool,
    activity: &InboxActivity,
    now: DateTime<Utc>,
) -> CommandResult<Vec<(Uuid, ChannelQueue)>> {
    if activity.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        r#"
        select channel_id, name_with_owner, review_queue_synced_at, issue_queue_synced_at
        from channel_github_repositories
        order by created_at, channel_id
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    let due = |synced_at: Option<String>| {
        duration_since(now, synced_at.as_deref())
            .is_none_or(|elapsed| elapsed >= CHANNEL_QUEUE_REFRESH_INTERVAL)
    };
    let mut queues = Vec::new();
    for row in rows {
        let repository: String = row.get("name_with_owner");
        let Some(active) = activity.get(&repository.to_lowercase()) else {
            continue;
        };
        let channel_id: Uuid = row.get("channel_id");
        if active.pull_requests && due(row.get("review_queue_synced_at")) {
            queues.push((channel_id, ChannelQueue::PullRequests));
        }
        if active.issues && due(row.get("issue_queue_synced_at")) {
            queues.push((channel_id, ChannelQueue::Issues));
        }
    }
    Ok(queues)
}

/// Refreshes, in the background, the cached queues of channels whose
/// repository had new activity, and tells clients so an open GitHub tab
/// reloads. A queue already being refreshed is skipped.
fn spawn_channel_queue_refreshes(pool: SqlitePool, activity: InboxActivity) {
    if activity.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let queues = match channel_queues_due(&pool, &activity, Utc::now()).await {
            Ok(queues) => queues,
            Err(err) => {
                eprintln!("Lantor GitHub inbox could not plan channel refreshes: {err}");
                return;
            }
        };
        for queue in queues {
            if !REFRESHING_QUEUES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(queue)
            {
                continue;
            }
            let (channel_id, kind) = queue;
            let result = match kind {
                ChannelQueue::PullRequests => {
                    refresh_github_channel_overview(&pool, channel_id).await
                }
                ChannelQueue::Issues => refresh_github_issue_overview(&pool, channel_id).await,
            };
            REFRESHING_QUEUES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&queue);
            let published = match result {
                Ok(_) => {
                    enqueue_ui_event(
                        &pool,
                        &UiEvent::Refresh {
                            reason: CHANNEL_QUEUE_REFRESHED_REASON,
                        },
                    )
                    .await
                }
                Err(err) => Err(err),
            };
            if let Err(err) = published {
                eprintln!("Lantor GitHub inbox could not refresh channel {channel_id}: {err}");
            }
        }
    });
}

/// Whether the poller should sync now: the inbox is on, and the last attempt
/// is a minute old, or five minutes after a failure.
async fn poll_due(pool: &SqlitePool, now: DateTime<Utc>) -> CommandResult<bool> {
    let state = load_state(pool).await?;
    if !state.enabled {
        return Ok(false);
    }
    let wait = if state.error.is_some() {
        ERROR_RETRY_INTERVAL
    } else {
        POLL_INTERVAL
    };
    Ok(duration_since(now, state.attempted_at.as_deref()).is_none_or(|elapsed| elapsed >= wait))
}

/// Keeps the inbox current once the owner has opened it. Runs in the process
/// that serves the API, not in the supervisor.
pub(crate) fn spawn_github_inbox_poller(pool: SqlitePool) {
    tauri::async_runtime::spawn(async move {
        loop {
            match poll_due(&pool, Utc::now()).await {
                Ok(true) => {
                    // Failures are stored on the inbox and shown there.
                    if let Ok(activity) = sync_with(&pool, Utc::now(), run_github_cli).await {
                        spawn_channel_queue_refreshes(pool.clone(), activity);
                        if let (Ok(state), Ok(items)) =
                            (load_state(&pool).await, load_items(&pool).await)
                        {
                            spawn_github_inbox_detail_prewarm(
                                pool.clone(),
                                detail_keys_for_inbox_items(
                                    &items,
                                    state.repository_filter_mode,
                                    &state.hidden_repositories,
                                    &state.watched_repositories,
                                ),
                            );
                        }
                    }
                }
                Ok(false) => {}
                Err(err) => eprintln!("Lantor GitHub inbox poller failed: {err}"),
            }
            sleep(POLL_TICK).await;
        }
    });
}

#[cfg(test)]
mod tests;
