use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::ui_notifications::{enqueue_ui_event_in_tx, UiEvent};
use crate::{
    agent_environment::normalize_agent_environment_variables,
    agent_workspace::load_agent_workspace_summary,
    app::{to_string, CommandResult},
    attachments::remove_attachment_files,
    db::expand_home_path,
    domain::reminders::cancel_agent_reminders,
    events::activity::record_agent_activity,
    models::{
        Agent, AgentCredits, AgentSubscriptionStatus, AgentSubscriptionWindow, OwnerProfile,
        UiPreferences,
    },
    prompts::ensure_agent_workspace,
    runtime::warm::request_restart_in_tx,
};

pub(crate) const DEFAULT_OWNER_DISPLAY_NAME: &str = "Me";
const DEFAULT_OWNER_AVATAR: &str = "dicebear:dylan:owner";
const DEFAULT_OWNER_DESCRIPTION: &str = "local owner";
const DEFAULT_WATCHED_APPS: [&str; 3] = ["Notion", "Slack", "Gmail"];
const MAX_WATCHED_APPS: usize = 30;
const MAX_WATCHED_APP_NAME_CHARS: usize = 60;
const MAX_UI_PREFERENCE_CHARS: usize = 40;
pub(crate) const MIN_CONTEXT_LIMIT_TOKENS: i64 = 20_000;

fn normalize_context_limit_tokens(value: Option<i64>) -> CommandResult<i64> {
    let limit = value.unwrap_or_default().max(0);
    if limit > 0 && limit < MIN_CONTEXT_LIMIT_TOKENS {
        return Err(format!(
            "context limit must be at least {MIN_CONTEXT_LIMIT_TOKENS} tokens (or 0 to disable)"
        ));
    }
    Ok(limit)
}

fn default_watched_apps() -> Vec<String> {
    DEFAULT_WATCHED_APPS.map(str::to_owned).to_vec()
}

/// Trims names and drops blanks and case-insensitive duplicates, keeping order.
fn normalize_watched_apps(apps: Vec<String>) -> CommandResult<Vec<String>> {
    let mut seen = std::collections::HashSet::new();
    let mut names = Vec::new();
    for app in apps {
        let name = app.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() {
            continue;
        }
        if name.chars().count() > MAX_WATCHED_APP_NAME_CHARS {
            return Err(format!(
                "app names are limited to {MAX_WATCHED_APP_NAME_CHARS} characters"
            ));
        }
        if seen.insert(name.to_lowercase()) {
            names.push(name);
        }
    }
    if names.len() > MAX_WATCHED_APPS {
        return Err(format!("watch at most {MAX_WATCHED_APPS} apps"));
    }
    Ok(names)
}

pub(crate) async fn update_watched_apps_in_pool(
    pool: &SqlitePool,
    apps: Vec<String>,
) -> CommandResult<Vec<String>> {
    let apps = normalize_watched_apps(apps)?;
    let encoded = serde_json::to_string(&apps).map_err(to_string)?;
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        insert into owner_profile (id, watched_apps, updated_at)
        values (1, $1, strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
        on conflict (id) do update set
            watched_apps = excluded.watched_apps,
            updated_at = excluded.updated_at
        "#,
    )
    .bind(encoded)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "owner_profile_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(apps)
}

/// Checks only the shape: the frontend owns the list of choices and ignores
/// one it does not know.
fn validate_ui_preference(value: Option<&str>) -> CommandResult<()> {
    let valid = value.is_none_or(|value| {
        (1..=MAX_UI_PREFERENCE_CHARS).contains(&value.len())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    });
    valid
        .then_some(())
        .ok_or_else(|| "display preference is not a valid name".to_owned())
}

/// Saves the preferences that are set, keeps the others, and returns all of them.
pub(crate) async fn update_ui_preferences_in_pool(
    pool: &SqlitePool,
    changes: UiPreferences,
) -> CommandResult<UiPreferences> {
    validate_ui_preference(changes.font_preset.as_deref())?;
    validate_ui_preference(changes.channel_sort.as_deref())?;
    let mut transaction = pool.begin().await.map_err(to_string)?;
    let row = sqlx::query(
        r#"
        insert into owner_profile (id, font_preset, channel_sort, updated_at)
        values (1, $1, $2, strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
        on conflict (id) do update set
            font_preset = coalesce(excluded.font_preset, owner_profile.font_preset),
            channel_sort = coalesce(excluded.channel_sort, owner_profile.channel_sort),
            updated_at = excluded.updated_at
        returning font_preset, channel_sort
        "#,
    )
    .bind(changes.font_preset)
    .bind(changes.channel_sort)
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "owner_profile_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(UiPreferences {
        font_preset: row.get("font_preset"),
        channel_sort: row.get("channel_sort"),
    })
}

pub(crate) async fn update_owner_profile_in_pool(
    pool: &SqlitePool,
    display_name: String,
    avatar: String,
    description: String,
) -> CommandResult<()> {
    let display_name = display_name.trim();
    if display_name.is_empty() {
        return Err("display name is empty".to_owned());
    }
    // Web forms echo the served `/api/avatars/...` URL back; keep the stored image.
    let avatar = avatar.trim();
    let avatar = (!crate::web_avatar::is_avatar_url(avatar)).then_some(avatar);

    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        insert into owner_profile (id, display_name, avatar, description, updated_at)
        values (1, $1, coalesce($2, $4), $3, strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
        on conflict (id) do update set
            display_name = excluded.display_name,
            avatar = coalesce($2, owner_profile.avatar),
            description = excluded.description,
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        "#,
    )
    .bind(display_name)
    .bind(avatar)
    .bind(description.trim())
    .bind(DEFAULT_OWNER_AVATAR)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "owner_profile_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(())
}

