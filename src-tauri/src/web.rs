use std::{
    convert::Infallible,
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Multipart, Path as AxumPath, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{from_fn, Next},
    response::{
        sse::{Event, KeepAlive},
        IntoResponse, Response, Sse,
    },
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Row, SqlitePool};
use tokio::net::TcpListener;
use tower_http::{
    compression::CompressionLayer,
    services::{ServeDir, ServeFile},
};
use uuid::Uuid;

use crate::agent_workspace::{agent_workspace_list_in_pool, agent_workspace_read_file_in_pool};
use crate::application::{
    agent_tools::{self, AgentToolsRequest, WatchedAppsRequest},
    agents::{
        self as agent_commands, CreateAgentRequest, OwnerProfileRequest, UiPreferencesRequest,
        UpdateAgentRequest,
    },
    artifacts::{self as artifact_commands, ArtifactReadRequest},
    bootstrap::{
        self as bootstrap_command, BootstrapRequest as ApplicationBootstrapRequest,
        BootstrapSurface,
    },
    channels::{
        self as channel_commands, ChannelIdRequest, CreateChannelRequest,
        SetChannelAgentMembershipRequest, UpdateChannelRequest,
    },
    cli_updates::{self, CliRuntimeRequest},
    decisions::{self as decision_commands, AnswerDecisionRequest, DecisionIdRequest},
    github::{
        self as github_commands, BindGithubRepositoryRequest, CreateGithubIssueTaskRequest,
        CreateGithubReviewTaskRequest, GithubChannelRequest, GithubInboxRepositoryRequest,
        GithubInboxThreadRequest, GithubIssueRequest, LookupGithubInboxDetailsRequest,
        LookupGithubReferencesRequest, LookupGithubResourceRequest,
        RereviewGithubPullRequestRequest, SetGithubReferenceAliasRequest,
        UpdateGithubInboxPreferencesRequest,
    },
    inbox::{self as inbox_commands, InboxItemsRequest, MarkChannelReadRequest},
    messages::{
        self as message_commands, FindInThreadRequest, LoadActivityMessagesRequest,
        LoadChannelMessagesRequest, LoadOlderChannelMessagesRequest, MessageIdRequest,
        SearchMessagesRequest, SendMessageRequest, SetMessageSavedRequest,
    },
    tasks::{self as task_commands, UpdateTaskStatusRequest, UpdateTaskTitleRequest},
    topics::{self as topic_commands, LoadActiveTopicsRequest, UpdateThreadTopicRequest},
    voice_input::{self, VoiceInputKeyRequest},
    wiki::{
        self as wiki_commands, LoadChannelWikiRequest, PublishChannelWikiRequest,
        SearchChannelWikisRequest,
    },
    AgentIdRequest,
};
use crate::domain::reminders::{cancel_reminder_in_pool, complete_reminder_in_pool};
use crate::launch_agent;
use crate::lifecycle_commands::{reset_agent_session_in_pool, start_agent_in_pool};
use crate::system_commands::{
    check_runtime_in_env, report_client_crash_in_pool, ClientCrashReport,
};
use crate::ui_notifications::{enqueue_ui_event, enqueue_ui_event_in_tx, UiEvent};
use crate::web_push;
use crate::web_upload::parse_multipart_send_message;
use crate::{
    app::to_string, cancel_agent_work_in_pool, claim_task_in_pool, retry_agent_work_in_pool,
};

const WEB_SEND_MESSAGE_BODY_LIMIT: usize = 128 * 1024 * 1024;

#[derive(Clone)]
struct WebState {
    pool: SqlitePool,
    db_url: String,
}

