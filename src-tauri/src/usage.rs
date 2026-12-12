use serde_json::Value;
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::app::{to_string, CommandResult};
use crate::ui_notifications::enqueue_ui_agent_run_changed_in_tx;

fn value_i64_at(value: &Value, path: &str) -> Option<i64> {
    value.pointer(path).and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_u64().and_then(|value| i64::try_from(value).ok()))
            .or_else(|| value.as_f64().map(|value| value.round() as i64))
    })
}

pub(crate) fn usage_from_runtime_event(value: &Value) -> Option<(i64, i64)> {
    let input_tokens = [
        "/params/tokenUsage/last/inputTokens",
        "/params/tokenUsage/last/input_tokens",
        "/params/tokenUsage/last/promptTokens",
        "/params/tokenUsage/last/prompt_tokens",
        "/params/usage/input_tokens",
        "/params/usage/inputTokens",
        "/params/usage/input",
        "/params/usage/prompt_tokens",
        "/params/usage/promptTokens",
        "/usage/input_tokens",
        "/usage/inputTokens",
        "/usage/prompt_tokens",
        "/message/usage/input_tokens",
        "/message/usage/prompt_tokens",
        "/params/tokenUsage/total/inputTokens",
        "/params/tokenUsage/total/input_tokens",
    ]
    .iter()
    .find_map(|path| value_i64_at(value, path))
    .unwrap_or_default();
    let output_tokens = [
        "/params/tokenUsage/last/outputTokens",
        "/params/tokenUsage/last/output_tokens",
        "/params/tokenUsage/last/completionTokens",
        "/params/tokenUsage/last/completion_tokens",
        "/params/usage/output_tokens",
        "/params/usage/outputTokens",
        "/params/usage/output",
        "/params/usage/completion_tokens",
        "/params/usage/completionTokens",
        "/usage/output_tokens",
        "/usage/outputTokens",
        "/usage/completion_tokens",
        "/message/usage/output_tokens",
        "/message/usage/completion_tokens",
        "/params/tokenUsage/total/outputTokens",
        "/params/tokenUsage/total/output_tokens",
    ]
    .iter()
    .find_map(|path| value_i64_at(value, path))
    .unwrap_or_default();

    (input_tokens > 0 || output_tokens > 0).then_some((input_tokens.max(0), output_tokens.max(0)))
}

pub(crate) fn usage_from_run_log(log: &str) -> Option<(i64, i64)> {
    log.lines()
        .filter_map(|line| {
            let json_start = line.find('{')?;
            let value = serde_json::from_str::<Value>(&line[json_start..]).ok()?;
            usage_from_runtime_event(&value)
        })
        .next_back()
}

/// Tokens a run has used, split the way providers bill them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RunUsage {
    /// Input billed at the full rate.
    pub(crate) input_tokens: i64,
    /// Input read from the provider's prompt cache.
    pub(crate) cached_input_tokens: i64,
    /// Input written to the prompt cache.
    pub(crate) cache_write_tokens: i64,
    pub(crate) output_tokens: i64,
}

impl RunUsage {
    /// Everything sent to the model, cached or not.
    pub(crate) fn total_input_tokens(&self) -> i64 {
        self.input_tokens + self.cached_input_tokens + self.cache_write_tokens
    }

    pub(crate) fn add(&mut self, other: &RunUsage) {
        self.input_tokens += other.input_tokens;
        self.cached_input_tokens += other.cached_input_tokens;
        self.cache_write_tokens += other.cache_write_tokens;
        self.output_tokens += other.output_tokens;
    }
}

/// Prices in millionths of a dollar per million tokens.
struct ModelRates {
    input: i64,
    output: i64,
    cached_input: i64,
    cache_write: i64,
}

