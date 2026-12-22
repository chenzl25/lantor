use std::future::Future;

use serde::Deserialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::{
    agent_work_dispatch::{dispatch_task_assignment_to_agent, dispatch_task_followup_to_agent},
    app::{to_string, CommandResult},
    channels::add_agent_to_channel,
    github::{
        bind_github_repository_in_pool, create_github_issue_task_record,
        create_github_review_task_record, github_account, load_cached_github_channel_overview,
        load_existing_github_issue_task, load_existing_github_review_task, load_github_binding,
        load_github_commits_ahead, load_github_issue, load_github_issue_cli,
        load_github_pull_request, load_github_review_task_context,
        lookup_github_resource as lookup_github_resource_in_pool,
        mark_github_review_attention_read as mark_github_review_attention_read_in_pool,
        refresh_github_channel_overview, refresh_github_issue_overview,
        rereview_github_review_task_record, GithubChannelOverview, GithubIssueDetail,
        GithubIssueTaskResult, GithubPullRequestDetail, GithubRepositoryBinding,
        GithubRereviewTaskResult, GithubResourceLookupResult, GithubReviewTaskResult,
    },
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubChannelRequest {
    pub(crate) channel_id: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BindGithubRepositoryRequest {
    pub(crate) channel_id: Uuid,
    pub(crate) repository: String,
    #[serde(default)]
    pub(crate) local_path: Option<String>,
    #[serde(default)]
    pub(crate) review_login: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateGithubReviewTaskRequest {
    pub(crate) channel_id: Uuid,
    pub(crate) pull_number: i64,
    pub(crate) agent_id: Uuid,
    #[serde(default)]
    pub(crate) focus: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RereviewGithubPullRequestRequest {
    pub(crate) channel_id: Uuid,
    pub(crate) pull_number: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubIssueRequest {
    pub(crate) channel_id: Uuid,
    pub(crate) issue_number: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateGithubIssueTaskRequest {
    pub(crate) channel_id: Uuid,
    pub(crate) issue_number: i64,
    pub(crate) agent_id: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubInboxThreadRequest {
    pub(crate) thread_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubInboxRepositoryRequest {
    pub(crate) repository: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetGithubReferenceAliasRequest {
    pub(crate) channel_id: Uuid,
    pub(crate) alias: String,
}

pub(crate) async fn load_github_references(
    pool: &SqlitePool,
) -> CommandResult<crate::github::GithubReferences> {
    crate::github::load_github_references(pool).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LookupGithubReferencesRequest {
    pub(crate) references: Vec<crate::github::GithubReferenceKey>,
}

pub(crate) async fn lookup_github_references(
    pool: &SqlitePool,
    request: LookupGithubReferencesRequest,
) -> CommandResult<crate::github::GithubReferenceLookup> {
    crate::github::lookup_github_reference_states(pool, request.references).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LookupGithubInboxDetailsRequest {
    pub(crate) items: Vec<crate::github::GithubInboxDetailKey>,
    #[serde(default)]
    pub(crate) stale_while_revalidate: bool,
}

pub(crate) async fn lookup_github_inbox_details(
    pool: &SqlitePool,
    request: LookupGithubInboxDetailsRequest,
) -> CommandResult<crate::github::GithubInboxDetailLookup> {
    crate::github::lookup_github_inbox_details(pool, request.items, request.stale_while_revalidate)
        .await
}

pub(crate) async fn set_github_reference_alias(
    pool: &SqlitePool,
    request: SetGithubReferenceAliasRequest,
) -> CommandResult<crate::github::GithubReferences> {
    crate::github::set_github_reference_alias(pool, request.channel_id, &request.alias).await
}

pub(crate) async fn load_github_inbox(
    pool: &SqlitePool,
) -> CommandResult<crate::github::GithubInbox> {
    crate::github::load_github_inbox(pool).await
}

pub(crate) async fn refresh_github_inbox(
    pool: &SqlitePool,
) -> CommandResult<crate::github::GithubInbox> {
    crate::github::refresh_github_inbox(pool).await
}

pub(crate) async fn mark_github_inbox_read(
    pool: &SqlitePool,
    request: GithubInboxThreadRequest,
) -> CommandResult<crate::github::GithubInbox> {
    crate::github::mark_github_inbox_read(pool, &request.thread_id).await
}

pub(crate) async fn mark_github_inbox_done(
    pool: &SqlitePool,
    request: GithubInboxThreadRequest,
) -> CommandResult<crate::github::GithubInbox> {
    crate::github::mark_github_inbox_done(pool, &request.thread_id).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateGithubInboxPreferencesRequest {
    pub(crate) repository_filter_mode: crate::github::GithubInboxRepositoryFilterMode,
    #[serde(default)]
    pub(crate) hidden_repositories: Vec<String>,
    #[serde(default)]
    pub(crate) watched_repositories: Vec<String>,
}

pub(crate) async fn mark_github_inbox_repository_read(
    pool: &SqlitePool,
    request: GithubInboxRepositoryRequest,
) -> CommandResult<crate::github::GithubInbox> {
    crate::github::mark_github_inbox_repository_read(pool, &request.repository).await
}

pub(crate) async fn update_github_inbox_preferences(
    pool: &SqlitePool,
    request: UpdateGithubInboxPreferencesRequest,
) -> CommandResult<crate::github::GithubInbox> {
    crate::github::update_github_inbox_preferences(
        pool,
        request.repository_filter_mode,
        &request.hidden_repositories,
        &request.watched_repositories,
    )
    .await
}

pub(crate) async fn load_github_review_queue(
    pool: &SqlitePool,
    request: GithubChannelRequest,
) -> CommandResult<GithubChannelOverview> {
    load_cached_github_channel_overview(pool, request.channel_id).await
}

pub(crate) async fn load_github_review_comparisons(
    pool: &SqlitePool,
    request: GithubChannelRequest,
) -> CommandResult<crate::github::GithubReviewComparisons> {
    crate::github::load_github_review_comparisons(pool, request.channel_id).await
}

pub(crate) async fn refresh_github_review_queue(
    pool: &SqlitePool,
    request: GithubChannelRequest,
) -> CommandResult<GithubChannelOverview> {
    refresh_github_channel_overview(pool, request.channel_id).await
}

pub(crate) async fn refresh_github_issue_queue(
    pool: &SqlitePool,
    request: GithubChannelRequest,
) -> CommandResult<GithubChannelOverview> {
    refresh_github_issue_overview(pool, request.channel_id).await
}

pub(crate) async fn mark_github_review_attention_read(
    pool: &SqlitePool,
    request: GithubChannelRequest,
) -> CommandResult<()> {
    mark_github_review_attention_read_in_pool(pool, request.channel_id).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LookupGithubResourceRequest {
    #[serde(default)]
    pub(crate) channel_id: Option<Uuid>,
    #[serde(default)]
    pub(crate) repository: Option<String>,
    pub(crate) number: i64,
}

pub(crate) async fn lookup_github_resource(
    pool: &SqlitePool,
    request: LookupGithubResourceRequest,
) -> CommandResult<GithubResourceLookupResult> {
    let _ = github_account().await?;
    lookup_github_resource_in_pool(
        pool,
        request.channel_id,
        request.repository.as_deref(),
        request.number,
    )
    .await
}

pub(crate) async fn load_github_issue_detail(
    pool: &SqlitePool,
    request: GithubIssueRequest,
) -> CommandResult<GithubIssueDetail> {
    let binding = load_github_binding(pool, request.channel_id)
        .await?
        .ok_or_else(|| "channel has no GitHub repository binding".to_owned())?;
    let _ = github_account().await?;
    load_github_issue(&binding, request.issue_number).await
}

pub(crate) async fn bind_github_repository(
    pool: &SqlitePool,
    request: BindGithubRepositoryRequest,
) -> CommandResult<GithubRepositoryBinding> {
    bind_github_repository_in_pool(
        pool,
        request.channel_id,
        &request.repository,
        request.local_path.as_deref(),
        request.review_login.as_deref(),
    )
    .await
}

pub(crate) async fn create_github_review_task(
    pool: &SqlitePool,
    request: CreateGithubReviewTaskRequest,
) -> CommandResult<GithubReviewTaskResult> {
    create_github_review_task_with_options(pool, request, true).await
}

pub(crate) async fn create_github_review_task_with_options(
    pool: &SqlitePool,
    request: CreateGithubReviewTaskRequest,
    dispatch: bool,
) -> CommandResult<GithubReviewTaskResult> {
    create_github_review_task_with_loader(
        pool,
        request,
        dispatch,
        |binding, pull_number| async move {
            // Re-check the authenticated account before fetching PR metadata so auth
            // failures are reported before any local task state is created.
            let _ = github_account().await?;
            load_github_pull_request(&binding, pull_number).await
        },
    )
    .await
}

pub(crate) async fn create_github_review_task_with_loader<F, Fut>(
    pool: &SqlitePool,
    request: CreateGithubReviewTaskRequest,
    dispatch: bool,
    load_pr: F,
) -> CommandResult<GithubReviewTaskResult>
where
    F: FnOnce(GithubRepositoryBinding, i64) -> Fut,
    Fut: Future<Output = CommandResult<GithubPullRequestDetail>>,
{
    let binding = load_github_binding(pool, request.channel_id)
        .await?
        .ok_or_else(|| "channel has no GitHub repository binding".to_owned())?;
    if let Some(existing) = load_existing_github_review_task(
        pool,
        request.channel_id,
        &binding.repository_id,
        request.pull_number,
    )
    .await?
    {
        return Ok(existing);
    }

    let agent_exists: Option<i64> = sqlx::query_scalar("select 1 from agents where id = $1")
        .bind(request.agent_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    if agent_exists.is_none() {
        return Err("agent does not exist".to_owned());
    }

    let pull_request = load_pr(binding.clone(), request.pull_number).await?;
    if !pull_request.is_open() {
        return Err("pull request is no longer open".to_owned());
    }
    if pull_request.head_sha().trim().is_empty() {
        return Err("GitHub did not return a pull request head SHA".to_owned());
    }
    let result = create_github_review_task_record(
        pool,
        request.channel_id,
        request.agent_id,
        &binding,
        &pull_request,
        request.focus.as_deref(),
    )
    .await?;
    if result.created {
        if dispatch {
            dispatch_task_assignment_to_agent(
                pool,
                result.task_id,
                request.agent_id,
                "github_review",
            )
            .await?;
        } else {
            add_agent_to_channel(pool, request.channel_id, request.agent_id).await?;
        }
    }
    Ok(result)
}

pub(crate) async fn rereview_github_pull_request(
    pool: &SqlitePool,
    request: RereviewGithubPullRequestRequest,
) -> CommandResult<GithubRereviewTaskResult> {
    rereview_github_pull_request_with_options(pool, request, true).await
}

pub(crate) async fn rereview_github_pull_request_with_options(
    pool: &SqlitePool,
    request: RereviewGithubPullRequestRequest,
    dispatch: bool,
) -> CommandResult<GithubRereviewTaskResult> {
    let pool_for_compare = pool.clone();
    rereview_github_pull_request_with_loader(
        pool,
        request,
        dispatch,
        |binding, pull_number, previous_head_sha| async move {
            let _ = github_account().await?;
            let pull_request = load_github_pull_request(&binding, pull_number).await?;
            let commits_ahead =
                if pull_request.is_open() && pull_request.head_sha() != previous_head_sha {
                    load_github_commits_ahead(
                        &pool_for_compare,
                        &binding,
                        &previous_head_sha,
                        pull_request.head_sha(),
                    )
                    .await
                    .ok()
                } else {
                    None
                };
            Ok((pull_request, commits_ahead))
        },
    )
    .await
}

pub(crate) async fn rereview_github_pull_request_with_loader<F, Fut>(
    pool: &SqlitePool,
    request: RereviewGithubPullRequestRequest,
    dispatch: bool,
    load_pr: F,
) -> CommandResult<GithubRereviewTaskResult>
where
    F: FnOnce(GithubRepositoryBinding, i64, String) -> Fut,
    Fut: Future<Output = CommandResult<(GithubPullRequestDetail, Option<i64>)>>,
{
    let binding = load_github_binding(pool, request.channel_id)
        .await?
        .ok_or_else(|| "channel has no GitHub repository binding".to_owned())?;
    let context = load_github_review_task_context(
        pool,
        request.channel_id,
        &binding.repository_id,
        request.pull_number,
    )
    .await?
    .ok_or_else(|| "pull request does not have a linked review task".to_owned())?;
    let agent_id = context
        .assignee_id
        .ok_or_else(|| "linked review task does not have an assignee".to_owned())?;
    let agent_exists: Option<i64> = sqlx::query_scalar("select 1 from agents where id = $1")
        .bind(agent_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    if agent_exists.is_none() {
        return Err("linked review task assignee does not exist".to_owned());
    }

    let (pull_request, commits_ahead) = load_pr(
        binding.clone(),
        request.pull_number,
        context.head_sha.clone(),
    )
    .await?;
    if !pull_request.is_open() {
        return Err("pull request is no longer open".to_owned());
    }
    if pull_request.head_sha() == context.head_sha {
        return Err("review task already anchors the current pull request head".to_owned());
    }
    let dispatch_payload = rereview_github_review_task_record(
        pool,
        request.channel_id,
        &binding,
        &pull_request,
        &context.head_sha,
        agent_id,
        commits_ahead,
    )
    .await?;
    if dispatch {
        dispatch_task_followup_to_agent(
            pool,
            dispatch_payload.result.task_id,
            dispatch_payload.agent_id,
            dispatch_payload.source_message_id,
            &dispatch_payload.title,
            &dispatch_payload.body,
            "github_rereview",
        )
        .await?;
    }
    Ok(dispatch_payload.result)
}

pub(crate) async fn create_github_issue_task(
    pool: &SqlitePool,
    request: CreateGithubIssueTaskRequest,
) -> CommandResult<GithubIssueTaskResult> {
    let binding = load_github_binding(pool, request.channel_id)
        .await?
        .ok_or_else(|| "channel has no GitHub repository binding".to_owned())?;
    if let Some(existing) = load_existing_github_issue_task(
        pool,
        request.channel_id,
        &binding.repository_id,
        request.issue_number,
    )
    .await?
    {
        return Ok(existing);
    }

    let agent_exists: Option<i64> = sqlx::query_scalar("select 1 from agents where id = $1")
        .bind(request.agent_id)
        .fetch_optional(pool)
        .await
        .map_err(to_string)?;
    if agent_exists.is_none() {
        return Err("agent does not exist".to_owned());
    }

    let _ = github_account().await?;
    let issue = load_github_issue_cli(&binding, request.issue_number).await?;
    if !issue.is_open() {
        return Err("issue is no longer open".to_owned());
    }
    let result = create_github_issue_task_record(
        pool,
        request.channel_id,
        request.agent_id,
        &binding,
        &issue,
    )
    .await?;
    if result.created {
        dispatch_task_assignment_to_agent(
            pool,
            result.task_id,
            request.agent_id,
            "github_issue_investigation",
        )
        .await?;
    }
    Ok(result)
}
