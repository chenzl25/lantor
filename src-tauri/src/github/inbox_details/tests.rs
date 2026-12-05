use std::{
    future::{ready, Ready},
    sync::{Arc, Mutex},
};

use super::*;
use crate::test_support::{drop_test_schema, test_pool};

const DETAIL_BATCH_FIXTURE: &str = r#"{
    "data": {"repository": {
        "n101": {
            "__typename": "PullRequest",
            "number": 101,
            "state": "OPEN",
            "isDraft": false,
            "updatedAt": "2026-12-04T10:00:00Z",
            "authorAssociation": "CONTRIBUTOR",
            "reviewDecision": "APPROVED",
            "author": {"login": "alice", "avatarUrl": "https://avatars.githubusercontent.com/u/1?s=64"},
            "latestOpinionatedReviews": {"nodes": [
                {"state": "APPROVED", "submittedAt": "2026-12-04T09:30:00Z", "author": {"login": "bob", "avatarUrl": "https://avatars.githubusercontent.com/u/2?s=64"}},
                {"state": "APPROVED", "submittedAt": "2026-12-04T09:45:00Z", "author": {"login": "carol", "avatarUrl": "https://avatars.githubusercontent.com/u/3?s=64"}}
            ]},
            "reactionGroups": [
                {"content": "THUMBS_UP", "reactors": {"totalCount": 3}},
                {"content": "ROCKET", "reactors": {"totalCount": 1}},
                {"content": "HEART", "reactors": {"totalCount": 0}}
            ],
            "comments": {"totalCount": 4, "nodes": [
                {"createdAt": "2026-12-04T09:20:00Z", "author": {"login": "dave"}}
            ]},
            "reviews": {"totalCount": 2, "nodes": [
                {"state": "APPROVED", "submittedAt": "2026-12-04T09:45:00Z", "author": {"login": "carol"}}
            ]},
            "timelineItems": {"nodes": [
                {"__typename": "PullRequestReview", "submittedAt": "2026-12-04T09:45:00Z", "state": "APPROVED", "author": {"login": "carol"}}
            ]}
        },
        "n102": {
            "__typename": "Issue",
            "number": 102,
            "state": "OPEN",
            "updatedAt": "2026-12-04T08:00:00Z",
            "authorAssociation": "NONE",
            "author": {"login": "eve", "avatarUrl": "https://avatars.githubusercontent.com/u/5?s=64"},
            "reactionGroups": [
                {"content": "EYES", "reactors": {"totalCount": 2}}
            ],
            "comments": {"totalCount": 1, "nodes": [
                {"createdAt": "2026-12-04T07:50:00Z", "author": {"login": "alice"}}
            ]}
        },
        "n999": null
    }},
    "errors": [{"type": "NOT_FOUND", "path": ["repository", "n999"], "message": "Could not resolve"}]
}"#;

const AUTHOR_STATS_FIXTURE: &str = r#"{
    "data": {
        "t0": {"issueCount": 14},
        "m0": {"issueCount": 11}
    }
}"#;

type Calls = Arc<Mutex<Vec<Vec<String>>>>;
type Response = Ready<CommandResult<Vec<u8>>>;

fn runner(
    responses: Vec<CommandResult<&'static str>>,
) -> (Calls, impl Fn(Vec<String>) -> Response) {
    let calls: Calls = Arc::default();
    let responses = Arc::new(Mutex::new(responses.into_iter()));
    let recorded = calls.clone();
    let run = move |args: Vec<String>| {
        recorded.lock().unwrap().push(args);
        let response = responses
            .lock()
            .unwrap()
            .next()
            .expect("unexpected GitHub request");
        ready(response.map(|body| body.as_bytes().to_vec()))
    };
    (calls, run)
}

fn key(name_with_owner: &str, number: i64, updated_at: Option<&str>) -> GithubInboxDetailKey {
    GithubInboxDetailKey {
        name_with_owner: name_with_owner.to_owned(),
        number,
        updated_at: updated_at.map(str::to_owned),
    }
}

fn at(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value)
        .unwrap()
        .with_timezone(&Utc)
}