/// Splits a legacy suffixed Antigravity model id such as
/// `gemini-4-neon-xhigh` into its base model and effort tier.
pub(crate) fn split_antigravity_legacy_model(model: &str) -> (&str, Option<&'static str>) {
    let trimmed = model.trim();
    let Some((base, suffix)) = trimmed.rsplit_once('-') else {
        return (trimmed, None);
    };
    let is_versioned_gemini = base
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("gemini-"))
        && base.as_bytes().get(7).is_some_and(u8::is_ascii_digit);
    if !is_versioned_gemini {
        return (trimmed, None);
    }
    let effort = match suffix.to_ascii_lowercase().as_str() {
        "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "xhigh" => "xhigh",
        "max" => "max",
        _ => return (trimmed, None),
    };
    (base, Some(effort))
}

fn normalize_antigravity_model_and_effort(
    model: &str,
    value: Option<&str>,
) -> CommandResult<(String, String)> {
    let (base_model, legacy_effort) = split_antigravity_legacy_model(model);
    let normalized_model = base_model.to_ascii_lowercase();
    let requested = value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase)
        .or_else(|| legacy_effort.map(str::to_owned));
    let effort = match normalized_model.as_str() {
        "gemini-pro-orchestrator" => match requested.as_deref() {
            None => String::new(),
            Some(effort) => {
                return Err(format!(
                    "Antigravity model {normalized_model} does not support reasoning effort {effort}"
                ));
            }
        },
        "gemini-3.1-pro" => match requested.as_deref().unwrap_or("low") {
            "low" => "low".to_owned(),
            "high" => "high".to_owned(),
            effort @ ("medium" | "xhigh" | "max") => {
                return Err(format!(
                    "Antigravity model {normalized_model} does not support reasoning effort {effort}"
                ));
            }
            effort => return Err(format!("invalid Antigravity effort: {effort}")),
        },
        "gemini-4-neon" => match requested.as_deref().unwrap_or("medium") {
            effort @ ("low" | "medium" | "high" | "xhigh") => effort.to_owned(),
            effort @ "max" => {
                return Err(format!(
                    "Antigravity model {normalized_model} does not support reasoning effort {effort}"
                ));
            }
            effort => return Err(format!("invalid Antigravity effort: {effort}")),
        },
        "gemini-4-carbon" | "gemini-4-hydrogen" | "gemini-4-argon" | "gemini-3.8-flash"
        | "gemini-3.7-flash" | "gemini-3.6-flash" => match requested.as_deref().unwrap_or("medium")
        {
            effort @ ("low" | "medium" | "high") => effort.to_owned(),
            effort @ ("xhigh" | "max") => {
                return Err(format!(
                    "Antigravity model {normalized_model} does not support reasoning effort {effort}"
                ));
            }
            effort => return Err(format!("invalid Antigravity effort: {effort}")),
        },
        _ => match requested.as_deref() {
            None => String::new(),
            Some(effort @ ("low" | "medium" | "high" | "xhigh" | "max")) => effort.to_owned(),
            Some(effort) => return Err(format!("invalid Antigravity effort: {effort}")),
        },
    };
    Ok((base_model.to_owned(), effort))
}

fn normalize_reasoning_effort(
    runtime: &str,
    model: &str,
    value: Option<&str>,
) -> CommandResult<String> {
    if runtime.eq_ignore_ascii_case("codex") {
        let effort = value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("medium")
            .to_ascii_lowercase();
        let model = model.trim().to_ascii_lowercase();
        let generation = model
            .strip_prefix("gpt-")
            .and_then(|name| name.split(|c: char| !c.is_ascii_digit()).next())
            .and_then(|major| major.parse::<u32>().ok());
        if generation.is_some_and(|major| major < 6) {
            return Err(format!(
                "Codex model {model} is retired in Lantor; choose a GPT-6 or newer model"
            ));
        }
        let supports_ultra = matches!(
            model.as_str(),
            "gpt-6.3-astra"
                | "gpt-6.2-astra"
                | "gpt-6.2-sol"
                | "gpt-6-astra"
                | "gpt-6.1-sol"
                | "gpt-6.1-terra"
                | "gpt-6-sol"
        );
        let supports_max = supports_ultra || model == "gpt-6-luna";
        return match effort.as_str() {
            "low" | "medium" | "high" | "xhigh" => Ok(effort),
            "max" if supports_max => Ok(effort),
            "ultra" if supports_ultra => Ok(effort),
            "max" | "ultra" => Err(format!(
                "Codex model {model} does not support reasoning effort {effort}"
            )),
            _ => Err(format!("invalid Codex reasoning effort: {effort}")),
        };
    }
    if runtime.eq_ignore_ascii_case("claude") {
        let effort = value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or_default()
            .to_ascii_lowercase();
        return match effort.as_str() {
            "" => Ok(String::new()),
            "low" | "medium" | "high" | "xhigh" | "max" => Ok(effort),
            _ => Err(format!("invalid Claude effort: {effort}")),
        };
    }
    if runtime.eq_ignore_ascii_case("antigravity") {
        return normalize_antigravity_model_and_effort(model, value).map(|(_, effort)| effort);
    }
    Ok(String::new())
}

/// Claude Code reads `--model` and `--effort` only when its warm process
/// starts, so changing either needs a fresh process; the restart resumes the
/// stored session. Codex sends both with every turn and Antigravity ACP
/// applies both live via `session/set_config_option`, so neither needs a
/// restart.
fn claude_launch_flags_changed(
    stored: &sqlx::sqlite::SqliteRow,
    runtime: &str,
    model: &str,
    reasoning_effort: &str,
) -> bool {
    runtime == "claude"
        && stored.get::<String, _>("runtime") == runtime
        && (stored.get::<String, _>("model") != model
            || stored.get::<String, _>("reasoning_effort") != reasoning_effort)
}

