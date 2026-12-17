//! Rich metadata for GitHub notification rows: author profile and repository
//! PR count, review approvals / change requests, reactions, and latest comment
//! or timeline activity.
//!
//! Looked up on demand per visible repository batch through `gh api graphql`
//! and cached in SQLite (`github_inbox_detail_cache` and
//! `github_author_repo_pr_cache`) so chat `#123` lookups stay lightweight and
//! reopening the inbox is instant.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
    sync::{LazyLock, Mutex as StdMutex},
};

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{Row, SqlitePool};

use super::changed_files::{diff_breakdown, GithubDiffBreakdown};
use super::{parse_json, run_github_graphql_partial};
use crate::{
    app::{to_string, CommandResult},
    ui_notifications::{enqueue_ui_event, UiEvent},
};

/// Upper bound per request; extra items are ignored.
const MAX_LOOKUP_DETAILS: usize = 100;
/// Keep GraphQL queries modest so large repositories do not 504.
const DETAIL_BATCH_SIZE: usize = 20;
/// Cap background pre-warm batches so periodic sync stays polite on GraphQL quota.
const PREWARM_BATCH_LIMIT: usize = DETAIL_BATCH_SIZE;
/// Avoid hammering GitHub in a loop when a background refresh fails or is rate-limited.
const BACKGROUND_FAILURE_COOLDOWN_SECS: i64 = 60;
/// Five authors × two search aliases (total + merged PRs) per GraphQL query.
const AUTHOR_STATS_BATCH_SIZE: usize = 5;
/// Cap author search lookups per request to stay well clear of search limits.
const MAX_AUTHOR_STATS_PER_REQUEST: usize = 20;
const MISSING_KIND: &str = "missing";
/// Bump when cached detail rows need a one-time background backfill for new fields.
const DETAIL_SCHEMA_VERSION: i64 = 6;
pub(crate) const DETAILS_UPDATED_REASON: &str = "github_inbox_details_updated";

/// Deduplicates concurrent background revalidations / pre-warms for the same item.
static INFLIGHT_DETAIL_KEYS: LazyLock<StdMutex<HashSet<DetailKey>>> =
    LazyLock::new(StdMutex::default);
/// Per-item cooldown after a failed background refresh to prevent retry storms.
static BACKGROUND_FAILURE_COOLDOWN: LazyLock<StdMutex<HashMap<DetailKey, DateTime<Utc>>>> =
    LazyLock::new(StdMutex::default);

fn is_false(value: &bool) -> bool {
    !*value
}

fn open_ttl() -> Duration {
    Duration::minutes(10)
}

fn closed_ttl() -> Duration {
    Duration::hours(24)
}