fn model_rates(runtime: &str, model: &str) -> ModelRates {
    let model = model.to_lowercase();
    let runtime = runtime.to_lowercase();
    let (input_per_million, output_per_million) = if runtime == "claude" {
        if model == "fable" || model.contains("fable-5-2") || model.contains("mythos-5-2") {
            // Claude Fable / Mythos 5.2; the bare `fable` alias resolves to Fable 5.2 in current
            // Claude Code.
            (8_000_000_i64, 40_000_000_i64)
        } else if model.contains("fable") || model.contains("mythos") {
            (10_000_000_i64, 50_000_000_i64)
        } else if model.contains("opus-5-5") || model == "opus" {
            // Claude Opus 5.5; the bare `opus` alias resolves to it in current Claude Code.
            (4_000_000_i64, 20_000_000_i64)
        } else if model.contains("opus") {
            (5_000_000_i64, 25_000_000_i64)
        } else if model.contains("haiku-5-5") || model == "haiku" {
            // Claude Haiku 5.5 at its rate for prompts up to 100K tokens; the bare `haiku` alias
            // resolves to it in current Claude Code. Per-run token totals cannot tell when a
            // single prompt crossed into the higher tier.
            (100_000_i64, 500_000_i64)
        } else if model.contains("haiku") {
            (1_000_000_i64, 5_000_000_i64)
        } else if model.contains("sonnet-5") || model == "sonnet" {
            // Claude Sonnet 5 and 5.5; the bare `sonnet` alias resolves to Sonnet 5.5 in current
            // Claude Code.
            (2_000_000_i64, 10_000_000_i64)
        } else {
            (3_000_000_i64, 15_000_000_i64)
        }
    } else if runtime == "codex" && matches!(model.as_str(), "gpt-6.3-astra" | "gpt-6.2-astra") {
        (8_000_000_i64, 40_000_000_i64)
    } else if runtime == "codex" && model == "gpt-6-astra" {
        (10_000_000_i64, 50_000_000_i64)
    } else if runtime == "codex"
        && matches!(model.as_str(), "gpt-6.2-sol" | "gpt-6.1-sol" | "gpt-6-sol")
    {
        (2_000_000_i64, 10_000_000_i64)
    } else if runtime == "codex" && model == "gpt-6.1-terra" {
        (1_000_000_i64, 5_000_000_i64)
    } else if runtime == "codex" && model == "gpt-6-luna" {
        (100_000_i64, 500_000_i64)
    } else if model.contains("mini") {
        (150_000_i64, 600_000_i64)
    } else if model.contains("codex") {
        (1_500_000_i64, 6_000_000_i64)
    } else {
        (1_000_000_i64, 5_000_000_i64)
    };
    // A cache read costs a tenth of the input rate unless the model has its own
    // price. These prices are the ones Claude Code reports for a turn.
    let cached_input = if runtime == "claude" {
        if model == "fable"
            || model.contains("fable-5-2")
            || model.contains("mythos-5-2")
            || model.contains("opus-5-5")
            || model == "opus"
        {
            200_000
        } else if model.contains("fable") || model.contains("mythos") {
            250_000
        } else {
            input_per_million / 10
        }
    } else if runtime == "codex" && model == "gpt-6.1-sol" {
        100_000
    } else if runtime == "codex" {
        input_per_million / 10
    } else {
        input_per_million
    };
    // Claude Code keeps its prompt cache for an hour, which costs twice the
    // input rate to write. Codex reports cache writes as ordinary input.
    let cache_write = if runtime == "claude" {
        input_per_million * 2
    } else {
        input_per_million
    };
    ModelRates {
        input: input_per_million,
        output: output_per_million,
        cached_input,
        cache_write,
    }
}

fn usage_cost_micros(runtime: &str, model: &str, usage: &RunUsage) -> i64 {
    let rates = model_rates(runtime, model);
    (usage.input_tokens.max(0) * rates.input
        + usage.cached_input_tokens.max(0) * rates.cached_input
        + usage.cache_write_tokens.max(0) * rates.cache_write
        + usage.output_tokens.max(0) * rates.output)
        / 1_000_000
}

fn model_cost_micros(runtime: &str, model: &str, input_tokens: i64, output_tokens: i64) -> i64 {
    usage_cost_micros(
        runtime,
        model,
        &RunUsage {
            input_tokens,
            output_tokens,
            ..RunUsage::default()
        },
    )
}