fn normalize_service_tier(runtime: &str, value: Option<&str>) -> CommandResult<String> {
    if !runtime.eq_ignore_ascii_case("codex") {
        return Ok(String::new());
    }
    let tier = value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match tier.as_str() {
        "" | "default" => Ok(String::new()),
        "standard" => Ok(String::new()),
        "fast" => Ok(tier),
        _ => Err(format!("invalid Codex speed tier: {tier}")),
    }
}

pub(crate) fn normalize_execution_mode(
    runtime: &str,
    value: Option<&str>,
) -> CommandResult<String> {
    if !runtime.eq_ignore_ascii_case("antigravity") {
        return Ok(String::new());
    }
    let mode = value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match mode.as_str() {
        "" => Ok(String::new()),
        "default" | "accept-edits" | "auto" | "plan" => Ok(mode),
        _ => Err(format!("invalid Antigravity execution mode: {mode}")),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn create_agent_in_pool(
    pool: &SqlitePool,
    handle: String,
    display_name: String,
    role: Option<String>,
    runtime: String,
    model: String,
    reasoning_effort: Option<String>,
    service_tier: Option<String>,
    execution_mode: Option<String>,
    avatar: Option<String>,
    description: Option<String>,
    launch_command: String,
    environment_variables: Option<String>,
    working_directory: String,
    daily_budget_micros: Option<i64>,
    context_limit_tokens: Option<i64>,
) -> CommandResult<Uuid> {
    let normalized_handle = handle.trim().trim_start_matches('@');
    if normalized_handle.is_empty() {
        return Err("agent handle is empty".to_owned());
    }
    let display_name = if display_name.trim().is_empty() {
        normalized_handle
    } else {
        display_name.trim()
    };
    let role = role
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("agent");
    let avatar = avatar
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            normalized_handle
                .chars()
                .next()
                .map(|c| c.to_uppercase().to_string())
                .unwrap_or_else(|| "A".to_owned())
        });
    let description = description
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Local agent");
    let daily_budget_micros = daily_budget_micros.unwrap_or_default().max(0);
    let context_limit_tokens = normalize_context_limit_tokens(context_limit_tokens)?;
    let working_directory = expand_home_path(&working_directory);
    ensure_agent_workspace(&working_directory, normalized_handle)?;
    let runtime = runtime.trim();
    let (model, reasoning_effort) = if runtime.eq_ignore_ascii_case("antigravity") {
        normalize_antigravity_model_and_effort(&model, reasoning_effort.as_deref())?
    } else {
        let model = model.trim().to_owned();
        let reasoning_effort =
            normalize_reasoning_effort(runtime, &model, reasoning_effort.as_deref())?;
        (model, reasoning_effort)
    };
    let model = model.as_str();
    let service_tier = normalize_service_tier(runtime, service_tier.as_deref())?;
    let execution_mode = normalize_execution_mode(runtime, execution_mode.as_deref())?;
    let environment_variables =
        normalize_agent_environment_variables(environment_variables.as_deref())?;
    let stored = sqlx::query(
        "select runtime, model, reasoning_effort, environment_variables, context_limit_tokens from agents where handle = $1",
    )
    .bind(normalized_handle)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    let subscription_scope_changed = stored.as_ref().is_some_and(|row| {
        row.get::<String, _>("runtime") != runtime
            || row.get::<String, _>("environment_variables") != environment_variables
    });
    let restart_needed = stored.as_ref().is_some_and(|row| {
        claude_launch_flags_changed(row, runtime, model, &reasoning_effort)
            || (runtime.eq_ignore_ascii_case("claude")
                && row.get::<i64, _>("context_limit_tokens") != context_limit_tokens)
    });

    let mut transaction = pool.begin().await.map_err(to_string)?;
    let agent_id: Uuid = sqlx::query_scalar(
        r#"
        insert into agents (
            handle, display_name, role, status, runtime, model, avatar, description,
            launch_command, environment_variables, working_directory, daily_budget_micros,
            context_limit_tokens, reasoning_effort, service_tier, execution_mode
        )
        values ($1, $2, $3, 'idle', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        on conflict (handle) do update set
            display_name = excluded.display_name,
            role = excluded.role,
            runtime = excluded.runtime,
            model = excluded.model,
            avatar = excluded.avatar,
            description = excluded.description,
            launch_command = excluded.launch_command,
            environment_variables = excluded.environment_variables,
            working_directory = excluded.working_directory,
            daily_budget_micros = excluded.daily_budget_micros,
            context_limit_tokens = excluded.context_limit_tokens,
            reasoning_effort = excluded.reasoning_effort,
            service_tier = excluded.service_tier,
            execution_mode = excluded.execution_mode
        returning id
        "#,
    )
    .bind(normalized_handle)
    .bind(display_name)
    .bind(role)
    .bind(runtime)
    .bind(model)
    .bind(avatar)
    .bind(description)
    .bind(launch_command.trim())
    .bind(&environment_variables)
    .bind(&working_directory)
    .bind(daily_budget_micros)
    .bind(context_limit_tokens)
    .bind(&reasoning_effort)
    .bind(&service_tier)
    .bind(&execution_mode)
    .fetch_one(&mut *transaction)
    .await
    .map_err(to_string)?;
    if subscription_scope_changed {
        sqlx::query("delete from agent_subscription_status where agent_id = $1")
            .bind(agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
    }
    if restart_needed {
        request_restart_in_tx(&mut transaction, agent_id).await?;
    }
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "agent_created",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "profile",
        "Agent profile saved",
        format!(
            "runtime={} model={} reasoning_effort={} service_tier={} execution_mode={}",
            runtime, model, reasoning_effort, service_tier, execution_mode
        ),
    )
    .await?;
    Ok(agent_id)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn update_agent_in_pool(
    pool: &SqlitePool,
    agent_id: Uuid,
    handle: String,
    display_name: String,
    role: Option<String>,
    runtime: String,
    model: String,
    reasoning_effort: Option<String>,
    service_tier: Option<String>,
    execution_mode: Option<String>,
    avatar: Option<String>,
    description: String,
    launch_command: String,
    environment_variables: Option<String>,
    working_directory: String,
    daily_budget_micros: Option<i64>,
    context_limit_tokens: Option<i64>,
) -> CommandResult<()> {
    let normalized_handle = handle.trim().trim_start_matches('@');
    if normalized_handle.is_empty() {
        return Err("agent handle is empty".to_owned());
    }
    let display_name = if display_name.trim().is_empty() {
        normalized_handle
    } else {
        display_name.trim()
    };
    let role = role
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("agent");
    let avatar = avatar
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            normalized_handle
                .chars()
                .next()
                .map(|c| c.to_uppercase().to_string())
                .unwrap_or_else(|| "A".to_owned())
        });
    // Web forms echo the served `/api/avatars/...` URL back; keep the stored image.
    let avatar = (!crate::web_avatar::is_avatar_url(&avatar)).then_some(avatar);
    let daily_budget_micros = daily_budget_micros.unwrap_or_default().max(0);
    let context_limit_tokens = normalize_context_limit_tokens(context_limit_tokens)?;
    let working_directory = expand_home_path(&working_directory);
    ensure_agent_workspace(&working_directory, normalized_handle)?;
    let runtime = runtime.trim();
    let (model, reasoning_effort) = if runtime.eq_ignore_ascii_case("antigravity") {
        normalize_antigravity_model_and_effort(&model, reasoning_effort.as_deref())?
    } else {
        let model = model.trim().to_owned();
        let reasoning_effort =
            normalize_reasoning_effort(runtime, &model, reasoning_effort.as_deref())?;
        (model, reasoning_effort)
    };
    let model = model.as_str();
    let service_tier = normalize_service_tier(runtime, service_tier.as_deref())?;
    let execution_mode = normalize_execution_mode(runtime, execution_mode.as_deref())?;
    let environment_variables =
        normalize_agent_environment_variables(environment_variables.as_deref())?;
    let stored = sqlx::query(
        "select runtime, model, reasoning_effort, environment_variables, context_limit_tokens from agents where id = $1",
    )
    .bind(agent_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;
    let subscription_scope_changed = stored.as_ref().is_some_and(|row| {
        row.get::<String, _>("runtime") != runtime
            || row.get::<String, _>("environment_variables") != environment_variables
    });
    let restart_needed = stored.as_ref().is_some_and(|row| {
        claude_launch_flags_changed(row, runtime, model, &reasoning_effort)
            || (runtime.eq_ignore_ascii_case("claude")
                && row.get::<i64, _>("context_limit_tokens") != context_limit_tokens)
    });

    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        update agents
        set handle = $2,
            display_name = $3,
            role = $4,
            runtime = $5,
            model = $6,
            avatar = coalesce($7, avatar),
            description = $8,
            launch_command = $9,
            environment_variables = $10,
            working_directory = $11,
            daily_budget_micros = $12,
            context_limit_tokens = $13,
            reasoning_effort = $14,
            service_tier = $15,
            execution_mode = $16
        where id = $1
        "#,
    )
    .bind(agent_id)
    .bind(normalized_handle)
    .bind(display_name)
    .bind(role)
    .bind(runtime)
    .bind(model)
    .bind(avatar)
    .bind(description.trim())
    .bind(launch_command.trim())
    .bind(&environment_variables)
    .bind(&working_directory)
    .bind(daily_budget_micros)
    .bind(context_limit_tokens)
    .bind(&reasoning_effort)
    .bind(&service_tier)
    .bind(&execution_mode)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    if subscription_scope_changed {
        sqlx::query("delete from agent_subscription_status where agent_id = $1")
            .bind(agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(to_string)?;
    }
    if restart_needed {
        request_restart_in_tx(&mut transaction, agent_id).await?;
    }
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "agent_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "profile",
        "Agent profile updated",
        format!(
            "runtime={} model={} reasoning_effort={} service_tier={} execution_mode={}",
            runtime, model, reasoning_effort, service_tier, execution_mode
        ),
    )
    .await?;
    Ok(())
}