#[tokio::test]
async fn lookup_fetches_details_and_author_pr_counts_with_caching() {
    let (pool, schema) = test_pool().await.expect("create test database");
    let requests = vec![
        key("Org/Repo", 101, Some("2026-12-04T10:00:00Z")),
        key("org/repo", 102, Some("2026-12-04T08:00:00Z")),
        key("org/repo", 999, None),
    ];

    let (calls, run) = runner(vec![Ok(DETAIL_BATCH_FIXTURE), Ok(AUTHOR_STATS_FIXTURE)]);
    let lookup = lookup_with(&pool, requests.clone(), at("2026-12-04T10:05:00Z"), &run)
        .await
        .unwrap();
    assert_eq!(lookup.error, None);
    assert_eq!(calls.lock().unwrap().len(), 2);
    assert_eq!(lookup.items.len(), 2);

    let pr = lookup.items.iter().find(|item| item.number == 101).unwrap();
    assert_eq!(pr.kind, "pull");
    assert_eq!(pr.author_login, "alice");
    assert_eq!(pr.author_pr_count, Some(14));
    assert_eq!(pr.author_merged_pr_count, Some(11));
    assert_eq!(pr.review_decision, "APPROVED");
    assert_eq!(pr.approvers.len(), 2);
    assert_eq!(pr.approvers[0].login, "bob");
    assert_eq!(pr.reactions.len(), 2);
    assert_eq!(pr.reactions[0].content, "THUMBS_UP");
    assert_eq!(pr.reactions[0].count, 3);
    assert_eq!(pr.comments_count, 4);
    assert_eq!(pr.reviews_count, 2);
    assert_eq!(pr.last_comment_author, "carol");
    assert_eq!(pr.last_comment_at, "2026-12-04T09:45:00Z");
    assert_eq!(pr.last_activity_kind, "approved");
    assert_eq!(pr.last_activity_author, "carol");

    let issue = lookup.items.iter().find(|item| item.number == 102).unwrap();
    assert_eq!(issue.kind, "issue");
    assert_eq!(issue.author_login, "eve");
    assert_eq!(issue.author_pr_count, None);
    assert_eq!(issue.reactions.len(), 1);
    assert_eq!(issue.last_comment_author, "alice");
    assert_eq!(issue.last_activity_kind, "commented");

    // Within TTL and no newer notification updated_at: 0 GitHub calls.
    // Even a hint slightly newer than github_updated_at but older than fetched_at
    // does not trigger redundant refetches.
    let (calls, run) = runner(Vec::new());
    let cached = lookup_with(
        &pool,
        vec![
            key("Org/Repo", 101, Some("2026-12-04T10:02:00Z")),
            key("org/repo", 102, Some("2026-12-04T08:00:00Z")),
            key("org/repo", 999, None),
        ],
        at("2026-12-04T10:10:00Z"),
        &run,
    )
    .await
    .unwrap();
    assert!(calls.lock().unwrap().is_empty());
    assert_eq!(cached.items.len(), 2);
    assert_eq!(cached.items[0].author_pr_count, Some(14));

    // Newer notification updated_at invalidates the PR even within 10 minutes,
    // while author PR counts stay cached for 24 hours (only 1 detail query).
    let (calls, run) = runner(vec![Ok(r#"{"data": {"repository": {
        "n101": {
            "__typename": "PullRequest",
            "number": 101,
            "state": "OPEN",
            "isDraft": false,
            "updatedAt": "2026-12-04T10:11:00Z",
            "authorAssociation": "CONTRIBUTOR",
            "reviewDecision": "CHANGES_REQUESTED",
            "author": {"login": "alice", "avatarUrl": "https://avatars.githubusercontent.com/u/1?s=64"},
            "latestOpinionatedReviews": {"nodes": [
                {"state": "CHANGES_REQUESTED", "submittedAt": "2026-12-04T10:11:00Z", "author": {"login": "bob", "avatarUrl": "https://avatars.githubusercontent.com/u/2?s=64"}}
            ]},
            "reactionGroups": [],
            "comments": {"totalCount": 5, "nodes": [
                {"createdAt": "2026-12-04T10:11:00Z", "author": {"login": "bob"}}
            ]},
            "reviews": {"totalCount": 3, "nodes": []},
            "timelineItems": {"nodes": [
                {"__typename": "IssueComment", "createdAt": "2026-12-04T10:11:00Z", "author": {"login": "bob"}}
            ]}
        }
    }}}"#)]);
    let refreshed = lookup_with(
        &pool,
        vec![key("org/repo", 101, Some("2026-12-04T10:11:00Z"))],
        at("2026-12-04T10:12:00Z"),
        &run,
    )
    .await
    .unwrap();
    assert_eq!(calls.lock().unwrap().len(), 1);
    assert_eq!(refreshed.items[0].review_decision, "CHANGES_REQUESTED");
    assert_eq!(refreshed.items[0].changes_requested_by.len(), 1);
    assert_eq!(refreshed.items[0].author_pr_count, Some(14));

    drop_test_schema(pool, schema).await;
}

