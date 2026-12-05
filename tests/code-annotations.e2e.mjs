// Production App against an isolated synthetic API: verifies CodeBlock inline
// annotations (single-line + Shift-click multi-line range, batch CodeAnnotationDock,
// preserved pre.innerText) and mid-flight Live Steering + two-step Stop in both
// ActivityProgressDock and cross-channel FleetIsland.
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";

const captureDir = process.env.LANTOR_CAPTURE_DIR ? resolve(process.env.LANTOR_CAPTURE_DIR) : null;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

const chLantor = id(100);
const chVllm = id(101);
const agentTheo = {
  id: id(201), handle: "Theo", display_name: "Theo", role: "agent", status: "running",
  runtime: "antigravity", model: "gemini-3", reasoning_effort: "high", service_tier: "",
  avatar: "dicebear:dylan:Theo", description: "Frontend & mobile UX", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: true,
  workspace_memory_path: "", workspace_memory_exists: true, workspace_entries: [],
  details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};
const agentNeon = {
  id: id(202), handle: "Neon", display_name: "Neon", role: "agent", status: "running",
  runtime: "claude", model: "opus", reasoning_effort: "high", service_tier: "",
  avatar: "dicebear:dylan:Neon", description: "Rust & ACP runtime", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: true,
  workspace_memory_path: "", workspace_memory_exists: true, workspace_entries: [],
  details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};

const diffSnippet = [
  "@@ -40,5 +40,6 @@ pub async fn lookup_swr(",
  "     let mut cached = load_local_snapshot(pool, &keys).await?;",
  "-    if cached.len() == keys.len() {",
  "-        return Ok(GithubInboxDetailLookup::fresh(cached));",
  "+    let needs_refresh = cached.iter().any(|item| item.stale) || cached.len() < keys.len();",
  "+    if !needs_refresh {",
  "+        return Ok(GithubInboxDetailLookup::fresh(cached));",
  "     }",
].join("\n");

const tsSnippet = [
  "export const LOOKUP_DELAY_MS = 30;",
  "export const MAX_CONCURRENT_BATCHES = 1;",
  "export const BATCH_LIMIT = 20;",
].join("\n");

const reviewMessageBody = [
  "Here are the two core hunks from the SWR cache patch:",
  "",
  `\`\`\`diff rust path=src-tauri/src/github/inbox_details.rs\n${diffSnippet}\n\`\`\``,
  "",
  `\`\`\`typescript path=src/github-inbox-details.ts#L18-L20\n${tsSnippet}\n\`\`\``,
].join("\n");

let state;
let requests = [];
let cursor = 0;
let seqCounter = 20;
const clients = new Set();
const publish = (event) => {
  cursor++;
  for (const client of clients) client.write(`id: ${cursor}\nevent: lantor\ndata: ${JSON.stringify(event)}\n\n`);
};

