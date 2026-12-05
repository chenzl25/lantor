//! Dynamic Antigravity capability discovery (models, thinking efforts,
//! execution modes, and ACP slash commands / skills).
//!
//! Warm ACP sessions publish live `configOptions` and `available_commands_update`
//! directly into an in-memory cache; when no warm session has reported yet,
//! `load` falls back to probing `agy models` (cached for 5 minutes) alongside
//! the default ACP modes and built-in slash commands.

use std::{
    collections::{BTreeMap, HashSet},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{Row, SqlitePool};
use tokio::{process::Command, time::timeout};

use crate::agent_profile::split_antigravity_legacy_model;
use crate::app::CommandResult;

const AGY_MODELS_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const CLI_PROBE_TTL: Duration = Duration::from_secs(5 * 60);
const EFFORT_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AntigravityModelOption {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) efforts: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AntigravityModeOption {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) description: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AntigravitySlashCommand {
    pub(crate) name: String,
    pub(crate) description: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AntigravityCapabilities {
    pub(crate) models: Vec<AntigravityModelOption>,
    pub(crate) modes: Vec<AntigravityModeOption>,
    pub(crate) commands: Vec<AntigravitySlashCommand>,
}

#[derive(Default)]
struct CachedCapabilities {
    live_models: Vec<AntigravityModelOption>,
    live_modes: Vec<AntigravityModeOption>,
    live_commands: Vec<AntigravitySlashCommand>,
    cli_models: Vec<AntigravityModelOption>,
    cli_probed_at: Option<Instant>,
}

fn cache() -> &'static Mutex<CachedCapabilities> {
    static CACHE: OnceLock<Mutex<CachedCapabilities>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CachedCapabilities::default()))
}

pub(crate) fn default_antigravity_modes() -> Vec<AntigravityModeOption> {
    vec![
        AntigravityModeOption {
            id: "auto".to_owned(),
            label: "Auto".to_owned(),
            description: "Approve edits and safe commands; ask before irreversible actions."
                .to_owned(),
        },
        AntigravityModeOption {
            id: "accept-edits".to_owned(),
            label: "Accept edits".to_owned(),
            description: "Approve file edits in the workspace without asking.".to_owned(),
        },
        AntigravityModeOption {
            id: "plan".to_owned(),
            label: "Plan".to_owned(),
            description: "Plan carefully before executing a task.".to_owned(),
        },
        AntigravityModeOption {
            id: "default".to_owned(),
            label: "Default".to_owned(),
            description: "Ask before edits and commands, per your permission settings.".to_owned(),
        },
    ]
}

pub(crate) fn default_antigravity_commands() -> Vec<AntigravitySlashCommand> {
    vec![
        AntigravitySlashCommand {
            name: "plan".to_owned(),
            description: "Plan carefully before executing a task.".to_owned(),
        },
        AntigravitySlashCommand {
            name: "grill-me".to_owned(),
            description: "Interview me to align on a plan.".to_owned(),
        },
        AntigravitySlashCommand {
            name: "boost".to_owned(),
            description: "Invoke the Boost multi-agent orchestrator for complex tasks.".to_owned(),
        },
        AntigravitySlashCommand {
            name: "goal".to_owned(),
            description: "Run until the specified goal is completely finished.".to_owned(),
        },
        AntigravitySlashCommand {
            name: "compact".to_owned(),
            description: "Compact the conversation now to free up the context window.".to_owned(),
        },
        AntigravitySlashCommand {
            name: "browser".to_owned(),
            description: "Invoke a browser agent for web tasks.".to_owned(),
        },
        AntigravitySlashCommand {
            name: "learn".to_owned(),
            description: "Reflect on recent corrections to capture reusable skills or rules."
                .to_owned(),
        },
        AntigravitySlashCommand {
            name: "teamwork".to_owned(),
            description: "Invoke a team of agents to tackle large projects.".to_owned(),
        },
    ]
}