pub(crate) async fn record_run_usage(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    input_tokens: i64,
    output_tokens: i64,
    cost_micros: Option<i64>,
) -> CommandResult<()> {
    let row = sqlx::query("select runtime, model from agents where id = $1")
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(to_string)?;
    let runtime: String = row.get("runtime");
    let model: String = row.get("model");
    let estimated_cost = cost_micros
        .unwrap_or_else(|| model_cost_micros(&runtime, &model, input_tokens, output_tokens))
        .max(0);
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        update agent_runs
        set input_tokens = max(input_tokens, $2),
            current_input_tokens = $2,
            output_tokens = max(output_tokens, $3),
            cost_micros = max(cost_micros, $4)
        where id = $1
        "#,
    )
    .bind(run_id)
    .bind(input_tokens.max(0))
    .bind(output_tokens.max(0))
    .bind(estimated_cost)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_agent_run_changed_in_tx(&mut transaction, run_id, "run_usage").await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(())
}

/// Records what a warm turn has used so far: the total of all its requests,
/// and the input of its latest one as the context size. Each call replaces the
/// previous figures. `reported_cost_micros` is the provider's own cost for the
/// turn; without it the price table applies.
pub(crate) async fn record_turn_usage(
    pool: &SqlitePool,
    agent_id: Uuid,
    run_id: Uuid,
    usage: &RunUsage,
    context_tokens: i64,
    reported_cost_micros: Option<i64>,
) -> CommandResult<()> {
    let row = sqlx::query("select runtime, model from agents where id = $1")
        .bind(agent_id)
        .fetch_one(pool)
        .await
        .map_err(to_string)?;
    let runtime: String = row.get("runtime");
    let model: String = row.get("model");
    let cost_micros = reported_cost_micros
        .unwrap_or_else(|| usage_cost_micros(&runtime, &model, usage))
        .max(0);
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query(
        r#"
        update agent_runs
        set input_tokens = $2,
            current_input_tokens = case when $3 > 0 then $3 else current_input_tokens end,
            output_tokens = $4,
            cost_micros = $5
        where id = $1
        "#,
    )
    .bind(run_id)
    .bind(usage.total_input_tokens().max(0))
    .bind(context_tokens.max(0))
    .bind(usage.output_tokens.max(0))
    .bind(cost_micros)
    .execute(&mut *transaction)
    .await
    .map_err(to_string)?;
    enqueue_ui_agent_run_changed_in_tx(&mut transaction, run_id, "run_usage").await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(())
}

