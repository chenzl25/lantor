// Context size in the avatar hover card and the agent profile, against a
// synthetic API; never starts a real backend. Run npm run build first.
// LANTOR_UI_SCREENSHOTS saves light/dark evidence of the card and the profile.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date();
const iso = offsetMinutes => new Date(now.getTime() + offsetMinutes * 60_000).toISOString();
const channelId = id(1000);
const baseAgent = { role: "agent", status: "idle", runtime: "claude", model: "opus", reasoning_effort: "high", service_tier: "",
  description: "Local agent", launch_command: "", environment_variables: "", working_directory: "", workspace_exists: false,
  workspace_memory_path: "", workspace_memory_exists: false, workspace_entries: [], details_loaded: true, daily_budget_micros: 0,
  subscription_status: null };
// Aster has a recent run; Birch has none in the list and keeps the size it loaded with; Cedar never reported one.
const aster = {
  ...baseAgent,
  id: id(800),
  handle: "Aster",
  display_name: "Aster",
  avatar: "A",
  context_tokens: 120_000,
  subscription_status: {
    provider: "claude",
    plan: "enterprise",
    status: "available",
    windows: [],
    observed_at: iso(-10),
    billing: "metered",
    credits: null,
    account_id: "claude-ent",
  },
};
const birch = {
  ...baseAgent,
  id: id(801),
  handle: "Birch",
  display_name: "Birch",
  avatar: "B",
  runtime: "codex",
  model: "gpt-5.4",
  context_tokens: 141_873,
  subscription_status: {
    provider: "codex",
    plan: "ent26",
    status: "available",
    windows: [],
    observed_at: iso(-5),
    billing: "credits",
    credits: { unlimited: false, balance: "3971.79" },
    account_id: "codex-ent",
  },
};
const cedar = { ...baseAgent, id: id(802), handle: "Cedar", display_name: "Cedar", avatar: "C", context_tokens: 0 };
const dune = {
  ...baseAgent,
  id: id(803),
  handle: "Dune",
  display_name: "Dune",
  avatar: "dicebear:dylan:Dune",
  status: "running",
  runtime: "antigravity",
  model: "gemini-4-carbon",
  reasoning_effort: "high",
  execution_mode: "auto",
  role: "Systems engineer",
  description: "Builds runtime tooling",
  context_tokens: 459_600,
  subscription_status: {
    provider: "antigravity",
    plan: "ai_pro",
    status: "available",
    windows: [
      {
        id: "gemini_pro",
        label: "Gemini Pro",
        used_percent: 28,
        resets_at: Math.floor(now.getTime() / 1000) + 3 * 3600,
      },
    ],
    observed_at: iso(-3),
    billing: "windows",
    credits: { unlimited: false, balance: "1250" },
    account_id: null,
  },
};
const run = (extra = {}) => ({ id: id(900), agent_id: aster.id, agent_handle: "Aster", work_item_id: null, command: "fixture",
  working_directory: "", status: "running", pid: null, exit_code: null, log: "", started_at: iso(-1), stopped_at: null,
  input_tokens: 0, current_input_tokens: 425_408, output_tokens: 0, cost_micros: 0, ...extra });
const message = (n, sender, body) => ({ id: id(n), seq: n, channel_id: channelId, thread_root_id: null,
  sender_agent_id: sender?.id ?? null, sender_name: sender?.display_name ?? "Owner", sender_role: sender ? "agent" : "owner",
  body, is_task: false, thread_followed: false, delivery_state: "complete", stream_key: "", task_number: null, task_status: null,
  attachments: [], artifacts: [], created_at: iso(-60 + n), updated_at: iso(-60 + n) });
const channels = [{ id: channelId, name: "context-fixture", kind: "channel", dm_agent_id: null,
  description: "", unread_count: 0, github_unread_count: 0, github_review_synced_at: null }];
const toolsSection = { state: "ready", message: "", observed_at: null, items: [] };