pub(crate) async fn delete_agent_in_pool(pool: &SqlitePool, agent_id: Uuid) -> CommandResult<()> {
    let active_run: Option<Uuid> = sqlx::query_scalar(
        r#"
        select id
        from agent_runs
        where agent_id = $1
          and stopped_at is null
          and status in ('starting', 'running', 'stopping')
        limit 1
        "#,
    )
    .bind(agent_id)
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;

    if active_run.is_some() {
        return Err("stop the agent before deleting it".to_owned());
    }

    let agent_handle: Option<String> =
        sqlx::query_scalar("select handle from agents where id = $1")
            .bind(agent_id)
            .fetch_optional(pool)
            .await
            .map_err(to_string)?;
    let Some(agent_handle) = agent_handle else {
        return Err("agent does not exist".to_owned());
    };

    record_agent_activity(
        pool,
        Some(agent_id),
        None,
        "profile",
        "Agent profile deleted",
        format!("@{agent_handle}"),
    )
    .await?;

    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(to_string)?;
    let attachment_paths = sqlx::query_scalar::<_, String>(
        r#"
        select ma.storage_path
        from message_attachments ma
        join messages m on m.id = ma.message_id
        join channels c on c.id = m.channel_id
        where c.kind = 'dm' and c.dm_agent_id = $1
        "#,
    )
    .bind(agent_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(to_string)?;
    // Deleting the agent row clears `creator_agent_id`, so this comes first.
    cancel_agent_reminders(&mut tx, agent_id).await?;
    let result = sqlx::query("delete from agents where id = $1")
        .bind(agent_id)
        .execute(&mut *tx)
        .await
        .map_err(to_string)?;
    if result.rows_affected() == 0 {
        return Err("agent does not exist".to_owned());
    }
    enqueue_ui_event_in_tx(
        &mut tx,
        &UiEvent::Refresh {
            reason: "agent_deleted",
        },
    )
    .await?;
    tx.commit().await.map_err(to_string)?;
    remove_attachment_files(&attachment_paths);

    Ok(())
}

pub(crate) async fn load_owner_profile(pool: &SqlitePool) -> CommandResult<OwnerProfile> {
    let row = sqlx::query(
        r#"
        select display_name, avatar, description, watched_apps, font_preset, channel_sort,
            (select substr(api_key, -4) from voice_input_key where id = 1) as voice_input_key_hint
        from owner_profile
        where id = 1
        "#,
    )
    .fetch_optional(pool)
    .await
    .map_err(to_string)?;

    Ok(row
        .map(|row| OwnerProfile {
            display_name: row.get("display_name"),
            avatar: row.get("avatar"),
            description: row.get("description"),
            watched_apps: serde_json::from_str(row.get::<&str, _>("watched_apps"))
                .unwrap_or_else(|_| default_watched_apps()),
            ui_preferences: UiPreferences {
                font_preset: row.get("font_preset"),
                channel_sort: row.get("channel_sort"),
            },
            voice_input_key_hint: row.get("voice_input_key_hint"),
        })
        .unwrap_or_else(|| OwnerProfile {
            display_name: DEFAULT_OWNER_DISPLAY_NAME.to_owned(),
            avatar: DEFAULT_OWNER_AVATAR.to_owned(),
            description: DEFAULT_OWNER_DESCRIPTION.to_owned(),
            watched_apps: default_watched_apps(),
            ui_preferences: UiPreferences::default(),
            voice_input_key_hint: None,
        }))
}

pub(crate) async fn load_agents(pool: &SqlitePool) -> CommandResult<Vec<Agent>> {
    load_agents_with_details(pool, None, true).await
}

pub(crate) async fn load_agent_summaries(pool: &SqlitePool) -> CommandResult<Vec<Agent>> {
    load_agents_with_details(pool, None, false).await
}

pub(crate) async fn load_agent_detail_in_pool(
    pool: &SqlitePool,
    agent_id: Uuid,
) -> CommandResult<Agent> {
    load_agents_with_details(pool, Some(agent_id), true)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| "agent does not exist".to_owned())
}