fn default_antigravity_models() -> Vec<AntigravityModelOption> {
    vec![
        AntigravityModelOption {
            id: "gemini-4-carbon".to_owned(),
            label: "Gemini 4 Carbon".to_owned(),
            efforts: vec!["low".into(), "medium".into(), "high".into()],
        },
        AntigravityModelOption {
            id: "gemini-4-neon".to_owned(),
            label: "Gemini 4 Neon".to_owned(),
            efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
        },
        AntigravityModelOption {
            id: "gemini-4-hydrogen".to_owned(),
            label: "Gemini 4 Hydrogen".to_owned(),
            efforts: vec!["low".into(), "medium".into(), "high".into()],
        },
        AntigravityModelOption {
            id: "gemini-4-argon".to_owned(),
            label: "Gemini 4 Argon".to_owned(),
            efforts: vec!["low".into(), "medium".into(), "high".into()],
        },
        AntigravityModelOption {
            id: "gemini-3.8-flash".to_owned(),
            label: "Gemini 3.8 Flash".to_owned(),
            efforts: vec!["low".into(), "medium".into(), "high".into()],
        },
        AntigravityModelOption {
            id: "gemini-3.1-pro".to_owned(),
            label: "Gemini 3.1 Pro".to_owned(),
            efforts: vec!["low".into(), "high".into()],
        },
        AntigravityModelOption {
            id: "gemini-pro-orchestrator".to_owned(),
            label: "Orchestrator".to_owned(),
            efforts: vec![],
        },
    ]
}

fn strip_label_effort_suffix(label: &str) -> String {
    let trimmed = label.trim();
    if let Some((base, suffix)) = trimmed.rsplit_once(" (") {
        if let Some(inner) = suffix.strip_suffix(')') {
            if matches!(
                inner.to_ascii_lowercase().as_str(),
                "low" | "medium" | "high" | "xhigh" | "extra high" | "max"
            ) {
                return base.trim().to_owned();
            }
        }
    }
    trimmed.to_owned()
}

fn sort_efforts(efforts: &mut Vec<String>) {
    efforts.sort_by_key(|e| {
        EFFORT_ORDER
            .iter()
            .position(|known| *known == e.as_str())
            .unwrap_or(EFFORT_ORDER.len())
    });
    efforts.dedup();
}

/// Parses `agy models` stdout or ACP `models.availableModels` pairs `(slug, label)`
/// into grouped base models with their supported effort tiers.
pub(crate) fn group_antigravity_models<I>(entries: I) -> Vec<AntigravityModelOption>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut order: Vec<String> = Vec::new();
    let mut grouped: BTreeMap<String, (String, Vec<String>)> = BTreeMap::new();
    for (raw_id, raw_label) in entries {
        let trimmed_id = raw_id.trim();
        if trimmed_id.is_empty() {
            continue;
        }
        let (base_id, effort) = split_antigravity_legacy_model(trimmed_id);
        let base_key = base_id.to_owned();
        let clean_label = strip_label_effort_suffix(&raw_label);
        if !grouped.contains_key(&base_key) {
            order.push(base_key.clone());
        }
        let entry = grouped
            .entry(base_key)
            .or_insert_with(|| (clean_label.clone(), Vec::new()));
        if entry.0.is_empty() && !clean_label.is_empty() {
            entry.0 = clean_label;
        }
        if let Some(effort) = effort {
            if !entry.1.iter().any(|existing| existing == effort) {
                entry.1.push(effort.to_owned());
            }
        }
    }
    order
        .into_iter()
        .filter_map(|id| {
            let (label, mut efforts) = grouped.remove(&id)?;
            sort_efforts(&mut efforts);
            Some(AntigravityModelOption {
                label: if label.is_empty() { id.clone() } else { label },
                id,
                efforts,
            })
        })
        .collect()
}

/// Parses the plain-text output of `agy models` (`<slug>    <Label>`).
pub(crate) fn parse_agy_models_stdout(stdout: &str) -> Vec<AntigravityModelOption> {
    let entries = stdout.lines().filter_map(|line| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        // Strip any carriage-return spinner prefix left on the first line.
        let cleaned = trimmed.rsplit('\r').next().unwrap_or(trimmed).trim();
        let (slug, rest) = cleaned.split_once(char::is_whitespace)?;
        let label = rest.trim();
        if slug.is_empty()
            || !slug
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.' || ch == '_')
        {
            return None;
        }
        Some((slug.to_owned(), label.to_owned()))
    });
    group_antigravity_models(entries)
}