fn author_stats_ttl() -> Duration {
    Duration::hours(24)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubInboxDetailKey {
    pub(crate) name_with_owner: String,
    pub(crate) number: i64,
    /// Notification's `updated_at`; when newer than the cached item's
    /// `github_updated_at`, forces a fresh fetch even inside the TTL window.
    #[serde(default)]
    pub(crate) updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct GithubActorSummary {
    pub(crate) login: String,
    pub(crate) avatar_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct GithubReactionCount {
    pub(crate) content: String,
    pub(crate) count: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct GithubInboxDetail {
    pub(crate) name_with_owner: String,
    pub(crate) number: i64,
    /// `pull` or `issue`.
    pub(crate) kind: String,
    /// `open`, `closed` or `merged`.
    pub(crate) state: String,
    pub(crate) is_draft: bool,
    pub(crate) author_login: String,
    pub(crate) author_avatar_url: String,
    pub(crate) author_association: String,
    #[serde(default)]
    pub(crate) author_org: String,
    /// `company`, `commit_email`, `profile_email`, `fork_org`, `public_org`, or empty.
    #[serde(default)]
    pub(crate) author_org_source: String,
    /// Verified GitHub organization avatar URL resolved from GraphQL when available.
    #[serde(default)]
    pub(crate) author_org_avatar_url: String,
    #[serde(default)]
    pub(crate) author_orgs: Vec<String>,
    pub(crate) author_pr_count: Option<i64>,
    pub(crate) author_merged_pr_count: Option<i64>,
    pub(crate) additions: Option<i64>,
    pub(crate) deletions: Option<i64>,
    pub(crate) changed_files: Option<i64>,
    /// Test and generated lines among the listed files, for pull requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) diff_breakdown: Option<GithubDiffBreakdown>,
    #[serde(default)]
    pub(crate) head_sha: String,
    /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty.
    pub(crate) review_decision: String,
    pub(crate) approvers: Vec<GithubActorSummary>,
    pub(crate) changes_requested_by: Vec<GithubActorSummary>,
    pub(crate) reactions: Vec<GithubReactionCount>,
    pub(crate) comments_count: i64,
    pub(crate) reviews_count: i64,
    pub(crate) last_comment_at: String,
    pub(crate) last_comment_author: String,
    /// `commented`, `approved`, `changes_requested`, `reviewed`, `pushed`,
    /// `merged`, `closed`, `review_requested`, `ready`, or empty.
    pub(crate) last_activity_kind: String,
    pub(crate) last_activity_at: String,
    pub(crate) last_activity_author: String,
    pub(crate) updated_at: String,
    /// True when served from local SQLite cache past TTL or behind a newer
    /// activity timestamp; the client renders it immediately and revalidates.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) stale: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct GithubInboxDetailLookup {
    pub(crate) items: Vec<GithubInboxDetail>,
    pub(crate) error: Option<String>,
    /// True when cached items were returned immediately while stale or missing
    /// entries are being refreshed in the background.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) revalidating: bool,
}

#[derive(Debug, Clone)]
struct StoredDetail {
    name_with_owner: String,
    number: i64,
    kind: String,
    state: String,
    is_draft: bool,
    author_login: String,
    author_avatar_url: String,
    author_association: String,
    author_org: String,
    author_org_source: String,
    author_org_avatar_url: String,
    author_orgs: Vec<String>,
    additions: Option<i64>,
    deletions: Option<i64>,
    changed_files: Option<i64>,
    diff_breakdown: Option<GithubDiffBreakdown>,
    head_sha: String,
    review_decision: String,
    approvers: Vec<GithubActorSummary>,
    changes_requested_by: Vec<GithubActorSummary>,
    reactions: Vec<GithubReactionCount>,
    comments_count: i64,
    reviews_count: i64,
    last_comment_at: String,
    last_comment_author: String,
    last_activity_kind: String,
    last_activity_at: String,
    last_activity_author: String,
    updated_at: String,
}

struct CachedDetailEntry {
    detail: Option<StoredDetail>,
    fetched_at: DateTime<Utc>,
    schema_version: i64,
}

#[derive(Debug, Clone)]
struct CachedAuthorStats {
    pr_count: i64,
    merged_pr_count: i64,
    fetched_at: DateTime<Utc>,
}

enum Outcome {
    Found(Box<StoredDetail>),
    Missing,
    Failed,
}

type DetailKey = (String, i64);
type AuthorKey = (String, String);

struct NormalizedRequest {
    repository_key: String,
    name_with_owner: String,
    number: i64,
    hint_updated_at: Option<DateTime<Utc>>,
}

struct InflightDetailGuard {
    keys: Vec<DetailKey>,
}

impl Drop for InflightDetailGuard {
    fn drop(&mut self) {
        let mut inflight = INFLIGHT_DETAIL_KEYS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for key in &self.keys {
            inflight.remove(key);
        }
    }
}

fn key_in_failure_cooldown(key: &DetailKey, now: DateTime<Utc>) -> bool {
    let cooldowns = BACKGROUND_FAILURE_COOLDOWN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cooldowns.get(key).is_some_and(|failed_at| {
        now.signed_duration_since(*failed_at) < Duration::seconds(BACKGROUND_FAILURE_COOLDOWN_SECS)
    })
}

fn record_background_outcome(keys: &[DetailKey], succeeded: bool, now: DateTime<Utc>) {
    let mut cooldowns = BACKGROUND_FAILURE_COOLDOWN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cooldowns.retain(|_, failed_at| {
        now.signed_duration_since(*failed_at) < Duration::seconds(BACKGROUND_FAILURE_COOLDOWN_SECS)
    });
    for key in keys {
        if succeeded {
            cooldowns.remove(key);
        } else {
            cooldowns.insert(key.clone(), now);
        }
    }
}

fn acquire_inflight_keys(
    requests: Vec<GithubInboxDetailKey>,
    now: DateTime<Utc>,
) -> (
    Option<(InflightDetailGuard, Vec<GithubInboxDetailKey>)>,
    bool,
) {
    let normalized = normalized_requests(requests);
    if normalized.is_empty() {
        return (None, false);
    }
    let mut inflight = INFLIGHT_DETAIL_KEYS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut acquired = Vec::new();
    let mut filtered = Vec::new();
    let mut any_active = false;
    for request in normalized {
        let key = (request.repository_key, request.number);
        if inflight.contains(&key) {
            any_active = true;
            continue;
        }
        if key_in_failure_cooldown(&key, now) {
            continue;
        }
        inflight.insert(key.clone());
        any_active = true;
        acquired.push(key);
        filtered.push(GithubInboxDetailKey {
            name_with_owner: request.name_with_owner,
            number: request.number,
            updated_at: request
                .hint_updated_at
                .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Secs, true)),
        });
    }
    if filtered.is_empty() {
        return (None, any_active);
    }
    (
        Some((InflightDetailGuard { keys: acquired }, filtered)),
        true,
    )
}

fn author_stats_need_refresh(
    detail: &StoredDetail,
    author_stats: &HashMap<AuthorKey, CachedAuthorStats>,
    now: DateTime<Utc>,
) -> bool {
    if detail.kind != "pull" || !is_searchable_github_login(&detail.author_login) {
        return false;
    }
    let key = (
        detail.name_with_owner.to_ascii_lowercase(),
        detail.author_login.to_ascii_lowercase(),
    );
    author_stats
        .get(&key)
        .is_none_or(|entry| now.signed_duration_since(entry.fetched_at) >= author_stats_ttl())
}

fn build_inbox_detail(
    detail: StoredDetail,
    author_stats: &HashMap<AuthorKey, CachedAuthorStats>,
    stale: bool,
) -> GithubInboxDetail {
    let author_key = (
        detail.name_with_owner.to_ascii_lowercase(),
        detail.author_login.to_ascii_lowercase(),
    );
    let stats = author_stats.get(&author_key);
    GithubInboxDetail {
        name_with_owner: detail.name_with_owner,
        number: detail.number,
        kind: detail.kind,
        state: detail.state,
        is_draft: detail.is_draft,
        author_login: detail.author_login,
        author_avatar_url: detail.author_avatar_url,
        author_association: detail.author_association,
        author_org: detail.author_org,
        author_org_source: detail.author_org_source,
        author_org_avatar_url: detail.author_org_avatar_url,
        author_orgs: detail.author_orgs,
        author_pr_count: stats.map(|entry| entry.pr_count),
        author_merged_pr_count: stats.map(|entry| entry.merged_pr_count),
        additions: detail.additions,
        deletions: detail.deletions,
        changed_files: detail.changed_files,
        diff_breakdown: detail.diff_breakdown,
        head_sha: detail.head_sha,
        review_decision: detail.review_decision,
        approvers: detail.approvers,
        changes_requested_by: detail.changes_requested_by,
        reactions: detail.reactions,
        comments_count: detail.comments_count,
        reviews_count: detail.reviews_count,
        last_comment_at: detail.last_comment_at,
        last_comment_author: detail.last_comment_author,
        last_activity_kind: detail.last_activity_kind,
        last_activity_at: detail.last_activity_at,
        last_activity_author: detail.last_activity_author,
        updated_at: detail.updated_at,
        stale,
    }
}

struct CachedLookupPlan {
    cached_items: Vec<GithubInboxDetail>,
    refresh_needed: Vec<GithubInboxDetailKey>,
}

async fn plan_cached_lookup(
    pool: &SqlitePool,
    wanted: &[NormalizedRequest],
    now: DateTime<Utc>,
) -> CommandResult<CachedLookupPlan> {
    if wanted.is_empty() {
        return Ok(CachedLookupPlan {
            cached_items: Vec::new(),
            refresh_needed: Vec::new(),
        });
    }
    let cached = load_cached_details(pool, wanted).await?;
    let mut author_keys = Vec::new();
    let mut seen_authors = HashSet::new();
    for entry in cached.values() {
        let Some(detail) = entry.detail.as_ref() else {
            continue;
        };
        if !is_searchable_github_login(&detail.author_login) {
            continue;
        }
        let author_key = (
            detail.name_with_owner.to_ascii_lowercase(),
            detail.author_login.to_ascii_lowercase(),
        );
        if seen_authors.insert(author_key.clone()) {
            author_keys.push(author_key);
        }
    }
    let author_stats = if author_keys.is_empty() {
        HashMap::new()
    } else {
        load_cached_author_stats(pool, &author_keys).await?
    };

    let mut cached_items = Vec::new();
    let mut refresh_needed = Vec::new();
    for request in wanted {
        let key = (request.repository_key.clone(), request.number);
        match cached.get(&key) {
            Some(entry) => {
                let detail_fresh = is_detail_fresh(entry, request.hint_updated_at, now);
                let stats_stale = entry
                    .detail
                    .as_ref()
                    .is_some_and(|detail| author_stats_need_refresh(detail, &author_stats, now));
                let stale = !detail_fresh || stats_stale;
                if let Some(detail) = entry.detail.clone() {
                    cached_items.push(build_inbox_detail(detail, &author_stats, stale));
                }
                if stale {
                    refresh_needed.push(GithubInboxDetailKey {
                        name_with_owner: request.name_with_owner.clone(),
                        number: request.number,
                        updated_at: request
                            .hint_updated_at
                            .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Secs, true)),
                    });
                }
            }
            None => {
                refresh_needed.push(GithubInboxDetailKey {
                    name_with_owner: request.name_with_owner.clone(),
                    number: request.number,
                    updated_at: request
                        .hint_updated_at
                        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Secs, true)),
                });
            }
        }
    }
    cached_items.sort_by(|left, right| {
        (left.name_with_owner.to_ascii_lowercase(), left.number)
            .cmp(&(right.name_with_owner.to_ascii_lowercase(), right.number))
    });
    Ok(CachedLookupPlan {
        cached_items,
        refresh_needed,
    })
}

/// Reads cached GitHub details from local SQLite without making any network
/// calls. Used to hydrate initial payloads (`GithubInbox`, `GithubChannelOverview`)
/// so mobile and desktop views render rich metadata immediately.
pub(crate) async fn load_cached_github_inbox_details(
    pool: &SqlitePool,
    requests: Vec<GithubInboxDetailKey>,
) -> CommandResult<Vec<GithubInboxDetail>> {
    load_cached_details_snapshot(pool, requests, Utc::now()).await
}

async fn load_cached_details_snapshot(
    pool: &SqlitePool,
    requests: Vec<GithubInboxDetailKey>,
    now: DateTime<Utc>,
) -> CommandResult<Vec<GithubInboxDetail>> {
    let wanted = normalized_requests(requests);
    Ok(plan_cached_lookup(pool, &wanted, now).await?.cached_items)
}

/// Pre-warms local SQLite cache in the background for up to one batch of items,
/// notifying open clients when new or updated details are stored.
pub(crate) fn spawn_github_inbox_detail_prewarm(
    pool: SqlitePool,
    requests: Vec<GithubInboxDetailKey>,
) {
    let limited: Vec<GithubInboxDetailKey> =
        requests.into_iter().take(PREWARM_BATCH_LIMIT).collect();
    let _ = spawn_detail_revalidation(pool, limited);
}