async fn load_agents_with_details(
    pool: &SqlitePool,
    agent_id: Option<Uuid>,
    include_details: bool,
) -> CommandResult<Vec<Agent>> {
    let rows = sqlx::query(
        r#"
        select
            a.id,
            handle,
            display_name,
            role,
            a.status,
            runtime,
            model,
            reasoning_effort,
            service_tier,
            execution_mode,
            avatar,
            description,
            case when $2 then launch_command else '' end as launch_command,
            case when $2 then environment_variables else '' end as environment_variables,
            working_directory,
            daily_budget_micros,
            context_limit_tokens,
            subscription.provider as subscription_provider,
            subscription.plan as subscription_plan,
            subscription.status as subscription_status,
            subscription.windows_json as subscription_windows_json,
            subscription.observed_at as subscription_observed_at,
            subscription.billing as subscription_billing,
            subscription.credits_json as subscription_credits_json,
            subscription.account_id as subscription_account_id,
            a.session_reset_at,
            coalesce((
                select r.current_input_tokens
                from agent_runs r
                where r.agent_id = a.id
                  and r.current_input_tokens > 0
                  and (
                      a.session_reset_at is null
                      or julianday(r.started_at) > julianday(a.session_reset_at)
                  )
                order by r.started_at desc
                limit 1
            ), 0) as context_tokens
        from agents a
        left join agent_subscription_status subscription on subscription.agent_id = a.id
        where ($1 is null or a.id = $1)
        order by case when handle = 'Hancock' then 0 else 1 end, display_name
        "#,
    )
    .bind(agent_id)
    .bind(include_details)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;

    let workspaces = if include_details {
        let directories: Vec<String> = rows
            .iter()
            .map(|row| row.get::<String, _>("working_directory"))
            .collect();
        tokio::task::spawn_blocking(move || {
            directories
                .into_iter()
                .map(|dir| load_agent_workspace_summary(&dir))
                .collect::<Vec<_>>()
        })
        .await
        .map_err(to_string)?
    } else {
        Vec::new()
    };

    Ok(rows
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let working_directory: String = row.get("working_directory");
            let workspace = workspaces.get(index);
            let subscription_provider = row.get::<Option<String>, _>("subscription_provider");
            let subscription_status = subscription_provider.and_then(|provider| {
                let runtime = row.get::<String, _>("runtime");
                if !provider.eq_ignore_ascii_case(&runtime) {
                    return None;
                }
                let windows_json = row
                    .get::<Option<String>, _>("subscription_windows_json")
                    .unwrap_or_else(|| "[]".to_owned());
                let windows = serde_json::from_str::<Vec<AgentSubscriptionWindow>>(&windows_json)
                    .unwrap_or_default();
                Some(AgentSubscriptionStatus {
                    provider,
                    plan: row.get("subscription_plan"),
                    status: row
                        .get::<Option<String>, _>("subscription_status")
                        .unwrap_or_else(|| "unknown".to_owned()),
                    windows,
                    observed_at: row
                        .get::<Option<String>, _>("subscription_observed_at")
                        .unwrap_or_default(),
                    billing: row
                        .get::<Option<String>, _>("subscription_billing")
                        .unwrap_or_default(),
                    credits: row
                        .get::<Option<String>, _>("subscription_credits_json")
                        .and_then(|json| serde_json::from_str::<AgentCredits>(&json).ok()),
                    account_id: row.get("subscription_account_id"),
                })
            });
            Agent {
                id: row.get("id"),
                handle: row.get("handle"),
                display_name: row.get("display_name"),
                role: row.get("role"),
                status: row.get("status"),
                runtime: row.get("runtime"),
                model: row.get("model"),
                reasoning_effort: row.get("reasoning_effort"),
                service_tier: row.get("service_tier"),
                execution_mode: row.get("execution_mode"),
                avatar: row.get("avatar"),
                description: row.get("description"),
                launch_command: row.get("launch_command"),
                environment_variables: row.get("environment_variables"),
                working_directory,
                workspace_exists: workspace.is_some_and(|value| value.exists),
                workspace_memory_path: workspace
                    .map(|value| value.memory_path.clone())
                    .unwrap_or_default(),
                workspace_memory_exists: workspace.is_some_and(|value| value.memory_exists),
                workspace_entries: workspace
                    .map(|value| value.entries.clone())
                    .unwrap_or_default(),
                details_loaded: include_details,
                daily_budget_micros: row.get("daily_budget_micros"),
                context_limit_tokens: row.get("context_limit_tokens"),
                subscription_status,
                context_tokens: row.get("context_tokens"),
                session_reset_at: row.get("session_reset_at"),
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{
        delete_agent_in_pool, load_owner_profile, normalize_antigravity_model_and_effort,
        normalize_execution_mode, normalize_reasoning_effort, split_antigravity_legacy_model,
        update_agent_in_pool, update_ui_preferences_in_pool, UiPreferences,
    };
    use crate::attachments::write_attachment_file;
    use crate::db::{db_connect_with_url, migrate};
    use sqlx::{Row, SqlitePool};
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn codex_reasoning_effort_is_limited_by_model_capability() {
        for (model, effort) in [
            ("gpt-6.3-astra", "max"),
            ("gpt-6.3-astra", "ultra"),
            ("gpt-6.2-astra", "max"),
            ("gpt-6.2-astra", "ultra"),
            ("gpt-6.2-sol", "max"),
            ("gpt-6.2-sol", "ultra"),
            ("gpt-6-astra", "max"),
            ("gpt-6-astra", "ultra"),
            ("gpt-6.1-sol", "max"),
            ("gpt-6.1-sol", "ultra"),
            ("gpt-6.1-terra", "max"),
            ("gpt-6.1-terra", "ultra"),
            ("gpt-6-sol", "max"),
            ("gpt-6-sol", "ultra"),
            ("gpt-6-luna", "max"),
            ("gpt-7", "medium"),
        ] {
            assert_eq!(
                normalize_reasoning_effort("codex", model, Some(effort)),
                Ok(effort.to_owned()),
                "{model} should support {effort}"
            );
        }

        for (model, effort) in [("gpt-6-luna", "ultra"), ("gpt-6-sol-custom", "ultra")] {
            assert!(
                normalize_reasoning_effort("codex", model, Some(effort)).is_err(),
                "{model} should reject {effort}"
            );
        }

        assert_eq!(
            normalize_reasoning_effort("codex", " GPT-6.1-TERRA ", Some(" ULTRA ")),
            Ok("ultra".to_owned())
        );
        assert_eq!(
            normalize_reasoning_effort("codex", "gpt-6.1-terra", None),
            Ok("medium".to_owned())
        );
        assert!(normalize_reasoning_effort("codex", "gpt-6.1-terra", Some("impossible")).is_err());
    }

    #[test]
    fn codex_profiles_reject_gpt_models_older_than_six() {
        for model in [
            "gpt-4o",
            "gpt-5.3-codex",
            "gpt-5.4-mini",
            "gpt-5.5",
            "gpt-5.6",
            "gpt-5.6-sol",
            " GPT-5.6-TERRA ",
            "gpt-5.6-luna",
        ] {
            let error = normalize_reasoning_effort("codex", model, Some("medium"))
                .expect_err("retired models must be rejected even at a supported effort");
            assert!(error.contains("choose a GPT-6 or newer model"), "{error}");
        }
    }

    async fn test_pool() -> Option<(SqlitePool, String)> {
        let database_path = std::env::temp_dir().join(format!(
            "lantor-profile-test-{}.sqlite",
            Uuid::new_v4().simple()
        ));
        let database_path = database_path.to_string_lossy().into_owned();
        let database_url = format!("sqlite://{database_path}");
        let pool = match db_connect_with_url(&database_url, 1).await {
            Ok(pool) => pool,
            Err(err) => {
                eprintln!("skipping SQLite-backed Lantor profile test: {err}");
                return None;
            }
        };
        if let Err(err) = migrate(&pool).await {
            eprintln!("skipping SQLite-backed Lantor profile test: {err}");
            drop_test_schema(pool, database_path).await;
            return None;
        }
        Some((pool, database_path))
    }

    async fn drop_test_schema(pool: SqlitePool, database_path: String) {
        pool.close().await;
        let _ = fs::remove_file(&database_path);
        let _ = fs::remove_file(format!("{database_path}-wal"));
        let _ = fs::remove_file(format!("{database_path}-shm"));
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

    async fn insert_channel(pool: &SqlitePool, name: &str) -> Result<Uuid, String> {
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

    async fn insert_dm_channel(pool: &SqlitePool, agent_id: Uuid) -> Result<Uuid, String> {
        sqlx::query_scalar(
            r#"
            insert into channels (name, description, kind, dm_agent_id)
            values ($1, 'test dm', 'dm', $2)
            returning id
            "#,
        )
        .bind(format!("dm:{agent_id}"))
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())
    }

    async fn insert_agent_message(
        pool: &SqlitePool,
        agent_id: Uuid,
        channel_id: Uuid,
        body: &str,
    ) -> Result<Uuid, String> {
        sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_agent_id, sender_name, sender_role, body, is_task)
            values ($1, $2, 'delete-me', 'agent', $3, false)
            returning id
            "#,
        )
        .bind(channel_id)
        .bind(agent_id)
        .bind(body)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())
    }

    #[tokio::test]
    async fn ui_preferences_survive_an_upgrade_and_change_one_at_a_time() {
        use crate::test_support::{drop_test_schema, test_pool};
        let (pool, path) = test_pool().await.unwrap();
        for column in ["font_preset", "channel_sort"] {
            sqlx::query(&format!("alter table owner_profile drop column {column}"))
                .execute(&pool)
                .await
                .unwrap();
        }
        migrate(&pool).await.unwrap();
        let preferences = |font: Option<&str>, sort: Option<&str>| UiPreferences {
            font_preset: font.map(str::to_owned),
            channel_sort: sort.map(str::to_owned),
        };
        assert_eq!(
            load_owner_profile(&pool).await.unwrap().ui_preferences,
            preferences(None, None),
            "an upgrade chooses nothing for the owner"
        );

        update_ui_preferences_in_pool(&pool, preferences(Some("allo"), None))
            .await
            .unwrap();
        let saved = update_ui_preferences_in_pool(&pool, preferences(None, Some("recent")))
            .await
            .unwrap();
        assert_eq!(saved, preferences(Some("allo"), Some("recent")));

        for invalid in ["", "Allo", "a b", "<b>", &"x".repeat(41)] {
            assert!(
                update_ui_preferences_in_pool(&pool, preferences(Some(invalid), Some("name")))
                    .await
                    .is_err(),
                "{invalid:?} is rejected"
            );
        }
        let profile = load_owner_profile(&pool).await.unwrap();
        assert_eq!(profile.ui_preferences, saved);
        let served = serde_json::to_value(&profile).unwrap();
        assert_eq!(served["font_preset"], "allo");
        assert_eq!(served["channel_sort"], "recent");

        let refreshes: i64 = sqlx::query_scalar(
            "select count(*) from ui_events where event_json like '%owner_profile_updated%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(refreshes, 2, "each saved change reaches the other devices");
        drop_test_schema(pool, path).await;
    }

    #[tokio::test]
    async fn delete_agent_cascades_dm_and_preserves_sender_text() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "delete-me").await?;
            let channel_id = insert_channel(&pool, "delete-agent").await?;
            let dm_channel_id = insert_dm_channel(&pool, agent_id).await?;
            let dm_message_id =
                insert_agent_message(&pool, agent_id, dm_channel_id, "before delete").await?;
            let attachment_id = Uuid::new_v4();
            let attachment_path =
                write_attachment_file(dm_message_id, attachment_id, "dm.txt", b"dm")?;
            sqlx::query(
                r#"
                insert into message_attachments (
                    id, message_id, original_name, mime_type, size_bytes, storage_path
                )
                values ($1, $2, 'dm.txt', 'text/plain', 2, $3)
                "#,
            )
            .bind(attachment_id)
            .bind(dm_message_id)
            .bind(&attachment_path)
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
            let channel_message_id =
                insert_agent_message(&pool, agent_id, channel_id, "channel message").await?;
            delete_agent_in_pool(&pool, agent_id).await?;

            let agent_count: i64 =
                sqlx::query_scalar("select count(*) from agents where id = $1")
                    .bind(agent_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(agent_count, 0);

            let dm_count: i64 =
                sqlx::query_scalar("select count(*) from channels where id = $1")
                    .bind(dm_channel_id)
                    .fetch_one(&pool)
                    .await
                    .map_err(|err| err.to_string())?;
            assert_eq!(dm_count, 0);

            let deleted_activity: i64 = sqlx::query_scalar(
                "select count(*) from agent_activities where agent_handle = 'delete-me' and title = 'Agent profile deleted'",
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(deleted_activity, 1);

            let message = sqlx::query(
                "select sender_agent_id, sender_name, body from messages where id = $1",
            )
            .bind(channel_message_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(message.get::<Option<Uuid>, _>("sender_agent_id"), None);
            assert_eq!(message.get::<String, _>("sender_name"), "delete-me");
            assert_eq!(message.get::<String, _>("body"), "channel message");
            assert!(!std::path::Path::new(&attachment_path).exists());
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    async fn save_agent(
        pool: &SqlitePool,
        agent_id: Uuid,
        runtime: &str,
        model: &str,
        reasoning_effort: &str,
        description: &str,
    ) -> Result<(), String> {
        update_agent_in_pool(
            pool,
            agent_id,
            "launch-flags".to_owned(),
            String::new(),
            None,
            runtime.to_owned(),
            model.to_owned(),
            Some(reasoning_effort.to_owned()),
            None,
            None,
            None,
            description.to_owned(),
            String::new(),
            None,
            String::new(),
            None,
            None,
        )
        .await
    }

    /// Reads and clears the agent's pending runtime restart request.
    async fn take_restart_request(pool: &SqlitePool, agent_id: Uuid) -> Result<bool, String> {
        let requested_at: Option<String> =
            sqlx::query_scalar("select runtime_restart_requested_at from agents where id = $1")
                .bind(agent_id)
                .fetch_one(pool)
                .await
                .map_err(|err| err.to_string())?;
        sqlx::query("update agents set runtime_restart_requested_at = null where id = $1")
            .bind(agent_id)
            .execute(pool)
            .await
            .map_err(|err| err.to_string())?;
        Ok(requested_at.is_some())
    }

    #[tokio::test]
    async fn changing_claude_model_or_effort_requests_a_fresh_process() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "launch-flags").await?;

            // Codex takes model and effort with every turn.
            save_agent(&pool, agent_id, "codex", "gpt-6-sol", "high", "test agent").await?;
            assert!(!take_restart_request(&pool, agent_id).await?);

            // Switching runtime starts the other provider's process anyway.
            save_agent(&pool, agent_id, "claude", "opus", "xhigh", "test agent").await?;
            assert!(!take_restart_request(&pool, agent_id).await?);

            save_agent(&pool, agent_id, "claude", "opus", "xhigh", "renamed").await?;
            assert!(!take_restart_request(&pool, agent_id).await?);

            save_agent(&pool, agent_id, "claude", "fable", "xhigh", "renamed").await?;
            assert!(take_restart_request(&pool, agent_id).await?);

            save_agent(&pool, agent_id, "claude", "fable", "max", "renamed").await?;
            assert!(take_restart_request(&pool, agent_id).await?);

            // Antigravity ACP applies model and thinking level live via
            // `session/set_config_option` without restarting the warm process.
            save_agent(
                &pool,
                agent_id,
                "antigravity",
                "gemini-4-neon",
                "high",
                "renamed",
            )
            .await?;
            assert!(!take_restart_request(&pool, agent_id).await?);

            save_agent(
                &pool,
                agent_id,
                "antigravity",
                "gemini-4-neon",
                "high",
                "same flags",
            )
            .await?;
            assert!(!take_restart_request(&pool, agent_id).await?);

            save_agent(
                &pool,
                agent_id,
                "antigravity",
                "gemini-4-neon",
                "xhigh",
                "same flags",
            )
            .await?;
            assert!(!take_restart_request(&pool, agent_id).await?);

            save_agent(
                &pool,
                agent_id,
                "antigravity",
                "gemini-4-carbon",
                "high",
                "same flags",
            )
            .await?;
            assert!(!take_restart_request(&pool, agent_id).await?);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        assert!(result.is_ok(), "{:?}", result.err());
    }

    #[test]
    fn antigravity_model_and_effort_follow_model_capability() {
        assert_eq!(
            split_antigravity_legacy_model("gemini-4-neon-xhigh"),
            ("gemini-4-neon", Some("xhigh"))
        );
        assert_eq!(
            split_antigravity_legacy_model("gemini-3.1-pro-low"),
            ("gemini-3.1-pro", Some("low"))
        );
        assert_eq!(
            split_antigravity_legacy_model("gemini-4-carbon"),
            ("gemini-4-carbon", None)
        );
        assert_eq!(
            split_antigravity_legacy_model("gemini-pro-orchestrator"),
            ("gemini-pro-orchestrator", None)
        );

        for (model, effort, expected_model, expected_effort) in [
            ("gemini-4-neon", Some("xhigh"), "gemini-4-neon", "xhigh"),
            ("gemini-4-neon", None, "gemini-4-neon", "medium"),
            ("gemini-4-neon-xhigh", None, "gemini-4-neon", "xhigh"),
            ("gemini-4-neon-xhigh", Some("low"), "gemini-4-neon", "low"),
            ("gemini-4-carbon", Some("high"), "gemini-4-carbon", "high"),
            ("gemini-3.1-pro", None, "gemini-3.1-pro", "low"),
            ("gemini-3.1-pro", Some("high"), "gemini-3.1-pro", "high"),
            (
                "gemini-pro-orchestrator",
                None,
                "gemini-pro-orchestrator",
                "",
            ),
            ("gemini-5-custom", Some("max"), "gemini-5-custom", "max"),
        ] {
            assert_eq!(
                normalize_antigravity_model_and_effort(model, effort),
                Ok((expected_model.to_owned(), expected_effort.to_owned())),
                "{model} + {effort:?}"
            );
        }

        for (model, effort) in [
            ("gemini-4-neon", "max"),
            ("gemini-4-carbon", "xhigh"),
            ("gemini-3.8-flash", "xhigh"),
            ("gemini-3.1-pro", "medium"),
            ("gemini-3.1-pro", "xhigh"),
            ("gemini-pro-orchestrator", "low"),
            ("gemini-4-neon", "turbo"),
        ] {
            assert!(
                normalize_antigravity_model_and_effort(model, Some(effort)).is_err(),
                "{model} should reject {effort}"
            );
        }

        for mode in ["default", "accept-edits", "auto", "plan"] {
            assert_eq!(
                normalize_execution_mode("antigravity", Some(mode)),
                Ok(mode.to_owned())
            );
        }
        assert_eq!(
            normalize_execution_mode("antigravity", None),
            Ok(String::new())
        );
        assert!(normalize_execution_mode("antigravity", Some("yolo")).is_err());
        assert_eq!(
            normalize_execution_mode("codex", Some("plan")),
            Ok(String::new())
        );
    }
}