#[tokio::test]
async fn author_search_failure_degrades_gracefully() {
    let (pool, schema) = test_pool().await.expect("create test database");
    let (calls, run) = runner(vec![
        Ok(DETAIL_BATCH_FIXTURE),
        Err("secondary rate limit".to_owned()),
    ]);
    let lookup = lookup_with(
        &pool,
        vec![key("org/repo", 101, None)],
        at("2026-12-04T10:05:00Z"),
        &run,
    )
    .await
    .unwrap();
    assert_eq!(calls.lock().unwrap().len(), 2);
    assert_eq!(lookup.error, None);
    assert_eq!(lookup.items.len(), 1);
    assert_eq!(lookup.items[0].author_login, "alice");
    assert_eq!(lookup.items[0].author_pr_count, None);

    drop_test_schema(pool, schema).await;
}

#[test]
fn bot_and_ghost_logins_skip_author_search() {
    assert!(is_searchable_github_login("chenzl25"));
    assert!(is_searchable_github_login("alice-dev"));
    assert!(!is_searchable_github_login("ghost"));
    assert!(!is_searchable_github_login("dependabot[bot]"));
    assert!(!is_searchable_github_login(""));
    assert!(!is_searchable_github_login("bad login"));
}

#[tokio::test]
async fn cached_snapshot_returns_local_details_with_staleness_and_zero_network() {
    let (pool, schema) = test_pool().await.expect("create test database");
    let (calls, run) = runner(vec![Ok(DETAIL_BATCH_FIXTURE), Ok(AUTHOR_STATS_FIXTURE)]);
    lookup_with(
        &pool,
        vec![
            key("org/repo", 101, Some("2026-12-04T10:00:00Z")),
            key("org/repo", 102, Some("2026-12-04T08:00:00Z")),
            key("org/repo", 999, None),
        ],
        at("2026-12-04T10:05:00Z"),
        &run,
    )
    .await
    .unwrap();
    assert_eq!(calls.lock().unwrap().len(), 2);

    // Within 10 min TTL: both cached entries are fresh (missing #999 omitted).
    let fresh = load_cached_details_snapshot(
        &pool,
        vec![
            key("org/repo", 101, Some("2026-12-04T10:00:00Z")),
            key("org/repo", 102, Some("2026-12-04T08:00:00Z")),
            key("org/repo", 999, None),
        ],
        at("2026-12-04T10:10:00Z"),
    )
    .await
    .unwrap();
    assert_eq!(fresh.len(), 2);
    assert!(fresh.iter().all(|detail| !detail.stale));
    assert_eq!(fresh[0].author_pr_count, Some(14));

    // Past 10 min open TTL (10:20) or with newer updated_at hint: still returns
    // cached data immediately, marked stale so the client can revalidate.
    let stale = load_cached_details_snapshot(
        &pool,
        vec![
            key("org/repo", 101, Some("2026-12-04T10:00:00Z")),
            key("org/repo", 102, Some("2026-12-04T10:06:00Z")),
        ],
        at("2026-12-04T10:20:00Z"),
    )
    .await
    .unwrap();
    assert_eq!(stale.len(), 2);
    assert!(stale.iter().all(|detail| detail.stale));

    drop_test_schema(pool, schema).await;
}