/// Schedules background refresh for `requests` (skipping keys already in flight
/// or in recent failure cooldown). Returns true when work is scheduled or
/// already running for at least one requested key.
fn spawn_detail_revalidation(pool: SqlitePool, requests: Vec<GithubInboxDetailKey>) -> bool {
    let (acquired, any_active) = acquire_inflight_keys(requests, Utc::now());
    let Some((guard, filtered)) = acquired else {
        return any_active;
    };
    tokio::spawn(async move {
        let guard = guard;
        let now = Utc::now();
        let wanted = normalized_requests(filtered);
        let plan = match plan_cached_lookup(&pool, &wanted, now).await {
            Ok(plan) => plan,
            Err(error) => {
                eprintln!("Lantor GitHub detail prewarm failed to read cache: {error}");
                record_background_outcome(&guard.keys, false, Utc::now());
                return;
            }
        };
        if plan.refresh_needed.is_empty() {
            record_background_outcome(&guard.keys, true, Utc::now());
            return;
        }
        match lookup_with(
            &pool,
            plan.refresh_needed,
            Utc::now(),
            run_github_graphql_partial,
        )
        .await
        {
            Ok(result) => {
                let succeeded = result.error.is_none();
                record_background_outcome(&guard.keys, succeeded, Utc::now());
                if succeeded && !result.items.is_empty() {
                    if let Err(error) = enqueue_ui_event(
                        &pool,
                        &UiEvent::Refresh {
                            reason: DETAILS_UPDATED_REASON,
                        },
                    )
                    .await
                    {
                        eprintln!("Lantor GitHub detail refresh event failed: {error}");
                    }
                }
            }
            Err(error) => {
                record_background_outcome(&guard.keys, false, Utc::now());
                eprintln!("Lantor GitHub detail background refresh failed: {error}");
            }
        }
    });
    true
}

pub(crate) async fn lookup_github_inbox_details(
    pool: &SqlitePool,
    items: Vec<GithubInboxDetailKey>,
    stale_while_revalidate: bool,
) -> CommandResult<GithubInboxDetailLookup> {
    if !stale_while_revalidate {
        return lookup_with(pool, items, Utc::now(), run_github_graphql_partial).await;
    }
    lookup_swr_with(
        pool,
        items,
        Utc::now(),
        run_github_graphql_partial,
        |refresh_needed| spawn_detail_revalidation(pool.clone(), refresh_needed),
    )
    .await
}

async fn lookup_swr_with<F, Fut, S>(
    pool: &SqlitePool,
    requests: Vec<GithubInboxDetailKey>,
    now: DateTime<Utc>,
    run: F,
    schedule_background: S,
) -> CommandResult<GithubInboxDetailLookup>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
    S: FnOnce(Vec<GithubInboxDetailKey>) -> bool,
{
    let wanted = normalized_requests(requests.clone());
    if wanted.is_empty() {
        return Ok(GithubInboxDetailLookup {
            items: Vec::new(),
            error: None,
            revalidating: false,
        });
    }
    let plan = plan_cached_lookup(pool, &wanted, now).await?;
    if plan.refresh_needed.is_empty() {
        return Ok(GithubInboxDetailLookup {
            items: plan.cached_items,
            error: None,
            revalidating: false,
        });
    }
    if !plan.cached_items.is_empty() {
        let revalidating = schedule_background(plan.refresh_needed);
        return Ok(GithubInboxDetailLookup {
            items: plan.cached_items,
            error: None,
            revalidating,
        });
    }
    lookup_with(pool, requests, now, run).await
}

async fn lookup_with<F, Fut>(
    pool: &SqlitePool,
    requests: Vec<GithubInboxDetailKey>,
    now: DateTime<Utc>,
    run: F,
) -> CommandResult<GithubInboxDetailLookup>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let wanted = normalized_requests(requests);
    if wanted.is_empty() {
        return Ok(GithubInboxDetailLookup {
            items: Vec::new(),
            error: None,
            revalidating: false,
        });
    }
    let cached = load_cached_details(pool, &wanted).await?;
    let cached_detail = |key: &DetailKey| cached.get(key).and_then(|entry| entry.detail.clone());

    let mut details: Vec<StoredDetail> = Vec::new();
    let mut stale: BTreeMap<String, (String, Vec<i64>)> = BTreeMap::new();
    for request in &wanted {
        let key = (request.repository_key.clone(), request.number);
        match cached.get(&key) {
            Some(entry) if is_detail_fresh(entry, request.hint_updated_at, now) => {
                details.extend(entry.detail.clone());
            }
            _ => stale
                .entry(request.repository_key.clone())
                .or_insert_with(|| (request.name_with_owner.clone(), Vec::new()))
                .1
                .push(request.number),
        }
    }

    let mut errors = Vec::new();
    for (repository_key, (name_with_owner, numbers)) in stale {
        for batch in numbers.chunks(DETAIL_BATCH_SIZE) {
            let outcomes =
                match fetch_detail_batch(&run, &name_with_owner, batch).await {
                    Ok(outcomes) => outcomes,
                    Err(error) => {
                        errors.push(format!("{name_with_owner}: {error}"));
                        details.extend(batch.iter().filter_map(|number| {
                            cached_detail(&(repository_key.clone(), *number))
                        }));
                        continue;
                    }
                };
            store_details(pool, &repository_key, &name_with_owner, &outcomes, now).await?;
            let mut failed = false;
            for (number, outcome) in outcomes {
                match outcome {
                    Outcome::Found(detail) => details.push(*detail),
                    Outcome::Missing => {}
                    Outcome::Failed => {
                        failed = true;
                        details.extend(cached_detail(&(repository_key.clone(), number)));
                    }
                }
            }
            if failed {
                errors.push(format!(
                    "{name_with_owner}: GitHub did not return some notification details"
                ));
            }
        }
    }

    let author_stats = resolve_author_pr_stats(pool, &details, now, &run).await?;

    let mut items: Vec<GithubInboxDetail> = details
        .into_iter()
        .map(|detail| build_inbox_detail(detail, &author_stats, false))
        .collect();

    items.sort_by(|left, right| {
        (left.name_with_owner.to_ascii_lowercase(), left.number)
            .cmp(&(right.name_with_owner.to_ascii_lowercase(), right.number))
    });
    Ok(GithubInboxDetailLookup {
        items,
        error: (!errors.is_empty()).then(|| errors.join("; ")),
        revalidating: false,
    })
}

fn valid_repository_part(part: &str) -> bool {
    part.starts_with(|ch: char| ch.is_ascii_alphanumeric())
        && part
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}