pub(crate) async fn backfill_agent_run_usage_from_logs(pool: &SqlitePool) -> sqlx::Result<()> {
    let rows = sqlx::query(
        r#"
        select id, agent_id, log
        from agent_runs
        where input_tokens = 0
          and output_tokens = 0
          and log like '%tokenUsage%'
        order by started_at desc
        limit 200
        "#,
    )
    .fetch_all(pool)
    .await?;

    for row in rows {
        let log: String = row.get("log");
        let Some((input_tokens, output_tokens)) = usage_from_run_log(&log) else {
            continue;
        };
        let run_id: Uuid = row.get("id");
        let agent_id: Uuid = row.get("agent_id");
        let agent = sqlx::query("select runtime, model from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await?;
        let runtime: String = agent.get("runtime");
        let model: String = agent.get("model");
        let cost_micros = model_cost_micros(&runtime, &model, input_tokens, output_tokens);
        sqlx::query(
            r#"
            update agent_runs
            set input_tokens = $2,
                current_input_tokens = $2,
                output_tokens = $3,
                cost_micros = $4
            where id = $1
            "#,
        )
        .bind(run_id)
        .bind(input_tokens.max(0))
        .bind(output_tokens.max(0))
        .bind(cost_micros.max(0))
        .execute(pool)
        .await?;
    }

    let rows = sqlx::query(
        r#"
        select id, log
        from agent_runs
        where current_input_tokens = 0
          and log like '%tokenUsage%'
        order by started_at desc
        limit 200
        "#,
    )
    .fetch_all(pool)
    .await?;

    for row in rows {
        let log: String = row.get("log");
        let Some((input_tokens, _)) = usage_from_run_log(&log) else {
            continue;
        };
        sqlx::query(
            r#"
            update agent_runs
            set current_input_tokens = $2
            where id = $1
            "#,
        )
        .bind(row.get::<Uuid, _>("id"))
        .bind(input_tokens.max(0))
        .execute(pool)
        .await?;
    }

    Ok(())
}

pub(crate) async fn agent_budget_exhausted(
    pool: &SqlitePool,
    agent_id: Uuid,
) -> CommandResult<Option<String>> {
    let daily_budget_micros: i64 =
        sqlx::query_scalar("select daily_budget_micros from agents where id = $1")
            .bind(agent_id)
            .fetch_one(pool)
            .await
            .map_err(to_string)?;
    if daily_budget_micros <= 0 {
        return Ok(None);
    }
    let spent: i64 = sqlx::query_scalar(
        r#"
        select coalesce(sum(cost_micros), 0)
        from agent_runs
        where agent_id = $1
          and started_at >= strftime('%Y-%m-%dT00:00:00.000+00:00','now')
        "#,
    )
    .bind(agent_id)
    .fetch_one(pool)
    .await
    .map_err(to_string)?;
    if spent >= daily_budget_micros {
        Ok(Some(format!(
            "daily budget reached: spent ${:.4} / ${:.4}",
            spent as f64 / 1_000_000.0,
            daily_budget_micros as f64 / 1_000_000.0
        )))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{drop_test_schema, insert_test_agent, test_pool};

    #[test]
    fn gpt_6_astra_usage_uses_current_public_rate() {
        assert_eq!(
            model_cost_micros("codex", "gpt-6-astra", 1_000_000, 1_000_000),
            60_000_000
        );
    }

    #[test]
    fn gpt_6_3_astra_usage_matches_gpt_6_2_astra_rates() {
        assert_eq!(
            model_cost_micros("codex", "gpt-6.3-astra", 1_000_000, 1_000_000),
            48_000_000
        );
    }

    #[test]
    fn gpt_6_2_usage_uses_current_public_rates() {
        assert_eq!(
            model_cost_micros("codex", "gpt-6.2-astra", 1_000_000, 1_000_000),
            48_000_000
        );
        assert_eq!(
            model_cost_micros("codex", "gpt-6.2-sol", 1_000_000, 1_000_000),
            12_000_000
        );
    }

    #[test]
    fn gpt_6_sol_and_luna_usage_use_current_public_rates() {
        assert_eq!(
            model_cost_micros("codex", "gpt-6.1-sol", 1_000_000, 1_000_000),
            12_000_000
        );
        assert_eq!(
            model_cost_micros("codex", "gpt-6-sol", 1_000_000, 1_000_000),
            12_000_000
        );
        assert_eq!(
            model_cost_micros("codex", "gpt-6-luna", 1_000_000, 1_000_000),
            600_000
        );
    }

    #[test]
    fn claude_opus_5_5_usage_uses_current_public_rate() {
        assert_eq!(
            model_cost_micros("claude", "claude-opus-5-5", 1_000_000, 1_000_000),
            24_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-opus-5-5[1m]", 1_000_000, 1_000_000),
            24_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-opus-5", 1_000_000, 1_000_000),
            30_000_000
        );
    }

    #[test]
    fn claude_fable_usage_uses_current_public_rate() {
        assert_eq!(
            model_cost_micros("claude", "fable", 1_000_000, 1_000_000),
            48_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-fable-5-2", 1_000_000, 1_000_000),
            48_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-fable-5-2[1m]", 1_000_000, 1_000_000),
            48_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-mythos-5-2", 1_000_000, 1_000_000),
            48_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-fable-5-1", 1_000_000, 1_000_000),
            60_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-mythos-5-1", 1_000_000, 1_000_000),
            60_000_000
        );
    }

    #[test]
    fn claude_code_aliases_use_current_public_rates() {
        assert_eq!(
            model_cost_micros("claude", "opus", 1_000_000, 1_000_000),
            24_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "sonnet", 1_000_000, 1_000_000),
            12_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "haiku", 1_000_000, 1_000_000),
            600_000
        );
    }

    #[test]
    fn claude_sonnet_and_haiku_usage_follow_their_release() {
        assert_eq!(
            model_cost_micros("claude", "claude-sonnet-5-5", 1_000_000, 1_000_000),
            12_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-sonnet-5", 1_000_000, 1_000_000),
            12_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-sonnet-4-6", 1_000_000, 1_000_000),
            18_000_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-haiku-5-5", 1_000_000, 1_000_000),
            600_000
        );
        assert_eq!(
            model_cost_micros("claude", "claude-haiku-4-5", 1_000_000, 1_000_000),
            6_000_000
        );
    }

    #[test]
    fn cached_input_is_priced_at_each_model_s_cache_rates() {
        let usage = RunUsage {
            input_tokens: 1_000_000,
            cached_input_tokens: 1_000_000,
            cache_write_tokens: 1_000_000,
            output_tokens: 1_000_000,
        };
        // Input, cache read, cache write for an hour, output.
        for (model, cost) in [
            (
                "claude-opus-5-5",
                4_000_000 + 200_000 + 8_000_000 + 20_000_000,
            ),
            ("opus", 4_000_000 + 200_000 + 8_000_000 + 20_000_000),
            (
                "claude-fable-5-2",
                8_000_000 + 200_000 + 16_000_000 + 40_000_000,
            ),
            (
                "claude-fable-5-1",
                10_000_000 + 250_000 + 20_000_000 + 50_000_000,
            ),
            (
                "claude-sonnet-5-5",
                2_000_000 + 200_000 + 4_000_000 + 10_000_000,
            ),
            ("claude-haiku-5-5", 100_000 + 10_000 + 200_000 + 500_000),
        ] {
            assert_eq!(usage_cost_micros("claude", model, &usage), cost, "{model}");
        }
        // Codex has no separate cache write price.
        for (model, cost) in [
            ("gpt-6.1-sol", 2_000_000 + 100_000 + 2_000_000 + 10_000_000),
            ("gpt-6-sol", 2_000_000 + 200_000 + 2_000_000 + 10_000_000),
            (
                "gpt-6-astra",
                10_000_000 + 1_000_000 + 10_000_000 + 50_000_000,
            ),
            ("gpt-6-luna", 100_000 + 10_000 + 100_000 + 500_000),
        ] {
            assert_eq!(usage_cost_micros("codex", model, &usage), cost, "{model}");
        }
    }

    #[tokio::test]
    async fn record_turn_usage_replaces_the_figures_and_prefers_a_reported_cost() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: CommandResult<()> = async {
            let agent_id = insert_test_agent(&pool, "usage-turn-agent").await?;
            sqlx::query("update agents set runtime = 'claude', model = 'opus' where id = $1")
                .bind(agent_id)
                .execute(&pool)
                .await
                .map_err(to_string)?;
            let run_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_runs (agent_id, command, status)
                values ($1, 'claude stream-json', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(to_string)?;
            let read = || async {
                let row = sqlx::query(
                    "select input_tokens, current_input_tokens, output_tokens, cost_micros from agent_runs where id = $1",
                )
                .bind(run_id)
                .fetch_one(&pool)
                .await
                .map_err(to_string)?;
                Ok::<_, String>((
                    row.get::<i64, _>("input_tokens"),
                    row.get::<i64, _>("current_input_tokens"),
                    row.get::<i64, _>("output_tokens"),
                    row.get::<i64, _>("cost_micros"),
                ))
            };

            let usage = RunUsage {
                input_tokens: 10,
                cached_input_tokens: 500_000,
                cache_write_tokens: 20_000,
                output_tokens: 1_000,
            };
            record_turn_usage(&pool, agent_id, run_id, &usage, 260_000, None).await?;
            // 10 * $4 + 500,000 * $0.20 + 20,000 * $8 + 1,000 * $20, per million.
            assert_eq!(read().await?, (520_010, 260_000, 1_000, 280_040));

            // The provider's own cost for the turn wins, even when it is lower,
            // and an unknown context size keeps the last one.
            record_turn_usage(&pool, agent_id, run_id, &usage, 0, Some(275_000)).await?;
            assert_eq!(read().await?, (520_010, 260_000, 1_000, 275_000));
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn agents_and_run_updates_carry_the_latest_context_size() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: CommandResult<()> = async {
            let agent_id = insert_test_agent(&pool, "usage-context-agent").await?;
            let insert_run = |started_at: &'static str, context_tokens: i64| {
                let pool = pool.clone();
                async move {
                    sqlx::query_scalar::<_, Uuid>(
                        r#"
                        insert into agent_runs (agent_id, command, status, started_at, current_input_tokens)
                        values ($1, 'codex app-server', 'exited', $2, $3)
                        returning id
                        "#,
                    )
                    .bind(agent_id)
                    .bind(started_at)
                    .bind(context_tokens)
                    .fetch_one(&pool)
                    .await
                    .map_err(to_string)
                }
            };
            let agent_context = || async {
                Ok::<_, String>(
                    crate::agent_profile::load_agents(&pool)
                        .await?
                        .into_iter()
                        .find(|agent| agent.id == agent_id)
                        .map(|agent| agent.context_tokens),
                )
            };

            assert_eq!(agent_context().await?, Some(0), "no run has reported a context");
            insert_run("2026-11-30T08:00:00Z", 250_000).await?;
            insert_run("2026-11-30T09:00:00Z", 310_000).await?;
            // A run that has not finished a request yet keeps the last size.
            let latest = insert_run("2026-11-30T10:00:00Z", 0).await?;
            assert_eq!(agent_context().await?, Some(310_000));

            let usage = RunUsage {
                input_tokens: 10,
                cached_input_tokens: 120_000,
                cache_write_tokens: 0,
                output_tokens: 500,
            };
            record_turn_usage(&pool, agent_id, latest, &usage, 120_010, None).await?;
            assert_eq!(agent_context().await?, Some(120_010));
            let streamed: i64 = sqlx::query_scalar(
                r#"
                select json_extract(event_json, '$.run.current_input_tokens')
                from ui_events
                where json_extract(event_json, '$.type') = 'agent_run_upsert'
                order by id desc
                limit 1
                "#,
            )
            .fetch_one(&pool)
            .await
            .map_err(to_string)?;
            assert_eq!(streamed, 120_010, "the run update streams the context size");
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }

    #[tokio::test]
    async fn record_run_usage_keeps_peak_and_tracks_current_input_tokens() {
        let Some((pool, schema)) = test_pool().await else {
            return;
        };
        let result: CommandResult<()> = async {
            let agent_id = insert_test_agent(&pool, "usage-current-agent").await?;
            let run_id: Uuid = sqlx::query_scalar(
                r#"
                insert into agent_runs (agent_id, command, status)
                values ($1, 'codex app-server', 'running')
                returning id
                "#,
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(to_string)?;

            record_run_usage(&pool, agent_id, run_id, 226_829, 2_000, None).await?;
            record_run_usage(&pool, agent_id, run_id, 140_250, 3_000, None).await?;

            let row = sqlx::query(
                r#"
                select input_tokens, current_input_tokens, output_tokens
                from agent_runs
                where id = $1
                "#,
            )
            .bind(run_id)
            .fetch_one(&pool)
            .await
            .map_err(to_string)?;
            assert_eq!(row.get::<i64, _>("input_tokens"), 226_829);
            assert_eq!(row.get::<i64, _>("current_input_tokens"), 140_250);
            assert_eq!(row.get::<i64, _>("output_tokens"), 3_000);
            Ok(())
        }
        .await;
        drop_test_schema(pool, schema).await;
        result.unwrap();
    }
}
