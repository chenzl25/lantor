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
            "headRefOid": "deadbeef1234567890",
            "additions": 412,
            "deletions": 38,
            "changedFiles": 9,
            "files": {"nodes": [
                {"path": "src/queue.rs", "additions": 300, "deletions": 30},
                {"path": "src/tests/queue.rs", "additions": 90, "deletions": 2},
                {"path": "Cargo.lock", "additions": 22, "deletions": 6}
            ]},
            "author": {
                "login": "alice",
                "avatarUrl": "https://avatars.githubusercontent.com/u/1?s=64",
                "company": "@Acme Corp",
                "email": "alice@gmail.com",
                "organizations": {"nodes": [{"login": "org"}, {"login": "acme-hq"}]}
            },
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
    assert_eq!(pr.author_org, "Acme Corp");
    assert_eq!(pr.author_org_source, "company");
    assert_eq!(pr.author_orgs, vec!["org", "acme-hq"]);
    assert_eq!(pr.author_pr_count, Some(14));
    assert_eq!(pr.author_merged_pr_count, Some(11));
    assert_eq!(pr.additions, Some(412));
    assert_eq!(pr.deletions, Some(38));
    assert_eq!(pr.changed_files, Some(9));
    let breakdown = GithubDiffBreakdown {
        files: 3,
        test_files: 1,
        test_additions: 90,
        test_deletions: 2,
        generated_files: 1,
        generated_additions: 22,
        generated_deletions: 6,
    };
    assert_eq!(pr.diff_breakdown.as_ref(), Some(&breakdown));
    assert_eq!(pr.head_sha, "deadbeef1234567890");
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
    assert_eq!(issue.additions, None);
    assert_eq!(issue.deletions, None);
    assert_eq!(issue.changed_files, None);
    assert_eq!(issue.diff_breakdown, None);
    assert_eq!(issue.head_sha, "");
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
    assert_eq!(cached.items[0].author_org, "Acme Corp");
    assert_eq!(cached.items[0].author_org_source, "company");
    assert_eq!(cached.items[0].author_orgs, vec!["org", "acme-hq"]);
    assert_eq!(cached.items[0].additions, Some(412));
    assert_eq!(cached.items[0].deletions, Some(38));
    assert_eq!(cached.items[0].changed_files, Some(9));
    assert_eq!(cached.items[0].diff_breakdown.as_ref(), Some(&breakdown));
    assert_eq!(cached.items[0].head_sha, "deadbeef1234567890");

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
            "author": {
                "login": "alice",
                "avatarUrl": "https://avatars.githubusercontent.com/u/1?s=64",
                "company": "@Acme Corp",
                "email": "alice@gmail.com",
                "organizations": {"nodes": [{"login": "org"}, {"login": "acme-hq"}]}
            },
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
    assert_eq!(inbox.details[0].author_org, "Acme Corp");
    assert_eq!(inbox.details[0].author_org_source, "company");
    assert_eq!(inbox.details[0].author_pr_count, Some(14));
    assert!(!inbox.details[0].stale);

    drop_test_schema(pool, schema).await;
}