fn is_searchable_github_login(login: &str) -> bool {
    let login = login.trim();
    !login.is_empty()
        && !login.eq_ignore_ascii_case("ghost")
        && login.len() <= 39
        && login
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

fn parse_rfc3339(value: &str) -> Option<DateTime<Utc>> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn normalized_requests(requests: Vec<GithubInboxDetailKey>) -> Vec<NormalizedRequest> {
    let mut seen: HashMap<DetailKey, usize> = HashMap::new();
    let mut out: Vec<NormalizedRequest> = Vec::new();
    for request in requests {
        let name_with_owner = request.name_with_owner.trim();
        let Some((owner, repository)) = name_with_owner.split_once('/') else {
            continue;
        };
        if !valid_repository_part(owner)
            || !valid_repository_part(repository)
            || !(1..=i64::from(i32::MAX)).contains(&request.number)
        {
            continue;
        }
        let repository_key = name_with_owner.to_ascii_lowercase();
        let key = (repository_key.clone(), request.number);
        let hint = request.updated_at.as_deref().and_then(parse_rfc3339);
        if let Some(&index) = seen.get(&key) {
            if let (Some(new_hint), current) = (hint, out[index].hint_updated_at) {
                if current.is_none_or(|old| new_hint > old) {
                    out[index].hint_updated_at = Some(new_hint);
                }
            }
            continue;
        }
        if out.len() >= MAX_LOOKUP_DETAILS {
            break;
        }
        seen.insert(key, out.len());
        out.push(NormalizedRequest {
            repository_key,
            name_with_owner: name_with_owner.to_owned(),
            number: request.number,
            hint_updated_at: hint,
        });
    }
    out
}

fn is_detail_fresh(
    entry: &CachedDetailEntry,
    hint_updated_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> bool {
    if entry.detail.is_some() && entry.schema_version < DETAIL_SCHEMA_VERSION {
        return false;
    }
    if let (Some(hint), Some(detail)) = (hint_updated_at, &entry.detail) {
        if hint > entry.fetched_at {
            let newer_than_cached = parse_rfc3339(&detail.updated_at)
                .is_none_or(|cached_updated| hint > cached_updated);
            if newer_than_cached {
                return false;
            }
        }
    }
    let ttl = match &entry.detail {
        Some(detail) if detail.state == "merged" => return true,
        Some(detail) if detail.state == "open" => open_ttl(),
        _ => closed_ttl(),
    };
    now.signed_duration_since(entry.fetched_at) < ttl
}

async fn load_cached_details(
    pool: &SqlitePool,
    wanted: &[NormalizedRequest],
) -> CommandResult<HashMap<DetailKey, CachedDetailEntry>> {
    let keys = serde_json::to_string(
        &wanted
            .iter()
            .map(|request| (&request.repository_key, request.number))
            .collect::<Vec<_>>(),
    )
    .map_err(to_string)?;
    let rows = sqlx::query(
        r#"
        select
            repository_key, number, kind, name_with_owner, state, is_draft,
            author_login, author_avatar_url, author_association,
            author_org, author_org_source, author_org_avatar_url, author_orgs_json, detail_schema_version,
            additions, deletions, changed_files, diff_breakdown_json, head_sha,
            review_decision,
            approvers_json, changes_requested_by_json, reactions_json,
            comments_count, reviews_count, last_comment_at, last_comment_author,
            last_activity_kind, last_activity_at, last_activity_author,
            github_updated_at, fetched_at
        from github_inbox_detail_cache
        where (repository_key, number) in (
            select json_extract(value, '$[0]'), json_extract(value, '$[1]')
            from json_each($1)
        )
        "#,
    )
    .bind(keys)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    let mut cached = HashMap::new();
    for row in rows {
        let Some(fetched_at) = parse_rfc3339(row.get::<&str, _>("fetched_at")) else {
            continue;
        };
        let schema_version: i64 = row.get("detail_schema_version");
        let kind: String = row.get("kind");
        let detail = match kind.as_str() {
            "pull" | "issue" => Some(StoredDetail {
                name_with_owner: row.get("name_with_owner"),
                number: row.get("number"),
                kind,
                state: row.get("state"),
                is_draft: row.get("is_draft"),
                author_login: row.get("author_login"),
                author_avatar_url: row.get("author_avatar_url"),
                author_association: row.get("author_association"),
                author_org: row.get("author_org"),
                author_org_source: row.get("author_org_source"),
                author_org_avatar_url: row.get("author_org_avatar_url"),
                author_orgs: serde_json::from_str(row.get::<&str, _>("author_orgs_json"))
                    .unwrap_or_default(),
                additions: row.get("additions"),
                deletions: row.get("deletions"),
                changed_files: row.get("changed_files"),
                diff_breakdown: serde_json::from_str(row.get::<&str, _>("diff_breakdown_json"))
                    .ok(),
                head_sha: row.get("head_sha"),
                review_decision: row.get("review_decision"),
                approvers: serde_json::from_str(row.get::<&str, _>("approvers_json"))
                    .unwrap_or_default(),
                changes_requested_by: serde_json::from_str(
                    row.get::<&str, _>("changes_requested_by_json"),
                )
                .unwrap_or_default(),
                reactions: serde_json::from_str(row.get::<&str, _>("reactions_json"))
                    .unwrap_or_default(),
                comments_count: row.get("comments_count"),
                reviews_count: row.get("reviews_count"),
                last_comment_at: row.get("last_comment_at"),
                last_comment_author: row.get("last_comment_author"),
                last_activity_kind: row.get("last_activity_kind"),
                last_activity_at: row.get("last_activity_at"),
                last_activity_author: row.get("last_activity_author"),
                updated_at: row.get("github_updated_at"),
            }),
            _ => None,
        };
        cached.insert(
            (row.get("repository_key"), row.get("number")),
            CachedDetailEntry {
                detail,
                fetched_at,
                schema_version,
            },
        );
    }
    Ok(cached)
}

async fn store_details(
    pool: &SqlitePool,
    repository_key: &str,
    name_with_owner: &str,
    outcomes: &[(i64, Outcome)],
    now: DateTime<Utc>,
) -> CommandResult<()> {
    let fetched_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    for (number, outcome) in outcomes {
        let missing;
        let detail = match outcome {
            Outcome::Found(detail) => detail.as_ref(),
            Outcome::Missing => {
                missing = StoredDetail {
                    name_with_owner: name_with_owner.to_owned(),
                    number: *number,
                    kind: MISSING_KIND.to_owned(),
                    state: String::new(),
                    is_draft: false,
                    author_login: String::new(),
                    author_avatar_url: String::new(),
                    author_association: String::new(),
                    author_org: String::new(),
                    author_org_source: String::new(),
                    author_org_avatar_url: String::new(),
                    author_orgs: Vec::new(),
                    additions: None,
                    deletions: None,
                    changed_files: None,
                    diff_breakdown: None,
                    head_sha: String::new(),
                    review_decision: String::new(),
                    approvers: Vec::new(),
                    changes_requested_by: Vec::new(),
                    reactions: Vec::new(),
                    comments_count: 0,
                    reviews_count: 0,
                    last_comment_at: String::new(),
                    last_comment_author: String::new(),
                    last_activity_kind: String::new(),
                    last_activity_at: String::new(),
                    last_activity_author: String::new(),
                    updated_at: String::new(),
                };
                &missing
            }
            Outcome::Failed => continue,
        };
        let author_orgs_json = serde_json::to_string(&detail.author_orgs).map_err(to_string)?;
        let approvers_json = serde_json::to_string(&detail.approvers).map_err(to_string)?;
        let changes_json =
            serde_json::to_string(&detail.changes_requested_by).map_err(to_string)?;
        let reactions_json = serde_json::to_string(&detail.reactions).map_err(to_string)?;
        let diff_breakdown_json = match &detail.diff_breakdown {
            Some(breakdown) => serde_json::to_string(breakdown).map_err(to_string)?,
            None => String::new(),
        };
        sqlx::query(
            r#"
            insert into github_inbox_detail_cache (
                repository_key, number, kind, name_with_owner, state, is_draft,
                author_login, author_avatar_url, author_association,
                author_org, author_org_source, author_org_avatar_url, author_orgs_json, detail_schema_version,
                additions, deletions, changed_files,
                review_decision,
                approvers_json, changes_requested_by_json, reactions_json,
                comments_count, reviews_count, last_comment_at, last_comment_author,
                last_activity_kind, last_activity_at, last_activity_author,
                github_updated_at, fetched_at, head_sha, diff_breakdown_json
            )
            values (
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9,
                $10, $11, $12, $13, $14,
                $15, $16, $17,
                $18,
                $19, $20, $21,
                $22, $23, $24, $25,
                $26, $27, $28,
                $29, $30, $31, $32
            )
            on conflict (repository_key, number) do update set
                kind = excluded.kind,
                name_with_owner = excluded.name_with_owner,
                state = excluded.state,
                is_draft = excluded.is_draft,
                author_login = excluded.author_login,
                author_avatar_url = excluded.author_avatar_url,
                author_association = excluded.author_association,
                author_org = excluded.author_org,
                author_org_source = excluded.author_org_source,
                author_org_avatar_url = excluded.author_org_avatar_url,
                author_orgs_json = excluded.author_orgs_json,
                detail_schema_version = excluded.detail_schema_version,
                additions = excluded.additions,
                deletions = excluded.deletions,
                changed_files = excluded.changed_files,
                diff_breakdown_json = excluded.diff_breakdown_json,
                head_sha = excluded.head_sha,
                review_decision = excluded.review_decision,
                approvers_json = excluded.approvers_json,
                changes_requested_by_json = excluded.changes_requested_by_json,
                reactions_json = excluded.reactions_json,
                comments_count = excluded.comments_count,
                reviews_count = excluded.reviews_count,
                last_comment_at = excluded.last_comment_at,
                last_comment_author = excluded.last_comment_author,
                last_activity_kind = excluded.last_activity_kind,
                last_activity_at = excluded.last_activity_at,
                last_activity_author = excluded.last_activity_author,
                github_updated_at = excluded.github_updated_at,
                fetched_at = excluded.fetched_at
            "#,
        )
        .bind(repository_key)
        .bind(number)
        .bind(&detail.kind)
        .bind(&detail.name_with_owner)
        .bind(&detail.state)
        .bind(detail.is_draft)
        .bind(&detail.author_login)
        .bind(&detail.author_avatar_url)
        .bind(&detail.author_association)
        .bind(&detail.author_org)
        .bind(&detail.author_org_source)
        .bind(&detail.author_org_avatar_url)
        .bind(author_orgs_json)
        .bind(DETAIL_SCHEMA_VERSION)
        .bind(detail.additions)
        .bind(detail.deletions)
        .bind(detail.changed_files)
        .bind(&detail.review_decision)
        .bind(approvers_json)
        .bind(changes_json)
        .bind(reactions_json)
        .bind(detail.comments_count)
        .bind(detail.reviews_count)
        .bind(&detail.last_comment_at)
        .bind(&detail.last_comment_author)
        .bind(&detail.last_activity_kind)
        .bind(&detail.last_activity_at)
        .bind(&detail.last_activity_author)
        .bind(&detail.updated_at)
        .bind(&fetched_at)
        .bind(&detail.head_sha)
        .bind(diff_breakdown_json)
        .execute(&mut *tx)
        .await
        .map_err(to_string)?;
    }
    tx.commit().await.map_err(to_string)
}

async fn resolve_author_pr_stats<F, Fut>(
    pool: &SqlitePool,
    details: &[StoredDetail],
    now: DateTime<Utc>,
    run: &F,
) -> CommandResult<HashMap<AuthorKey, CachedAuthorStats>>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let mut all_keys: Vec<AuthorKey> = Vec::new();
    let mut seen_all = HashSet::new();
    let mut pull_authors: Vec<(String, String, AuthorKey)> = Vec::new();
    let mut seen_pull = HashSet::new();
    for detail in details {
        if !is_searchable_github_login(&detail.author_login) {
            continue;
        }
        let key = (
            detail.name_with_owner.to_ascii_lowercase(),
            detail.author_login.to_ascii_lowercase(),
        );
        if seen_all.insert(key.clone()) {
            all_keys.push(key.clone());
        }
        if detail.kind == "pull" && seen_pull.insert(key.clone()) {
            pull_authors.push((
                detail.name_with_owner.clone(),
                detail.author_login.clone(),
                key,
            ));
        }
    }
    if all_keys.is_empty() {
        return Ok(HashMap::new());
    }

    let mut stats = load_cached_author_stats(pool, &all_keys).await?;
    let stale: Vec<(String, String, AuthorKey)> = pull_authors
        .into_iter()
        .filter(|(_, _, key)| {
            stats.get(key).is_none_or(|entry| {
                now.signed_duration_since(entry.fetched_at) >= author_stats_ttl()
            })
        })
        .take(MAX_AUTHOR_STATS_PER_REQUEST)
        .collect();

    for batch in stale.chunks(AUTHOR_STATS_BATCH_SIZE) {
        let Ok(fetched) = fetch_author_stats_batch(run, batch, now).await else {
            // Search has stricter secondary limits; degrade gracefully without
            // failing the rest of the notification metadata.
            continue;
        };
        if fetched.is_empty() {
            continue;
        }
        store_author_stats(pool, &fetched, now).await?;
        for (key, entry) in fetched {
            stats.insert(key, entry);
        }
    }
    Ok(stats)
}

async fn load_cached_author_stats(
    pool: &SqlitePool,
    keys: &[AuthorKey],
) -> CommandResult<HashMap<AuthorKey, CachedAuthorStats>> {
    let encoded = serde_json::to_string(keys).map_err(to_string)?;
    let rows = sqlx::query(
        r#"
        select repository_key, author_login, pr_count, merged_pr_count, fetched_at
        from github_author_repo_pr_cache
        where (repository_key, author_login) in (
            select json_extract(value, '$[0]'), json_extract(value, '$[1]')
            from json_each($1)
        )
        "#,
    )
    .bind(encoded)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    let mut cached = HashMap::new();
    for row in rows {
        let Some(fetched_at) = parse_rfc3339(row.get::<&str, _>("fetched_at")) else {
            continue;
        };
        cached.insert(
            (row.get("repository_key"), row.get("author_login")),
            CachedAuthorStats {
                pr_count: row.get("pr_count"),
                merged_pr_count: row.get("merged_pr_count"),
                fetched_at,
            },
        );
    }
    Ok(cached)
}

async fn store_author_stats(
    pool: &SqlitePool,
    entries: &[(AuthorKey, CachedAuthorStats)],
    now: DateTime<Utc>,
) -> CommandResult<()> {
    let fetched_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    for ((repository_key, author_login), stats) in entries {
        sqlx::query(
            r#"
            insert into github_author_repo_pr_cache (
                repository_key, author_login, pr_count, merged_pr_count, fetched_at
            )
            values ($1, $2, $3, $4, $5)
            on conflict (repository_key, author_login) do update set
                pr_count = excluded.pr_count,
                merged_pr_count = excluded.merged_pr_count,
                fetched_at = excluded.fetched_at
            "#,
        )
        .bind(repository_key)
        .bind(author_login)
        .bind(stats.pr_count)
        .bind(stats.merged_pr_count)
        .bind(&fetched_at)
        .execute(&mut *tx)
        .await
        .map_err(to_string)?;
    }
    tx.commit().await.map_err(to_string)
}

fn author_stats_query(batch: &[(String, String, AuthorKey)]) -> String {
    let fields = batch
        .iter()
        .enumerate()
        .map(|(index, (repo, login, _))| {
            format!(
                r#"
        t{index}: search(query: "repo:{repo} is:pr author:{login}", type: ISSUE, first: 1) {{ issueCount }}
        m{index}: search(query: "repo:{repo} is:pr is:merged author:{login}", type: ISSUE, first: 1) {{ issueCount }}"#
            )
        })
        .collect::<String>();
    format!("query {{ {fields} }}")
}

async fn fetch_author_stats_batch<F, Fut>(
    run: &F,
    batch: &[(String, String, AuthorKey)],
    now: DateTime<Utc>,
) -> CommandResult<Vec<(AuthorKey, CachedAuthorStats)>>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let output = run(vec![
        "api".to_owned(),
        "graphql".to_owned(),
        "-f".to_owned(),
        format!("query={}", author_stats_query(batch)),
    ])
    .await?;
    let response: Value = parse_json(&output, "GitHub author PR counts")?;
    let Some(data) = response.get("data").and_then(Value::as_object) else {
        return Err("GitHub returned no author PR stats".to_owned());
    };
    let mut results = Vec::new();
    for (index, (_, _, key)) in batch.iter().enumerate() {
        let total = data
            .get(&format!("t{index}"))
            .and_then(|value| value.get("issueCount"))
            .and_then(Value::as_i64);
        let merged = data
            .get(&format!("m{index}"))
            .and_then(|value| value.get("issueCount"))
            .and_then(Value::as_i64);
        if let (Some(pr_count), Some(merged_pr_count)) = (total, merged) {
            results.push((
                key.clone(),
                CachedAuthorStats {
                    pr_count,
                    merged_pr_count,
                    fetched_at: now,
                },
            ));
        }
    }
    Ok(results)
}

