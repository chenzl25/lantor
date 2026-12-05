use std::collections::HashMap;
use std::env;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use sqlx::SqlitePool;
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

use crate::agent_environment::{agent_environment_value, apply_agent_environment_variables};
use crate::app::{to_string, CommandResult};
use crate::db::expand_home_path;
use crate::models::{AgentCredits, AgentSubscriptionStatus, AgentSubscriptionWindow};
use crate::ui_notifications::{enqueue_ui_event_in_tx, UiEvent};

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AgentSubscriptionSnapshot {
    pub(crate) provider: String,
    pub(crate) plan: Option<String>,
    pub(crate) status: String,
    pub(crate) windows: Vec<AgentSubscriptionWindow>,
    /// `windows`, `credits`, `metered`, or `unmetered`; see [`AgentSubscriptionStatus`].
    pub(crate) billing: String,
    pub(crate) credits: Option<AgentCredits>,
    pub(crate) account_id: Option<String>,
}

const BILLING_WINDOWS: &str = "windows";
const BILLING_CREDITS: &str = "credits";
const BILLING_METERED: &str = "metered";
const BILLING_UNMETERED: &str = "unmetered";
const ANTIGRAVITY_USAGE_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const ANTIGRAVITY_USAGE_PROBE_TTL: Duration = Duration::from_secs(5 * 60);

pub(crate) async fn persist_agent_subscription_status(
    pool: &SqlitePool,
    agent_id: Uuid,
    snapshot: &AgentSubscriptionSnapshot,
) -> CommandResult<()> {
    let windows_json = serde_json::to_string(&snapshot.windows).map_err(to_string)?;
    let credits_json = snapshot
        .credits
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(to_string)?;
    let observed_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        insert into agent_subscription_status (
            agent_id, provider, plan, status, windows_json, observed_at,
            billing, credits_json, account_id
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        on conflict (agent_id) do update set
            provider = excluded.provider,
            plan = excluded.plan,
            status = excluded.status,
            windows_json = excluded.windows_json,
            observed_at = excluded.observed_at,
            billing = excluded.billing,
            credits_json = excluded.credits_json,
            account_id = excluded.account_id
        "#,
    )
    .bind(agent_id)
    .bind(&snapshot.provider)
    .bind(&snapshot.plan)
    .bind(&snapshot.status)
    .bind(windows_json)
    .bind(&observed_at)
    .bind(&snapshot.billing)
    .bind(credits_json)
    .bind(&snapshot.account_id)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    let subscription_status = AgentSubscriptionStatus {
        provider: snapshot.provider.clone(),
        plan: snapshot.plan.clone(),
        status: snapshot.status.clone(),
        windows: snapshot.windows.clone(),
        observed_at,
        billing: snapshot.billing.clone(),
        credits: snapshot.credits.clone(),
        account_id: snapshot.account_id.clone(),
    };
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::AgentSubscriptionStatusUpsert {
            reason: "agent_subscription_status_updated",
            agent_id,
            subscription_status: &subscription_status,
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)
}

