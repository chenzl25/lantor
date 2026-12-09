// Production App against an isolated synthetic API: verifies the Needs-you
// Triage Deck (keyboard flow, queue rail, defer, approve/send-back, All Clear,
// mobile swipe) and the Live Fleet Dynamic Island (hidden when idle, live
// working popover, direct thread jump, compositor-only dot pulse, mobile dock).
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";

const captureDir = process.env.LANTOR_CAPTURE_DIR ? resolve(process.env.LANTOR_CAPTURE_DIR) : null;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();

const chLantor = id(100);
const chVllm = id(101);
const agentTheo = {
  id: id(201), handle: "Theo", display_name: "Theo", role: "agent", status: "running",
  runtime: "antigravity", model: "gemini-3", reasoning_effort: "high", service_tier: "",
  avatar: "dicebear:dylan:Theo", description: "Frontend & mobile performance", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: true,
  workspace_memory_path: "", workspace_memory_exists: true, workspace_entries: [],
  details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};
const agentNeon = {
  id: id(202), handle: "Neon", display_name: "Neon", role: "agent", status: "running",
  runtime: "claude", model: "opus", reasoning_effort: "high", service_tier: "",
  avatar: "dicebear:dylan:Neon", description: "Runtime & ACP systems", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: true,
  workspace_memory_path: "", workspace_memory_exists: true, workspace_entries: [],
  details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};
const agentArch = {
  id: id(203), handle: "arch", display_name: "arch", role: "agent", status: "idle",
  runtime: "codex", model: "gpt-6-sol", reasoning_effort: "high", service_tier: "",
  avatar: "dicebear:dylan:arch", description: "Architecture reviewer", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: true,
  workspace_memory_path: "", workspace_memory_exists: true, workspace_entries: [],
  details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};

const msg = (n, extra = {}) => ({
  id: id(n), seq: n, channel_id: chLantor, thread_root_id: null, sender_agent_id: null,
  sender_name: "Dylan", sender_role: "owner", body: `Message ${n}`, is_task: false,
  thread_followed: false, delivery_state: "complete", stream_key: "", task_number: null,
  task_status: null, attachments: [], artifacts: [], created_at: minutesAgo(20 - n),
  updated_at: minutesAgo(20 - n), ...extra,
});

let state;
let requests = [];
let cursor = 0;
const clients = new Set();
const publish = (event) => {
  cursor++;
  for (const client of clients) client.write(`id: ${cursor}\nevent: lantor\ndata: ${JSON.stringify(event)}\n\n`);
};