fn detail_batch_query(numbers: &[i64]) -> String {
    let fields = numbers
        .iter()
        .map(|number| {
            format!(
                r#"
        n{number}: issueOrPullRequest(number: {number}) {{
            __typename
            ... on PullRequest {{
                number state isDraft updatedAt authorAssociation reviewDecision
                headRefOid additions deletions changedFiles
                files(first: 100) {{ nodes {{ path additions deletions }} }}
                headRepositoryOwner {{ __typename login avatarUrl(size: 32) }}
                author {{
                    login avatarUrl(size: 64)
                    ... on User {{
                        company email
                        organizations(first: 10) {{ nodes {{ login name avatarUrl(size: 32) }} }}
                    }}
                }}
                commits(first: 5) {{
                    nodes {{ commit {{ author {{ email user {{ login }} }} }} }}
                }}
                latestOpinionatedReviews(first: 20) {{
                    nodes {{ state submittedAt author {{ login avatarUrl(size: 64) }} }}
                }}
                reactionGroups {{
                    content
                    reactors {{ totalCount }}
                }}
                comments(last: 1) {{
                    totalCount
                    nodes {{ createdAt author {{ login }} }}
                }}
                reviews(last: 1) {{
                    totalCount
                    nodes {{ state submittedAt author {{ login }} }}
                }}
                timelineItems(last: 1, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, MERGED_EVENT, CLOSED_EVENT]) {{
                    nodes {{
                        __typename
                        ... on IssueComment {{ createdAt author {{ login }} }}
                        ... on PullRequestReview {{ submittedAt state author {{ login }} }}
                        ... on PullRequestCommit {{ commit {{ committedDate author {{ user {{ login }} name }} }} }}
                        ... on ReviewRequestedEvent {{ createdAt actor {{ login }} }}
                        ... on ReadyForReviewEvent {{ createdAt actor {{ login }} }}
                        ... on MergedEvent {{ createdAt actor {{ login }} }}
                        ... on ClosedEvent {{ createdAt actor {{ login }} }}
                    }}
                }}
            }}
            ... on Issue {{
                number state updatedAt authorAssociation
                author {{
                    login avatarUrl(size: 64)
                    ... on User {{
                        company email
                        organizations(first: 10) {{ nodes {{ login name avatarUrl(size: 32) }} }}
                    }}
                }}
                reactionGroups {{
                    content
                    reactors {{ totalCount }}
                }}
                comments(last: 1) {{
                    totalCount
                    nodes {{ createdAt author {{ login }} }}
                }}
            }}
        }}"#
            )
        })
        .collect::<String>();
    format!(
        "query($owner: String!, $name: String!) {{ repository(owner: $owner, name: $name) {{ {fields} }} }}"
    )
}