pub(crate) fn codex_subscription_status_from_response(
    value: &Value,
) -> Option<AgentSubscriptionSnapshot> {
    let result = value.get("result")?.as_object()?;
    let multi_bucket = result
        .get("rateLimitsByLimitId")
        .and_then(Value::as_object)
        .filter(|limits| !limits.is_empty());
    let snapshots = if let Some(limits) = multi_bucket {
        limits
            .iter()
            .map(|(key, snapshot)| (Some(key.as_str()), snapshot))
            .collect::<Vec<_>>()
    } else {
        vec![(None, result.get("rateLimits")?)]
    };

    let include_bucket_name = snapshots.len() > 1;
    let mut plan = None;
    let mut reached = false;
    let mut windows = Vec::new();
    let mut credits = None;
    for (bucket_key, snapshot) in snapshots {
        credits = credits.or_else(|| codex_credits(snapshot));
        plan = plan.or_else(|| {
            snapshot
                .get("planType")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
        reached |= snapshot
            .get("rateLimitReachedType")
            .is_some_and(|value| !value.is_null());
        reached |= snapshot
            .get("spendControlReached")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let bucket_id = snapshot
            .get("limitId")
            .and_then(Value::as_str)
            .or(bucket_key)
            .unwrap_or("codex");
        let bucket_label = snapshot
            .get("limitName")
            .and_then(Value::as_str)
            .filter(|label| !label.trim().is_empty())
            .or(bucket_key.filter(|key| *key != "codex"));
        for (position, field) in [("primary", "primary"), ("secondary", "secondary")] {
            let Some(window) = snapshot.get(field).and_then(Value::as_object) else {
                continue;
            };
            let Some(used_percent) = window.get("usedPercent").and_then(Value::as_f64) else {
                continue;
            };
            let duration_mins = window.get("windowDurationMins").and_then(Value::as_i64);
            let base_label = duration_mins
                .map(subscription_window_label)
                .unwrap_or_else(|| title_case_identifier(position));
            let label = if include_bucket_name {
                bucket_label
                    .map(|bucket| format!("{} · {base_label}", title_case_identifier(bucket)))
                    .unwrap_or(base_label)
            } else {
                base_label
            };
            windows.push(AgentSubscriptionWindow {
                id: format!("{bucket_id}:{position}"),
                label,
                used_percent: used_percent.clamp(0.0, 100.0),
                resets_at: window.get("resetsAt").and_then(Value::as_i64),
            });
        }
    }

    let billing = if !windows.is_empty() {
        BILLING_WINDOWS
    } else if credits.is_some() {
        BILLING_CREDITS
    } else {
        BILLING_METERED
    };
    let status = if windows.is_empty() {
        // Nothing to measure against: the account works until it is stopped.
        if reached { "limited" } else { "available" }.to_owned()
    } else {
        quota_status(reached, &windows)
    };
    Some(AgentSubscriptionSnapshot {
        provider: "codex".to_owned(),
        plan,
        status,
        windows,
        billing: billing.to_owned(),
        credits,
        account_id: result
            .get("accountId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned),
    })
}

/// A rate limit bucket's credits: unlimited, or a balance in the provider's
/// own units. `None` when the account has no credits.
fn codex_credits(snapshot: &Value) -> Option<AgentCredits> {
    let credits = snapshot.get("credits")?.as_object()?;
    let unlimited = credits
        .get("unlimited")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let balance = credits.get("balance").and_then(|balance| match balance {
        Value::String(text) => Some(text.trim().to_owned()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    });
    let has_credits = credits
        .get("hasCredits")
        .and_then(Value::as_bool)
        .unwrap_or(unlimited || balance.is_some());
    (has_credits && (unlimited || balance.is_some())).then_some(AgentCredits { unlimited, balance })
}

pub(crate) fn claude_subscription_status_from_event(
    value: &Value,
) -> Option<AgentSubscriptionSnapshot> {
    if let Some(snapshot) = claude_api_key_status_from_init(value) {
        return Some(snapshot);
    }
    if value.get("type").and_then(Value::as_str) != Some("rate_limit_event") {
        return None;
    }
    let info = value.get("rate_limit_info")?.as_object()?;
    let provider_status = info
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_ascii_lowercase();
    let is_using_overage = info
        .get("isUsingOverage")
        .or_else(|| info.get("is_using_overage"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut raw_windows = info
        .get("unifiedWindows")
        .or_else(|| info.get("unified_windows"))
        .or_else(|| info.get("rate_limits"))
        .and_then(Value::as_object)
        .map(|windows| windows.iter().collect::<Vec<_>>())
        .unwrap_or_default();
    raw_windows.sort_by_key(|(key, _)| claude_window_order(key));

    let windows = raw_windows
        .into_iter()
        .filter(|(key, _)| is_using_overage || !key.ends_with("_overage_included"))
        .filter_map(|(key, window)| {
            let used_percent = window
                .get("utilization")
                .and_then(Value::as_f64)
                .map(|utilization| utilization * 100.0)
                .or_else(|| window.get("used_percentage").and_then(Value::as_f64))
                .or_else(|| window.get("usedPercent").and_then(Value::as_f64))?;
            Some(AgentSubscriptionWindow {
                id: key.to_owned(),
                label: claude_window_label(key),
                used_percent: used_percent.clamp(0.0, 100.0),
                resets_at: window
                    .get("resetsAt")
                    .or_else(|| window.get("resets_at"))
                    .and_then(Value::as_i64),
            })
        })
        .collect::<Vec<_>>();
    let reached = matches!(provider_status.as_str(), "rejected" | "limited" | "blocked");
    let status = if reached {
        "limited".to_owned()
    } else if provider_status.contains("warning") {
        "warning".to_owned()
    } else {
        quota_status(false, &windows)
    };

    Some(AgentSubscriptionSnapshot {
        provider: "claude".to_owned(),
        plan: None,
        status,
        billing: if windows.is_empty() {
            BILLING_METERED
        } else {
            BILLING_WINDOWS
        }
        .to_owned(),
        windows,
        credits: None,
        account_id: None,
    })
}

fn claude_init_key_source(value: &Value) -> Option<&str> {
    if value.get("type").and_then(Value::as_str) != Some("system")
        || value.get("subtype").and_then(Value::as_str) != Some("init")
    {
        return None;
    }
    value
        .get("apiKeySource")
        .and_then(Value::as_str)
        .map(str::trim)
}

/// Claude Code's `init` names where its credentials come from. Anything but
/// `none` (a claude.ai login) is an API key, billed per use and without usage
/// windows.
fn claude_api_key_status_from_init(value: &Value) -> Option<AgentSubscriptionSnapshot> {
    let source = claude_init_key_source(value)?;
    if source.is_empty() || source.eq_ignore_ascii_case("none") {
        return None;
    }
    Some(AgentSubscriptionSnapshot {
        provider: "claude".to_owned(),
        plan: Some("API key".to_owned()),
        status: "available".to_owned(),
        windows: Vec::new(),
        billing: BILLING_METERED.to_owned(),
        credits: None,
        account_id: None,
    })
}

/// Whether an event is the `init` of a claude.ai login, whose plan only
/// Claude Code's config names (see [`claude_login_status`]).
pub(crate) fn is_claude_login_init(value: &Value) -> bool {
    claude_init_key_source(value).is_some_and(|source| source.eq_ignore_ascii_case("none"))
}

/// The plan of the claude.ai login an agent's Claude Code uses, when it has
/// no usage windows. Claude Code sends no `rate_limit_event` for a
/// usage-based seat, such as most Enterprise seats, so without this the card
/// would keep the windows of the account the agent used before. Subscriptions
/// return `None` and keep reporting through `rate_limit_event`.
pub(crate) async fn claude_login_status(
    environment_variables: &str,
) -> Option<AgentSubscriptionSnapshot> {
    let config_dir = agent_environment_value(environment_variables, "CLAUDE_CONFIG_DIR")
        .or_else(|| env::var("CLAUDE_CONFIG_DIR").ok());
    let path = claude_config_path(config_dir.as_deref(), env::var_os("HOME").as_deref())?;
    let config = tokio::fs::read(path).await.ok()?;
    claude_login_status_from_config(&serde_json::from_slice(&config).ok()?)
}

/// Claude Code keeps its global config in `$CLAUDE_CONFIG_DIR/.claude.json`,
/// or in `~/.claude.json` when that is not set.
fn claude_config_path(config_dir: Option<&str>, home: Option<&OsStr>) -> Option<PathBuf> {
    match config_dir.map(str::trim).filter(|dir| !dir.is_empty()) {
        Some(dir) => Some(PathBuf::from(expand_home_path(dir)).join(".claude.json")),
        None => home.map(|home| Path::new(home).join(".claude.json")),
    }
}

/// Reads the `oauthAccount` Claude Code stores for its login. A usage-based
/// seat is billed per use, like an API key; the organization is the account
/// its agents share.
fn claude_login_status_from_config(config: &Value) -> Option<AgentSubscriptionSnapshot> {
    let account = config.get("oauthAccount")?.as_object()?;
    let text = |key: &str| {
        account
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let usage_based = text("billingType") == Some("usage_based")
        || text("seatTier").is_some_and(|tier| tier.ends_with("usage_based"));
    if !usage_based {
        return None;
    }
    let plan = match text("organizationType") {
        Some("claude_enterprise") => "Enterprise",
        Some("claude_team") => "Team",
        _ => "Usage based",
    };
    Some(AgentSubscriptionSnapshot {
        provider: "claude".to_owned(),
        plan: Some(plan.to_owned()),
        status: "available".to_owned(),
        windows: Vec::new(),
        billing: BILLING_METERED.to_owned(),
        credits: None,
        account_id: text("organizationUuid").map(str::to_owned),
    })
}

fn quota_status(reached: bool, windows: &[AgentSubscriptionWindow]) -> String {
    if reached || windows.iter().any(|window| window.used_percent >= 100.0) {
        "limited".to_owned()
    } else if windows.is_empty() {
        "unknown".to_owned()
    } else if windows.iter().any(|window| window.used_percent >= 90.0) {
        "warning".to_owned()
    } else {
        "available".to_owned()
    }
}

fn parse_reset_timestamp(value: &Value) -> Option<i64> {
    if let Some(ts) = value.as_i64() {
        return Some(if ts > 10_000_000_000 { ts / 1000 } else { ts });
    }
    if let Some(ts) = value.as_f64().filter(|v| v.is_finite()) {
        let secs = if ts > 10_000_000_000.0 {
            ts / 1000.0
        } else {
            ts
        };
        return Some(secs.round() as i64);
    }
    value
        .as_str()
        .and_then(|raw| DateTime::parse_from_rfc3339(raw.trim()).ok())
        .map(|dt| dt.timestamp())
}

fn antigravity_used_percent(obj: &serde_json::Map<String, Value>) -> Option<f64> {
    if let Some(nested) = obj
        .get("quotaInfo")
        .or_else(|| obj.get("quota_info"))
        .and_then(Value::as_object)
    {
        if let Some(pct) = antigravity_used_percent(nested) {
            return Some(pct);
        }
    }
    if let Some(used) = obj
        .get("usedPercent")
        .or_else(|| obj.get("used_percent"))
        .or_else(|| obj.get("used_percentage"))
        .and_then(Value::as_f64)
    {
        return Some(used.clamp(0.0, 100.0));
    }
    if let Some(remaining) = obj
        .get("remainingPercent")
        .or_else(|| obj.get("remaining_percent"))
        .or_else(|| obj.get("remaining_percentage"))
        .and_then(Value::as_f64)
    {
        return Some((100.0 - remaining).clamp(0.0, 100.0));
    }
    if let Some(fraction) = obj
        .get("remainingFraction")
        .or_else(|| obj.get("remaining_fraction"))
        .and_then(Value::as_f64)
    {
        return Some(((1.0 - fraction) * 100.0).clamp(0.0, 100.0));
    }
    if let Some(utilization) = obj.get("utilization").and_then(Value::as_f64) {
        let pct = if utilization <= 1.0 {
            utilization * 100.0
        } else {
            utilization
        };
        return Some(pct.clamp(0.0, 100.0));
    }
    None
}

fn antigravity_reset_timestamp(obj: &serde_json::Map<String, Value>) -> Option<i64> {
    if let Some(ts) = obj
        .get("resetsAt")
        .or_else(|| obj.get("resets_at"))
        .or_else(|| obj.get("resetAt"))
        .or_else(|| obj.get("reset_at"))
        .or_else(|| obj.get("resetTime"))
        .or_else(|| obj.get("reset_time"))
        .and_then(parse_reset_timestamp)
    {
        return Some(ts);
    }
    obj.get("quotaInfo")
        .or_else(|| obj.get("quota_info"))
        .and_then(Value::as_object)
        .and_then(antigravity_reset_timestamp)
}

fn antigravity_credits(root: &serde_json::Map<String, Value>) -> Option<AgentCredits> {
    let raw = root
        .get("credits")
        .or_else(|| root.get("aiCredits"))
        .or_else(|| root.get("ai_credits"))
        .or_else(|| root.get("remainingCredits"))
        .or_else(|| root.get("remaining_credits"))?;
    match raw {
        Value::Number(num) => Some(AgentCredits {
            unlimited: false,
            balance: Some(num.to_string()),
        }),
        Value::String(text) if !text.trim().is_empty() => Some(AgentCredits {
            unlimited: text.trim().eq_ignore_ascii_case("unlimited"),
            balance: (!text.trim().eq_ignore_ascii_case("unlimited"))
                .then(|| text.trim().to_owned()),
        }),
        Value::Object(obj) => {
            let unlimited = obj
                .get("unlimited")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let balance = obj
                .get("balance")
                .or_else(|| obj.get("remaining"))
                .or_else(|| obj.get("available"))
                .and_then(|v| match v {
                    Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                });
            (unlimited || balance.is_some()).then_some(AgentCredits { unlimited, balance })
        }
        _ => None,
    }
}

/// Parses `agy usage --output-format json` stdout/stderr into a unified
/// [`AgentSubscriptionSnapshot`].
///
/// Personal plans with model quotas or AI credits populate real `% left`
/// windows and/or credit balance; accounts where `agy usage` explicitly reports
/// that no quota summary is available record an `unmetered` available snapshot
/// so Antigravity hover cards stay consistent with Codex and Claude.
pub(crate) fn antigravity_subscription_status_from_output(
    stdout: &str,
    stderr: &str,
    success: bool,
) -> Option<AgentSubscriptionSnapshot> {
    let combined_lower = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if combined_lower.contains("no quota summary is available") {
        return Some(AgentSubscriptionSnapshot {
            provider: "antigravity".to_owned(),
            plan: None,
            status: "available".to_owned(),
            windows: Vec::new(),
            billing: BILLING_UNMETERED.to_owned(),
            credits: None,
            account_id: None,
        });
    }
    if !success {
        return None;
    }
    let parsed: Value = serde_json::from_str(stdout.trim()).ok()?;
    let outer = parsed.as_object()?;
    let root = outer
        .get("data")
        .or_else(|| outer.get("result"))
        .or_else(|| outer.get("summary"))
        .and_then(Value::as_object)
        .unwrap_or(outer);
    let plan = root
        .get("plan")
        .or_else(|| root.get("planName"))
        .or_else(|| root.get("plan_name"))
        .or_else(|| root.get("tier"))
        .or_else(|| root.get("subscriptionTier"))
        .or_else(|| outer.get("plan"))
        .or_else(|| outer.get("planName"))
        .or_else(|| outer.get("tier"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let credits = antigravity_credits(root).or_else(|| antigravity_credits(outer));

    let mut windows = Vec::new();
    let push_window = |windows: &mut Vec<AgentSubscriptionWindow>,
                       fallback_id: &str,
                       obj: &serde_json::Map<String, Value>| {
        let Some(used_percent) = antigravity_used_percent(obj) else {
            return;
        };
        let id = obj
            .get("id")
            .or_else(|| obj.get("modelGroup"))
            .or_else(|| obj.get("model_group"))
            .or_else(|| obj.get("poolName"))
            .or_else(|| obj.get("pool_name"))
            .or_else(|| obj.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_id)
            .to_owned();
        let label = obj
            .get("label")
            .or_else(|| obj.get("displayName"))
            .or_else(|| obj.get("display_name"))
            .or_else(|| obj.get("title"))
            .or_else(|| obj.get("poolName"))
            .or_else(|| obj.get("pool_name"))
            .or_else(|| obj.get("modelGroup"))
            .or_else(|| obj.get("model_group"))
            .or_else(|| obj.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| title_case_identifier(&id));
        let resets_at = antigravity_reset_timestamp(obj);
        windows.push(AgentSubscriptionWindow {
            id,
            label,
            used_percent,
            resets_at,
        });
    };

    for list_key in [
        "windows",
        "quotas",
        "modelQuotas",
        "model_quotas",
        "pools",
        "quotaPools",
        "quota_pools",
        "groups",
        "buckets",
    ] {
        if let Some(items) = root.get(list_key).and_then(Value::as_array) {
            for (idx, item) in items.iter().enumerate() {
                if let Some(obj) = item.as_object() {
                    push_window(&mut windows, &format!("agy:{idx}"), obj);
                }
            }
        } else if let Some(map) = root.get(list_key).and_then(Value::as_object) {
            for (key, item) in map {
                if let Some(obj) = item.as_object() {
                    push_window(&mut windows, key, obj);
                }
            }
        }
    }

    let reached = root
        .get("limited")
        .or_else(|| root.get("exhausted"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || root.get("status").and_then(Value::as_str).is_some_and(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "limited" | "exhausted" | "blocked"
            )
        });

    let billing = if !windows.is_empty() {
        BILLING_WINDOWS
    } else if credits.is_some() {
        BILLING_CREDITS
    } else {
        BILLING_UNMETERED
    };
    let status = if windows.is_empty() {
        if reached { "limited" } else { "available" }.to_owned()
    } else {
        quota_status(reached, &windows)
    };
    let account_id = root
        .get("accountId")
        .or_else(|| root.get("account_id"))
        .or_else(|| root.get("email"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    Some(AgentSubscriptionSnapshot {
        provider: "antigravity".to_owned(),
        plan,
        status,
        windows,
        billing: billing.to_owned(),
        credits,
        account_id,
    })
}

fn antigravity_probe_timestamps() -> &'static Mutex<HashMap<Uuid, Instant>> {
    static PROBED: OnceLock<Mutex<HashMap<Uuid, Instant>>> = OnceLock::new();
    PROBED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Best-effort background refresh of an Antigravity agent's quota/plan status
/// via `agy usage --output-format json`, throttled per agent to avoid spawning
/// a probe on every turn.
pub(crate) async fn refresh_antigravity_subscription_status_if_due(
    pool: SqlitePool,
    agent_id: Uuid,
    environment_variables: String,
) {
    {
        let mut probed = antigravity_probe_timestamps()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = Instant::now();
        if probed
            .get(&agent_id)
            .is_some_and(|last| now.duration_since(*last) < ANTIGRAVITY_USAGE_PROBE_TTL)
        {
            return;
        }
        probed.insert(agent_id, now);
    }

    let mut command = Command::new("agy");
    command.args(["usage", "--output-format", "json"]);
    command.stdin(std::process::Stdio::null());
    command.kill_on_drop(true);
    if apply_agent_environment_variables(&mut command, &environment_variables).is_err() {
        return;
    }
    let Ok(Ok(output)) = timeout(ANTIGRAVITY_USAGE_PROBE_TIMEOUT, command.output()).await else {
        return;
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if let Some(snapshot) =
        antigravity_subscription_status_from_output(&stdout, &stderr, output.status.success())
    {
        let _ = persist_agent_subscription_status(&pool, agent_id, &snapshot).await;
    }
}

/// Checks if an agent uses the Antigravity runtime and, if so, refreshes its
/// quota summary in the background (respecting the per-agent 5-minute TTL).
pub(crate) async fn maybe_refresh_antigravity_subscription_status_for_agent(
    pool: SqlitePool,
    agent_id: Uuid,
) {
    let Ok(Some((runtime, environment_variables))) = sqlx::query_as::<_, (String, String)>(
        "select runtime, environment_variables from agents where id = $1",
    )
    .bind(agent_id)
    .fetch_optional(&pool)
    .await
    else {
        return;
    };
    if runtime != "antigravity" {
        return;
    }
    refresh_antigravity_subscription_status_if_due(pool, agent_id, environment_variables).await;
}

fn subscription_window_label(duration_mins: i64) -> String {
    match duration_mins {
        10_080 => "Weekly".to_owned(),
        minutes if minutes > 0 && minutes % 10_080 == 0 => {
            format!("{}-week", minutes / 10_080)
        }
        1_440 => "Daily".to_owned(),
        minutes if minutes > 0 && minutes % 1_440 == 0 => {
            format!("{}-day", minutes / 1_440)
        }
        minutes if minutes > 0 && minutes % 60 == 0 => {
            format!("{}-hour", minutes / 60)
        }
        minutes => format!("{minutes}-minute"),
    }
}

fn claude_window_label(key: &str) -> String {
    match key {
        "five_hour" => "5-hour".to_owned(),
        "seven_day" => "Weekly".to_owned(),
        "seven_day_overage_included" => "Weekly · extra usage".to_owned(),
        _ => title_case_identifier(key),
    }
}

fn claude_window_order(key: &str) -> (u8, &str) {
    let rank = match key {
        "five_hour" => 0,
        "seven_day" => 1,
        "seven_day_overage_included" => 2,
        _ => 3,
    };
    (rank, key)
}

fn title_case_identifier(value: &str) -> String {
    value
        .split(['_', '-'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::agent_profile::load_agents;
    use crate::models::{AgentCredits, AgentSubscriptionWindow};
    use crate::test_support::{drop_test_schema, insert_test_agent, test_pool};

    use super::{
        antigravity_subscription_status_from_output, claude_config_path, claude_login_status,
        claude_subscription_status_from_event, codex_subscription_status_from_response,
        is_claude_login_init, persist_agent_subscription_status, AgentSubscriptionSnapshot,
    };

    #[test]
    fn parses_codex_multi_bucket_rate_limits() {
        let snapshot = codex_subscription_status_from_response(&json!({
            "id": 7,
            "result": {
                "rateLimits": {},
                "rateLimitsByLimitId": {
                    "codex": {
                        "limitId": "codex",
                        "limitName": "Codex",
                        "primary": {
                            "usedPercent": 37.5,
                            "windowDurationMins": 300,
                            "resetsAt": 1_788_348_600
                        },
                        "secondary": {
                            "usedPercent": 81.0,
                            "windowDurationMins": 10_080,
                            "resetsAt": 1_788_400_800
                        },
                        "planType": "pro",
                        "rateLimitReachedType": null
                    }
                }
            }
        }))
        .expect("rate-limit response should parse");

        assert_eq!(snapshot.provider, "codex");
        assert_eq!(snapshot.plan.as_deref(), Some("pro"));
        assert_eq!(snapshot.status, "available");
        assert_eq!(snapshot.windows.len(), 2);
        assert_eq!(snapshot.windows[0].label, "5-hour");
        assert_eq!(snapshot.windows[1].label, "Weekly");
        assert_eq!(snapshot.windows[1].used_percent, 81.0);
        assert_eq!(snapshot.billing, "windows");
    }

    #[test]
    fn codex_enterprise_without_windows_reports_its_credits_and_account() {
        let response = |credits: serde_json::Value, reached: bool| {
            json!({
                "id": 7,
                "result": {
                    "rateLimits": {
                        "limitId": "codex",
                        "primary": null,
                        "secondary": null,
                        "credits": credits,
                        "individualLimit": null,
                        "spendControlReached": reached,
                        "planType": "ent26",
                        "rateLimitReachedType": null
                    },
                    "rateLimitsByLimitId": null,
                    "accountId": "account-1"
                }
            })
        };

        let unlimited = codex_subscription_status_from_response(&response(
            json!({ "hasCredits": true, "unlimited": true, "balance": null }),
            false,
        ))
        .expect("enterprise response should parse");
        assert_eq!(unlimited.plan.as_deref(), Some("ent26"));
        assert_eq!(unlimited.status, "available");
        assert!(unlimited.windows.is_empty());
        assert_eq!(unlimited.billing, "credits");
        assert_eq!(
            unlimited.credits,
            Some(AgentCredits {
                unlimited: true,
                balance: None
            })
        );
        assert_eq!(unlimited.account_id.as_deref(), Some("account-1"));

        let balance = codex_subscription_status_from_response(&response(
            json!({ "hasCredits": true, "unlimited": false, "balance": "62500.0000000000" }),
            true,
        ))
        .expect("enterprise response should parse");
        assert_eq!(balance.status, "limited", "spend control stops the account");
        assert_eq!(
            balance
                .credits
                .and_then(|credits| credits.balance)
                .as_deref(),
            Some("62500.0000000000")
        );

        let metered = codex_subscription_status_from_response(&response(
            json!({ "hasCredits": false, "unlimited": false, "balance": null }),
            false,
        ))
        .expect("enterprise response should parse");
        assert_eq!(metered.billing, "metered");
        assert_eq!(metered.credits, None);
    }

    #[tokio::test]
    async fn claude_usage_based_login_is_metered_and_a_subscription_waits_for_windows() {
        let init =
            |source: &str| json!({ "type": "system", "subtype": "init", "apiKeySource": source });
        assert!(is_claude_login_init(&init("none")));
        assert!(!is_claude_login_init(&init("ANTHROPIC_API_KEY")));
        assert!(!is_claude_login_init(
            &json!({ "type": "rate_limit_event" })
        ));

        // The agent's CLAUDE_CONFIG_DIR picks the config Claude Code reads.
        let dir =
            std::env::temp_dir().join(format!("lantor-claude-config-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let environment = format!("CLAUDE_CONFIG_DIR={}", dir.display());
        let write_account = |account: serde_json::Value| {
            std::fs::write(
                dir.join(".claude.json"),
                json!({ "numStartups": 3, "oauthAccount": account }).to_string(),
            )
            .unwrap();
        };

        write_account(json!({
            "billingType": "usage_based",
            "organizationType": "claude_enterprise",
            "organizationUuid": "org-1",
            "seatTier": "enterprise_usage_based"
        }));
        let snapshot = claude_login_status(&environment)
            .await
            .expect("a usage-based seat is metered");
        assert_eq!(snapshot.provider, "claude");
        assert_eq!(snapshot.plan.as_deref(), Some("Enterprise"));
        assert_eq!(snapshot.status, "available");
        assert_eq!(snapshot.billing, "metered");
        assert!(snapshot.windows.is_empty());
        assert_eq!(snapshot.account_id.as_deref(), Some("org-1"));

        write_account(json!({
            "billingType": "stripe_subscription",
            "organizationType": "claude_max",
            "organizationUuid": "org-2"
        }));
        assert!(
            claude_login_status(&environment).await.is_none(),
            "a subscription keeps reporting its windows through rate_limit_event"
        );

        std::fs::remove_file(dir.join(".claude.json")).unwrap();
        assert!(claude_login_status(&environment).await.is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn claude_config_lives_in_the_config_dir_or_the_home_directory() {
        let home = std::ffi::OsStr::new("/home/owner");
        assert_eq!(
            claude_config_path(None, Some(home)),
            Some(std::path::PathBuf::from("/home/owner/.claude.json"))
        );
        assert_eq!(
            claude_config_path(Some("/srv/claude"), Some(home)),
            Some(std::path::PathBuf::from("/srv/claude/.claude.json"))
        );
        assert_eq!(
            claude_config_path(Some("  "), Some(home)),
            Some(std::path::PathBuf::from("/home/owner/.claude.json"))
        );
        assert_eq!(claude_config_path(None, None), None);
    }

    #[test]
    fn claude_api_key_login_is_metered_and_claude_ai_login_waits_for_windows() {
        let init = |source: &str| json!({ "type": "system", "subtype": "init", "apiKeySource": source, "session_id": "s" });
        let snapshot = claude_subscription_status_from_event(&init("ANTHROPIC_API_KEY"))
            .expect("an API key login is metered");
        assert_eq!(snapshot.provider, "claude");
        assert_eq!(snapshot.plan.as_deref(), Some("API key"));
        assert_eq!(snapshot.billing, "metered");
        assert!(snapshot.windows.is_empty());
        assert!(claude_subscription_status_from_event(&init("none")).is_none());

        let without_windows = claude_subscription_status_from_event(&json!({
            "type": "rate_limit_event",
            "rate_limit_info": { "status": "allowed" }
        }))
        .expect("rate-limit event should parse");
        assert_eq!(without_windows.billing, "metered");
    }

    #[test]
    fn parses_claude_unified_windows_and_omits_inactive_overage() {
        let snapshot = claude_subscription_status_from_event(&json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "allowed_warning",
                "isUsingOverage": false,
                "unifiedWindows": {
                    "seven_day_overage_included": {
                        "utilization": 0.21,
                        "resetsAt": 1_788_400_800
                    },
                    "seven_day": {
                        "utilization": 0.10,
                        "resetsAt": 1_788_400_800
                    },
                    "five_hour": {
                        "utilization": 0.99,
                        "resetsAt": 1_788_348_600
                    }
                }
            }
        }))
        .expect("rate-limit event should parse");

        assert_eq!(snapshot.provider, "claude");
        assert_eq!(snapshot.status, "warning");
        assert_eq!(snapshot.windows.len(), 2);
        assert_eq!(snapshot.windows[0].label, "5-hour");
        assert_eq!(snapshot.windows[0].used_percent, 99.0);
        assert_eq!(snapshot.windows[1].label, "Weekly");
    }

    #[test]
    fn accepts_claude_status_line_style_window_fields() {
        let snapshot = claude_subscription_status_from_event(&json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "allowed",
                "rate_limits": {
                    "five_hour": {
                        "used_percentage": 42.5,
                        "resets_at": 1_788_348_600
                    },
                    "seven_day": {
                        "used_percentage": 12,
                        "resets_at": 1_788_400_800
                    }
                }
            }
        }))
        .expect("alternate Claude rate-limit fields should parse");

        assert_eq!(snapshot.status, "available");
        assert_eq!(snapshot.windows[0].used_percent, 42.5);
        assert_eq!(snapshot.windows[0].resets_at, Some(1_788_348_600));
    }

    #[test]
    fn parses_antigravity_usage_windows_credits_and_unmetered_accounts() {
        // Paid/personal Antigravity plan returning model-pool quotas + AI credits.
        let snapshot = antigravity_subscription_status_from_output(
            &json!({
                "plan": "ai_pro",
                "aiCredits": { "balance": 1250.5, "unlimited": false },
                "quotaPools": [
                    {
                        "id": "gemini_pro",
                        "displayName": "Gemini Pro",
                        "quotaInfo": {
                            "remainingFraction": 0.72,
                            "resetTime": "2026-12-06T08:00:00Z"
                        }
                    },
                    {
                        "id": "weekly_pool",
                        "label": "Weekly",
                        "usedPercent": 92.0,
                        "resetsAt": 1_796_600_000
                    }
                ]
            })
            .to_string(),
            "",
            true,
        )
        .expect("antigravity JSON usage should parse");
        assert_eq!(snapshot.provider, "antigravity");
        assert_eq!(snapshot.plan.as_deref(), Some("ai_pro"));
        assert_eq!(snapshot.billing, "windows");
        assert_eq!(snapshot.status, "warning");
        assert_eq!(snapshot.windows.len(), 2);
        assert_eq!(snapshot.windows[0].label, "Gemini Pro");
        assert!((snapshot.windows[0].used_percent - 28.0).abs() < 0.001);
        assert_eq!(snapshot.windows[0].resets_at, Some(1_796_544_000));
        assert_eq!(snapshot.windows[1].label, "Weekly");
        assert_eq!(snapshot.windows[1].used_percent, 92.0);
        assert_eq!(
            snapshot.credits,
            Some(AgentCredits {
                unlimited: false,
                balance: Some("1250.5".to_owned()),
            })
        );

        // Enterprise/internal account with no personal quota summary.
        let unmetered = antigravity_subscription_status_from_output(
            "",
            "Error: no quota summary is available for this account\n",
            false,
        )
        .expect("unmetered account message should record an available unmetered status");
        assert_eq!(unmetered.provider, "antigravity");
        assert_eq!(unmetered.billing, "unmetered");
        assert_eq!(unmetered.status, "available");
        assert!(unmetered.windows.is_empty());
        assert_eq!(unmetered.credits, None);

        // Unrelated CLI error must not overwrite existing status.
        assert!(antigravity_subscription_status_from_output(
            "",
            "Error: authentication required",
            false,
        )
        .is_none());
    }

    #[tokio::test]
    async fn persists_subscription_snapshot_with_transactional_ui_refresh() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: Result<(), String> = async {
            let agent_id = insert_test_agent(&pool, "quota-agent").await?;
            let snapshot = AgentSubscriptionSnapshot {
                provider: "codex".to_owned(),
                plan: Some("plus".to_owned()),
                status: "available".to_owned(),
                windows: vec![AgentSubscriptionWindow {
                    id: "codex:primary".to_owned(),
                    label: "5-hour".to_owned(),
                    used_percent: 24.0,
                    resets_at: Some(1_788_348_600),
                }],
                billing: "windows".to_owned(),
                credits: None,
                account_id: Some("account-1".to_owned()),
            };
            persist_agent_subscription_status(&pool, agent_id, &snapshot).await?;

            let agents = load_agents(&pool).await?;
            let status = agents
                .into_iter()
                .find(|agent| agent.id == agent_id)
                .and_then(|agent| agent.subscription_status)
                .expect("persisted subscription status should load with the agent");
            assert_eq!(status.provider, "codex");
            assert_eq!(status.plan.as_deref(), Some("plus"));
            assert_eq!(status.windows, snapshot.windows);
            assert_eq!(status.billing, "windows");
            assert_eq!(status.account_id.as_deref(), Some("account-1"));

            let refresh_event: String = sqlx::query_scalar(
                "select json_extract(event_json, '$.type') from ui_events order by id desc limit 1",
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(refresh_event, "agent_subscription_status_upsert");
            let refresh_reason: String = sqlx::query_scalar(
                "select json_extract(event_json, '$.reason') from ui_events order by id desc limit 1",
            )
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
            assert_eq!(refresh_reason, "agent_subscription_status_updated");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }
}