#[derive(Serialize)]
struct ApiError {
    ok: bool,
    message: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapQuery {
    channel_id: Option<String>,
    #[serde(default)]
    current_channel_only: bool,
}

#[derive(Default, Deserialize)]
struct EventsQuery {
    cursor: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeCheckRequest {
    runtime: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReminderIdRequest {
    reminder_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkItemIdRequest {
    work_item_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimTaskRequest {
    task_id: Uuid,
    agent_id: Option<Uuid>,
    expected_version: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentWorkspaceRequest {
    agent_id: Uuid,
    path: String,
}

pub(crate) const DEFAULT_LANTOR_WEB_BIND: &str = "127.0.0.1:8787";

fn resolve_web_bind_value(configured: Option<&str>) -> Option<String> {
    let trimmed = configured.unwrap_or_default().trim();
    if trimmed.is_empty() {
        return Some(DEFAULT_LANTOR_WEB_BIND.to_owned());
    }
    if matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "off" | "none" | "disabled" | "false" | "0"
    ) {
        return None;
    }
    Some(trimmed.to_owned())
}

pub(crate) fn resolve_web_bind() -> Option<String> {
    let configured = env::var("LANTOR_WEB_BIND").ok();
    resolve_web_bind_value(configured.as_deref())
}

pub(crate) fn spawn_web_server_if_configured(pool: SqlitePool, db_url: String) {
    let Some(bind) = resolve_web_bind() else {
        return;
    };
    let Ok(addr) = bind.parse::<SocketAddr>() else {
        eprintln!("Lantor web access disabled: invalid LANTOR_WEB_BIND={bind}");
        return;
    };

    let dist_dir = web_dist_dir();
    tauri::async_runtime::spawn(async move {
        let state = Arc::new(WebState { pool, db_url });
        let app = web_router(state, dist_dir);
        match TcpListener::bind(addr).await {
            Ok(listener) => {
                eprintln!("Lantor web access listening on http://{addr}");
                if let Err(err) = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await
                {
                    eprintln!("Lantor web access stopped: {err}");
                }
            }
            Err(err) => {
                eprintln!("Lantor web access failed to bind {addr}: {err}");
            }
        }
    });
}

/// Marks a request from the desktop window, which the desktop transport
/// (`desktop_api.rs`) forwards into [`api_router`] in process. The desktop
/// gets the full bootstrap and inline avatars rather than the slimmer web
/// payloads.
pub(crate) const DESKTOP_SURFACE_HEADER: &str = "x-lantor-surface";

fn is_desktop_request(headers: &HeaderMap) -> bool {
    headers
        .get(DESKTOP_SURFACE_HEADER)
        .is_some_and(|value| value == "desktop")
}

/// The `/api` routes on their own, for the desktop transport.
pub(crate) fn desktop_api_router(pool: SqlitePool, db_url: String) -> Router {
    api_router(Arc::new(WebState { pool, db_url }))
}

fn web_router(state: Arc<WebState>, dist_dir: PathBuf) -> Router {
    let index = dist_dir.join("index.html");
    let app = api_router(state);

    let app = if index.is_file() {
        // Compression is generated once by the web build, not per request.
        // Keep it on the static fallback so API responses (especially SSE) are untouched.
        app.fallback_service(
            ServeDir::new(&dist_dir)
                .precompressed_gzip()
                .precompressed_br()
                .fallback(
                    ServeFile::new(index)
                        .precompressed_gzip()
                        .precompressed_br(),
                ),
        )
    } else {
        app.fallback(get(move || missing_dist(dist_dir)))
    };
    app.layer(from_fn(static_cache_control))
}

/// Every `/api` route, shared by the web server and the desktop window.
fn api_router(state: Arc<WebState>) -> Router {
    Router::new()
        .route("/api/health", get(api_health))
        .route(
            "/api/bootstrap",
            get(api_bootstrap).layer(CompressionLayer::new()),
        )
        .route("/api/check_runtime", post(api_check_runtime))
        .route("/api/load_cli_version", post(api_load_cli_version))
        .route(
            "/api/load_antigravity_capabilities",
            post(api_load_antigravity_capabilities),
        )
        .route(
            "/api/load_agent_spend",
            post(api_load_agent_spend).layer(CompressionLayer::new()),
        )
        .route("/api/report_client_crash", post(api_report_client_crash))
        .route("/api/events", get(api_events))
        .route(
            "/api/load_agent_detail",
            post(api_load_agent_detail).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_thread_messages",
            post(api_load_thread_messages).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_thread_page",
            post(api_load_thread_page).layer(CompressionLayer::new()),
        )
        .route(
            "/api/replay_ui_events",
            post(api_replay_ui_events).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_ui_state",
            post(api_load_ui_state).layer(CompressionLayer::new()),
        )
        .route("/api/attachments/{attachment_id}", get(api_attachment))
        .route("/api/avatars/owner", get(api_owner_avatar))
        .route("/api/avatars/agents/{agent_id}", get(api_agent_avatar))
        .route(
            "/api/send_message",
            post(api_send_message).layer(DefaultBodyLimit::max(WEB_SEND_MESSAGE_BODY_LIMIT)),
        )
        .route(
            "/api/load_older_channel_messages",
            post(api_load_older_channel_messages).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_channel_messages",
            post(api_load_channel_messages).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_channel_previews",
            post(api_load_channel_previews).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_activity_messages",
            post(api_load_activity_messages).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_active_topics",
            post(api_load_active_topics).layer(CompressionLayer::new()),
        )
        .route("/api/update_thread_topic", post(api_update_thread_topic))
        .route(
            "/api/search_messages",
            post(api_search_messages).layer(CompressionLayer::new()),
        )
        .route(
            "/api/find_in_thread",
            post(api_find_in_thread).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_message",
            post(api_load_message).layer(CompressionLayer::new()),
        )
        .route("/api/create_channel", post(api_create_channel))
        .route("/api/update_channel", post(api_update_channel))
        .route("/api/delete_channel", post(api_delete_channel))
        .route(
            "/api/load_channel_wiki",
            post(api_load_channel_wiki).layer(CompressionLayer::new()),
        )
        .route("/api/publish_channel_wiki", post(api_publish_channel_wiki))
        .route(
            "/api/search_channel_wikis",
            post(api_search_channel_wikis).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_github_inbox",
            post(api_load_github_inbox).layer(CompressionLayer::new()),
        )
        .route(
            "/api/refresh_github_inbox",
            post(api_refresh_github_inbox).layer(CompressionLayer::new()),
        )
        .route(
            "/api/mark_github_inbox_read",
            post(api_mark_github_inbox_read).layer(CompressionLayer::new()),
        )
        .route(
            "/api/mark_github_inbox_done",
            post(api_mark_github_inbox_done).layer(CompressionLayer::new()),
        )
        .route(
            "/api/mark_github_inbox_repository_read",
            post(api_mark_github_inbox_repository_read).layer(CompressionLayer::new()),
        )
        .route(
            "/api/update_github_inbox_preferences",
            post(api_update_github_inbox_preferences).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_github_review_comparisons",
            post(api_load_github_review_comparisons).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_github_review_queue",
            post(api_load_github_review_queue).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_github_references",
            post(api_load_github_references).layer(CompressionLayer::new()),
        )
        .route(
            "/api/lookup_github_references",
            post(api_lookup_github_references).layer(CompressionLayer::new()),
        )
        .route(
            "/api/lookup_github_inbox_details",
            post(api_lookup_github_inbox_details).layer(CompressionLayer::new()),
        )
        .route(
            "/api/set_github_reference_alias",
            post(api_set_github_reference_alias),
        )
        .route(
            "/api/refresh_github_review_queue",
            post(api_refresh_github_review_queue).layer(CompressionLayer::new()),
        )
        .route(
            "/api/refresh_github_issue_queue",
            post(api_refresh_github_issue_queue).layer(CompressionLayer::new()),
        )
        .route(
            "/api/mark_github_review_attention_read",
            post(api_mark_github_review_attention_read),
        )
        .route(
            "/api/load_github_issue_detail",
            post(api_load_github_issue_detail).layer(CompressionLayer::new()),
        )
        .route(
            "/api/lookup_github_resource",
            post(api_lookup_github_resource).layer(CompressionLayer::new()),
        )
        .route(
            "/api/bind_github_repository",
            post(api_bind_github_repository),
        )
        .route(
            "/api/create_github_review_task",
            post(api_create_github_review_task),
        )
        .route(
            "/api/rereview_github_pull_request",
            post(api_rereview_github_pull_request),
        )
        .route(
            "/api/create_github_issue_task",
            post(api_create_github_issue_task),
        )
        .route("/api/create_agent", post(api_create_agent))
        .route("/api/update_agent", post(api_update_agent))
        .route("/api/delete_agent", post(api_delete_agent))
        .route("/api/start_agent", post(api_start_agent))
        .route("/api/reset_agent_session", post(api_reset_agent_session))
        .route(
            "/api/set_channel_agent_membership",
            post(api_set_channel_agent_membership),
        )
        .route("/api/set_message_saved", post(api_set_message_saved))
        .route("/api/update_owner_profile", post(api_update_owner_profile))
        .route(
            "/api/update_ui_preferences",
            post(api_update_ui_preferences),
        )
        .route(
            "/api/update_voice_input_key",
            post(api_update_voice_input_key),
        )
        .route(
            "/api/transcribe_audio",
            post(api_transcribe_audio)
                .layer(DefaultBodyLimit::max(voice_input::RECORDING_SIZE_LIMIT)),
        )
        .route("/api/dismiss_inbox_items", post(api_dismiss_inbox_items))
        .route(
            "/api/mark_inbox_items_read",
            post(api_mark_inbox_items_read),
        )
        .route("/api/mark_all_inbox_read", post(api_mark_all_inbox_read))
        .route("/api/mark_channel_read", post(api_mark_channel_read))
        .route("/api/complete_reminder", post(api_complete_reminder))
        .route("/api/cancel_reminder", post(api_cancel_reminder))
        .route("/api/update_task_status", post(api_update_task_status))
        .route("/api/answer_decision", post(api_answer_decision))
        .route("/api/push/config", get(api_push_config))
        .route("/api/push/subscribe", post(api_push_subscribe))
        .route("/api/push/unsubscribe", post(api_push_unsubscribe))
        .route("/api/push/test", post(api_push_test))
        .route("/api/dismiss_decision", post(api_dismiss_decision))
        .route("/api/update_task_title", post(api_update_task_title))
        .route("/api/claim_task", post(api_claim_task))
        .route("/api/cancel_agent_work", post(api_cancel_agent_work))
        .route("/api/retry_agent_work", post(api_retry_agent_work))
        .route(
            "/api/install_supervisor_service",
            post(api_install_supervisor_service),
        )
        .route(
            "/api/uninstall_supervisor_service",
            post(api_uninstall_supervisor_service),
        )
        .route(
            "/api/artifact_read",
            post(api_artifact_read).layer(CompressionLayer::new()),
        )
        .route("/api/open_dm_with_agent", post(api_open_dm_with_agent))
        .route(
            "/api/agent_workspace_list",
            post(api_agent_workspace_list).layer(CompressionLayer::new()),
        )
        .route(
            "/api/load_agent_tools",
            post(api_load_agent_tools).layer(CompressionLayer::new()),
        )
        .route("/api/update_watched_apps", post(api_update_watched_apps))
        .route(
            "/api/agent_workspace_read_file",
            post(api_agent_workspace_read_file).layer(CompressionLayer::new()),
        )
        .with_state(state)
}

/// ServeDir emits no Cache-Control header, so browsers fall back to heuristic
/// caching keyed off Last-Modified and can keep showing a stale UI for hours
/// after `npm run build`. Hashed /assets/ bundles are immutable by
/// construction; everything else (notably index.html) must revalidate on
/// every load. API responses are left untouched.
async fn static_cache_control(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let is_api = path.starts_with("/api/");
    let is_hashed_asset = path.starts_with("/assets/");
    let mut response = next.run(request).await;
    if !is_api {
        let value = if is_hashed_asset {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
        // ServeDir negotiates precompressed files but does not emit Vary. Include
        // identity responses too, so caches cannot reuse one encoding for another.
        response
            .headers_mut()
            .append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    response
}

fn web_dist_dir() -> PathBuf {
    if let Ok(path) = env::var("LANTOR_WEB_DIST") {
        let path = PathBuf::from(path);
        if path.is_dir() {
            return path;
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = [
        manifest_dir.join("../dist"),
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("dist"),
    ];
    candidates
        .into_iter()
        .find(|path| path.join("index.html").is_file())
        .unwrap_or_else(|| manifest_dir.join("../dist"))
}

async fn missing_dist(dist_dir: PathBuf) -> impl IntoResponse {
    let body = format!(
        r#"<!doctype html>
<html>
  <head><title>Lantor Web</title></head>
  <body style="font-family: -apple-system, BlinkMacSystemFont, &quot;Segoe UI&quot;, system-ui, sans-serif; padding: 32px;">
    <h1>Lantor Web build not found</h1>
    <p>Expected <code>{}</code>.</p>
    <p>Run <code>npm run build</code>, then restart Lantor.</p>
  </body>
</html>"#,
        dist_dir.display()
    );
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
}

async fn api_health() -> impl IntoResponse {
    Json(json!({ "ok": true }))
}

const CLOUDFLARE_ACCESS_JWT_HEADER: &str = "cf-access-jwt-assertion";
const CLOUDFLARE_ACCESS_EMAIL_HEADER: &str = "cf-access-authenticated-user-email";
const CLOUDFLARE_ACCESS_LOGOUT_URL: &str = "/cdn-cgi/access/logout";
const MAX_WEB_ACCESS_EMAIL_CHARS: usize = 320;

fn trimmed_header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(name)?.to_str().ok()?;
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_WEB_ACCESS_EMAIL_CHARS)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn cloudflare_access_session_from_headers(
    headers: &HeaderMap,
) -> Option<crate::models::WebAccessSession> {
    let has_jwt = trimmed_header_value(headers, CLOUDFLARE_ACCESS_JWT_HEADER).is_some();
    let email = trimmed_header_value(headers, CLOUDFLARE_ACCESS_EMAIL_HEADER);
    if !has_jwt && email.is_none() {
        return None;
    }
    Some(crate::models::WebAccessSession {
        provider: "cloudflare_access".to_owned(),
        email,
        logout_url: CLOUDFLARE_ACCESS_LOGOUT_URL.to_owned(),
    })
}

async fn api_bootstrap(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Query(query): Query<BootstrapQuery>,
) -> Result<impl IntoResponse, Response> {
    let desktop = is_desktop_request(&headers);
    let current_channel_only = query.current_channel_only
        || query
            .channel_id
            .as_deref()
            .is_some_and(|channel_id| !channel_id.trim().is_empty());
    let channel_id = query
        .channel_id
        .as_deref()
        .and_then(|channel_id| Uuid::parse_str(channel_id).ok());
    bootstrap_command::bootstrap(
        &state.pool,
        state.db_url.clone(),
        if desktop {
            BootstrapSurface::Tauri
        } else {
            BootstrapSurface::Web
        },
        ApplicationBootstrapRequest {
            channel_id,
            current_channel_only,
        },
    )
    .await
    .map(|mut bootstrap| {
        if !desktop {
            crate::web_avatar::rewrite_bootstrap(&mut bootstrap);
            bootstrap.web_access = cloudflare_access_session_from_headers(&headers);
        }
        Json(bootstrap)
    })
    .map_err(api_error)
}

async fn api_check_runtime(
    Json(request): Json<RuntimeCheckRequest>,
) -> Result<impl IntoResponse, Response> {
    check_runtime_in_env(request.runtime)
        .await
        .map(Json)
        .map_err(api_error)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AntigravityCapabilitiesRequest {
    #[serde(default)]
    refresh: bool,
}

async fn api_load_antigravity_capabilities(
    State(state): State<Arc<WebState>>,
    request: Option<Json<AntigravityCapabilitiesRequest>>,
) -> Result<impl IntoResponse, Response> {
    let refresh = request.is_some_and(|Json(req)| req.refresh);
    crate::application::antigravity::load(&state.pool, refresh)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_cli_version(
    Json(request): Json<CliRuntimeRequest>,
) -> Result<impl IntoResponse, Response> {
    cli_updates::load_status(request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_agent_spend(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentIdRequest>,
) -> Result<impl IntoResponse, Response> {
    tokio::spawn(
        crate::subscription_status::maybe_refresh_antigravity_subscription_status_for_agent(
            state.pool.clone(),
            request.agent_id,
        ),
    );
    crate::application::spend::load_agent_spend(&state.pool, request.agent_id)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_report_client_crash(
    State(state): State<Arc<WebState>>,
    Json(report): Json<ClientCrashReport>,
) -> Result<impl IntoResponse, Response> {
    report_client_crash_in_pool(&state.pool, report)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

fn is_multipart_request(request: &Request) -> bool {
    request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .to_ascii_lowercase()
                .starts_with("multipart/form-data;")
        })
}

async fn extract_send_message_request(
    request: Request,
    state: &Arc<WebState>,
) -> Result<SendMessageRequest, Response> {
    if is_multipart_request(&request) {
        if request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .is_some_and(crate::attachments::attachment_exceeds_size_limit)
        {
            return Err(api_error_status(
                StatusCode::PAYLOAD_TOO_LARGE,
                "multipart request is larger than 64MiB".to_owned(),
            ));
        }
        let multipart =
            Multipart::from_request(crate::web_upload::bounded_multipart_body(request), state)
                .await
                .map_err(|rejection| rejection.into_response())?;
        return parse_multipart_send_message(multipart)
            .await
            .map_err(|error| api_error_status(error.status, error.message));
    }

    Json::<SendMessageRequest>::from_request(request, state)
        .await
        .map(|Json(request)| request)
        .map_err(|rejection| rejection.into_response())
}

async fn api_send_message(
    State(state): State<Arc<WebState>>,
    request: Request,
) -> Result<impl IntoResponse, Response> {
    let request = extract_send_message_request(request, &state).await?;
    message_commands::send_message(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_older_channel_messages(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LoadOlderChannelMessagesRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::load_older_channel_messages(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_channel_messages(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LoadChannelMessagesRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::load_channel_messages(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_channel_previews(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    message_commands::load_channel_previews(&state.pool)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_activity_messages(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LoadActivityMessagesRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::load_activity_messages(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_active_topics(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LoadActiveTopicsRequest>,
) -> Result<impl IntoResponse, Response> {
    topic_commands::load_topics(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_update_thread_topic(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UpdateThreadTopicRequest>,
) -> Result<impl IntoResponse, Response> {
    topic_commands::update_topic(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_search_messages(
    State(state): State<Arc<WebState>>,
    Json(request): Json<SearchMessagesRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::search_messages(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_find_in_thread(
    State(state): State<Arc<WebState>>,
    Json(request): Json<FindInThreadRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::find_in_thread(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_message(
    State(state): State<Arc<WebState>>,
    Json(request): Json<MessageIdRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::load_message(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_create_channel(
    State(state): State<Arc<WebState>>,
    Json(request): Json<CreateChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    let result = channel_commands::create_channel(&state.pool, request)
        .await
        .map_err(api_error)?;
    Ok(Json(json!({ "ok": true, "channelId": result.channel_id })))
}

async fn api_update_channel(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UpdateChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    channel_commands::update_channel(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_delete_channel(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ChannelIdRequest>,
) -> Result<impl IntoResponse, Response> {
    channel_commands::delete_channel(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_load_channel_wiki(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LoadChannelWikiRequest>,
) -> Result<impl IntoResponse, Response> {
    wiki_commands::load_channel_wiki(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_publish_channel_wiki(
    State(state): State<Arc<WebState>>,
    Json(request): Json<PublishChannelWikiRequest>,
) -> Result<impl IntoResponse, Response> {
    wiki_commands::publish_channel_wiki(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_search_channel_wikis(
    State(state): State<Arc<WebState>>,
    Json(request): Json<SearchChannelWikisRequest>,
) -> Result<impl IntoResponse, Response> {
    wiki_commands::search_channel_wikis(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_github_review_comparisons(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::load_github_review_comparisons(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_github_inbox(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    github_commands::load_github_inbox(&state.pool)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_refresh_github_inbox(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    github_commands::refresh_github_inbox(&state.pool)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_mark_github_inbox_read(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubInboxThreadRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::mark_github_inbox_read(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_mark_github_inbox_done(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubInboxThreadRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::mark_github_inbox_done(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_mark_github_inbox_repository_read(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubInboxRepositoryRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::mark_github_inbox_repository_read(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_update_github_inbox_preferences(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UpdateGithubInboxPreferencesRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::update_github_inbox_preferences(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_github_references(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    github_commands::load_github_references(&state.pool)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_lookup_github_references(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LookupGithubReferencesRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::lookup_github_references(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_lookup_github_inbox_details(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LookupGithubInboxDetailsRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::lookup_github_inbox_details(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_set_github_reference_alias(
    State(state): State<Arc<WebState>>,
    Json(request): Json<SetGithubReferenceAliasRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::set_github_reference_alias(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_github_review_queue(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::load_github_review_queue(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_refresh_github_review_queue(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::refresh_github_review_queue(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_refresh_github_issue_queue(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::refresh_github_issue_queue(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_mark_github_review_attention_read(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubChannelRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::mark_github_review_attention_read(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_load_github_issue_detail(
    State(state): State<Arc<WebState>>,
    Json(request): Json<GithubIssueRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::load_github_issue_detail(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_lookup_github_resource(
    State(state): State<Arc<WebState>>,
    Json(request): Json<LookupGithubResourceRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::lookup_github_resource(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_bind_github_repository(
    State(state): State<Arc<WebState>>,
    Json(request): Json<BindGithubRepositoryRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::bind_github_repository(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_create_github_review_task(
    State(state): State<Arc<WebState>>,
    Json(request): Json<CreateGithubReviewTaskRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::create_github_review_task(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_rereview_github_pull_request(
    State(state): State<Arc<WebState>>,
    Json(request): Json<RereviewGithubPullRequestRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::rereview_github_pull_request(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_create_github_issue_task(
    State(state): State<Arc<WebState>>,
    Json(request): Json<CreateGithubIssueTaskRequest>,
) -> Result<impl IntoResponse, Response> {
    github_commands::create_github_issue_task(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_create_agent(
    State(state): State<Arc<WebState>>,
    Json(request): Json<CreateAgentRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_commands::create_agent(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_update_agent(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UpdateAgentRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_commands::update_agent(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_delete_agent(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentIdRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_commands::delete_agent(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_start_agent(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentIdRequest>,
) -> Result<impl IntoResponse, Response> {
    start_agent_in_pool(&state.pool, request.agent_id)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_reset_agent_session(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentIdRequest>,
) -> Result<impl IntoResponse, Response> {
    reset_agent_session_in_pool(&state.pool, request.agent_id)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_set_channel_agent_membership(
    State(state): State<Arc<WebState>>,
    Json(request): Json<SetChannelAgentMembershipRequest>,
) -> Result<impl IntoResponse, Response> {
    channel_commands::set_channel_agent_membership(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_update_owner_profile(
    State(state): State<Arc<WebState>>,
    Json(request): Json<OwnerProfileRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_commands::update_owner_profile(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_update_ui_preferences(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UiPreferencesRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_commands::update_ui_preferences(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_mark_channel_read(
    State(state): State<Arc<WebState>>,
    Json(request): Json<MarkChannelReadRequest>,
) -> Result<impl IntoResponse, Response> {
    inbox_commands::mark_channel_read(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_update_voice_input_key(
    State(state): State<Arc<WebState>>,
    Json(request): Json<VoiceInputKeyRequest>,
) -> Result<impl IntoResponse, Response> {
    voice_input::update_key(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

/// The body is the recording itself. Its audio content type also keeps other
/// websites from posting here: browsers ask the server before sending one
/// across origins, and Lantor never allows it.
async fn api_transcribe_audio(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    recording: Bytes,
) -> Result<impl IntoResponse, Response> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    voice_input::transcribe(&state.pool, content_type, &recording)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_dismiss_inbox_items(
    State(state): State<Arc<WebState>>,
    Json(request): Json<InboxItemsRequest>,
) -> Result<impl IntoResponse, Response> {
    inbox_commands::dismiss_inbox_items(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_mark_inbox_items_read(
    State(state): State<Arc<WebState>>,
    Json(request): Json<InboxItemsRequest>,
) -> Result<impl IntoResponse, Response> {
    inbox_commands::mark_inbox_items_read(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_mark_all_inbox_read(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    inbox_commands::mark_all_inbox_read(&state.pool)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_set_message_saved(
    State(state): State<Arc<WebState>>,
    Json(request): Json<SetMessageSavedRequest>,
) -> Result<impl IntoResponse, Response> {
    message_commands::set_message_saved(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_complete_reminder(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ReminderIdRequest>,
) -> Result<impl IntoResponse, Response> {
    complete_reminder_in_pool(&state.pool, request.reminder_id)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_cancel_reminder(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ReminderIdRequest>,
) -> Result<impl IntoResponse, Response> {
    cancel_reminder_in_pool(&state.pool, request.reminder_id)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_answer_decision(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AnswerDecisionRequest>,
) -> Result<impl IntoResponse, Response> {
    decision_commands::answer_decision(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_push_config(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    web_push::load_push_config(&state.pool)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_push_subscribe(
    State(state): State<Arc<WebState>>,
    Json(request): Json<web_push::PushSubscribeRequest>,
) -> Result<impl IntoResponse, Response> {
    web_push::save_push_subscription(&state.pool, request)
        .await
        .map(|()| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_push_unsubscribe(
    State(state): State<Arc<WebState>>,
    Json(request): Json<web_push::PushEndpointRequest>,
) -> Result<impl IntoResponse, Response> {
    web_push::delete_push_subscription(&state.pool, request)
        .await
        .map(|()| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_push_test(
    State(state): State<Arc<WebState>>,
    Json(request): Json<web_push::PushEndpointRequest>,
) -> Result<impl IntoResponse, Response> {
    web_push::send_test_push(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_dismiss_decision(
    State(state): State<Arc<WebState>>,
    Json(request): Json<DecisionIdRequest>,
) -> Result<impl IntoResponse, Response> {
    decision_commands::dismiss_decision(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_update_task_status(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UpdateTaskStatusRequest>,
) -> Result<impl IntoResponse, Response> {
    task_commands::update_task_status(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_update_task_title(
    State(state): State<Arc<WebState>>,
    Json(request): Json<UpdateTaskTitleRequest>,
) -> Result<impl IntoResponse, Response> {
    task_commands::update_task_title(&state.pool, request)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_claim_task(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ClaimTaskRequest>,
) -> Result<impl IntoResponse, Response> {
    claim_task_in_pool(
        &state.pool,
        request.task_id,
        request.agent_id,
        request.expected_version,
    )
    .await
    .map(|_| Json(json!({ "ok": true })))
    .map_err(api_error)
}

async fn api_cancel_agent_work(
    State(state): State<Arc<WebState>>,
    Json(request): Json<WorkItemIdRequest>,
) -> Result<impl IntoResponse, Response> {
    cancel_agent_work_in_pool(&state.pool, request.work_item_id)
        .await
        .map(|_| Json(json!({ "ok": true })))
        .map_err(api_error)
}

async fn api_retry_agent_work(
    State(state): State<Arc<WebState>>,
    Json(request): Json<WorkItemIdRequest>,
) -> Result<impl IntoResponse, Response> {
    retry_agent_work_in_pool(&state.pool, request.work_item_id)
        .await
        .map(|work_item_id| Json(json!({ "workItemId": work_item_id })))
        .map_err(api_error)
}

async fn api_install_supervisor_service(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    let status = launch_agent::install_supervisor_service(&state.db_url).map_err(api_error)?;
    let _ = enqueue_ui_event(
        &state.pool,
        &UiEvent::Refresh {
            reason: "supervisor_service_installed",
        },
    )
    .await;
    Ok(Json(status))
}

async fn api_uninstall_supervisor_service(
    State(state): State<Arc<WebState>>,
) -> Result<impl IntoResponse, Response> {
    let status = launch_agent::uninstall_supervisor_service().map_err(api_error)?;
    let mut transaction = state
        .pool
        .begin()
        .await
        .map_err(to_string)
        .map_err(api_error)?;
    sqlx::query("update supervisor_state set status = 'offline', updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now') where id = 1")
        .execute(&mut *transaction)
        .await
        .map_err(to_string)
        .map_err(api_error)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "supervisor_service_uninstalled",
        },
    )
    .await
    .map_err(api_error)?;
    transaction
        .commit()
        .await
        .map_err(to_string)
        .map_err(api_error)?;
    Ok(Json(status))
}

async fn api_artifact_read(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ArtifactReadRequest>,
) -> Result<impl IntoResponse, Response> {
    artifact_commands::artifact_read(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_open_dm_with_agent(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentIdRequest>,
) -> Result<impl IntoResponse, Response> {
    channel_commands::open_dm_with_agent(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_agent_workspace_list(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentWorkspaceRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_workspace_list_in_pool(&state.pool, request.agent_id, &request.path)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_agent_tools(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentToolsRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_tools::load(&state.pool, request)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_update_watched_apps(
    State(state): State<Arc<WebState>>,
    Json(request): Json<WatchedAppsRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_tools::update_watched_apps(&state.pool, request)
        .await
        .map(|apps| Json(json!({ "apps": apps })))
        .map_err(api_error)
}

async fn api_agent_workspace_read_file(
    State(state): State<Arc<WebState>>,
    Json(request): Json<AgentWorkspaceRequest>,
) -> Result<impl IntoResponse, Response> {
    agent_workspace_read_file_in_pool(&state.pool, request.agent_id, &request.path)
        .await
        .map(Json)
        .map_err(api_error)
}

fn requested_event_cursor(headers: &HeaderMap, query: &EventsQuery) -> Option<i64> {
    headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|cursor| *cursor >= 0)
        .or(query.cursor.filter(|cursor| *cursor >= 0))
}

#[cfg(test)]
async fn event_stream_start(
    pool: &SqlitePool,
    requested_cursor: Option<i64>,
) -> crate::app::CommandResult<(i64, bool)> {
    let mut subscription =
        crate::ui_event_hub::UiEventSubscription::connect(pool, requested_cursor).await?;
    let batch = subscription.recv().await?;
    Ok((batch.cursor, batch.replay_gap))
}

#[derive(Deserialize)]
struct ReplayRequest {
    cursor: i64,
}

async fn api_replay_ui_events(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ReplayRequest>,
) -> Result<impl IntoResponse, Response> {
    crate::ui_notifications::load_ui_event_replay_from_cursor(&state.pool, request.cursor)
        .await
        .map(Json)
        .map_err(api_error)
}

async fn api_load_agent_detail(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(request): Json<AgentIdRequest>,
) -> Result<impl IntoResponse, Response> {
    let detail = crate::ui_state::load_agent_detail_in_pool(&state.pool, request.agent_id)
        .await
        .map_err(api_error)?;
    let mut detail = serde_json::to_value(detail)
        .map_err(to_string)
        .map_err(api_error)?;
    if !is_desktop_request(&headers) {
        crate::web_avatar::rewrite_avatars(&mut detail);
    }
    Ok(Json(detail))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadMessagesRequest {
    thread_root_id: Uuid,
}

// The whole thread, for pages loaded before thread paging. A Home Screen app
// keeps running its loaded page until the owner taps Refresh.
async fn api_load_thread_messages(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ThreadMessagesRequest>,
) -> Result<impl IntoResponse, Response> {
    crate::message_store::load_thread_messages_in_pool(&state.pool, request.thread_root_id)
        .await
        .map(Json)
        .map_err(api_error)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadPageRequest {
    thread_root_id: Uuid,
    before_seq: Option<i64>,
    since_seq: Option<i64>,
    limit: Option<i64>,
}

async fn api_load_thread_page(
    State(state): State<Arc<WebState>>,
    Json(request): Json<ThreadPageRequest>,
) -> Result<impl IntoResponse, Response> {
    crate::message_store::load_thread_page(
        &state.pool,
        request.thread_root_id,
        request.before_seq,
        request.since_seq,
        request
            .limit
            .unwrap_or(crate::message_store::THREAD_PAGE_REPLIES),
    )
    .await
    .map(Json)
    .map_err(api_error)
}

async fn api_load_ui_state(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(request): Json<crate::ui_state::UiStateRequest>,
) -> Result<impl IntoResponse, Response> {
    let desktop = is_desktop_request(&headers);
    crate::ui_state::load_ui_state_request_in_pool(&state.pool, request)
        .await
        .map(|mut patch| {
            if !desktop {
                crate::web_avatar::rewrite_avatars(&mut patch);
            }
            Json(patch)
        })
        .map_err(api_error)
}

async fn api_events(
    State(state): State<Arc<WebState>>,
    Query(query): Query<EventsQuery>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, Response> {
    let mut subscription = crate::ui_event_hub::UiEventSubscription::connect(
        &state.pool,
        requested_event_cursor(&headers, &query),
    )
    .await
    .map_err(api_error)?;
    let stream = async_stream::stream! {
        yield Ok::<Event, Infallible>(Event::default().comment("ready"));
        loop {
            match subscription.recv().await {
                Ok(batch) => {
                    if batch.replay_gap {
                        yield Ok(Event::default().id(batch.cursor.to_string()).event("lantor")
                            .data(json!({"type":"refresh", "reason":"event_replay_gap"}).to_string()));
                    }
                    for delivery in batch.events {
                        yield Ok(Event::default().id(delivery.cursor.to_string()).event("lantor").data(delivery.event));
                    }
                }
                Err(err) => {
                    yield Ok(Event::default().event("error").data(err));
                    break; // Reconnect with Last-Event-ID through the normal replay path.
                }
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn api_owner_avatar(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let profile = crate::agent_profile::load_owner_profile(&state.pool)
        .await
        .map_err(api_error)?;
    Ok(crate::web_avatar::avatar_response(
        &profile.avatar,
        &headers,
    ))
}

async fn api_agent_avatar(
    State(state): State<Arc<WebState>>,
    AxumPath(agent_id): AxumPath<Uuid>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let avatar: Option<String> = sqlx::query_scalar("select avatar from agents where id = $1")
        .bind(agent_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(to_string)
        .map_err(api_error)?;
    let avatar = avatar.ok_or_else(|| {
        api_error_status(StatusCode::NOT_FOUND, "agent does not exist".to_owned())
    })?;
    Ok(crate::web_avatar::avatar_response(&avatar, &headers))
}

async fn api_attachment(
    State(state): State<Arc<WebState>>,
    AxumPath(attachment_id): AxumPath<Uuid>,
    Query(query): Query<AttachmentQuery>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let row = sqlx::query(
        r#"
        select original_name, mime_type, storage_path
        from message_attachments
        where id = $1
        "#,
    )
    .bind(attachment_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(to_string)
    .map_err(api_error)?
    .ok_or_else(|| api_error("attachment does not exist".to_owned()))?;

    let original_name: String = row.get("original_name");
    let mime_type: String = row.get("mime_type");
    let storage_path: String = row.get("storage_path");
    if let Some(width) = query.w {
        if width != 480 {
            return Err(api_error("supported thumbnail width is 480".to_owned()));
        }
        if let Some(response) = thumbnail_response::serve_thumbnail(
            attachment_id,
            &mime_type,
            Path::new(&storage_path),
            &method,
            &headers,
        )
        .await
        {
            return Ok(response);
        }
    }
    attachment_response::serve_attachment(
        attachment_id,
        &original_name,
        &mime_type,
        Path::new(&storage_path),
        &method,
        &headers,
    )
    .await
}

#[path = "web_attachment.rs"]
mod attachment_response;

#[derive(Default, Deserialize)]
struct AttachmentQuery {
    w: Option<u32>,
}

#[path = "web_thumbnail.rs"]
mod thumbnail_response;

fn api_error(message: String) -> Response {
    api_error_status(StatusCode::BAD_REQUEST, message)
}

fn api_error_status(status: StatusCode, message: String) -> Response {
    (status, Json(ApiError { ok: false, message })).into_response()
}

#[cfg(test)]
#[path = "tests/web_static.rs"]
mod static_tests;

#[cfg(test)]
#[path = "tests/bootstrap_recency.rs"]
mod bootstrap_recency_tests;

#[cfg(test)]
mod tests {
    use axum::http::{HeaderMap, HeaderValue};

    use super::{
        cloudflare_access_session_from_headers, event_stream_start, requested_event_cursor,
        resolve_web_bind_value, EventsQuery, CLOUDFLARE_ACCESS_LOGOUT_URL, DEFAULT_LANTOR_WEB_BIND,
    };
    use crate::models::WebAccessSession;
    use crate::test_support::{drop_test_schema, test_pool};

    #[test]
    fn cloudflare_access_session_detects_verified_proxy_headers() {
        let mut headers = HeaderMap::new();
        assert_eq!(cloudflare_access_session_from_headers(&headers), None);

        headers.insert("cf-access-jwt-assertion", HeaderValue::from_static("   "));
        assert_eq!(cloudflare_access_session_from_headers(&headers), None);

        headers.insert(
            "cf-access-jwt-assertion",
            HeaderValue::from_static("eyJhbGciOiJSUzI1NiJ9.payload.sig"),
        );
        assert_eq!(
            cloudflare_access_session_from_headers(&headers),
            Some(WebAccessSession {
                provider: "cloudflare_access".to_owned(),
                email: None,
                logout_url: CLOUDFLARE_ACCESS_LOGOUT_URL.to_owned(),
            })
        );

        headers.insert(
            "cf-access-authenticated-user-email",
            HeaderValue::from_static(" dylan@example.com "),
        );
        assert_eq!(
            cloudflare_access_session_from_headers(&headers),
            Some(WebAccessSession {
                provider: "cloudflare_access".to_owned(),
                email: Some("dylan@example.com".to_owned()),
                logout_url: CLOUDFLARE_ACCESS_LOGOUT_URL.to_owned(),
            })
        );
    }

    #[test]
    fn web_bind_defaults_to_loopback_and_honors_overrides() {
        assert_eq!(
            resolve_web_bind_value(None).as_deref(),
            Some(DEFAULT_LANTOR_WEB_BIND)
        );
        assert_eq!(
            resolve_web_bind_value(Some("  ")).as_deref(),
            Some(DEFAULT_LANTOR_WEB_BIND)
        );
        assert_eq!(
            resolve_web_bind_value(Some("0.0.0.0:9000")).as_deref(),
            Some("0.0.0.0:9000")
        );
        assert_eq!(resolve_web_bind_value(Some("off")), None);
    }

    #[test]
    fn last_event_id_header_takes_precedence_over_query_cursor() {
        let mut headers = HeaderMap::new();
        headers.insert("last-event-id", HeaderValue::from_static("12"));
        let query = EventsQuery { cursor: Some(7) };

        assert_eq!(requested_event_cursor(&headers, &query), Some(12));
    }

    #[tokio::test]
    async fn event_stream_detects_a_pruned_replay_gap() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            for index in 1..=3 {
                sqlx::query("insert into ui_events (event_json) values ($1)")
                    .bind(format!(r#"{{"type":"refresh","reason":"event-{index}"}}"#))
                    .execute(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            }
            let first_id: i64 = sqlx::query_scalar("select min(id) from ui_events")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
            sqlx::query("delete from ui_events where id <= $1")
                .bind(first_id + 1)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;

            let (last_id, replay_gap) = event_stream_start(&pool, Some(first_id)).await?;
            let max_id: i64 = sqlx::query_scalar("select max(id) from ui_events")
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
            assert!(replay_gap);
            assert_eq!(last_id, max_id);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }
}

#[cfg(test)]
#[path = "tests/web_sync.rs"]
mod sync_tests;

#[cfg(test)]
#[path = "tests/bootstrap_slim.rs"]
mod bootstrap_slim_tests;

#[cfg(test)]
#[path = "tests/sse_push.rs"]
mod sse_push_tests;

#[cfg(test)]
#[path = "tests/web_attachments.rs"]
mod attachment_tests;