#[test]
fn resolves_author_org_across_signals_and_filters_noise() {
    let payload = r#"{
        "data": {"repository": {
            "n1": {
                "__typename": "PullRequest",
                "number": 1,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "CONTRIBUTOR",
                "author": {
                    "login": "alice",
                    "avatarUrl": "",
                    "company": "  @Acme   Labs  ",
                    "email": "alice@other.io",
                    "organizations": {"nodes": [
                        {"login": "org", "name": "Org", "avatarUrl": "https://avatars.githubusercontent.com/u/700?s=32"},
                        {"login": "acme-labs", "name": "Acme Labs", "avatarUrl": "https://avatars.githubusercontent.com/u/701?s=32"}
                    ]}
                },
                "headRepositoryOwner": {"__typename": "Organization", "login": "fork-org"},
                "commits": {"nodes": [{"commit": {"author": {"email": "alice@corp.dev", "user": {"login": "alice"}}}}]}
            },
            "n2": {
                "__typename": "PullRequest",
                "number": 2,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "CONTRIBUTOR",
                "author": {
                    "login": "bob",
                    "avatarUrl": "",
                    "company": "N/A",
                    "email": "",
                    "organizations": {"nodes": [{"login": "hobby-club"}]}
                },
                "commits": {"nodes": [
                    {"commit": {"author": {"email": "reviewer@othercorp.com", "user": {"login": "maintainer"}}}},
                    {"commit": {"author": {"email": "bob@ie.examplecorp.com", "user": {"login": "bob"}}}}
                ]}
            },
            "n3": {
                "__typename": "PullRequest",
                "number": 3,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "CONTRIBUTOR",
                "author": {
                    "login": "carol",
                    "avatarUrl": "",
                    "company": null,
                    "email": "carol@cs.univ.edu.cn",
                    "organizations": {"nodes": []}
                },
                "commits": {"nodes": [
                    {"commit": {"author": {"email": "123+carol@users.noreply.github.com", "user": {"login": "carol"}}}}
                ]}
            },
            "n4": {
                "__typename": "PullRequest",
                "number": 4,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "CONTRIBUTOR",
                "author": {
                    "login": "dave",
                    "avatarUrl": "",
                    "company": null,
                    "email": "dave@gmail.com",
                    "organizations": {"nodes": []}
                },
                "headRepositoryOwner": {"__typename": "Organization", "login": "partner-org", "avatarUrl": "https://avatars.githubusercontent.com/u/704?s=32"},
                "commits": {"nodes": [
                    {"commit": {"author": {"email": "dave@outlook.com", "user": {"login": "dave"}}}}
                ]}
            },
            "n5": {
                "__typename": "PullRequest",
                "number": 5,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "MEMBER",
                "author": {
                    "login": "erin",
                    "avatarUrl": "",
                    "company": null,
                    "email": null,
                    "organizations": {"nodes": [
                        {"login": "org", "avatarUrl": "https://avatars.githubusercontent.com/u/700?s=32"},
                        {"login": "cloud-team", "avatarUrl": "https://avatars.githubusercontent.com/u/705?s=32"}
                    ]}
                },
                "headRepositoryOwner": {"__typename": "Organization", "login": "org"},
                "commits": {"nodes": []}
            },
            "n6": {
                "__typename": "PullRequest",
                "number": 6,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "CONTRIBUTOR",
                "author": {
                    "login": "frank",
                    "avatarUrl": "",
                    "company": null,
                    "email": "",
                    "organizations": {"nodes": []}
                },
                "commits": {"nodes": [
                    {"commit": {"author": {"email": "frank@unlinked-work.ai", "user": null}}}
                ]}
            },
            "n7": {
                "__typename": "PullRequest",
                "number": 7,
                "state": "OPEN",
                "isDraft": false,
                "updatedAt": "2026-12-07T01:00:00Z",
                "authorAssociation": "NONE",
                "author": {
                    "login": "dependabot[bot]",
                    "avatarUrl": "",
                    "company": "GitHub"
                },
                "commits": {"nodes": []}
            }
        }}
    }"#;

    let outcomes =
        parse_detail_batch(payload.as_bytes(), "org/repo", &[1, 2, 3, 4, 5, 6, 7]).unwrap();
    let detail = |num: i64| -> StoredDetail {
        match outcomes.iter().find(|(n, _)| *n == num).unwrap() {
            (_, Outcome::Found(d)) => (**d).clone(),
            _ => panic!("expected Found for #{num}"),
        }
    };

    let d1 = detail(1);
    assert_eq!(d1.author_org, "Acme Labs");
    assert_eq!(d1.author_org_source, "company");
    assert_eq!(
        d1.author_org_avatar_url,
        "https://avatars.githubusercontent.com/u/701?s=32"
    );
    assert_eq!(d1.author_orgs, vec!["org", "acme-labs"]);

    // Placeholder company falls back to matching author's corporate commit email
    // (ignoring other committers and normalizing subdomains).
    let d2 = detail(2);
    assert_eq!(d2.author_org, "examplecorp.com");
    assert_eq!(d2.author_org_source, "commit_email");
    assert_eq!(d2.author_orgs, vec!["hobby-club"]);

    // Noreply commit email falls back to profile email with multi-part TLD preserved.
    let d3 = detail(3);
    assert_eq!(d3.author_org, "univ.edu.cn");
    assert_eq!(d3.author_org_source, "profile_email");

    // Personal email falls back to non-repo organization fork owner.
    let d4 = detail(4);
    assert_eq!(d4.author_org, "partner-org");
    assert_eq!(d4.author_org_source, "fork_org");
    assert_eq!(
        d4.author_org_avatar_url,
        "https://avatars.githubusercontent.com/u/704?s=32"
    );

    // Same-repo org fork is skipped; public org fallback prefers non-repo org.
    let d5 = detail(5);
    assert_eq!(d5.author_org, "cloud-team");
    assert_eq!(d5.author_org_source, "public_org");
    assert_eq!(
        d5.author_org_avatar_url,
        "https://avatars.githubusercontent.com/u/705?s=32"
    );

    // Unlinked commit email (user: null) still resolves when no linked author commit exists.
    let d6 = detail(6);
    assert_eq!(d6.author_org, "unlinked-work.ai");
    assert_eq!(d6.author_org_source, "commit_email");

    // Bots are never assigned an author organization.
    let d7 = detail(7);
    assert_eq!(d7.author_org, "");
    assert_eq!(d7.author_org_source, "");
}