function makeState({ idle = false } = {}) {
  const rootDec = msg(1, { body: "@Theo Ship the Triage Deck + Fleet Island MVP?" });
  const decMsg = msg(2, {
    thread_root_id: rootDec.id, sender_agent_id: agentTheo.id, sender_name: "Theo",
    sender_role: "agent", body: "**Decision needed:** Ready to merge PR #324?",
  });
  const rootTask1 = msg(3, {
    body: "Improve mobile GitHub cache with inline SQLite hydration and SWR",
    is_task: true, task_number: 42, task_status: "in_review",
  });
  const replyTask1 = msg(4, {
    thread_root_id: rootTask1.id, sender_agent_id: agentTheo.id, sender_name: "Theo",
    sender_role: "agent",
    body: "All 554 Rust tests, 257 TypeScript tests, and 10 Playwright scenarios (Chromium + iPhone WebKit) passed. Inline SQLite hydration returns 100 cached details in 4.4ms.",
    created_at: minutesAgo(6), updated_at: minutesAgo(6),
  });
  const rootTask2 = msg(5, {
    channel_id: chVllm, body: "Audit Rust frontend zero-copy tokenizer path on GB200",
    is_task: true, task_number: 43, task_status: "in_review",
  });
  const replyTask2 = msg(6, {
    channel_id: chVllm, thread_root_id: rootTask2.id, sender_agent_id: agentNeon.id,
    sender_name: "Neon", sender_role: "agent",
    body: "Benchmarked batch tokenization with pinned staging buffers: p99 latency dropped 28% at 64 concurrent requests.",
    created_at: minutesAgo(4), updated_at: minutesAgo(4),
  });
  const rootWorkVllm = msg(7, {
    channel_id: chVllm, body: "@Neon Verify KV-cache prefix reuse metrics on PR #71599",
  });

  const agents = idle
    ? [
      { ...agentTheo, status: "idle" },
      { ...agentNeon, status: "idle" },
      agentArch,
    ]
    : [agentTheo, agentNeon, agentArch];

  return {
    db_url: "synthetic://triage-deck",
    web_base_url: null,
    owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
    channels: [
      { id: chLantor, name: "lantor-dev", kind: "channel", dm_agent_id: null, description: "Lantor core engineering & UX", unread_count: 1, github_unread_count: 2, github_review_synced_at: null },
      { id: chVllm, name: "vllm-dev", kind: "channel", dm_agent_id: null, description: "vLLM Rust frontend & inference", unread_count: 0, github_unread_count: 0, github_review_synced_at: null },
    ],
    messages: [rootDec, decMsg, rootTask1, replyTask1, rootTask2, replyTask2, rootWorkVllm],
    channel_message_history: [
      { channel_id: chLantor, before_seq: null, has_more: false },
      { channel_id: chVllm, before_seq: null, has_more: false },
    ],
    agents,
    channel_members: [
      { channel_id: chLantor, agent_id: agentTheo.id },
      { channel_id: chLantor, agent_id: agentNeon.id },
      { channel_id: chVllm, agent_id: agentNeon.id },
    ],
    tasks: idle ? [] : [
      {
        id: id(501), number: 42, message_id: rootTask1.id, channel_id: chLantor, channel_name: "lantor-dev",
        title: "Improve mobile GitHub cache with inline SQLite hydration & SWR", status: "in_review", version: 1,
        assignee_id: agentTheo.id, assignee_name: "Theo", created_at: hoursAgo(3), updated_at: minutesAgo(6),
      },
      {
        id: id(502), number: 43, message_id: rootTask2.id, channel_id: chVllm, channel_name: "vllm-dev",
        title: "Audit Rust frontend zero-copy tokenizer path on GB200", status: "in_review", version: 1,
        assignee_id: agentNeon.id, assignee_name: "Neon", created_at: hoursAgo(2), updated_at: minutesAgo(4),
      },
    ],
    thread_activities: [
      { thread_root_id: rootDec.id, channel_id: chLantor, unread_count: 1, reply_count: 2, latest_message_id: decMsg.id, latest_activity_at: minutesAgo(2) },
      { thread_root_id: rootTask1.id, channel_id: chLantor, unread_count: 1, reply_count: 5, latest_message_id: replyTask1.id, latest_activity_at: minutesAgo(6) },
      { thread_root_id: rootTask2.id, channel_id: chVllm, unread_count: 0, reply_count: 3, latest_message_id: replyTask2.id, latest_activity_at: minutesAgo(4) },
    ],
    saved_messages: [],
    dismissed_inbox_items: {},
    read_inbox_items: {},
    artifacts: idle ? [] : [
      {
        id: id(601), channel_id: chLantor, thread_root_id: rootTask1.id, message_id: replyTask1.id,
        kind: "markdown", title: "Mobile Cache Benchmark Report", summary: "p95 open latency dropped from 620ms to 18ms",
        content: "# Benchmark\n", metadata: {}, created_at: minutesAgo(6),
      },
    ],
    reminders: [],
    decisions: idle ? [] : [
      {
        id: id(701), message_id: decMsg.id, channel_id: chLantor, channel_name: "lantor-dev",
        thread_root_id: rootDec.id, task_number: 44, requester_agent_id: agentTheo.id,
        requester_handle: "Theo", title: "How should we roll out Triage Deck + Fleet Island?",
        context: "All unit tests and Chromium/WebKit iPhone E2E checks passed. Ready to merge to `main` and rebuild `dist/`.",
        options: [
          { id: "merge_deploy", label: "Squash merge and deploy to main", detail: "Merges PR #324 once CI is green, runs npm run build, and reloads desktop + mobile PWA.", recommended: true },
          { id: "review_pr", label: "Keep PR open for manual diff review", detail: "Leaves main untouched so you can inspect the diff and screenshots first.", recommended: false },
          { id: "iterate_mobile", label: "Tweak mobile card density before merging", detail: "Stays on the feature branch for another visual polish pass.", recommended: false },
        ],
        status: "open", answer_option_id: null, answer_note: "", resolved_at: null, created_at: minutesAgo(2),
      },
    ],
    github_inbox: { enabled: false, account_login: null, synced_at: null, error: null, items: [] },
    agent_runs: idle ? [] : [
      { id: id(801), agent_id: agentTheo.id, provider: "antigravity", status: "running", summary: "", started_at: minutesAgo(2), stopped_at: null },
      { id: id(802), agent_id: agentNeon.id, provider: "claude", status: "running", summary: "", started_at: minutesAgo(1), stopped_at: null },
    ],
    agent_work_items: idle ? [] : [
      {
        id: id(811), agent_id: agentTheo.id, agent_handle: "Theo", channel_id: chLantor, thread_root_id: rootDec.id,
        source_message_id: rootDec.id, source_kind: "mention", title: "Verify Triage Deck Playwright E2E",
        status: "running", priority: 80, task_number: 44, run_id: id(801),
        created_at: minutesAgo(2), updated_at: minutesAgo(0.2),
      },
      {
        id: id(812), agent_id: agentNeon.id, agent_handle: "Neon", channel_id: chVllm, thread_root_id: rootWorkVllm.id,
        source_message_id: rootWorkVllm.id, source_kind: "mention", title: "Verify KV-cache prefix reuse metrics",
        status: "running", priority: 80, task_number: null, run_id: id(802),
        created_at: minutesAgo(1), updated_at: minutesAgo(0.1),
      },
      {
        id: id(813), agent_id: agentArch.id, agent_handle: "arch", channel_id: chLantor, thread_root_id: null,
        source_message_id: rootTask1.id, source_kind: "mention", title: "Post-merge architecture audit",
        status: "queued", priority: 50, task_number: null, run_id: null,
        created_at: minutesAgo(0.5), updated_at: minutesAgo(0.5),
      },
    ],
    agent_activities: idle ? [] : [
      {
        id: id(821), agent_id: agentTheo.id, agent_handle: "Theo", run_id: id(801),
        kind: "command", phase: "command", status: "active",
        title: "Running Playwright E2E suite", summary: "", detail: "npm run test:triage-deck",
        metadata: { run_command_count: 6, run_file_edit_count: 4 }, created_at: minutesAgo(0.2),
      },
      {
        id: id(822), agent_id: agentNeon.id, agent_handle: "Neon", run_id: id(802),
        kind: "file_edit", phase: "file_edit", status: "active",
        title: "Updating prefix cache metrics parser", summary: "", detail: "crates/vllm-frontend/src/metrics.rs",
        metadata: { run_command_count: 3, run_file_edit_count: 2 }, created_at: minutesAgo(0.1),
      },
    ],
    supervisor: { pid: 42, status: "running", updated_at: minutesAgo(0), started_at: hoursAgo(4) },
    launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
    ui_event_cursor: 0,
  };
}

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve("dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(resolve("dist") + "/")) { res.writeHead(404).end(); return; }
    try {
      const mime = { html: "text/html", js: "application/javascript", css: "text/css", png: "image/png", woff2: "font/woff2", svg: "image/svg+xml" };
      res.writeHead(200, { "content-type": mime[file.split(".").pop()] || "application/octet-stream" }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
    return;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": ready\n\n");
    clients.add(res);
    res.on("close", () => clients.delete(res));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const args = raw ? JSON.parse(raw) : {};
  requests.push({ path: url.pathname, args });
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap":
      result = { ...state, ui_event_cursor: cursor };
      break;
    case "/api/load_channel_previews":
    case "/api/load_activity_messages":
    case "/api/search_messages":
    case "/api/search_channel_wikis":
    case "/api/load_github_references":
      result = [];
      break;
    case "/api/load_channel_messages":
      result = { messages: state.messages.filter((m) => m.channel_id === args.channelId && (!args.rootsOnly || !m.thread_root_id)), next_before_seq: null, has_more: false };
      break;
    case "/api/load_thread_page":
      result = { messages: state.messages.filter((m) => m.id === args.threadRootId || m.thread_root_id === args.threadRootId), next_before_seq: null, has_more: false };
      break;
    case "/api/load_ui_state":
      result = Object.fromEntries(args.scopes.map((scope) => [scope, state[scope] ?? []]));
      break;
    case "/api/replay_ui_events":
      result = { cursor, replayGap: false, events: [] };
      break;
    case "/api/answer_decision": {
      const target = state.decisions.find((d) => d.message_id === args.messageId || d.id === args.decisionId);
      if (target) {
        target.status = "answered";
        target.answer_option_id = args.optionId ?? null;
        target.answer_note = args.note ?? "";
        target.resolved_at = new Date().toISOString();
      }
      result = target ?? { ok: true };
      publish({ type: "refresh", reason: "decision_resolved" });
      break;
    }
    case "/api/dismiss_decision": {
      const target = state.decisions.find((d) => d.message_id === args.messageId || d.id === args.decisionId);
      if (target) target.status = "dismissed";
      result = target ?? { ok: true };
      publish({ type: "refresh", reason: "decision_resolved" });
      break;
    }
    case "/api/update_task_status":
      state.tasks = state.tasks.map((t) => (t.id === args.taskId ? { ...t, status: args.status } : t));
      publish({ type: "refresh", reason: "task_status_updated" });
      break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;
if (captureDir) await mkdir(captureDir, { recursive: true });

let browser;
try {
  // 1. Idle workspace: Fleet Island renders nothing at all.
  state = makeState({ idle: true });
  browser = await chromium.launch();
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(".conversation").waitFor();
    assert.equal(await page.locator("[data-fleet-island]").count(), 0, "idle workspace hides Fleet Island");
    await context.close();
  }
  await browser.close();
  browser = null;

  // 2. Desktop full flow across Chromium & WebKit (+ showcase screenshots on Chromium).
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    state = makeState({ idle: false });
    requests = [];
    browser = await engine.launch();
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: name === "chromium" && captureDir ? 2 : 1,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const island = page.locator(".topbar [data-fleet-island]");
    await island.waitFor();
    assert.ok(await island.locator(".fleet-island-pill").textContent().then((t) => t.includes("2 working")), `${name}: pill shows working count`);
    assert.equal(await island.locator(".fleet-island-needs-chip").count(), 0, `${name}: Fleet pill does not duplicate Needs you`);

    // Verify docked in-flow inside .topbar (not position: fixed) and aligned with header controls.
    const dockGeometry = await page.evaluate(() => {
      const el = document.querySelector(".topbar [data-fleet-island]");
      const bar = el.querySelector(".fleet-island-bar").getBoundingClientRect();
      const topbar = document.querySelector(".topbar").getBoundingClientRect();
      const agentsBtn = document.querySelector(".channel-agent-count-trigger").getBoundingClientRect();
      return {
        position: getComputedStyle(el).position,
        insideTopbar: bar.top >= topbar.top && bar.bottom <= topbar.bottom + 1,
        alignedWithControls: Math.abs(bar.top - agentsBtn.top) <= 4 && Math.abs(bar.height - agentsBtn.height) <= 2,
      };
    });
    assert.equal(dockGeometry.position, "relative", `${name}: Fleet indicator is docked in-flow, not fixed (${JSON.stringify(dockGeometry)})`);
    assert.equal(dockGeometry.insideTopbar, true, `${name}: Fleet indicator sits inside .topbar`);
    assert.equal(dockGeometry.alignedWithControls, true, `${name}: Fleet indicator aligns with header buttons (${JSON.stringify(dockGeometry)})`);

    // Fixed-width topbar Fleet pill: changing headline length must not shift left/right edges or width.
    const measureFleetBar = (scope) => page.locator(`${scope} .fleet-island-bar`).first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width };
    });
    const initialBar = await measureFleetBar(".topbar");
    const shortActivity = {
      id: id(823), agent_id: agentNeon.id, agent_handle: "Neon", run_id: id(802),
      kind: "thinking", phase: "thinking", status: "active",
      title: "Thinking", summary: "", detail: "",
      metadata: { run_command_count: 3, run_file_edit_count: 2 }, created_at: new Date(Date.now() + 1000).toISOString(),
    };
    state.agent_activities = [shortActivity, ...state.agent_activities];
    publish({ type: "activity_upsert", activity: shortActivity });
    await island.locator(".fleet-island-sub", { hasText: "Thinking" }).waitFor();
    const shortBar = await measureFleetBar(".topbar");
    assert.ok(
      Math.abs(shortBar.width - initialBar.width) <= 0.5
        && Math.abs(shortBar.left - initialBar.left) <= 0.5
        && Math.abs(shortBar.right - initialBar.right) <= 0.5,
      `${name}: short headline keeps Fleet pill width & edges fixed (${JSON.stringify({ initialBar, shortBar })})`,
    );
    if (name === "chromium" && captureDir) {
      await page.waitForTimeout(120);
      await page.screenshot({ path: join(captureDir, "01a-fleet-short-headline.png") });
    }
    const longActivity = {
      id: id(824), agent_id: agentNeon.id, agent_handle: "Neon", run_id: id(802),
      kind: "command", phase: "command", status: "active",
      title: "Benchmarking prefix cache hit rate across 64 concurrent streams", summary: "", detail: "",
      metadata: { run_command_count: 4, run_file_edit_count: 2 }, created_at: new Date(Date.now() + 2000).toISOString(),
    };
    state.agent_activities = [longActivity, ...state.agent_activities];
    publish({ type: "activity_upsert", activity: longActivity });
    await island.locator(".fleet-island-sub", { hasText: "Benchmarking prefix cache" }).waitFor();
    const longBar = await measureFleetBar(".topbar");
    assert.ok(
      Math.abs(longBar.width - shortBar.width) <= 0.5
        && Math.abs(longBar.left - shortBar.left) <= 0.5
        && Math.abs(longBar.right - shortBar.right) <= 0.5,
      `${name}: long headline keeps Fleet pill width & edges fixed (${JSON.stringify({ shortBar, longBar })})`,
    );
    if (name === "chromium" && captureDir) {
      await page.waitForTimeout(120);
      await page.screenshot({ path: join(captureDir, "01b-fleet-long-headline.png") });
    }

    // Verify compositor-only animation on the live dot.
    const dotAnims = await page.evaluate(() => document.getAnimations()
      .filter((a) => a.playState === "running")
      .map((a) => [...new Set(a.effect.getKeyframes().flatMap((f) => Object.keys(f)
        .filter((k) => !["offset", "computedOffset", "easing", "composite"].includes(k))))]));
    const offMainThread = new Set(["opacity", "transform"]);
    assert.deepEqual(dotAnims.filter((props) => props.some((p) => !offMainThread.has(p))), [], `${name}: Fleet dot only animates opacity/transform`);

    // Expand Fleet popover.
    await island.locator(".fleet-island-pill").click();
    const popover = page.getByRole("region", { name: "Agent fleet" });
    await popover.waitFor();
    assert.equal(await popover.locator(".fleet-entry-row.is-working").count(), 2, `${name}: shows both working agents`);
    assert.equal(await popover.locator(".fleet-entry-row.is-queued").count(), 1, `${name}: shows queued agent`);
    assert.equal(await popover.locator(".fleet-island-triage-btn").count(), 0, `${name}: popover does not duplicate Needs you entry`);

    if (name === "chromium" && captureDir) {
      await page.waitForTimeout(180);
      await page.screenshot({ path: join(captureDir, "01-desktop-fleet-island.png") });
    }

    // Escape closes ONLY the Fleet popover.
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "detached" });

    // Re-expand and jump directly to @Neon's #vllm-dev thread.
    await island.locator(".fleet-island-pill").click();
    await popover.waitFor();
    await popover.locator(".fleet-entry-main").filter({ hasText: "@Neon" }).click();
    await popover.waitFor({ state: "detached" });
    await page.locator(".thread").waitFor();
    await page.locator(".thread .thread-channel-back", { hasText: "vllm-dev" }).waitFor();
    const threadBarBefore = await measureFleetBar(".thread header");
    const threadShortActivity = {
      id: id(825), agent_id: agentNeon.id, agent_handle: "Neon", run_id: id(802),
      kind: "thinking", phase: "thinking", status: "active",
      title: "Done", summary: "", detail: "",
      metadata: { run_command_count: 4, run_file_edit_count: 2 }, created_at: new Date(Date.now() + 3000).toISOString(),
    };
    state.agent_activities = [threadShortActivity, ...state.agent_activities];
    publish({ type: "activity_upsert", activity: threadShortActivity });
    await page.locator(".thread header .fleet-island-sub", { hasText: "Done" }).waitFor();
    const threadBarAfter = await measureFleetBar(".thread header");
    assert.ok(
      Math.abs(threadBarAfter.width - threadBarBefore.width) <= 0.5
        && Math.abs(threadBarAfter.left - threadBarBefore.left) <= 0.5
        && Math.abs(threadBarAfter.right - threadBarBefore.right) <= 0.5,
      `${name}: Focus thread header Fleet pill stays fixed width across headline updates (${JSON.stringify({ threadBarBefore, threadBarAfter })})`,
    );
    if (name === "chromium" && captureDir) {
      await page.waitForTimeout(120);
      await page.screenshot({ path: join(captureDir, "01c-thread-fleet-fixed.png") });
    }

    // Open unified Needs you with Mod+J: Master-Detail split on desktop, no Deck/List toggle.
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+j`);
    const dialog = page.getByRole("dialog", { name: "Needs you", exact: true });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Deck", exact: true }).count(), 0, `${name}: no Deck/List mode switcher`);
    assert.equal(await dialog.getByRole("button", { name: "List", exact: true }).count(), 0, `${name}: no Deck/List mode switcher`);
    assert.equal(await dialog.locator(".triage-split").count(), 1, `${name}: renders desktop Master-Detail split`);
    assert.equal(await dialog.locator(".triage-rail .triage-queue-row").count(), 3, `${name}: left rail lists all 3 items`);
    assert.equal(await dialog.locator(".triage-rail .triage-queue-row.is-active").count(), 1, `${name}: exactly one rail item active`);
    assert.equal(await popover.count(), 0, `${name}: Fleet popover closes while Needs you modal is open`);

    // Verify side-by-side split geometry (left rail to the left of right detail pane).
    const splitGeom = await page.evaluate(() => {
      const rail = document.querySelector(".triage-rail").getBoundingClientRect();
      const detail = document.querySelector(".triage-detail").getBoundingClientRect();
      return { sideBySide: rail.right <= detail.left + 2 && rail.width >= 250 && detail.width >= 420 };
    });
    assert.equal(splitGeom.sideBySide, true, `${name}: desktop split renders rail beside detail pane (${JSON.stringify(splitGeom)})`);

    if (name === "chromium" && captureDir) {
      await page.screenshot({ path: join(captureDir, "02-desktop-triage-deck-light.png") });
    }

    // Filter pills filter rail & focus card, then return cleanly to All.
    await dialog.locator(".triage-filters button", { hasText: "Review" }).click();
    assert.equal(await dialog.locator(".triage-rail .triage-queue-row").count(), 2, `${name}: Review filter shows 2 review tasks`);
    await dialog.locator(".triage-context-slice", { hasText: "554 Rust tests" }).waitFor();
    await dialog.locator(".triage-filters button", { hasText: "All" }).click();
    assert.equal(await dialog.locator(".triage-rail .triage-queue-row").count(), 3, `${name}: All filter restores all 3 items`);

    // Navigate with J / K, inspect review card with 3-second context slice, capture Dark screenshot.
    await page.keyboard.press("j");
    await dialog.locator(".triage-context-slice", { hasText: "554 Rust tests" }).waitFor();

    if (name === "chromium" && captureDir) {
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await page.waitForTimeout(80);
      await page.screenshot({ path: join(captureDir, "03-desktop-triage-deck-dark.png") });
      await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
    }

    // Defer item 2 to Deferred tail group with S, then jump back to item 1 via rail click.
    await page.keyboard.press("s");
    await dialog.locator(".triage-task-title", { hasText: "Audit Rust frontend" }).waitFor();
    await dialog.getByRole("region", { name: "Deferred" }).waitFor();
    await dialog.locator(".triage-queue-select").first().click();
    await dialog.locator(".decision-card").waitFor();

    // Keyboard answer decision: press 1 to pick option 1, Enter to submit.
    await page.keyboard.press("1");
    await dialog.locator(".decision-option.selected").waitFor();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll(".triage-rail .triage-queue-row").length === 2);
    assert.ok(requests.some((r) => r.path === "/api/answer_decision" && r.args.optionId === "merge_deploy"), `${name}: keyboard 1+Enter answered decision`);

    // Keyboard approve first review task with D, and Send back on the second review task.
    await page.keyboard.press("d");
    await page.waitForFunction(() => document.querySelectorAll(".triage-rail .triage-queue-row").length === 1);
    await dialog.getByRole("button", { name: "Send back" }).click();

    // Zero-inbox All Clear state with running agents strip!
    await dialog.locator(".triage-all-clear").waitFor();
    await dialog.locator(".triage-all-clear-chip", { hasText: "@Theo" }).waitFor();
    assert.ok(requests.some((r) => r.path === "/api/update_task_status" && r.args.status === "done"), `${name}: D marked review done`);
    assert.ok(requests.some((r) => r.path === "/api/update_task_status" && r.args.status === "in_progress"), `${name}: Send back reopened task`);

    // Close via Escape, then verify desktop touch-screen gestures on a fresh deck.
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });

    state = makeState({ idle: false });
    requests = [];
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(".conversation").waitFor();
    await page.keyboard.press(`${mod}+j`);
    await dialog.waitFor();
    assert.equal(await dialog.locator(".triage-rail .triage-queue-row").count(), 3, `${name} touch: fresh 3-item deck`);

    const pointerDrag = async (selector, { startX, endX, y = 320, pointerType = "touch", release = true, fireTrailingClick = false }) => {
      await page.evaluate(({ selector, startX, endX, y, pointerType, release, fireTrailingClick }) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error(`Missing swipe target: ${selector}`);
        const steps = [startX, startX + (endX - startX) * 0.35, startX + (endX - startX) * 0.72, endX];
        const send = (type, x) => {
          el.dispatchEvent(new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            pointerType,
            isPrimary: true,
            button: 0,
            buttons: type === "pointerup" ? 0 : 1,
            clientX: x,
            clientY: y,
          }));
        };
        send("pointerdown", steps[0]);
        for (const x of steps.slice(1)) send("pointermove", x);
        if (release) {
          send("pointerup", endX);
          if (fireTrailingClick) {
            el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: endX, clientY: y }));
          }
        }
      }, { selector, startX, endX, y, pointerType, release, fireTrailingClick });
    };

    // Real mouse drags (synchronous pointerdown + mousedown) must never hijack text selection or trigger swipe.
    const cardBox = await dialog.locator(".triage-card").boundingBox();
    await page.mouse.move(cardBox.x + cardBox.width * 0.7, cardBox.y + 80);
    await page.mouse.down();
    await page.mouse.move(cardBox.x + cardBox.width * 0.25, cardBox.y + 80, { steps: 6 });
    assert.equal(await dialog.locator(".triage-card-stage[data-swiping='true']").count(), 0, `${name} touch: real mouse drag does not engage swipe`);
    await page.mouse.up();
    assert.equal(await dialog.getByRole("region", { name: "Deferred" }).count(), 0, `${name} touch: real mouse drag does not defer`);
    assert.equal(await dialog.locator(".needs-you-body").getAttribute("data-input-mode"), "pointer", `${name} touch: real mouse stays in pointer mode`);

    // macOS 27 WKWebView direct touch: pointerType="mouse" with delayed mousedown (after first pointermove)
    // promotes to touch swipe, defers the card, switches hints to touch mode, and can be undone cleanly.
    await page.evaluate(async () => {
      const card = document.querySelector(".triage-card");
      const sendPtr = (type, x, buttons = 1) => {
        card.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse",
          isPrimary: true, button: 0, buttons, clientX: x, clientY: 290,
        }));
      };
      sendPtr("pointerdown", 920, 1);
      await new Promise((r) => setTimeout(r, 45));
      sendPtr("pointermove", 895, 1);
      card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 920, clientY: 290 }));
      sendPtr("pointermove", 790, 1);
      sendPtr("pointermove", 700, 1);
      sendPtr("pointerup", 700, 0);
    });
    await dialog.locator(".triage-task-title", { hasText: "Improve mobile GitHub cache" }).waitFor();
    await dialog.getByRole("region", { name: "Deferred" }).waitFor();
    assert.equal(await dialog.locator(".needs-you-body").getAttribute("data-input-mode"), "touch", `${name} touch: macOS 27 direct touch switches to touch mode`);
    await dialog.locator(".triage-undo-btn").click();
    await dialog.locator(".decision-card").waitFor();
    assert.equal(await dialog.getByRole("region", { name: "Deferred" }).count(), 0, `${name} touch: undo restores macOS 27 swiped decision`);

    // Touch swipe left starting on a Decision option defers the card WITHOUT clicking that option.
    await pointerDrag(".triage-card .decision-option", { startX: 840, endX: 660, pointerType: "touch", fireTrailingClick: true });
    await dialog.locator(".triage-task-title", { hasText: "Improve mobile GitHub cache" }).waitFor();
    await dialog.getByRole("region", { name: "Deferred" }).waitFor();
    assert.equal(await dialog.locator(".needs-you-body").getAttribute("data-input-mode"), "touch", `${name} touch: switches to touch hint mode`);
    assert.ok(await dialog.locator(".triage-shortcuts-hint").textContent().then((t) => t.includes("Swipe Approve & Done")), `${name} touch: footer shows touch gesture hints`);
    assert.equal(requests.filter((r) => r.path === "/api/answer_decision").length, 0, `${name} touch: swipe starting on option does not submit`);

    // 1-tap Undo restores the deferred decision back to the top without selecting its option.
    await dialog.locator(".triage-undo-btn").click();
    await dialog.locator(".decision-card").waitFor();
    assert.equal(await dialog.locator(".decision-option.selected").count(), 0, `${name} touch: click suppression prevented option selection`);
    assert.equal(await dialog.getByRole("region", { name: "Deferred" }).count(), 0, `${name} touch: undo restored deferred decision`);

    // Move to review task #42 via a consecutive swipe (leaving is-swipe-entering active), wait for the enter
    // animation to finish, then hold mid-swipe right and assert the card's computed transform ACTUALLY moves.
    await pointerDrag(".triage-card", { startX: 840, endX: 660, pointerType: "touch" });
    await dialog.locator(".triage-task-title", { hasText: "Improve mobile GitHub cache" }).waitFor();
    await page.waitForTimeout(220);
    await pointerDrag(".triage-card", { startX: 660, endX: 830, pointerType: "touch", release: false });
    const armedRight = await page.evaluate(() => {
      const stage = document.querySelector(".triage-card-stage");
      const card = document.querySelector(".triage-card");
      const matrix = new DOMMatrixReadOnly(getComputedStyle(card).transform);
      return {
        dir: stage?.getAttribute("data-swipe-dir"),
        action: stage?.getAttribute("data-swipe-action"),
        armed: stage?.getAttribute("data-swipe-armed"),
        entering: stage?.classList.contains("is-swipe-entering") ?? false,
        translateX: Math.round(matrix.m41),
      };
    });
    assert.equal(armedRight.entering, true, `${name} touch: consecutive swiped card entered with swipe animation`);
    assert.ok(armedRight.translateX >= 100, `${name} touch: finished enter animation must not pin transform over drag (${JSON.stringify(armedRight)})`);
    assert.deepEqual(
      { dir: armedRight.dir, action: armedRight.action, armed: armedRight.armed },
      { dir: "right", action: "done", armed: "right" },
      `${name} touch: right drag arms Approve & Done underlay`,
    );
    if (name === "chromium" && captureDir) {
      await page.screenshot({ path: join(captureDir, "07-desktop-triage-swipe-done-armed.png") });
    }
    await page.evaluate(() => {
      document.querySelector(".triage-card").dispatchEvent(new PointerEvent("pointerup", {
        bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 830, clientY: 320,
      }));
    });
    await page.waitForFunction(() => document.querySelectorAll(".triage-rail .triage-queue-row").length === 2);
    assert.ok(requests.some((r) => r.path === "/api/update_task_status" && r.args.taskId === id(501) && r.args.status === "done"), `${name} touch: card swipe right marks #42 done`);

    // Undo restores task #42 right back into in_review.
    await dialog.locator(".triage-undo-bar", { hasText: "Marked #42 done" }).waitFor();
    if (name === "chromium" && captureDir) {
      await page.screenshot({ path: join(captureDir, "08-desktop-triage-undo-bar.png") });
    }
    await dialog.locator(".triage-undo-btn").click();
    await page.waitForFunction(() => document.querySelectorAll(".triage-rail .triage-queue-row").length === 3);
    assert.ok(requests.some((r) => r.path === "/api/update_task_status" && r.args.taskId === id(501) && r.args.status === "in_review"), `${name} touch: undo restores #42 to in_review`);

    // Desktop left-rail touch swipe: swipe a non-deferred review row left to move it into Deferred,
    // and swipe the other review row right to mark it done straight from the rail.
    const deferredRowsBefore = await dialog.getByRole("region", { name: "Deferred" }).locator(".triage-queue-row").count();
    await pointerDrag(".triage-rail .triage-queue-row.is-review", { startX: 290, endX: 170, y: 180, pointerType: "touch" });
    await page.waitForFunction(
      (expected) => document.querySelectorAll('section[aria-label="Deferred"] .triage-queue-row').length === expected,
      deferredRowsBefore + 1,
    );
    await pointerDrag(".triage-rail .triage-queue-row.is-review", { startX: 160, endX: 290, y: 200, pointerType: "touch" });
    await page.waitForFunction(() => document.querySelectorAll(".triage-rail .triage-queue-row").length === 2);

    // Filter down to the final remaining review task (#43) and verify right-swipe works even on a single card.
    await dialog.locator(".triage-rail .triage-queue-row.is-decision .triage-queue-select").click();
    await dialog.locator(".decision-card .decision-option").first().click();
    await dialog.locator(".decision-card .decision-send").click();
    await page.waitForFunction(() => document.querySelectorAll(".triage-rail .triage-queue-row").length === 1);
    await pointerDrag(".triage-card", { startX: 660, endX: 840, pointerType: "touch" });
    await dialog.locator(".triage-all-clear").waitFor();
    await dialog.locator(".triage-undo-bar.is-inline").waitFor();

    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await browser.close();
    browser = null;
    console.log(`ok - ${name} desktop`);
  }

  // 3. Mobile WebKit iPhone (393x852): Fleet Island above bottom nav + Triage Deck swipe + screenshots.
  state = makeState({ idle: false });
  requests = [];
  browser = await webkit.launch();
  {
    const context = await browser.newContext({
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: captureDir ? 2 : 1,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin, { waitUntil: "domcontentloaded" });

    const island = page.locator(".workspace [data-fleet-island][data-fleet-placement='mobile-home']");
    await island.waitFor();
    // Verify docked in mobile Home top header (NOT floating over bottom nav) and zero backdrop blur.
    const geometry = await page.evaluate(() => {
      const workspace = document.querySelector(".workspace").getBoundingClientRect();
      const bar = document.querySelector(".mobile-bottom-nav").getBoundingClientRect();
      const pill = document.querySelector(".workspace .fleet-island-bar").getBoundingClientRect();
      const blur = getComputedStyle(document.querySelector(".workspace .fleet-island-bar")).backdropFilter;
      return {
        inTopHeader: pill.top >= workspace.top && pill.bottom <= workspace.bottom + 2,
        farFromBottomNav: pill.bottom < bar.top - 200,
        fitsWidth: pill.right <= window.innerWidth && pill.left >= 0,
        blur,
      };
    });
    assert.equal(geometry.inTopHeader, true, `iphone: Fleet pill docked inside .workspace top header (${JSON.stringify(geometry)})`);
    assert.equal(geometry.farFromBottomNav, true, `iphone: Fleet pill does not float above bottom nav (${JSON.stringify(geometry)})`);
    assert.equal(geometry.fitsWidth, true, `iphone: Fleet pill fits viewport width (${JSON.stringify(geometry)})`);
    assert.equal(geometry.blur, "none", "iphone: Fleet pill has no backdrop blur");

    await island.locator(".fleet-island-pill").tap();
    const popover = page.getByRole("region", { name: "Agent fleet" });
    await popover.waitFor();
    const popoverGeom = await page.evaluate(() => {
      const pop = document.querySelector(".fleet-island-popover").getBoundingClientRect();
      const nav = document.querySelector(".mobile-bottom-nav").getBoundingClientRect();
      return {
        fitsX: pop.left >= 0 && pop.right <= window.innerWidth,
        aboveBottomNav: pop.bottom <= nav.top + 1,
      };
    });
    assert.equal(popoverGeom.fitsX, true, `iphone: Fleet popover fits horizontally (${JSON.stringify(popoverGeom)})`);
    assert.equal(popoverGeom.aboveBottomNav, true, `iphone: Fleet popover stays above bottom nav (${JSON.stringify(popoverGeom)})`);

    if (captureDir) {
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(captureDir, "04-iphone-fleet-island.png") });
    }

    // Close popover, then open Needs you from the dedicated bottom nav tab.
    await island.locator(".fleet-island-pill").tap();
    await popover.waitFor({ state: "detached" });
    await page.locator(".mobile-bottom-nav button", { hasText: "Needs you" }).tap();
    const dialog = page.getByRole("dialog", { name: "Needs you", exact: true });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Deck", exact: true }).count(), 0, "iphone: no Deck/List mode switcher");
    assert.equal(await dialog.locator(".needs-you-push").count(), 0, "iphone: push notification settings moved out of Needs you");
    assert.equal(await dialog.locator(".triage-accordion-item").count(), 3, "iphone: accordion lists all 3 items");
    assert.equal(await dialog.locator(".triage-accordion-item.is-expanded").count(), 1, "iphone: first item expanded in place");
    assert.equal(await dialog.locator(".triage-accordion-item.is-collapsed").count(), 2, "iphone: remaining items collapsed below");

    if (captureDir) {
      await page.screenshot({ path: join(captureDir, "05-iphone-triage-deck.png") });
    }

    const measureCardMeta = () => page.evaluate(() => {
      const card = document.querySelector(".triage-card");
      const meta = card.querySelector(".triage-card-meta");
      const chip = meta.querySelector(".triage-meta-chip");
      const openBtn = meta.querySelector(".triage-open-thread");
      const cardRect = card.getBoundingClientRect();
      const metaRect = meta.getBoundingClientRect();
      const chipRect = chip.getBoundingClientRect();
      return {
        chipHeight: Math.round(chipRect.height),
        chipTruncated: chip.scrollWidth > chip.clientWidth + 1,
        chipInsideCard: chipRect.right <= cardRect.right + 1,
        metaOverflow: meta.scrollWidth > meta.clientWidth + 1,
        openInsideCard: openBtn ? openBtn.getBoundingClientRect().right <= cardRect.right + 1 : true,
        cardFitsViewport: cardRect.right <= window.innerWidth + 1,
        metaHeight: Math.round(metaRect.height),
      };
    });

    const decisionMeta = await measureCardMeta();
    assert.ok(decisionMeta.chipHeight <= 26, `iphone decision: channel chip stays single-line (${JSON.stringify(decisionMeta)})`);
    assert.equal(decisionMeta.chipTruncated, false, `iphone decision: #lantor-dev fits without truncation (${JSON.stringify(decisionMeta)})`);
    assert.equal(decisionMeta.metaOverflow, false, `iphone decision: meta row does not overflow (${JSON.stringify(decisionMeta)})`);
    assert.equal(decisionMeta.openInsideCard, true, `iphone decision: Open button stays inside card (${JSON.stringify(decisionMeta)})`);

    // Horizontal swipe left defers expanded item 1 to the back and expands item 2 in place.
    await page.evaluate(() => {
      const card = document.querySelector(".triage-card");
      const fire = (type, x) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 320 }] });
        card.dispatchEvent(event);
      };
      fire("touchstart", 300);
      fire("touchmove", 220);
      fire("touchmove", 150);
      fire("touchend", 150);
    });
    await dialog.locator(".triage-task-title", { hasText: "Improve mobile GitHub cache" }).waitFor();
    const reviewMeta = await measureCardMeta();
    assert.ok(reviewMeta.chipHeight <= 26, `iphone review: channel chip stays single-line (${JSON.stringify(reviewMeta)})`);
    assert.equal(reviewMeta.metaOverflow, false, `iphone review: meta row does not overflow (${JSON.stringify(reviewMeta)})`);

    // Tapping a collapsed accordion row expands it in place and collapses the previous card.
    await dialog.locator(".triage-accordion-item.is-collapsed .triage-queue-select").last().tap();
    await dialog.locator(".decision-card").waitFor();
    assert.equal(await dialog.locator(".triage-accordion-item.is-expanded").count(), 1, "iphone: tapping row switches expanded item");

    // Longer handle (@Vegapunk) + hyphenated channel (#vllm-dev) must stay single-line without wrapping,
    // and an extra-long hyphenated channel name must ellipsize cleanly without widening the card.
    state.decisions[0] = { ...state.decisions[0], requester_handle: "Vegapunk", channel_name: "vllm-dev" };
    publish({ type: "refresh", reason: "decision_updated" });
    await dialog.locator(".triage-card-meta .triage-meta-chip", { hasText: "#vllm-dev" }).waitFor();
    const vegapunkMeta = await measureCardMeta();
    assert.ok(vegapunkMeta.chipHeight <= 26, `iphone @Vegapunk #vllm-dev: channel chip stays single-line (${JSON.stringify(vegapunkMeta)})`);
    assert.equal(vegapunkMeta.chipTruncated, false, `iphone @Vegapunk #vllm-dev: fits fully on one line (${JSON.stringify(vegapunkMeta)})`);
    assert.equal(vegapunkMeta.openInsideCard, true, `iphone @Vegapunk #vllm-dev: Open button stays inside card (${JSON.stringify(vegapunkMeta)})`);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, "05b-iphone-triage-vegapunk-vllm-dev.png") });
    }

    state.decisions[0] = { ...state.decisions[0], requester_handle: "Pro-Vegapunk", channel_name: "risingwave-cloud-production-ops" };
    publish({ type: "refresh", reason: "decision_updated" });
    await dialog.locator(".triage-card-meta .triage-meta-chip", { hasText: "#risingwave-cloud-production-ops" }).waitFor();
    const longChannelMeta = await measureCardMeta();
    assert.ok(longChannelMeta.chipHeight <= 26, `iphone long channel: stays single-line (${JSON.stringify(longChannelMeta)})`);
    assert.equal(longChannelMeta.cardFitsViewport, true, `iphone long channel: card stays inside viewport (${JSON.stringify(longChannelMeta)})`);
    assert.equal(longChannelMeta.openInsideCard, true, `iphone long channel: Open button stays inside card (${JSON.stringify(longChannelMeta)})`);

    // DM decisions carry internal channel_name "dm:<uuid>"; UI must render a clean "DM" chip and never leak the raw UUID.
    state.decisions[0] = { ...state.decisions[0], requester_handle: "Speed", channel_name: "dm:6d459443-8b58-4707-8100-febe65e4ae02" };
    publish({ type: "refresh", reason: "decision_updated" });
    await dialog.locator(".triage-card-meta .triage-meta-chip", { hasText: /^DM$/ }).waitFor();
    const dmMeta = await measureCardMeta();
    assert.ok(dmMeta.chipHeight <= 26, `iphone DM decision: DM chip stays single-line (${JSON.stringify(dmMeta)})`);
    assert.equal(dmMeta.chipTruncated, false, `iphone DM decision: DM chip is not truncated (${JSON.stringify(dmMeta)})`);
    const dmDialogText = await dialog.textContent();
    assert.equal(dmDialogText.includes("dm:6d459443"), false, "iphone DM decision: never leaks raw dm:<uuid> in card");
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, "05c-iphone-triage-dm-speed.png") });
    }
    // Collapse the DM decision by tapping another row and ensure the collapsed row also says "DM", not "#dm:<uuid>".
    await dialog.locator(".triage-accordion-item.is-collapsed .triage-queue-select").first().tap();
    await dialog.locator(".triage-accordion-item.is-collapsed .triage-queue-text small", { hasText: "DM · @Speed" }).waitFor();
    assert.equal((await dialog.textContent()).includes("dm:6d459443"), false, "iphone DM decision: collapsed row never leaks raw dm:<uuid>");

    // Tall 3-option Decision Card on iPhone: selecting an option must leave the Send button
    // reachable and tappable completely above the floating .mobile-bottom-nav, and focusing
    // the note field must hide .mobile-bottom-nav without iOS Safari font-size zoom.
    state.decisions[0] = {
      ...state.decisions[0],
      requester_handle: "Vegapunk",
      channel_name: "vllm-dev",
      title: "Apply all review fixes across both local PR commits?",
      context: "Both should-fix items (relax detail validation, add full registry table-driven consistency tests and explicit allowlist) plus the two small code nits are ready to land together before pushing.",
      options: [
        {
          id: "apply_all",
          label: "Apply all fixes (2 should-fix + 2 nits) and verify locally",
          detail: "Updates validation, adds full table-driven registry tests covering multimodal models, validates worker capability bits before image fetches, trims both commit messages, and runs full verification before asking to push.",
          recommended: true,
        },
        {
          id: "apply_and_push",
          label: "Apply all fixes and push both branches to open PRs immediately",
          detail: "Runs rustfmt, clippy, and full test suite after applying all review items, then pushes directly and opens PR 1 (Ready) plus PR 2 (Draft stacked on PR 1) without another confirmation round.",
          recommended: false,
        },
        {
          id: "should_fix_only",
          label: "Only apply the 2 should-fix items and keep trait unchanged",
          detail: "Removes the detail rejection, finishes registry consistency tests and allowlist comments, keeps the existing trait signature untouched, and reports back for push confirmation.",
          recommended: false,
        },
      ],
    };
    state.tasks = [];
    publish({ type: "refresh", reason: "task_status_updated" });
    publish({ type: "refresh", reason: "decision_updated" });
    await dialog.locator(".decision-card-title", { hasText: "Apply all review fixes" }).waitFor();
    await dialog.locator(".decision-option").first().tap();
    const sendBtn = dialog.locator(".decision-send");
    await sendBtn.waitFor();
    // Scroll the mobile Needs-you body to the bottom and verify Send clears the floating bottom nav.
    await dialog.locator(".needs-you-body").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(180);
    const sendGeom = await page.evaluate(() => {
      const send = document.querySelector(".needs-you-panel .decision-send");
      const nav = document.querySelector(".needs-you-panel .mobile-bottom-nav");
      const note = document.querySelector(".needs-you-panel .decision-note");
      const sendRect = send.getBoundingClientRect();
      const navRect = nav.getBoundingClientRect();
      const hit = document.elementFromPoint(sendRect.left + sendRect.width / 2, sendRect.top + sendRect.height / 2);
      return {
        sendHeight: Math.round(sendRect.height),
        sendBottom: Math.round(sendRect.bottom),
        navTop: Math.round(navRect.top),
        clearsBottomNav: sendRect.bottom <= navRect.top - 4,
        hitIsSend: Boolean(hit && send.contains(hit)),
        noteFontPx: parseFloat(getComputedStyle(note).fontSize),
      };
    });
    assert.equal(sendGeom.clearsBottomNav, true, `iphone tall decision: Send button clears mobile-bottom-nav (${JSON.stringify(sendGeom)})`);
    assert.equal(sendGeom.hitIsSend, true, `iphone tall decision: Send button is directly tappable, not occluded (${JSON.stringify(sendGeom)})`);
    assert.ok(sendGeom.sendHeight >= 44, `iphone tall decision: Send button meets 44px touch height (${JSON.stringify(sendGeom)})`);
    assert.ok(sendGeom.noteFontPx >= 16, `iphone tall decision: note textarea >= 16px to avoid iOS zoom (${JSON.stringify(sendGeom)})`);

    if (captureDir) {
      await page.screenshot({ path: join(captureDir, "05d-iphone-triage-tall-decision-send.png") });
    }

    // Focusing the optional note hides the floating bottom nav while typing; blurring restores it.
    await dialog.locator(".decision-note").focus();
    await page.waitForFunction(() => document.querySelector(".app")?.classList.contains("mobile-composer-focused"));
    await dialog.locator(".decision-note").fill("Looks good, ship it");
    await sendBtn.tap();
    await dialog.locator(".triage-all-clear").waitFor();
    assert.ok(
      requests.some((r) => r.path === "/api/answer_decision" && r.args.optionId === "apply_all" && r.args.note === "Looks good, ship it"),
      "iphone tall decision: tapping Send submits the selected option and note",
    );

    // Return to Home via bottom nav, open #lantor-dev, and verify compact mobile channel topbar pill.
    await dialog.locator(".mobile-bottom-nav button", { hasText: "Home" }).tap();
    await dialog.waitFor({ state: "detached" });
    await page.locator(".sidebar .channel-block").getByText("lantor-dev", { exact: true }).tap();
    const channelFleet = page.locator(".topbar [data-fleet-island][data-fleet-placement='mobile-topbar']");
    await channelFleet.waitFor();
    const channelGeom = await page.evaluate(() => {
      const topbar = document.querySelector(".topbar").getBoundingClientRect();
      const title = document.querySelector(".topbar .channel-title h1").getBoundingClientRect();
      const pillEl = document.querySelector(".topbar .fleet-island-pill");
      const pill = pillEl.getBoundingClientRect();
      const chevron = pillEl.querySelector(".fleet-island-chevron").getBoundingClientRect();
      return {
        insideTopbar: pill.top >= topbar.top && pill.bottom <= topbar.bottom + 2 && pill.right <= topbar.right + 1,
        noHorizontalClip: pillEl.scrollWidth <= pillEl.clientWidth + 1 && chevron.right <= pill.right + 1,
        titleReadable: title.width >= 70,
      };
    });
    assert.equal(channelGeom.insideTopbar, true, `iphone channel: Fleet pill sits inside .topbar (${JSON.stringify(channelGeom)})`);
    assert.equal(channelGeom.noHorizontalClip, true, `iphone channel: Fleet pill has zero clipping (${JSON.stringify(channelGeom)})`);
    assert.equal(channelGeom.titleReadable, true, `iphone channel: channel title keeps readable width (${JSON.stringify(channelGeom)})`);

    if (captureDir) {
      await page.waitForTimeout(360);
      await page.screenshot({ path: join(captureDir, "06-iphone-channel-topbar.png") });
    }

    assert.deepEqual(errors, [], "webkit iphone: no page errors");
    await browser.close();
    browser = null;
    console.log("ok - webkit iphone");
  }
} finally {
  await browser?.close();
  await new Promise((done) => { api.closeAllConnections?.(); api.close(done); });
}