/// Records models and modes advertised by a live ACP `session/new` or
/// `session/resume` response in both the in-process cache and SQLite so the
/// desktop/web process sees capabilities discovered by the supervisor.
pub(crate) async fn record_live_session_capabilities(pool: &SqlitePool, response: &Value) {
    let models = response
        .pointer("/result/models/availableModels")
        .and_then(Value::as_array)
        .map(|items| {
            group_antigravity_models(items.iter().filter_map(|item| {
                let id = item.get("modelId")?.as_str()?.to_owned();
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_owned();
                Some((id, name))
            }))
        })
        .unwrap_or_default();

    let modes = response
        .pointer("/result/modes/availableModes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = item.get("id")?.as_str()?.trim().to_owned();
                    if id.is_empty() {
                        return None;
                    }
                    let label = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(&id)
                        .trim()
                        .to_owned();
                    let description = item
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim()
                        .to_owned();
                    Some(AntigravityModeOption {
                        id,
                        label,
                        description,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    if models.is_empty() && modes.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        if !models.is_empty() {
            guard.live_models = models.clone();
        }
        if !modes.is_empty() {
            guard.live_modes = modes.clone();
        }
    }
    let models_json = if models.is_empty() {
        None
    } else {
        serde_json::to_string(&models).ok()
    };
    let modes_json = if modes.is_empty() {
        None
    } else {
        serde_json::to_string(&modes).ok()
    };
    let _ = sqlx::query(
        r#"
        insert into antigravity_capabilities_cache (id, models_json, modes_json)
        values (1, coalesce($1, '[]'), coalesce($2, '[]'))
        on conflict (id) do update set
            models_json = coalesce($1, antigravity_capabilities_cache.models_json),
            modes_json = coalesce($2, antigravity_capabilities_cache.modes_json),
            updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
        "#,
    )
    .bind(models_json)
    .bind(modes_json)
    .execute(pool)
    .await;
}

/// Records the live slash commands & skills list reported by ACP
/// `available_commands_update` in both the in-process cache and SQLite.
pub(crate) async fn record_live_slash_commands(
    pool: &SqlitePool,
    commands: Vec<AntigravitySlashCommand>,
) {
    if commands.is_empty() {
        return;
    }
    if let Ok(mut guard) = cache().lock() {
        guard.live_commands = commands.clone();
    }
    if let Ok(commands_json) = serde_json::to_string(&commands) {
        let _ = sqlx::query(
            r#"
            insert into antigravity_capabilities_cache (id, commands_json)
            values (1, $1)
            on conflict (id) do update set
                commands_json = $1,
                updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
            "#,
        )
        .bind(commands_json)
        .execute(pool)
        .await;
    }
}

async fn load_persisted_capabilities(
    pool: &SqlitePool,
) -> (
    Vec<AntigravityModelOption>,
    Vec<AntigravityModeOption>,
    Vec<AntigravitySlashCommand>,
) {
    let Ok(Some(row)) = sqlx::query(
        "select models_json, modes_json, commands_json from antigravity_capabilities_cache where id = 1",
    )
    .fetch_optional(pool)
    .await
    else {
        return (Vec::new(), Vec::new(), Vec::new());
    };
    let models =
        serde_json::from_str::<Vec<AntigravityModelOption>>(&row.get::<String, _>("models_json"))
            .unwrap_or_default();
    let modes =
        serde_json::from_str::<Vec<AntigravityModeOption>>(&row.get::<String, _>("modes_json"))
            .unwrap_or_default();
    let commands = serde_json::from_str::<Vec<AntigravitySlashCommand>>(
        &row.get::<String, _>("commands_json"),
    )
    .unwrap_or_default();
    (models, modes, commands)
}

/// Returns the known Antigravity slash command names (lowercased) for fast
/// trigger detection when building ACP prompts.
pub(crate) async fn known_slash_command_names(pool: &SqlitePool) -> HashSet<String> {
    let mut names: HashSet<String> = default_antigravity_commands()
        .into_iter()
        .map(|cmd| cmd.name.to_ascii_lowercase())
        .collect();
    let has_in_memory = if let Ok(guard) = cache().lock() {
        for cmd in &guard.live_commands {
            names.insert(cmd.name.to_ascii_lowercase());
        }
        !guard.live_commands.is_empty()
    } else {
        false
    };
    if !has_in_memory {
        let (_, _, persisted_commands) = load_persisted_capabilities(pool).await;
        for cmd in persisted_commands {
            names.insert(cmd.name.to_ascii_lowercase());
        }
    }
    names
}

async fn probe_agy_models_cli() -> Vec<AntigravityModelOption> {
    let mut command = Command::new("agy");
    command.arg("models").kill_on_drop(true);
    match timeout(AGY_MODELS_PROBE_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            parse_agy_models_stdout(&String::from_utf8_lossy(&output.stdout))
        }
        _ => Vec::new(),
    }
}

pub(crate) async fn load(
    pool: &SqlitePool,
    refresh: bool,
) -> CommandResult<AntigravityCapabilities> {
    let (db_models, db_modes, db_commands) = load_persisted_capabilities(pool).await;
    let (live_models, live_modes, live_commands, cached_cli_models, needs_cli_probe) = {
        let guard = cache().lock().unwrap();
        let effective_live_models = if !guard.live_models.is_empty() {
            guard.live_models.clone()
        } else {
            db_models
        };
        let effective_live_modes = if !guard.live_modes.is_empty() {
            guard.live_modes.clone()
        } else {
            db_modes
        };
        let effective_live_commands = if !guard.live_commands.is_empty() {
            guard.live_commands.clone()
        } else {
            db_commands
        };
        let cli_fresh = !refresh
            && guard
                .cli_probed_at
                .is_some_and(|at| at.elapsed() < CLI_PROBE_TTL);
        let needs_probe = refresh || (effective_live_models.is_empty() && !cli_fresh);
        (
            effective_live_models,
            effective_live_modes,
            effective_live_commands,
            guard.cli_models.clone(),
            needs_probe,
        )
    };

    let cli_models = if needs_cli_probe {
        let probed = probe_agy_models_cli().await;
        if let Ok(mut guard) = cache().lock() {
            guard.cli_probed_at = Some(Instant::now());
            if !probed.is_empty() {
                guard.cli_models = probed.clone();
            }
        }
        probed
    } else {
        cached_cli_models
    };

    let models = if !cli_models.is_empty() && refresh {
        cli_models
    } else if !live_models.is_empty() {
        live_models
    } else if !cli_models.is_empty() {
        cli_models
    } else {
        default_antigravity_models()
    };
    let modes = if !live_modes.is_empty() {
        live_modes
    } else {
        default_antigravity_modes()
    };
    let commands = if !live_commands.is_empty() {
        live_commands
    } else {
        default_antigravity_commands()
    };

    Ok(AntigravityCapabilities {
        models,
        modes,
        commands,
    })
}

#[cfg(test)]
mod tests {
    use super::{group_antigravity_models, parse_agy_models_stdout, AntigravityModelOption};

    #[test]
    fn groups_suffixed_models_into_base_models_with_sorted_efforts() {
        let stdout = "\
\rFetching...\rgemini-4-carbon-medium    Gemini 4 Carbon (Medium)\n\
gemini-4-carbon-high      Gemini 4 Carbon (High)\n\
gemini-4-carbon-low       Gemini 4 Carbon (Low)\n\
gemini-4-neon-xhigh       Gemini 4 Neon (XHigh)\n\
gemini-4-neon-low         Gemini 4 Neon (Low)\n\
gemini-pro-orchestrator   Orchestrator\n";

        let models = parse_agy_models_stdout(stdout);
        assert_eq!(
            models,
            vec![
                AntigravityModelOption {
                    id: "gemini-4-carbon".to_owned(),
                    label: "Gemini 4 Carbon".to_owned(),
                    efforts: vec!["low".into(), "medium".into(), "high".into()],
                },
                AntigravityModelOption {
                    id: "gemini-4-neon".to_owned(),
                    label: "Gemini 4 Neon".to_owned(),
                    efforts: vec!["low".into(), "xhigh".into()],
                },
                AntigravityModelOption {
                    id: "gemini-pro-orchestrator".to_owned(),
                    label: "Orchestrator".to_owned(),
                    efforts: vec![],
                },
            ]
        );
    }

    #[test]
    fn preserves_first_seen_order_across_models() {
        let grouped = group_antigravity_models([
            (
                "gemini-3.8-flash-high".into(),
                "Gemini 3.8 Flash (High)".into(),
            ),
            (
                "gemini-3.8-flash-low".into(),
                "Gemini 3.8 Flash (Low)".into(),
            ),
            ("gemini-3.1-pro-high".into(), "Gemini 3.1 Pro (High)".into()),
        ]);
        assert_eq!(grouped[0].id, "gemini-3.8-flash");
        assert_eq!(grouped[0].efforts, vec!["low", "high"]);
        assert_eq!(grouped[1].id, "gemini-3.1-pro");
    }
}