let state, events = [], resetCalls = [];
const clients = new Set();
const publish = event => {
  const delivery = { cursor: events.length + 1, event: JSON.stringify(event) };
  events.push(delivery);
  for (const client of clients) client.write(`id: ${delivery.cursor}\nevent: lantor\ndata: ${delivery.event}\n\n`);
};
const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve("dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(resolve("dist") + "/")) { res.writeHead(404).end(); return; }
    try { const mime = { html: "text/html", js: "application/javascript", css: "text/css", png: "image/png", woff: "font/woff", woff2: "font/woff2" };
      res.writeHead(200, { "content-type": mime[file.split(".").pop()] || "application/octet-stream" }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
    return;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": ready\n\n"); clients.add(res); res.on("close", () => clients.delete(res)); return;
  }
  let raw = ""; for await (const chunk of req) raw += chunk;
  const args = raw ? JSON.parse(raw) : {};
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = { ...state, ui_event_cursor: events.length }; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages": result = []; break;
    case "/api/load_channel_messages": result = { messages: state.messages, next_before_seq: null, has_more: false }; break;
    case "/api/load_thread_page": result = { messages: [], next_before_seq: null, has_more: false }; break;
    case "/api/load_ui_state": result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope]])); break;
    case "/api/replay_ui_events": result = { cursor: events.length, replayGap: false, events: events.filter(e => e.cursor > args.cursor) }; break;
    case "/api/load_agent_tools": result = { agent_id: args.agentId, runtime: "claude", checked_at: now.toISOString(),
      apps: toolsSection, mcp: toolsSection, plugins: toolsSection, skills: toolsSection }; break;
    case "/api/load_cli_version":
      result = args.runtime === "antigravity"
        ? { runtime: "antigravity", command: "agy", installed: "1.5.25", latest: null, update_available: false, problem: null, checked_at: now.toISOString() }
        : { runtime: args.runtime, command: args.runtime, installed: "1.0.0", latest: "1.0.0", update_available: false, problem: null, checked_at: now.toISOString() };
      break;
    case "/api/load_antigravity_capabilities": result = { models: [], modes: [], commands: [] }; break;
    case "/api/load_agent_spend":
      result = {
        agent: { last_day_micros: 0, last_week_micros: 0, last_month_micros: 0, runs_last_month: 68 },
        account: null,
        activity: {
          last_day: { runs: 12, commands: 38, file_edits: 14 },
          last_week: { runs: 68, commands: 215, file_edits: 94 },
        },
      };
      break;
    case "/api/reset_agent_session": {
      resetCalls.push(args.agentId);
      const resetAt = new Date().toISOString();
      state.agents = state.agents.map(agent =>
        agent.id === args.agentId ? { ...agent, context_tokens: 0, session_reset_at: resetAt } : agent);
      publish({ type: "refresh", reason: "agent_updated" });
      break;
    }
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});
await new Promise(done => api.listen(0, "127.0.0.1", done));

const freshState = () => ({ db_url: "synthetic://agent-context", web_base_url: null,
  owner_profile: { display_name: "Owner", avatar: "D", description: "", watched_apps: [] },
  channels, messages: [message(1, null, "Fixture channel"), message(2, aster, "From Aster"), message(3, birch, "From Birch"), message(4, cedar, "From Cedar"), message(5, dune, "From Dune")],
  channel_message_history: channels.map(c => ({ channel_id: c.id, before_seq: null, has_more: false })),
  agents: [aster, birch, cedar, dune], tasks: [],
  channel_members: [aster, birch, cedar, dune].map(agent => ({ channel_id: channelId, agent_id: agent.id })),
  thread_activities: [], saved_messages: [], dismissed_inbox_items: {}, read_inbox_items: {}, artifacts: [], reminders: [],
  agent_runs: [run()], agent_work_items: [], agent_activities: [], supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false }, ui_event_cursor: 0 });