#[tokio::test]
async fn swr_lookup_returns_cached_items_immediately_and_schedules_background_refresh() {
    let (pool, schema) = test_pool().await.expect("create test database");
    let (_, seed_run) = runner(vec![Ok(DETAIL_BATCH_FIXTURE), Ok(AUTHOR_STATS_FIXTURE)]);
    lookup_with(
        &pool,
        vec![key("org/repo", 101, Some("2026-12-04T10:00:00Z"))],
        at("2026-12-04T10:05:00Z"),
        &seed_run,
    )
    .await
    .unwrap();

    // At 10:20, #101 is stale and #202 is a cold miss. SWR returns cached #101
    // immediately without invoking synchronous `run` and schedules both in background.
    let (sync_calls, sync_run) = runner(Vec::new());
    let mut scheduled = Vec::new();
    let swr = lookup_swr_with(
        &pool,
        vec![
            key("org/repo", 101, Some("2026-12-04T10:00:00Z")),
            key("org/repo", 202, Some("2026-12-04T10:15:00Z")),
        ],
        at("2026-12-04T10:20:00Z"),
        &sync_run,
        |refresh_needed| {
            scheduled = refresh_needed;
            true
        },
    )
    .await
    .unwrap();

    assert!(sync_calls.lock().unwrap().is_empty());
    assert!(swr.revalidating);
    assert_eq!(swr.error, None);
    assert_eq!(swr.items.len(), 1);
    assert_eq!(swr.items[0].number, 101);
    assert!(swr.items[0].stale);
    let scheduled_numbers: Vec<i64> = scheduled.iter().map(|k| k.number).collect();
    assert_eq!(scheduled_numbers, vec![101, 202]);

    // Pure cold miss (0 cached items in batch): fetches synchronously in one round-trip.
    let (cold_calls, cold_run) = runner(vec![Ok(DETAIL_BATCH_FIXTURE), Ok(AUTHOR_STATS_FIXTURE)]);
    let mut cold_scheduled = false;
    let cold = lookup_swr_with(
        &pool,
        vec![key("org/other", 101, Some("2026-12-04T10:00:00Z"))],
        at("2026-12-04T10:20:00Z"),
        &cold_run,
        |_| {
            cold_scheduled = true;
            true
        },
    )
    .await
    .unwrap();
    assert!(!cold_scheduled);
    assert!(!cold.revalidating);
    assert_eq!(cold_calls.lock().unwrap().len(), 2);
    assert_eq!(cold.items.len(), 1);
    assert!(!cold.items[0].stale);

    drop_test_schema(pool, schema).await;
}

#[tokio::test]
async fn load_github_inbox_inlines_cached_details() {
    let (pool, schema) = test_pool().await.expect("create test database");
    sqlx::query(
        r#"
        insert into github_inbox_state (id, enabled, account_login, synced_at)
        values (1, 1, 'octo', '2026-12-04T10:05:00Z')
        on conflict(id) do update set enabled = 1, account_login = 'octo'
        "#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"
        insert into github_inbox_threads (
            thread_id, repository, subject_type, title, number, url, reason, unread, github_updated_at
        )
        values (
            '101', 'org/repo', 'PullRequest', 'External merge sort', 101,
            'https://github.com/org/repo/pull/101', 'review_requested', 1, '2026-12-04T10:00:00Z'
        )
        "#,
    )
    .execute(&pool)
    .await
    .unwrap();

    let (_, run) = runner(vec![Ok(DETAIL_BATCH_FIXTURE), Ok(AUTHOR_STATS_FIXTURE)]);
    lookup_with(
        &pool,
        vec![key("org/repo", 101, Some("2026-12-04T10:00:00Z"))],
        Utc::now(),
        &run,
    )
    .await
    .unwrap();

    let inbox = crate::github::load_github_inbox(&pool).await.unwrap();
    assert_eq!(inbox.items.len(), 1);
    assert_eq!(inbox.details.len(), 1);
    assert_eq!(inbox.details[0].number, 101);
    assert_eq!(inbox.details[0].author_login, "alice");
    assert_eq!(inbox.details[0].author_pr_count, Some(14));
    assert!(!inbox.details[0].stale);

    drop_test_schema(pool, schema).await;
}