#[tokio::test]
async fn legacy_v1_cached_merged_pr_revalidates_once_to_backfill_author_org() {
    let (pool, schema) = test_pool().await.expect("create test database");
    sqlx::query(
        r#"
        insert into github_inbox_detail_cache (
            repository_key, number, kind, name_with_owner, state, is_draft,
            author_login, author_avatar_url, author_association,
            author_org, author_org_source, author_orgs_json, detail_schema_version,
            review_decision, approvers_json, changes_requested_by_json, reactions_json,
            comments_count, reviews_count, last_comment_at, last_comment_author,
            last_activity_kind, last_activity_at, last_activity_author,
            github_updated_at, fetched_at
        )
        values (
            'org/repo', 101, 'pull', 'org/repo', 'merged', 0,
            'alice', '', 'CONTRIBUTOR',
            '', '', '[]', 1,
            'APPROVED', '[]', '[]', '[]',
            0, 0, '', '',
            'merged', '2026-12-04T10:00:00Z', 'bob',
            '2026-12-04T10:00:00Z', '2026-12-04T10:05:00Z'
        )
        "#,
    )
    .execute(&pool)
    .await
    .unwrap();

    // Even though the PR is merged, schema_version 1 marks it stale so SWR
    // serves it immediately and schedules one backfill refresh.
    let (sync_calls, sync_run) = runner(Vec::new());
    let mut scheduled = Vec::new();
    let swr = lookup_swr_with(
        &pool,
        vec![key("org/repo", 101, Some("2026-12-04T10:00:00Z"))],
        at("2026-12-04T10:06:00Z"),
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
    assert_eq!(swr.items.len(), 1);
    assert!(swr.items[0].stale);
    assert_eq!(scheduled.len(), 1);

    // After backfill runs, schema_version 2 is persisted and the merged PR stays fresh.
    let (_, refresh_run) = runner(vec![Ok(DETAIL_BATCH_FIXTURE), Ok(AUTHOR_STATS_FIXTURE)]);
    let refreshed = lookup_with(
        &pool,
        vec![key("org/repo", 101, Some("2026-12-04T10:00:00Z"))],
        at("2026-12-04T10:06:00Z"),
        &refresh_run,
    )
    .await
    .unwrap();
    assert_eq!(refreshed.items[0].author_org, "Acme Corp");
    assert_eq!(refreshed.items[0].additions, Some(412));
    assert_eq!(refreshed.items[0].deletions, Some(38));
    assert_eq!(refreshed.items[0].changed_files, Some(9));
    assert_eq!(refreshed.items[0].head_sha, "deadbeef1234567890");

    let (no_calls, no_run) = runner(Vec::new());
    let after = lookup_with(
        &pool,
        vec![key("org/repo", 101, Some("2026-12-04T10:00:00Z"))],
        at("2026-12-04T10:07:00Z"),
        &no_run,
    )
    .await
    .unwrap();
    assert!(no_calls.lock().unwrap().is_empty());
    assert_eq!(after.items[0].author_org, "Acme Corp");

    drop_test_schema(pool, schema).await;
}
