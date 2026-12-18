//! On-demand lookup for any GitHub PR or issue by repository + number so users
//! can inspect and start standard Lantor agent reviews for PRs/issues outside
//! their personal review-request or notification queues.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use super::{
    decorate_issues, decorate_review_requests, github_binding_from_row, parse_json, run_github_cli,
    summarize_checks, GithubActorCli, GithubCheckSummary, GithubIssue, GithubIssueCli,
    GithubIssueSnapshot, GithubLabel, GithubPullRequest, GithubPullRequestCli,
    GithubPullRequestSnapshot, GithubRepositoryBinding, GithubStatusCheckCli,
};
use crate::app::{to_string, CommandResult};

const LOOKUP_QUERY: &str = r#"
query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
        nameWithOwner
        issueOrPullRequest(number: $number) {
            __typename
            ... on PullRequest {
                number
                title
                url
                author { login }
                isDraft
                state
                updatedAt
                headRefOid
                commits(last: 1) {
                    nodes {
                        commit {
                            oid
                            statusCheckRollup {
                                contexts(first: 100) {
                                    nodes {
                                        __typename
                                        ... on CheckRun { name status conclusion }
                                        ... on StatusContext { context state }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            ... on Issue {
                number
                title
                url
                author { login }
                assignees(first: 20) { nodes { login } }
                labels(first: 20) { nodes { name color } }
                comments { totalCount }
                state
                createdAt
                updatedAt
            }
        }
    }
}
"#;

#[derive(Debug, Clone, Serialize)]
pub(crate) struct GithubResourceLookupResult {
    pub(crate) kind: String,
    pub(crate) repository: String,
    pub(crate) channel_id: Option<Uuid>,
    pub(crate) channel_name: Option<String>,
    pub(crate) pull_request: Option<GithubPullRequest>,
    pub(crate) issue: Option<GithubIssue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LookupCheckContexts {
    #[serde(default)]
    nodes: Vec<GithubStatusCheckCli>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LookupCheckRollup {
    contexts: LookupCheckContexts,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LookupCommit {
    status_check_rollup: Option<LookupCheckRollup>,
}

#[derive(Deserialize)]
struct LookupCommitNode {
    commit: LookupCommit,
}

#[derive(Deserialize)]
struct LookupCommits {
    #[serde(default)]
    nodes: Vec<LookupCommitNode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LookupPullNode {
    number: i64,
    title: String,
    url: String,
    author: Option<GithubActorCli>,
    is_draft: bool,
    state: String,
    updated_at: String,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default)]
    commits: Option<LookupCommits>,
}

#[derive(Deserialize)]
struct LookupActorConnection {
    #[serde(default)]
    nodes: Vec<GithubActorCli>,
}

#[derive(Deserialize)]
struct LookupLabelConnection {
    #[serde(default)]
    nodes: Vec<GithubLabel>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LookupCommentCount {
    #[serde(default)]
    total_count: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LookupIssueNode {
    number: i64,
    title: String,
    url: String,
    author: Option<GithubActorCli>,
    #[serde(default)]
    assignees: Option<LookupActorConnection>,
    #[serde(default)]
    labels: Option<LookupLabelConnection>,
    #[serde(default)]
    comments: Option<LookupCommentCount>,
    state: String,
    created_at: String,
    updated_at: String,
}

enum ParsedLookupResource {
    Pull {
        repository: String,
        pull: GithubPullRequestCli,
        checks: GithubCheckSummary,
    },
    Issue {
        repository: String,
        issue: GithubIssueCli,
    },
}

fn valid_repo_segment(segment: &str) -> bool {
    let mut chars = segment.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn parse_repository_parts(raw: &str) -> CommandResult<(String, String)> {
    let trimmed = raw.trim().trim_matches('/');
    let mut parts = trimmed.split('/');
    let Some(owner) = parts.next() else {
        return Err("invalid GitHub repository name".to_owned());
    };
    let Some(name) = parts.next() else {
        return Err("GitHub repository must be in owner/repo form".to_owned());
    };
    if parts.next().is_some() || !valid_repo_segment(owner) || !valid_repo_segment(name) {
        return Err("invalid GitHub repository name".to_owned());
    }
    Ok((owner.to_owned(), name.to_owned()))
}

async fn resolve_target_binding(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
    repository: Option<&str>,
) -> CommandResult<(Option<(GithubRepositoryBinding, String)>, String, String)> {
    if let Some(raw_repo) = repository.map(str::trim).filter(|s| !s.is_empty()) {
        let (owner, name) = parse_repository_parts(raw_repo)?;
        let canonical = format!("{owner}/{name}");
        let row = sqlx::query(
            r#"
            select
                r.channel_id, r.repository_id, r.name_with_owner, r.url, r.local_path,
                r.account_login, r.review_login, r.review_queue_synced_at, r.issue_queue_synced_at,
                r.created_at, r.updated_at, c.name as channel_name
            from channel_github_repositories r
            join channels c on c.id = r.channel_id
            where lower(r.name_with_owner) = lower($1)
            order by case when $2 is not null and r.channel_id = $2 then 0 else 1 end,
                     r.created_at asc
            limit 1
            "#,
        )
        .bind(&canonical)
        .bind(channel_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
        if let Some(row) = row {
            let binding = github_binding_from_row(&row);
            let channel_name: String = row.get("channel_name");
            let (bound_owner, bound_name) = parse_repository_parts(&binding.name_with_owner)?;
            return Ok((Some((binding, channel_name)), bound_owner, bound_name));
        }
        return Ok((None, owner, name));
    }

    let Some(channel_id) = channel_id else {
        return Err("specify a GitHub repository or channel".to_owned());
    };
    let row = sqlx::query(
        r#"
        select
            r.channel_id, r.repository_id, r.name_with_owner, r.url, r.local_path,
            r.account_login, r.review_login, r.review_queue_synced_at, r.issue_queue_synced_at,
            r.created_at, r.updated_at, c.name as channel_name
        from channel_github_repositories r
        join channels c on c.id = r.channel_id
        where r.channel_id = $1
        "#,
    )
    .bind(channel_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    let Some(row) = row else {
        return Err("channel has no GitHub repository binding".to_owned());
    };
    let binding = github_binding_from_row(&row);
    let channel_name: String = row.get("channel_name");
    let (owner, name) = parse_repository_parts(&binding.name_with_owner)?;
    Ok((Some((binding, channel_name)), owner, name))
}

fn parse_lookup_response(
    bytes: &[u8],
    requested_repo: &str,
    number: i64,
) -> CommandResult<ParsedLookupResource> {
    let response: Value = parse_json(bytes, "GitHub resource lookup")?;
    let repository = response
        .pointer("/data/repository")
        .and_then(Value::as_object);
    let resource = repository
        .and_then(|repo| repo.get("issueOrPullRequest"))
        .filter(|value| !value.is_null());

    if let Some(resource) = resource {
        let canonical_repo = repository
            .and_then(|repo| repo.get("nameWithOwner"))
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .unwrap_or(requested_repo)
            .to_owned();
        let typename = resource
            .get("__typename")
            .and_then(Value::as_str)
            .unwrap_or("");
        return match typename {
            "PullRequest" => {
                let mut node: LookupPullNode =
                    serde_json::from_value(resource.clone()).map_err(|err| {
                        format!("failed to parse GitHub pull request #{number}: {err}")
                    })?;
                if node.number != number {
                    return Err("GitHub returned an unexpected pull request".to_owned());
                }
                let check_nodes = node
                    .commits
                    .take()
                    .and_then(|mut commits| commits.nodes.pop())
                    .and_then(|last| last.commit.status_check_rollup)
                    .map(|rollup| rollup.contexts.nodes)
                    .unwrap_or_default();
                let checks = summarize_checks(&check_nodes);
                let pull = GithubPullRequestCli {
                    number: node.number,
                    title: node.title,
                    url: node.url,
                    author: node.author,
                    is_draft: node.is_draft,
                    state: node.state,
                    updated_at: node.updated_at,
                    head_ref_oid: node.head_ref_oid,
                    status_check_rollup: check_nodes,
                };
                Ok(ParsedLookupResource::Pull {
                    repository: canonical_repo,
                    pull,
                    checks,
                })
            }
            "Issue" => {
                let node: LookupIssueNode = serde_json::from_value(resource.clone())
                    .map_err(|err| format!("failed to parse GitHub issue #{number}: {err}"))?;
                if node.number != number {
                    return Err("GitHub returned an unexpected issue".to_owned());
                }
                let issue = GithubIssueCli {
                    number: node.number,
                    title: node.title,
                    url: node.url,
                    author: node.author,
                    assignees: node.assignees.map(|conn| conn.nodes).unwrap_or_default(),
                    labels: node.labels.map(|conn| conn.nodes).unwrap_or_default(),
                    state: node.state,
                    created_at: node.created_at,
                    updated_at: node.updated_at,
                    comments_count: node.comments.map(|c| c.total_count).unwrap_or(0),
                };
                Ok(ParsedLookupResource::Issue {
                    repository: canonical_repo,
                    issue,
                })
            }
            other => Err(format!(
                "GitHub returned unsupported resource type '{other}' for {requested_repo}#{number}"
            )),
        };
    }

    if let Some(errors) = response.get("errors").and_then(Value::as_array) {
        let not_found = errors.iter().any(|err| {
            err.get("type").and_then(Value::as_str) == Some("NOT_FOUND")
                || err
                    .get("message")
                    .and_then(Value::as_str)
                    .is_some_and(|msg| msg.contains("Could not resolve to"))
        });
        if not_found {
            return Err(format!("{requested_repo}#{number} was not found on GitHub"));
        }
        if let Some(message) = errors
            .first()
            .and_then(|err| err.get("message"))
            .and_then(Value::as_str)
            .filter(|msg| !msg.trim().is_empty())
        {
            return Err(message.trim().to_owned());
        }
    }

    Err(format!("{requested_repo}#{number} was not found on GitHub"))
}

pub(crate) async fn lookup_github_resource(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
    repository: Option<&str>,
    number: i64,
) -> CommandResult<GithubResourceLookupResult> {
    lookup_github_resource_with(pool, channel_id, repository, number, run_github_cli).await
}

async fn lookup_github_resource_with<F, Fut>(
    pool: &SqlitePool,
    channel_id: Option<Uuid>,
    repository: Option<&str>,
    number: i64,
    run: F,
) -> CommandResult<GithubResourceLookupResult>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = CommandResult<Vec<u8>>>,
{
    if number <= 0 {
        return Err("GitHub pull request or issue number must be positive".to_owned());
    }
    let (target_binding, owner, name) =
        resolve_target_binding(pool, channel_id, repository).await?;
    let requested_repo = format!("{owner}/{name}");
    let output = run(vec![
        "api".to_owned(),
        "graphql".to_owned(),
        "-f".to_owned(),
        format!("owner={owner}"),
        "-f".to_owned(),
        format!("name={name}"),
        "-F".to_owned(),
        format!("number={number}"),
        "-f".to_owned(),
        format!("query={LOOKUP_QUERY}"),
    ])
    .await?;

    let parsed = parse_lookup_response(&output, &requested_repo, number)?;
    match parsed {
        ParsedLookupResource::Pull {
            repository,
            pull,
            checks,
        } => {
            if let Some((binding, channel_name)) = target_binding {
                let cached_review_requested: Option<bool> = sqlx::query_scalar(
                    r#"
                    select is_review_requested
                    from github_review_request_cache
                    where channel_id = $1
                      and repository_id = $2
                      and review_login = $3
                      and pull_number = $4
                    "#,
                )
                .bind(binding.channel_id)
                .bind(&binding.repository_id)
                .bind(&binding.review_login)
                .bind(pull.number)
                .fetch_optional(pool)
                .await
                .map_err(to_string)?;
                let is_authored = pull
                    .author
                    .as_ref()
                    .is_some_and(|author| author.login.eq_ignore_ascii_case(&binding.review_login));
                let snapshot = GithubPullRequestSnapshot {
                    pull_request: pull,
                    checks,
                    is_review_requested: cached_review_requested.unwrap_or(false),
                    is_authored,
                };
                let decorated = decorate_review_requests(pool, &binding, vec![snapshot]).await?;
                Ok(GithubResourceLookupResult {
                    kind: "pull".to_owned(),
                    repository,
                    channel_id: Some(binding.channel_id),
                    channel_name: Some(channel_name),
                    pull_request: decorated.into_iter().next(),
                    issue: None,
                })
            } else {
                let pull_request = GithubPullRequest {
                    number: pull.number,
                    title: pull.title,
                    url: pull.url,
                    author_login: pull
                        .author
                        .map(|author| author.login)
                        .unwrap_or_else(|| "ghost".to_owned()),
                    is_draft: pull.is_draft,
                    state: pull.state,
                    updated_at: pull.updated_at,
                    head_sha: pull.head_ref_oid,
                    checks,
                    is_review_requested: false,
                    is_authored: false,
                    linked_thread_root_id: None,
                    linked_task_id: None,
                    linked_task_number: None,
                    linked_task_status: None,
                    linked_assignee_id: None,
                    linked_assignee_name: None,
                    review_anchor_sha: None,
                    review_is_stale: false,
                    review_commits_ahead: None,
                };
                Ok(GithubResourceLookupResult {
                    kind: "pull".to_owned(),
                    repository,
                    channel_id: None,
                    channel_name: None,
                    pull_request: Some(pull_request),
                    issue: None,
                })
            }
        }
        ParsedLookupResource::Issue { repository, issue } => {
            if let Some((binding, channel_name)) = target_binding {
                let is_related =
                    issue.author.as_ref().is_some_and(|author| {
                        author.login.eq_ignore_ascii_case(&binding.review_login)
                    }) || issue
                        .assignees
                        .iter()
                        .any(|assignee| assignee.login.eq_ignore_ascii_case(&binding.review_login));
                let snapshot = GithubIssueSnapshot { issue, is_related };
                let decorated = decorate_issues(pool, &binding, vec![snapshot]).await?;
                Ok(GithubResourceLookupResult {
                    kind: "issue".to_owned(),
                    repository,
                    channel_id: Some(binding.channel_id),
                    channel_name: Some(channel_name),
                    pull_request: None,
                    issue: decorated.into_iter().next(),
                })
            } else {
                let issue_item = GithubIssue {
                    number: issue.number,
                    title: issue.title,
                    url: issue.url,
                    author_login: issue
                        .author
                        .map(|author| author.login)
                        .unwrap_or_else(|| "ghost".to_owned()),
                    assignee_logins: issue
                        .assignees
                        .into_iter()
                        .map(|assignee| assignee.login)
                        .collect(),
                    labels: issue.labels,
                    state: issue.state,
                    created_at: issue.created_at,
                    updated_at: issue.updated_at,
                    comments_count: issue.comments_count,
                    is_related: false,
                    linked_thread_root_id: None,
                    linked_task_id: None,
                    linked_task_number: None,
                    linked_task_status: None,
                    linked_assignee_id: None,
                    linked_assignee_name: None,
                };
                Ok(GithubResourceLookupResult {
                    kind: "issue".to_owned(),
                    repository,
                    channel_id: None,
                    channel_name: None,
                    pull_request: None,
                    issue: Some(issue_item),
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{
        drop_test_schema, insert_test_agent, insert_test_channel, test_pool,
    };

    #[tokio::test]
    async fn lookup_resolves_bound_pr_cross_channel_and_surfaces_existing_link(
    ) -> Result<(), String> {
        let Some((pool, schema)) = test_pool().await else {
            return Ok(());
        };
        let result = async {
            let vllm_channel = insert_test_channel(&pool, "vllm-dev").await?;
            let lantor_channel = insert_test_channel(&pool, "lantor-dev").await?;
            let agent_id = insert_test_agent(&pool, "Hancock").await?;
            sqlx::query(
                r#"
                insert into channel_github_repositories (
                    channel_id, repository_id, name_with_owner, url, local_path,
                    account_login, review_login
                )
                values ($1, 'R_vllm', 'vllm-project/vllm', 'https://github.com/vllm-project/vllm', '', 'chenzl25', 'chenzl25')
                "#,
            )
            .bind(vllm_channel)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

            let graphql_pr = serde_json::json!({
                "data": {
                    "repository": {
                        "nameWithOwner": "vllm-project/vllm",
                        "issueOrPullRequest": {
                            "__typename": "PullRequest",
                            "number": 71360,
                            "title": "[Frontend] Honor startup and gRPC video sampling settings",
                            "url": "https://github.com/vllm-project/vllm/pull/71360",
                            "author": { "login": "krishung5" },
                            "isDraft": false,
                            "state": "OPEN",
                            "updatedAt": "2026-12-16T02:20:15Z",
                            "headRefOid": "newheadsha999",
                            "commits": {
                                "nodes": [{
                                    "commit": {
                                        "oid": "newheadsha999",
                                        "statusCheckRollup": {
                                            "contexts": {
                                                "nodes": [{
                                                    "__typename": "CheckRun",
                                                    "name": "ci",
                                                    "status": "COMPLETED",
                                                    "conclusion": "SUCCESS"
                                                }]
                                            }
                                        }
                                    }
                                }]
                            }
                        }
                    }
                }
            });
            let payload = serde_json::to_vec(&graphql_pr).map_err(|err| err.to_string())?;

            // Looking up vllm#71360 while sitting in #lantor-dev resolves to #vllm-dev.
            let unlinked = lookup_github_resource_with(
                &pool,
                Some(lantor_channel),
                Some("vllm-project/vllm"),
                71360,
                |_| {
                    let bytes = payload.clone();
                    async move { Ok(bytes) }
                },
            )
            .await?;
            assert_eq!(unlinked.kind, "pull");
            assert_eq!(unlinked.channel_id, Some(vllm_channel));
            assert_eq!(unlinked.channel_name.as_deref(), Some("vllm-dev"));
            let pr = unlinked.pull_request.as_ref().ok_or("pull request missing")?;
            assert_eq!(pr.number, 71360);
            assert_eq!(pr.author_login, "krishung5");
            assert_eq!(pr.checks.status, "success");
            assert!(pr.linked_thread_root_id.is_none());

            // Create a review task for an older head SHA and verify lookup surfaces the link + staleness.
            let binding = super::super::load_github_binding(&pool, vllm_channel)
                .await?
                .ok_or("binding missing")?;
            let detail = super::super::GithubPullRequestDetail {
                number: 71360,
                title: "[Frontend] Honor startup and gRPC video sampling settings".to_owned(),
                url: "https://github.com/vllm-project/vllm/pull/71360".to_owned(),
                state: "OPEN".to_owned(),
                head_ref_oid: "oldheadsha111".to_owned(),
                base_ref_name: "main".to_owned(),
                author: Some(GithubActorCli {
                    login: "krishung5".to_owned(),
                }),
                is_draft: false,
                updated_at: "2026-12-16T02:20:15Z".to_owned(),
            };
            let created = super::super::create_github_review_task_record(
                &pool,
                vllm_channel,
                agent_id,
                &binding,
                &detail,
                None,
            )
            .await?;
            // Ad-hoc PR is immediately cached so Linked queue shows it without waiting for refresh.
            let cached_count: i64 = sqlx::query_scalar(
                "select count(*) from github_review_request_cache where channel_id = $1 and pull_number = 71360",
            )
            .bind(vllm_channel)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(cached_count, 1);

            let linked = lookup_github_resource_with(
                &pool,
                Some(vllm_channel),
                None,
                71360,
                |_| {
                    let bytes = payload.clone();
                    async move { Ok(bytes) }
                },
            )
            .await?;
            let linked_pr = linked.pull_request.as_ref().ok_or("linked pr missing")?;
            assert_eq!(linked_pr.linked_thread_root_id, Some(created.thread_root_id));
            assert_eq!(linked_pr.review_anchor_sha.as_deref(), Some("oldheadsha111"));
            assert!(linked_pr.review_is_stale);

            // Unbound repo still returns PR metadata with channel_id = None.
            let unbound = lookup_github_resource_with(
                &pool,
                None,
                Some("other/repo"),
                71360,
                |_| {
                    let bytes = payload.clone();
                    async move { Ok(bytes) }
                },
            )
            .await?;
            assert_eq!(unbound.channel_id, None);
            assert!(unbound.pull_request.is_some());

            // Missing PR returns a friendly NOT_FOUND error.
            let not_found_bytes = serde_json::to_vec(&serde_json::json!({
                "data": { "repository": { "nameWithOwner": "vllm-project/vllm", "issueOrPullRequest": null } },
                "errors": [{ "type": "NOT_FOUND", "message": "Could not resolve to an issue or pull request with the number of 999999." }]
            }))
            .map_err(|err| err.to_string())?;
            let err = lookup_github_resource_with(
                &pool,
                Some(vllm_channel),
                None,
                999999,
                |_| {
                    let bytes = not_found_bytes.clone();
                    async move { Ok(bytes) }
                },
            )
            .await
            .expect_err("missing PR should return error");
            assert!(err.contains("was not found on GitHub"), "unexpected error: {err}");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result
    }
}