async function shoot(page, name, clipTo) {
  if (!process.env.LANTOR_UI_SCREENSHOTS) return;
  await mkdir(process.env.LANTOR_UI_SCREENSHOTS, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.waitForTimeout(50);
    const clip = clipTo ? await clipTo.boundingBox() : undefined;
    await page.screenshot({ animations: "disabled", clip, path: join(process.env.LANTOR_UI_SCREENSHOTS, `agent-context-${name}-${theme}.png`) });
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
}

async function hoverCard(page, author) {
  await page.mouse.move(1, 1);
  await page.getByRole("tooltip").waitFor({ state: "detached" });
  await page.locator(`.message-list [data-message-id="${author}"] .agent-avatar-profile-anchor`).first().hover();
  return page.getByRole("tooltip");
}

let browser;
try {
  for (const [engineName, engine] of Object.entries({ chromium, webkit })) {
    state = freshState(); events = []; resetCalls = [];
    browser = await engine.launch();
    const page = await (await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 960 } })).newPage();
    page.setDefaultTimeout(10000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${api.address().port}`, { waitUntil: "domcontentloaded" });

    // The newest run's size wins over the one the agent loaded with, and Claude keeps Billing: Pay as you go while removing Est. spend.
    let card = await hoverCard(page, id(2));
    await card.getByText("@Aster", { exact: true }).waitFor();
    await card.locator(".agent-hover-context-card").getByText("425.4k tokens", { exact: true }).waitFor();
    await card.getByText("Claude · Enterprise", { exact: true }).waitFor();
    await card.getByText("Pay as you go", { exact: true }).waitFor();
    await card.getByText("No usage windows", { exact: true }).waitFor();
    await card.locator(".agent-activity-grid").getByText("38", { exact: true }).waitFor();
    assert.equal(await card.getByText("Local agent").count(), 0, "default Local agent boilerplate is hidden");
    assert.equal(await card.getByText("Est. spend").count(), 0, "Est. spend estimate is removed");
    assert.ok(await card.evaluate(e => e.scrollWidth <= e.clientWidth + 1), "the card has no horizontal overflow");
    await shoot(page, `hover-claude-${engineName}`, card);

    // A usage update streams in while the card is open.
    publish({ type: "agent_run_upsert", reason: "run_usage", run: run({ current_input_tokens: 512_000 }) });
    await card.locator(".agent-hover-context-card").getByText("512.0k tokens", { exact: true }).waitFor();

    // Codex shows model + context meter + real Credits balance + unified Activity.
    card = await hoverCard(page, id(3));
    await card.locator(".agent-hover-context-card").getByText("141.9k tokens", { exact: true }).waitFor();
    await card.getByText("Codex · Ent26", { exact: true }).waitFor();
    await card.getByText("3,971.79 left", { exact: true }).waitFor();
    await card.locator(".agent-activity-grid").getByText("215", { exact: true }).waitFor();
    await shoot(page, `hover-codex-${engineName}`, card);

    // Unreported context shows no context meter card.
    card = await hoverCard(page, id(4));
    await card.getByText("@Cedar", { exact: true }).waitFor();
    assert.equal(await card.locator(".agent-hover-context-card").count(), 0, "an agent without a reported size shows no context card");

    // Antigravity (Gemini) shares the exact same unified card layout: status pill, model card, 1M context meter, Antigravity quota/credits, and Activity.
    await page.mouse.move(1, 1);
    await page.getByRole("tooltip").waitFor({ state: "detached" });
    await page.locator(".sidebar .dm-avatar-shell[aria-label='Message @Dune'] .agent-avatar-profile-anchor").hover();
    card = page.getByRole("tooltip");
    await card.getByText("@Dune", { exact: true }).waitFor();
    await card.getByText("Working", { exact: true }).waitFor();
    await card.locator(".agent-hover-context-card").getByText("459.6k tokens", { exact: true }).waitFor();
    await card.locator(".agent-hover-context-card").getByText("46% of 1.0M window", { exact: true }).waitFor();
    await card.getByText("Antigravity · AI Pro", { exact: true }).waitFor();
    await card.getByText("Gemini Pro", { exact: true }).waitFor();
    await card.getByText("72% left", { exact: true }).waitFor();
    await card.getByText("1,250 left", { exact: true }).waitFor();
    await card.getByText("Gemini 4 Carbon", { exact: true }).waitFor();
    await card.getByText("Thinking: High", { exact: true }).waitFor();
    await card.getByText("Mode: Auto", { exact: true }).waitFor();
    await card.getByText("Systems engineer", { exact: true }).waitFor();
    await card.getByText("Builds runtime tooling", { exact: true }).waitFor();
    await card.locator(".agent-activity-grid").getByText("94", { exact: true }).waitFor();
    assert.ok(await card.evaluate(e => e.scrollWidth <= e.clientWidth + 1), "Antigravity hover card has no horizontal overflow");
    await shoot(page, `hover-antigravity-quota-${engineName}`, card);

    // Live SSE update switches Antigravity to an unmetered enterprise account ("No account cap").
    publish({
      type: "agent_subscription_status_upsert",
      reason: "agent_subscription_status_updated",
      agent_id: dune.id,
      subscription_status: {
        provider: "antigravity",
        plan: null,
        status: "available",
        windows: [],
        observed_at: iso(-1),
        billing: "unmetered",
        credits: null,
        account_id: null,
      },
    });
    await card.getByText("No account cap", { exact: true }).waitFor();
    await card.getByText("No quota summary", { exact: true }).waitFor();
    await shoot(page, `hover-antigravity-unmetered-${engineName}`, card);
    if (process.env.LANTOR_AGY_HOVER_CAPTURE_DIR && engineName === "chromium") {
      await mkdir(process.env.LANTOR_AGY_HOVER_CAPTURE_DIR, { recursive: true });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(80);
      await page.screenshot({ animations: "disabled", path: join(process.env.LANTOR_AGY_HOVER_CAPTURE_DIR, "05-desktop-agy-hover-card-light.png") });
      await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    }
    await page.mouse.move(1, 1);
    await page.getByRole("tooltip").waitFor({ state: "detached" });

    // Antigravity Profile drawer matches Claude & Codex's unified read-only cards, CLI version, 1.0M X-Ray guide, and Plan & activity.
    await page.getByRole("button", { name: "@Dune’s profile", exact: true }).first().click();
    await page.getByRole("tab", { name: /^Profile/ }).click();
    const duneModelSection = page.locator(".model-section");
    await duneModelSection.locator(".detail-section-head").getByText("Antigravity", { exact: true }).waitFor();
    assert.equal(await duneModelSection.locator("select").count(), 0, "Antigravity Profile uses unified read-only tiles without inline selects");
    await duneModelSection.getByText("Gemini 4 Carbon", { exact: true }).waitFor();
    await duneModelSection.getByText("High", { exact: true }).waitFor();
    await duneModelSection.getByText("Auto", { exact: true }).waitFor();
    const duneCliRow = duneModelSection.getByRole("group", { name: "Antigravity version" });
    await duneCliRow.getByText("1.5.25", { exact: true }).waitFor();
    const duneSection = page.locator(".subscription-section");
    await duneSection.getByText("Plan & activity", { exact: true }).waitFor();
    await duneSection.getByText("No account cap", { exact: true }).waitFor();
    await duneSection.locator(".agent-activity-grid").getByText("94", { exact: true }).waitFor();
    const duneXray = page.locator(".context-xray-section");
    await duneXray.getByText("46% of 1.0M guide", { exact: true }).waitFor();
    const duneCostCard = page.locator(".performance-card", { hasText: "Est. cost" });
    await duneCostCard.getByText("n/a", { exact: true }).waitFor();
    await duneCostCard.getByText("Not reported", { exact: true }).waitFor();
    await page.keyboard.press("Escape");

    // The profile shows it too, on desktop and on a phone, where there is no hover card.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
      if (width === 390) await page.goto(`http://127.0.0.1:${api.address().port}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "@Aster’s profile", exact: true }).first().click();
      await page.getByRole("tab", { name: /^Profile/ }).click();
      const grid = page.locator("section.detail-grid");
      const cell = grid.locator("div", { has: page.getByText("Context", { exact: true }) });
      await cell.getByText(width === 390 ? "425.4k tokens" : "512.0k tokens", { exact: true }).waitFor();
      assert.equal(await cell.getByRole("button", { name: "New session", exact: true }).isDisabled(), true,
        "running agent disables New session");
      assert.ok(await grid.evaluate(e => e.scrollWidth <= e.clientWidth + 1), `${width}px detail grid has no horizontal overflow`);
      await grid.scrollIntoViewIfNeeded();
      await shoot(page, `profile-${width}-${engineName}`, grid);
    }

    // An idle agent can clear its session context from Profile.
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`http://127.0.0.1:${api.address().port}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "@Birch’s profile", exact: true }).first().click();
    await page.getByRole("tab", { name: /^Profile/ }).click();
    const birchCell = page.locator("section.detail-grid > div", { has: page.getByText("Context", { exact: true }) });
    await birchCell.getByText("141.9k tokens", { exact: true }).waitFor();
    await birchCell.getByRole("button", { name: "New session", exact: true }).click();
    const confirmDialog = page.getByRole("dialog");
    await confirmDialog.getByText("Start a new session for @Birch?", { exact: true }).waitFor();
    await confirmDialog.getByRole("button", { name: "New session", exact: true }).click();
    await birchCell.getByText("Not reported yet", { exact: true }).waitFor();
    assert.deepEqual(resetCalls, [birch.id]);
    assert.deepEqual(errors, []);
    await browser.close(); browser = null;
    console.log(`✓ ${engineName}`);
  }
} finally {
  await browser?.close(); api.close(); for (const client of clients) client.end();
}