function resetState() {
  const rootLantor = {
    id: id(301), seq: 1, channel_id: chLantor, thread_root_id: null, sender_agent_id: null,
    sender_name: "Dylan", sender_role: "owner", body: "@Theo Review and refine the SWR cache patch",
    is_task: false, thread_followed: true, delivery_state: "complete", stream_key: "",
    task_number: null, task_status: null, attachments: [], artifacts: [],
    created_at: minutesAgo(12), updated_at: minutesAgo(12),
  };
  const replyReview = {
    id: id(302), seq: 2, channel_id: chLantor, thread_root_id: rootLantor.id,
    sender_agent_id: agentTheo.id, sender_name: "Theo", sender_role: "agent",
    body: reviewMessageBody, is_task: false, thread_followed: false,
    delivery_state: "complete", stream_key: "", task_number: null, task_status: null,
    attachments: [], artifacts: [], created_at: minutesAgo(5), updated_at: minutesAgo(5),
  };
  const rootVllm = {
    id: id(303), seq: 3, channel_id: chVllm, thread_root_id: null, sender_agent_id: null,
    sender_name: "Dylan", sender_role: "owner", body: "@Neon Benchmark tokenizer batch path",
    is_task: false, thread_followed: false, delivery_state: "complete", stream_key: "",
    task_number: null, task_status: null, attachments: [], artifacts: [],
    created_at: minutesAgo(8), updated_at: minutesAgo(8),
  };
  const channelCodeMsg = {
    id: id(304), seq: 4, channel_id: chLantor, thread_root_id: null,
    sender_agent_id: agentTheo.id, sender_name: "Theo", sender_role: "agent",
    body: reviewMessageBody, is_task: false, thread_followed: false,
    delivery_state: "complete", stream_key: "", task_number: null, task_status: null,
    attachments: [], artifacts: [], created_at: minutesAgo(3), updated_at: minutesAgo(3),
  };

  requests = [];
  seqCounter = 20;
  state = {
    db_url: "synthetic://code-annotations",
    web_base_url: null,
    owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
    channels: [
      { id: chLantor, name: "lantor-dev", kind: "channel", dm_agent_id: null, description: "Lantor engineering & UX", unread_count: 0, github_unread_count: 0, github_review_synced_at: null },
      { id: chVllm, name: "vllm-dev", kind: "channel", dm_agent_id: null, description: "vLLM Rust frontend", unread_count: 0, github_unread_count: 0, github_review_synced_at: null },
    ],
    messages: [rootLantor, replyReview, rootVllm, channelCodeMsg],
    channel_message_history: [
      { channel_id: chLantor, before_seq: null, has_more: false },
      { channel_id: chVllm, before_seq: null, has_more: false },
    ],
    agents: [agentTheo, agentNeon],
    channel_members: [
      { channel_id: chLantor, agent_id: agentTheo.id },
      { channel_id: chLantor, agent_id: agentNeon.id },
      { channel_id: chVllm, agent_id: agentNeon.id },
    ],
    tasks: [],
    thread_activities: [
      { thread_root_id: rootLantor.id, channel_id: chLantor, unread_count: 0, reply_count: 1, latest_message_id: replyReview.id, latest_activity_at: minutesAgo(5) },
    ],
    saved_messages: [],
    dismissed_inbox_items: {},
    read_inbox_items: {},
    artifacts: [],
    reminders: [],
    decisions: [],
    github_inbox: { enabled: false, account_login: null, synced_at: null, error: null, items: [] },
    agent_runs: [
      { id: id(801), agent_id: agentTheo.id, provider: "antigravity", status: "running", summary: "", started_at: minutesAgo(1), stopped_at: null },
      { id: id(802), agent_id: agentNeon.id, provider: "claude", status: "running", summary: "", started_at: minutesAgo(2), stopped_at: null },
    ],
    agent_work_items: [
      {
        id: id(811), agent_id: agentTheo.id, agent_handle: "Theo", channel_id: chLantor, thread_root_id: rootLantor.id,
        source_message_id: rootLantor.id, source_kind: "mention", title: "Run full cache regression suite",
        status: "running", priority: 80, task_number: null, run_id: id(801),
        created_at: minutesAgo(1), updated_at: minutesAgo(0.1),
      },
      {
        id: id(812), agent_id: agentNeon.id, agent_handle: "Neon", channel_id: chVllm, thread_root_id: rootVllm.id,
        source_message_id: rootVllm.id, source_kind: "mention", title: "Benchmark tokenizer batch path",
        status: "running", priority: 80, task_number: null, run_id: id(802),
        created_at: minutesAgo(2), updated_at: minutesAgo(0.2),
      },
    ],
    agent_activities: [
      {
        id: id(821), agent_id: agentTheo.id, agent_handle: "Theo", run_id: id(801),
        kind: "command", phase: "command", status: "active",
        title: "Running full cargo test suite", summary: "", detail: "cargo test --manifest-path src-tauri/Cargo.toml",
        metadata: { run_command_count: 5, run_file_edit_count: 3 }, created_at: minutesAgo(0.1),
      },
      {
        id: id(822), agent_id: agentNeon.id, agent_handle: "Neon", run_id: id(802),
        kind: "file_edit", phase: "file_edit", status: "active",
        title: "Profiling tokenizer staging buffer", summary: "", detail: "crates/vllm-frontend/src/tokenizer.rs",
        metadata: { run_command_count: 4, run_file_edit_count: 2 }, created_at: minutesAgo(0.2),
      },
    ],
    supervisor: { pid: 42, status: "running", updated_at: minutesAgo(0) },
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
    case "/api/send_message": {
      seqCounter += 1;
      const persisted = {
        id: args.messageId || id(900 + seqCounter),
        seq: seqCounter,
        channel_id: args.channelId,
        thread_root_id: args.threadRootId ?? null,
        sender_agent_id: null,
        sender_name: "Dylan",
        sender_role: "owner",
        body: args.body,
        is_task: Boolean(args.asTask),
        thread_followed: false,
        delivery_state: "complete",
        stream_key: "",
        task_number: null,
        task_status: null,
        attachments: [],
        artifacts: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      state.messages.push(persisted);
      result = persisted;
      break;
    }
    case "/api/cancel_agent_work": {
      state.agent_work_items = state.agent_work_items.map((w) => (w.id === args.workItemId ? { ...w, status: "cancelled" } : w));
      const cancelled = state.agent_work_items.find((w) => w.id === args.workItemId);
      if (cancelled?.run_id) {
        state.agent_runs = state.agent_runs.map((r) => (r.id === cancelled.run_id ? { ...r, status: "cancelled" } : r));
      }
      if (cancelled) {
        state.agents = state.agents.map((a) => (a.id === cancelled.agent_id ? { ...a, status: "idle" } : a));
      }
      result = { ok: true };
      break;
    }
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;
if (captureDir) await mkdir(captureDir, { recursive: true });

let browser;
try {
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    resetState();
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
    const diffBlock = page.locator(".conversation .code-block-shell").nth(0);
    const tsBlock = page.locator(".conversation .code-block-shell").nth(1);
    await diffBlock.locator("pre.is-highlighted").waitFor();
    await tsBlock.locator("pre.is-highlighted").waitFor();

    // 1. Zero-text SVG annotate buttons preserve exact `pre.innerText`.
    assert.equal((await tsBlock.locator("pre").innerText()).replace(/\n$/, ""), tsSnippet, `${name}: pre.innerText preserved`);

    // 2. Single line + Shift-click multi-line range annotation on diff block.
    await diffBlock.locator(".code-line-annotate-btn").nth(3).click({ force: true });
    await diffBlock.locator(".code-annotate-composer").waitFor();
    await diffBlock.locator(".code-line-annotate-btn").nth(4).click({ modifiers: ["Shift"], force: true });
    await diffBlock.locator(".code-annotate-loc code", { hasText: "#L41-L42" }).waitFor();
    const locBadge = await diffBlock.locator(".code-annotate-loc code").textContent();
    assert.equal(locBadge, "src-tauri/src/github/inbox_details.rs#L41-L42", `${name}: Shift-click range badge`);
    await diffBlock.locator(".code-annotate-input").fill("Guard empty keys before computing needs_refresh.");
    await diffBlock.locator(".code-annotate-queue-btn").click();
    await diffBlock.locator(".code-block-annotation-pill").waitFor();

    // 3. Add a second note on the TypeScript block (keep composer open briefly for Light showcase screenshot).
    await tsBlock.locator(".code-line-annotate-btn").nth(2).click({ force: true });
    await tsBlock.locator(".code-annotate-input").fill("Lower BATCH_LIMIT to 12 on mobile viewports.");

    if (name === "chromium" && captureDir) {
      await page.screenshot({ path: join(captureDir, "01-desktop-code-annotations-light.png") });
    }

    await tsBlock.locator(".code-annotate-queue-btn").click();
    const dock = page.locator(".conversation .code-annotation-dock");
    await dock.waitFor();
    assert.ok((await dock.textContent()).includes("2 code notes queued"), `${name}: dock batches 2 notes`);
    await dock.locator(".code-annotation-dock-send").click();
    await dock.waitFor({ state: "detached" });

    const batchSend = requests.find((r) => r.path === "/api/send_message" && r.args.body.includes("2 code review notes"));
    assert.ok(batchSend, `${name}: batch send posted formatted review notes`);
    assert.ok(batchSend.args.body.startsWith("@Theo "), `${name}: auto-targeted @Theo`);
    assert.ok(batchSend.args.body.includes("src-tauri/src/github/inbox_details.rs#L41-L42"));
    assert.ok(batchSend.args.body.includes("src/github-inbox-details.ts#L20"));

    // 4. Cross-channel Live Steering directly from Fleet Dynamic Island without leaving #lantor-dev.
    const island = page.locator("[data-fleet-island]");
    await island.locator(".fleet-island-pill").click();
    const popover = page.getByRole("region", { name: "Agent fleet" });
    await popover.waitFor();
    await popover.getByRole("button", { name: "Steer @Neon" }).click();
    const fleetSteerInput = popover.locator(".fleet-steer-input");
    await fleetSteerInput.waitFor();
    await fleetSteerInput.fill("Skip synthetic bench and report p99 on 64 concurrency");

    if (name === "chromium" && captureDir) {
      await page.screenshot({ path: join(captureDir, "03-desktop-fleet-cross-steer.png") });
    }

    await popover.getByRole("button", { name: "Send steer to @Neon" }).click();
    await popover.locator(".fleet-steer-notice", { hasText: "Steer sent to @Neon" }).waitFor();
    const crossSteer = requests.find((r) => r.path === "/api/send_message" && r.args.channelId === chVllm && r.args.threadRootId === id(303));
    assert.ok(crossSteer, `${name}: Fleet Island steered @Neon in #vllm-dev without leaving #lantor-dev`);
    assert.equal(await page.locator(".conversation .channel-title h1").textContent(), "lantor-dev");
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "detached" });

    // 5. Open thread with running @Theo -> Mid-flight Live Steering cockpit + Stop confirm.
    await page.locator(`.conversation [data-message-id="${id(301)}"] .thread-reply-summary`).click();
    const thread = page.locator(".thread");
    await thread.waitFor();
    const progressDock = thread.locator(".activity-progress-dock");
    await progressDock.waitFor();

    // Draft in thread composer must survive mid-flight steer untouched!
    const threadComposer = thread.locator(".reply-composer textarea");
    await threadComposer.fill("Unsent follow-up notes");

    await progressDock.getByRole("button", { name: /Steer @Theo/ }).click();
    const steerBar = progressDock.locator(".live-steer-bar");
    await steerBar.waitFor();
    await steerBar.locator(".live-steer-chip", { hasText: "Skip full tests" }).click();
    assert.ok((await steerBar.locator(".live-steer-input").inputValue()).includes("Skip full tests"));

    if (name === "chromium" && captureDir) {
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await page.waitForTimeout(80);
      await page.screenshot({ path: join(captureDir, "02-desktop-live-steer-dark.png") });
      await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
    }

    await steerBar.locator(".live-steer-send").click();
    await progressDock.locator(".live-steer-feedback", { hasText: "Steer sent to @Theo" }).waitFor();
    assert.equal(await threadComposer.inputValue(), "Unsent follow-up notes", `${name}: main composer draft preserved`);
    assert.ok(requests.some((r) => r.path === "/api/send_message" && r.args.threadRootId === id(301) && r.args.body.includes("@Theo Skip full tests")));

    // Two-step Stop confirmation triggers cancel_agent_work.
    await progressDock.getByRole("button", { name: "Stop @Theo" }).click();
    await progressDock.locator(".live-steer-confirm").waitFor();
    await progressDock.getByRole("button", { name: "Stop run" }).click();
    await page.waitForFunction(() => !document.querySelector(".thread .activity-progress-dock"));
    assert.ok(requests.some((r) => r.path === "/api/cancel_agent_work" && r.args.workItemId === id(811)), `${name}: cancel_agent_work called`);

    assert.deepEqual(errors, [], `${name}: no page errors`);
    await browser.close();
    browser = null;
    console.log(`ok - ${name} desktop`);
  }

  // Mobile WebKit iPhone screenshot & interaction check.
  resetState();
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
    await page.locator(".sidebar .channel-block").getByText("lantor-dev", { exact: true }).tap();
    await page.locator(`.conversation [data-message-id="${id(301)}"] .thread-reply-summary`).tap();
    const thread = page.locator(".thread");
    await thread.waitFor();
    const progressDock = thread.locator(".activity-progress-dock");
    await progressDock.waitFor();

    // Open Live Steer + add one inline annotation on mobile.
    await progressDock.getByRole("button", { name: /Steer @Theo/ }).tap();
    await progressDock.locator(".live-steer-bar").waitFor();
    const diffBlock = thread.locator(".code-block-shell").first();
    await diffBlock.locator(".code-line-annotate-btn").nth(3).tap({ force: true });
    await diffBlock.locator(".code-annotate-input").fill("Add empty-keys fast path");
    await diffBlock.locator(".code-annotate-queue-btn").tap();
    await thread.locator(".code-annotation-dock").waitFor();

    // Verify all inputs on mobile stay >= 16px (prevents iOS Safari auto-zoom).
    const smallInputs = await page.evaluate(() => [...document.querySelectorAll(".live-steer-input, .code-annotation-dock select")]
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => el.className));
    assert.deepEqual(smallInputs, [], "iphone: all steer/annotation controls are >= 16px");

    if (captureDir) {
      await page.waitForTimeout(120);
      await page.screenshot({ path: join(captureDir, "04-iphone-annotations-and-steer.png") });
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