async fn fetch_detail_batch<F, Fut>(
    run: &F,
    name_with_owner: &str,
    numbers: &[i64],
) -> CommandResult<Vec<(i64, Outcome)>>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    let (owner, name) = name_with_owner
        .split_once('/')
        .ok_or_else(|| "invalid GitHub repository".to_owned())?;
    let output = run(vec![
        "api".to_owned(),
        "graphql".to_owned(),
        "-f".to_owned(),
        format!("owner={owner}"),
        "-f".to_owned(),
        format!("name={name}"),
        "-f".to_owned(),
        format!("query={}", detail_batch_query(numbers)),
    ])
    .await?;
    parse_detail_batch(&output, name_with_owner, numbers)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActorNode {
    login: String,
    #[serde(default)]
    avatar_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorOrganizationNode {
    #[serde(default)]
    login: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    avatar_url: String,
}

#[derive(Deserialize)]
struct AuthorOrganizationsConnection {
    #[serde(default)]
    nodes: Vec<Option<AuthorOrganizationNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorActorNode {
    login: String,
    #[serde(default)]
    avatar_url: String,
    #[serde(default)]
    company: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    organizations: Option<AuthorOrganizationsConnection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadRepositoryOwnerNode {
    #[serde(rename = "__typename", default)]
    typename: String,
    #[serde(default)]
    login: String,
    #[serde(default)]
    avatar_url: String,
}

#[derive(Deserialize)]
struct PullCommitAuthorNode {
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    user: Option<CommitUserNode>,
}

#[derive(Deserialize)]
struct PullCommitInnerNode {
    #[serde(default)]
    author: Option<PullCommitAuthorNode>,
}

#[derive(Deserialize)]
struct PullCommitNode {
    #[serde(default)]
    commit: Option<PullCommitInnerNode>,
}

#[derive(Deserialize)]
struct PullCommitsConnection {
    #[serde(default)]
    nodes: Vec<Option<PullCommitNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpinionatedReviewNode {
    state: String,
    #[serde(default)]
    author: Option<ActorNode>,
}

#[derive(Deserialize)]
struct OpinionatedReviews {
    #[serde(default)]
    nodes: Vec<Option<OpinionatedReviewNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReactorsCount {
    total_count: i64,
}

#[derive(Deserialize)]
struct ReactionGroupNode {
    content: String,
    reactors: ReactorsCount,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommentNode {
    created_at: String,
    #[serde(default)]
    author: Option<ActorNode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommentsConnection {
    total_count: i64,
    #[serde(default)]
    nodes: Vec<Option<CommentNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewNode {
    #[serde(default)]
    submitted_at: Option<String>,
    #[serde(default)]
    author: Option<ActorNode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewsConnection {
    total_count: i64,
    #[serde(default)]
    nodes: Vec<Option<ReviewNode>>,
}

#[derive(Deserialize)]
struct CommitUserNode {
    login: String,
}

#[derive(Deserialize)]
struct CommitAuthorNode {
    #[serde(default)]
    user: Option<CommitUserNode>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitDetailNode {
    #[serde(default)]
    committed_date: String,
    #[serde(default)]
    author: Option<CommitAuthorNode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimelineNode {
    #[serde(rename = "__typename", default)]
    typename: String,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    submitted_at: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    author: Option<ActorNode>,
    #[serde(default)]
    actor: Option<ActorNode>,
    #[serde(default)]
    commit: Option<CommitDetailNode>,
}

#[derive(Deserialize)]
struct TimelineConnection {
    #[serde(default)]
    nodes: Vec<Option<TimelineNode>>,
}

#[derive(Deserialize)]
struct ChangedFileNode {
    path: String,
    additions: i64,
    deletions: i64,
}

#[derive(Deserialize)]
struct ChangedFilesConnection {
    #[serde(default)]
    nodes: Vec<Option<ChangedFileNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DetailNode {
    #[serde(rename = "__typename")]
    typename: String,
    number: i64,
    state: String,
    #[serde(default)]
    is_draft: bool,
    updated_at: String,
    #[serde(default)]
    author: Option<AuthorActorNode>,
    #[serde(default)]
    author_association: String,
    #[serde(default)]
    head_repository_owner: Option<HeadRepositoryOwnerNode>,
    #[serde(default)]
    commits: Option<PullCommitsConnection>,
    #[serde(default)]
    review_decision: Option<String>,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default)]
    additions: Option<i64>,
    #[serde(default)]
    deletions: Option<i64>,
    #[serde(default)]
    changed_files: Option<i64>,
    #[serde(default)]
    files: Option<ChangedFilesConnection>,
    #[serde(default)]
    latest_opinionated_reviews: Option<OpinionatedReviews>,
    #[serde(default)]
    reaction_groups: Vec<ReactionGroupNode>,
    #[serde(default)]
    comments: Option<CommentsConnection>,
    #[serde(default)]
    reviews: Option<ReviewsConnection>,
    #[serde(default)]
    timeline_items: Option<TimelineConnection>,
}

fn summarize_reactions(groups: Vec<ReactionGroupNode>) -> Vec<GithubReactionCount> {
    let mut reactions: Vec<GithubReactionCount> = groups
        .into_iter()
        .filter(|group| group.reactors.total_count > 0)
        .map(|group| GithubReactionCount {
            content: group.content,
            count: group.reactors.total_count,
        })
        .collect();
    reactions.sort_by(|left, right| {
        right
            .count
            .cmp(&left.count)
            .then_with(|| left.content.cmp(&right.content))
    });
    reactions
}

fn pick_latest_comment(
    comments: Option<&CommentsConnection>,
    reviews: Option<&ReviewsConnection>,
) -> (String, String) {
    let comment_candidate = comments
        .and_then(|conn| conn.nodes.iter().rev().find_map(|node| node.as_ref()))
        .map(|node| {
            (
                node.created_at.clone(),
                node.author
                    .as_ref()
                    .map(|author| author.login.clone())
                    .unwrap_or_default(),
            )
        });
    let review_candidate = reviews
        .and_then(|conn| {
            conn.nodes
                .iter()
                .rev()
                .find_map(|node| node.as_ref().filter(|rev| rev.submitted_at.is_some()))
        })
        .and_then(|node| {
            Some((
                node.submitted_at.clone()?,
                node.author
                    .as_ref()
                    .map(|author| author.login.clone())
                    .unwrap_or_default(),
            ))
        });

    match (comment_candidate, review_candidate) {
        (Some(comment), Some(review)) => {
            let comment_dt = parse_rfc3339(&comment.0);
            let review_dt = parse_rfc3339(&review.0);
            if review_dt > comment_dt {
                review
            } else {
                comment
            }
        }
        (Some(comment), None) => comment,
        (None, Some(review)) => review,
        (None, None) => (String::new(), String::new()),
    }
}

fn extract_last_activity(
    timeline: Option<&TimelineConnection>,
    fallback_comment_at: &str,
    fallback_comment_author: &str,
) -> (String, String, String) {
    let node = timeline.and_then(|conn| conn.nodes.iter().rev().find_map(|n| n.as_ref()));
    if let Some(node) = node {
        match node.typename.as_str() {
            "IssueComment" => {
                return (
                    "commented".to_owned(),
                    node.created_at.clone().unwrap_or_default(),
                    node.author
                        .as_ref()
                        .map(|a| a.login.clone())
                        .unwrap_or_default(),
                );
            }
            "PullRequestReview" => {
                let kind = match node.state.as_deref() {
                    Some("APPROVED") => "approved",
                    Some("CHANGES_REQUESTED") => "changes_requested",
                    _ => "reviewed",
                };
                return (
                    kind.to_owned(),
                    node.submitted_at.clone().unwrap_or_default(),
                    node.author
                        .as_ref()
                        .map(|a| a.login.clone())
                        .unwrap_or_default(),
                );
            }
            "PullRequestCommit" => {
                if let Some(commit) = &node.commit {
                    let author = commit
                        .author
                        .as_ref()
                        .and_then(|a| {
                            a.user
                                .as_ref()
                                .map(|u| u.login.clone())
                                .or_else(|| a.name.clone())
                        })
                        .unwrap_or_default();
                    return ("pushed".to_owned(), commit.committed_date.clone(), author);
                }
            }
            "ReviewRequestedEvent" => {
                return (
                    "review_requested".to_owned(),
                    node.created_at.clone().unwrap_or_default(),
                    node.actor
                        .as_ref()
                        .map(|a| a.login.clone())
                        .unwrap_or_default(),
                );
            }
            "ReadyForReviewEvent" => {
                return (
                    "ready".to_owned(),
                    node.created_at.clone().unwrap_or_default(),
                    node.actor
                        .as_ref()
                        .map(|a| a.login.clone())
                        .unwrap_or_default(),
                );
            }
            "MergedEvent" => {
                return (
                    "merged".to_owned(),
                    node.created_at.clone().unwrap_or_default(),
                    node.actor
                        .as_ref()
                        .map(|a| a.login.clone())
                        .unwrap_or_default(),
                );
            }
            "ClosedEvent" => {
                return (
                    "closed".to_owned(),
                    node.created_at.clone().unwrap_or_default(),
                    node.actor
                        .as_ref()
                        .map(|a| a.login.clone())
                        .unwrap_or_default(),
                );
            }
            _ => {}
        }
    }
    if !fallback_comment_at.is_empty() {
        return (
            "commented".to_owned(),
            fallback_comment_at.to_owned(),
            fallback_comment_author.to_owned(),
        );
    }
    (String::new(), String::new(), String::new())
}

const PLACEHOLDER_COMPANIES: &[&str] = &[
    "none",
    "n/a",
    "na",
    "null",
    "nil",
    "-",
    "--",
    "self",
    "self-employed",
    "independent",
    "freelance",
    "freelancer",
    "individual",
    "personal",
    "student",
    "unknown",
];

const FREE_EMAIL_DOMAINS: &[&str] = &[
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "msn.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "yahoo.com",
    "ymail.com",
    "proton.me",
    "protonmail.com",
    "pm.me",
    "fastmail.com",
    "fastmail.fm",
    "qq.com",
    "foxmail.com",
    "163.com",
    "126.com",
    "yeah.net",
    "sina.com",
    "sohu.com",
    "aliyun.com",
    "yandex.ru",
    "yandex.com",
    "mail.ru",
    "gmx.com",
    "gmx.de",
    "gmx.net",
    "web.de",
    "tutanota.com",
    "tuta.io",
    "hey.com",
    "zoho.com",
    "aol.com",
    "duck.com",
    "example.com",
    "example.org",
    "example.net",
    "localhost",
];

const MULTIPART_PUBLIC_SUFFIXES: &[&str] = &[
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.cn", "edu.cn", "org.cn", "net.cn", "gov.cn",
    "ac.cn", "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "com.au", "edu.au", "org.au", "com.br",
    "com.tw", "edu.tw", "org.tw", "com.hk", "edu.hk", "com.sg", "edu.sg", "co.kr", "ac.kr",
    "co.in", "ac.in", "co.il", "ac.il", "co.nz", "ac.nz", "edu.my", "com.my", "com.tr", "edu.tr",
    "co.za", "ac.za",
];

fn clean_company(raw: &str) -> Option<String> {
    let cleaned = raw
        .split_whitespace()
        .map(|token| {
            if let Some(rest) = token.strip_prefix('@') {
                if !rest.is_empty() && !rest.contains('@') {
                    return rest;
                }
            }
            token
        })
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = cleaned
        .trim()
        .trim_matches(|ch: char| ch == ',' || ch == ';')
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if PLACEHOLDER_COMPANIES.contains(&lower.as_str()) {
        return None;
    }
    Some(trimmed.to_owned())
}

fn registrable_domain(domain: &str) -> String {
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() <= 2 {
        return domain.to_owned();
    }
    let last_two = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    if MULTIPART_PUBLIC_SUFFIXES.contains(&last_two.as_str()) && labels.len() >= 3 {
        return format!(
            "{}.{}.{}",
            labels[labels.len() - 3],
            labels[labels.len() - 2],
            labels[labels.len() - 1]
        );
    }
    last_two
}

fn is_free_or_noreply_domain(raw_domain: &str, registrable: &str) -> bool {
    raw_domain == "github.com"
        || raw_domain.ends_with(".github.com")
        || FREE_EMAIL_DOMAINS.contains(&raw_domain)
        || FREE_EMAIL_DOMAINS.contains(&registrable)
}

fn extract_corporate_email_domain(email: &str) -> Option<String> {
    let trimmed = email.trim();
    let (local, raw_domain) = trimmed.split_once('@')?;
    if local.is_empty() || local.contains(char::is_whitespace) {
        return None;
    }
    let local_lower = local.to_ascii_lowercase();
    if local_lower.contains("noreply") || local_lower.ends_with("[bot]") {
        return None;
    }
    let domain = raw_domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if domain.is_empty()
        || !domain.contains('.')
        || domain.starts_with('.')
        || domain.contains("..")
        || !domain
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.')
    {
        return None;
    }
    let registrable = registrable_domain(&domain);
    if is_free_or_noreply_domain(&domain, &registrable) {
        return None;
    }
    Some(registrable)
}

fn extract_pr_commit_email_domain(
    commits: Option<&PullCommitsConnection>,
    author_login: &str,
) -> Option<String> {
    let nodes = commits?.nodes.as_slice();
    // Prefer commits explicitly attributed by GitHub to the PR author.
    for node in nodes.iter().flatten() {
        let Some(author) = node
            .commit
            .as_ref()
            .and_then(|commit| commit.author.as_ref())
        else {
            continue;
        };
        let matches_author = author
            .user
            .as_ref()
            .is_some_and(|user| user.login.eq_ignore_ascii_case(author_login));
        if !matches_author {
            continue;
        }
        if let Some(domain) = author
            .email
            .as_deref()
            .and_then(extract_corporate_email_domain)
        {
            return Some(domain);
        }
    }
    // Fallback for commits made with an unlinked work email (user is null).
    for node in nodes.iter().flatten() {
        let Some(author) = node
            .commit
            .as_ref()
            .and_then(|commit| commit.author.as_ref())
        else {
            continue;
        };
        if author.user.is_some() {
            continue;
        }
        if let Some(domain) = author
            .email
            .as_deref()
            .and_then(extract_corporate_email_domain)
        {
            return Some(domain);
        }
    }
    None
}

struct AuthorOrgEntry {
    login: String,
    name: String,
    avatar_url: String,
}

fn normalize_org_match_key(raw: &str) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn collect_author_org_entries(author: Option<&AuthorActorNode>) -> Vec<AuthorOrgEntry> {
    let Some(nodes) = author
        .and_then(|a| a.organizations.as_ref())
        .map(|orgs| orgs.nodes.as_slice())
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for org in nodes.iter().flatten() {
        let login = org.login.trim();
        if !login.is_empty() && seen.insert(login.to_ascii_lowercase()) {
            out.push(AuthorOrgEntry {
                login: login.to_owned(),
                name: org.name.as_deref().unwrap_or("").trim().to_owned(),
                avatar_url: org.avatar_url.trim().to_owned(),
            });
        }
    }
    out
}

fn match_org_avatar_url(
    candidate: &str,
    entries: &[AuthorOrgEntry],
    head_repository_owner: Option<&HeadRepositoryOwnerNode>,
) -> String {
    let normalized = normalize_org_match_key(candidate);
    if normalized.is_empty() {
        return String::new();
    }
    // For email domains like `inferact.ai` or `risingwave-labs.com`, also compare the host stem.
    let domain_stem = candidate
        .split('.')
        .next()
        .map(normalize_org_match_key)
        .filter(|stem| stem.len() >= 3 && stem != &normalized);

    let matches_key = |value: &str| {
        let key = normalize_org_match_key(value);
        !key.is_empty() && (key == normalized || domain_stem.as_deref() == Some(key.as_str()))
    };

    for entry in entries {
        if entry.avatar_url.is_empty() {
            continue;
        }
        if matches_key(&entry.login) || matches_key(&entry.name) {
            return entry.avatar_url.clone();
        }
    }
    if let Some(fork_owner) = head_repository_owner {
        if fork_owner.typename == "Organization"
            && !fork_owner.avatar_url.trim().is_empty()
            && matches_key(&fork_owner.login)
        {
            return fork_owner.avatar_url.trim().to_owned();
        }
    }
    String::new()
}

fn resolve_author_organization(
    author_login: &str,
    author: Option<&AuthorActorNode>,
    kind: &str,
    name_with_owner: &str,
    head_repository_owner: Option<&HeadRepositoryOwnerNode>,
    commits: Option<&PullCommitsConnection>,
) -> (String, String, String, Vec<String>) {
    if !is_searchable_github_login(author_login) {
        return (String::new(), String::new(), String::new(), Vec::new());
    }
    let org_entries = collect_author_org_entries(author);
    let author_orgs: Vec<String> = org_entries
        .iter()
        .map(|entry| entry.login.clone())
        .collect();
    let repo_owner = name_with_owner.split('/').next().unwrap_or("");

    if let Some(company) = author
        .and_then(|a| a.company.as_deref())
        .and_then(clean_company)
    {
        let avatar_url = match_org_avatar_url(&company, &org_entries, head_repository_owner);
        return (company, "company".to_owned(), avatar_url, author_orgs);
    }
    if kind == "pull" {
        if let Some(domain) = extract_pr_commit_email_domain(commits, author_login) {
            let avatar_url = match_org_avatar_url(&domain, &org_entries, head_repository_owner);
            return (domain, "commit_email".to_owned(), avatar_url, author_orgs);
        }
    }
    if let Some(domain) = author
        .and_then(|a| a.email.as_deref())
        .and_then(extract_corporate_email_domain)
    {
        let avatar_url = match_org_avatar_url(&domain, &org_entries, head_repository_owner);
        return (domain, "profile_email".to_owned(), avatar_url, author_orgs);
    }
    if kind == "pull" {
        if let Some(fork_owner) = head_repository_owner {
            let login = fork_owner.login.trim();
            if fork_owner.typename == "Organization"
                && !login.is_empty()
                && !login.eq_ignore_ascii_case(repo_owner)
            {
                return (
                    login.to_owned(),
                    "fork_org".to_owned(),
                    fork_owner.avatar_url.trim().to_owned(),
                    author_orgs,
                );
            }
        }
    }
    if let Some(org) = org_entries
        .iter()
        .find(|org| !org.login.eq_ignore_ascii_case(repo_owner))
        .or_else(|| org_entries.first())
    {
        return (
            org.login.clone(),
            "public_org".to_owned(),
            org.avatar_url.clone(),
            author_orgs,
        );
    }
    (String::new(), String::new(), String::new(), author_orgs)
}

fn stored_detail(node: DetailNode, name_with_owner: &str) -> Option<StoredDetail> {
    let kind = match node.typename.as_str() {
        "PullRequest" => "pull",
        "Issue" => "issue",
        _ => return None,
    };
    let state = node.state.to_ascii_lowercase();
    let (author_login, author_avatar_url) = match &node.author {
        Some(author) if !author.login.trim().is_empty() => {
            (author.login.clone(), author.avatar_url.clone())
        }
        _ => ("ghost".to_owned(), String::new()),
    };
    let (author_org, author_org_source, author_org_avatar_url, author_orgs) =
        resolve_author_organization(
            &author_login,
            node.author.as_ref(),
            kind,
            name_with_owner,
            node.head_repository_owner.as_ref(),
            node.commits.as_ref(),
        );

    let mut approvers = Vec::new();
    let mut changes_requested_by = Vec::new();
    let mut seen_approvers = HashSet::new();
    let mut seen_changes = HashSet::new();
    if let Some(reviews) = node.latest_opinionated_reviews {
        for review in reviews.nodes.into_iter().flatten() {
            let Some(author) = review.author else {
                continue;
            };
            if author.login.trim().is_empty() {
                continue;
            }
            let summary = GithubActorSummary {
                login: author.login,
                avatar_url: author.avatar_url,
            };
            let key = summary.login.to_ascii_lowercase();
            match review.state.as_str() {
                "APPROVED" => {
                    if seen_approvers.insert(key) {
                        approvers.push(summary);
                    }
                }
                "CHANGES_REQUESTED" => {
                    if seen_changes.insert(key) {
                        changes_requested_by.push(summary);
                    }
                }
                _ => {}
            }
        }
    }

    let comments_count = node.comments.as_ref().map_or(0, |c| c.total_count);
    let reviews_count = node.reviews.as_ref().map_or(0, |r| r.total_count);
    let (last_comment_at, last_comment_author) =
        pick_latest_comment(node.comments.as_ref(), node.reviews.as_ref());
    let (mut last_activity_kind, last_activity_at, last_activity_author) = extract_last_activity(
        node.timeline_items.as_ref(),
        &last_comment_at,
        &last_comment_author,
    );
    if state == "merged" && last_activity_kind == "closed" {
        last_activity_kind = "merged".to_owned();
    }

    Some(StoredDetail {
        name_with_owner: name_with_owner.to_owned(),
        number: node.number,
        kind: kind.to_owned(),
        state,
        is_draft: kind == "pull" && node.is_draft,
        author_login,
        author_avatar_url,
        author_association: node.author_association,
        author_org,
        author_org_source,
        author_org_avatar_url,
        author_orgs,
        additions: (kind == "pull").then_some(node.additions).flatten(),
        deletions: (kind == "pull").then_some(node.deletions).flatten(),
        changed_files: (kind == "pull").then_some(node.changed_files).flatten(),
        diff_breakdown: node.files.filter(|_| kind == "pull").map(|files| {
            diff_breakdown(
                files
                    .nodes
                    .iter()
                    .flatten()
                    .map(|file| (file.path.as_str(), file.additions, file.deletions)),
            )
        }),
        head_sha: if kind == "pull" {
            node.head_ref_oid
        } else {
            String::new()
        },
        review_decision: node.review_decision.unwrap_or_default(),
        approvers,
        changes_requested_by,
        reactions: summarize_reactions(node.reaction_groups),
        comments_count,
        reviews_count,
        last_comment_at,
        last_comment_author,
        last_activity_kind,
        last_activity_at,
        last_activity_author,
        updated_at: node.updated_at,
    })
}

fn parse_detail_batch(
    bytes: &[u8],
    name_with_owner: &str,
    numbers: &[i64],
) -> CommandResult<Vec<(i64, Outcome)>> {
    let response: Value = parse_json(bytes, "GitHub inbox detail batch")?;
    let errors = response
        .get("errors")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let not_found = |path: &[&str]| {
        errors.iter().any(|error| {
            error.get("type").and_then(Value::as_str) == Some("NOT_FOUND")
                && error
                    .get("path")
                    .and_then(Value::as_array)
                    .is_some_and(|actual| {
                        actual.len() == path.len()
                            && actual
                                .iter()
                                .zip(path)
                                .all(|(actual, expected)| actual.as_str() == Some(expected))
                    })
        })
    };
    let first_error = || {
        errors
            .first()
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("GitHub returned no data")
            .chars()
            .take(300)
            .collect::<String>()
    };

    let repository = response
        .pointer("/data/repository")
        .filter(|value| !value.is_null());
    let Some(repository) = repository else {
        if not_found(&["repository"]) {
            return Ok(numbers
                .iter()
                .map(|number| (*number, Outcome::Missing))
                .collect());
        }
        return Err(first_error());
    };

    Ok(numbers
        .iter()
        .map(|number| {
            let alias = format!("n{number}");
            let outcome = match repository.get(&alias).filter(|value| !value.is_null()) {
                None if not_found(&["repository", &alias]) => Outcome::Missing,
                None => Outcome::Failed,
                Some(value) => serde_json::from_value::<DetailNode>(value.clone())
                    .ok()
                    .filter(|node| node.number == *number)
                    .and_then(|node| stored_detail(node, name_with_owner))
                    .map_or(Outcome::Failed, |detail| Outcome::Found(Box::new(detail))),
            };
            (*number, outcome)
        })
        .collect())
}

#[cfg(test)]
mod tests;
