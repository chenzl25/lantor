// Glass-Box Context & Memory X-Ray + lossless Distill & Reset E2E against a
// synthetic API; never touches a real backend. Run npm run build first.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date();
const iso = (offsetMinutes) => new Date(now.getTime() + offsetMinutes * 60_000).toISOString();

const lantorChannelId = id(1001);
const vllmChannelId = id(1002);
const asterDmId = id(1003);

const baseAgent = {
  role: "Systems engineer",
  status: "idle",
  runtime: "antigravity",
  model: "gemini-4-carbon",
  reasoning_effort: "high",
  service_tier: "",
  execution_mode: "auto",
  description: "Builds UI and runtime tooling",
  launch_command: "",
  environment_variables: "",
  working_directory: "/tmp/synthetic-agent",
  workspace_exists: true,
  workspace_memory_path: "/tmp/synthetic-agent/MEMORY.md",
  workspace_memory_exists: true,
  workspace_entries: [],
  details_loaded: true,
  daily_budget_micros: 0,
  subscription_status: null,
  context_limit_tokens: 300_000,
  context_tokens: 246_000,
  session_reset_at: iso(-180),
};

const aster = { ...baseAgent, id: id(800), handle: "Aster", display_name: "Aster", avatar: "dicebear:dylan:Aster" };

const channels = [
  {
    id: lantorChannelId,
    name: "lantor-dev",
    kind: "channel",
    dm_agent_id: null,
    description: "Lantor product & UI",
    unread_count: 0,
    github_unread_count: 0,
    github_unread_from_inbox: false,
    github_review_synced_at: null,
    github_issue_synced_at: null,
  },
  {
    id: vllmChannelId,
    name: "vllm-dev",
    kind: "channel",
    dm_agent_id: null,
    description: "Serving kernels & benchmarks",
    unread_count: 0,
    github_unread_count: 0,
    github_unread_from_inbox: false,
    github_review_synced_at: null,
    github_issue_synced_at: null,
  },
  {
    id: asterDmId,
    name: "Aster",
    kind: "dm",
    dm_agent_id: aster.id,
    description: "",
    unread_count: 0,
    github_unread_count: 0,
    github_unread_from_inbox: false,
    github_review_synced_at: null,
    github_issue_synced_at: null,
  },
];

const syntheticMemoryMd = [
  "# @Aster",
  "",
  "## Key facts",
  "- Keep all CSS strictly on semantic theme tokens.",
  "",
  "## Resume point",
  "- Active branch: synthetic/context-xray-distill-reset",
].join("\n");

const message = (n, channelId, sender, body) => ({
  id: id(n),
  seq: n,
  channel_id: channelId,
  thread_root_id: null,
  sender_agent_id: sender?.id ?? null,
  sender_name: sender?.display_name ?? "Owner",
  sender_role: sender ? "agent" : "owner",
  body,
  is_task: false,
  thread_followed: false,
  delivery_state: "complete",
  stream_key: "",
  task_number: null,
  task_status: null,
  attachments: [],
  artifacts: [],
  created_at: iso(-50 + n),
  updated_at: iso(-50 + n),
});

const toolsSection = { state: "ready", message: "", observed_at: null, items: [] };

let state;
let seqCounter = 20;
let sentMessages = [];
let dmOpens = [];
let resetCalls = [];
let memoryReads = [];
const clients = new Set();

function freshState() {
  sentMessages = [];
  dmOpens = [];
  resetCalls = [];
  memoryReads = [];
  seqCounter = 20;
  return {
    db_url: "synthetic://context-xray",
    web_base_url: null,
    owner_profile: { display_name: "Owner", avatar: "D", description: "", watched_apps: [] },
    channels,
    messages: [
      message(1, lantorChannelId, null, "Let us verify Context X-Ray and Distill & Reset."),
      message(2, lantorChannelId, aster, "Ready to inspect warm session context."),
    ],
    channel_message_history: channels.map((c) => ({ channel_id: c.id, before_seq: null, has_more: false })),
    agents: [aster],
    tasks: [],
    channel_members: [
      { channel_id: lantorChannelId, agent_id: aster.id, agent_handle: "Aster", agent_display_name: "Aster", created_at: iso(-120) },
      { channel_id: vllmChannelId, agent_id: aster.id, agent_handle: "Aster", agent_display_name: "Aster", created_at: iso(-120) },
    ],
    thread_activities: [],
    saved_messages: [],
    dismissed_inbox_items: {},
    read_inbox_items: {},
    artifacts: [],
    reminders: [],
    agent_runs: [
      {
        id: id(901),
        agent_id: aster.id,
        agent_handle: "Aster",
        work_item_id: id(951),
        command: "agy",
        working_directory: "/tmp/synthetic-agent",
        status: "completed",
        pid: null,
        exit_code: 0,
        log: "",
        started_at: iso(-90),
        stopped_at: iso(-86),
        input_tokens: 95_000,
        current_input_tokens: 182_000,
        output_tokens: 8_200,
        cost_micros: 0,
      },
      {
        id: id(902),
        agent_id: aster.id,
        agent_handle: "Aster",
        work_item_id: id(952),
        command: "agy",
        working_directory: "/tmp/synthetic-agent",
        status: "completed",
        pid: null,
        exit_code: 0,
        log: "",
        started_at: iso(-30),
        stopped_at: iso(-25),
        input_tokens: 139_000,
        current_input_tokens: 246_000,
        output_tokens: 11_400,
        cost_micros: 0,
      },
    ],
    agent_work_items: [
      {
        id: id(951),
        agent_id: aster.id,
        agent_handle: "Aster",
        channel_id: vllmChannelId,
        thread_root_id: null,
        source_message_id: null,
        task_id: null,
        task_number: null,
        source_kind: "mention",
        title: "Verify vLLM kernel metrics",
        status: "completed",
        priority: 80,
        run_id: id(901),
        attempt_count: 1,
        last_error: "",
        created_at: iso(-90),
        started_at: iso(-90),
        finished_at: iso(-86),
        updated_at: iso(-86),
      },
      {
        id: id(952),
        agent_id: aster.id,
        agent_handle: "Aster",
        channel_id: lantorChannelId,
        thread_root_id: null,
        source_message_id: id(1),
        task_id: null,
        task_number: null,
        source_kind: "mention",
        title: "Ship mobile cache",
        status: "completed",
        priority: 80,
        run_id: id(902),
        attempt_count: 1,
        last_error: "",
        created_at: iso(-30),
        started_at: iso(-30),
        finished_at: iso(-25),
        updated_at: iso(-25),
      },
    ],
    agent_activities: [
      {
        id: id(961),
        agent_id: aster.id,
        agent_handle: "Aster",
        run_id: id(901),
        kind: "command",
        phase: "command",
        status: "success",
        title: "Run benchmarks",
        summary: "Run benchmarks",
        detail: "pytest -q",
        metadata: { run_command_count: 7, run_file_edit_count: 2 },
        created_at: iso(-88),
      },
      {
        id: id(962),
        agent_id: aster.id,
        agent_handle: "Aster",
        run_id: id(902),
        kind: "file_edit",
        phase: "file_edit",
        status: "success",
        title: "Update UI components",
        summary: "Update UI components",
        detail: "src/components/AgentDetailDrawer.tsx",
        metadata: { run_command_count: 5, run_file_edit_count: 3 },
        created_at: iso(-27),
      },
    ],
    supervisor: { pid: null, status: "running", updated_at: iso(-1) },
    launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
    ui_event_cursor: 0,
  };
}

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve("dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(resolve("dist") + "/")) {
      res.writeHead(404).end();
      return;
    }
    try {
      const mime = { html: "text/html", js: "application/javascript", css: "text/css", png: "image/png", woff: "font/woff", woff2: "font/woff2" };
      res.writeHead(200, { "content-type": mime[file.split(".").pop()] || "application/octet-stream" }).end(await readFile(file));
    } catch {
      res.writeHead(404).end();
    }
    return;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": ready\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const args = raw ? JSON.parse(raw) : {};
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap":
      result = { ...state, ui_event_cursor: 0 };
      break;
    case "/api/load_channel_previews":
    case "/api/load_activity_messages":
    case "/api/search_messages":
      result = [];
      break;
    case "/api/load_channel_messages":
      result = {
        messages: state.messages.filter((m) => m.channel_id === args.channelId && m.thread_root_id === null),
        next_before_seq: null,
        has_more: false,
      };
      break;
    case "/api/load_thread_page":
      result = { messages: [], next_before_seq: null, has_more: false };
      break;
    case "/api/load_ui_state":
      result = Object.fromEntries((args.scopes ?? []).map((scope) => [scope, state[scope]]));
      break;
    case "/api/replay_ui_events":
      result = { cursor: 0, replayGap: false, events: [] };
      break;
    case "/api/load_agent_tools":
      result = {
        agent_id: args.agentId,
        runtime: "antigravity",
        checked_at: now.toISOString(),
        apps: toolsSection,
        mcp: toolsSection,
        plugins: toolsSection,
        skills: toolsSection,
      };
      break;
    case "/api/load_antigravity_capabilities":
      result = {
        checked_at: now.toISOString(),
        models: [{ id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] }],
        modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }],
        commands: [],
      };
      break;
    case "/api/load_cli_version":
      result = { runtime: args.runtime, command: args.runtime, installed: "1.0.0", latest: "1.0.0", update_available: false, problem: null, checked_at: now.toISOString() };
      break;
    case "/api/load_agent_spend":
      result = null;
      break;
    case "/api/agent_workspace_read_file":
      memoryReads.push(args);
      result = {
        name: "MEMORY.md",
        path: "/tmp/synthetic-agent/MEMORY.md",
        relative_path: "MEMORY.md",
        size_bytes: Buffer.byteLength(syntheticMemoryMd, "utf8"),
        language: "markdown",
        content: syntheticMemoryMd,
        truncated: false,
      };
      break;
    case "/api/open_dm_with_agent":
      dmOpens.push(args.agentId);
      result = asterDmId;
      break;
    case "/api/send_message": {
      sentMessages.push(args);
      seqCounter += 1;
      const persisted = {
        id: args.messageId || id(seqCounter),
        seq: seqCounter,
        channel_id: args.channelId,
        thread_root_id: args.threadRootId ?? null,
        sender_agent_id: null,
        sender_name: "Owner",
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
    case "/api/reset_agent_session":
      resetCalls.push(args.agentId);
      state.agents = state.agents.map((a) =>
        a.id === args.agentId ? { ...a, context_tokens: 0, session_reset_at: new Date().toISOString() } : a,
      );
      result = { ok: true };
      break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const baseUrl = `http://127.0.0.1:${api.address().port}`;

let browser;
try {
  for (const [engineName, engine] of Object.entries({ chromium, webkit })) {
    state = freshState();
    browser = await engine.launch();
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    assert.equal(await page.getByRole("button", { name: "Quick dispatch" }).count(), 0, "no Quick dispatch entry");

    await page.getByRole("button", { name: "@Aster’s profile", exact: true }).first().click();
    await page.getByRole("tab", { name: /^Profile/ }).click();
    const xray = page.locator(".context-xray-section");
    await xray.waitFor();
    await xray.getByText("82% of 300.0k cap", { exact: true }).waitFor();
    await xray.getByText("12 cmd · 5 edits", { exact: true }).waitFor();

    // Inspect MEMORY.md inline (Glass-Box).
    await xray.getByRole("button", { name: "Inspect MEMORY.md" }).click();
    await xray.locator(".context-xray-memory-pre").getByText(/synthetic\/context-xray-distill-reset/).waitFor();
    assert.equal(memoryReads.length, 1);
    assert.equal(memoryReads[0].path, "MEMORY.md");

    // Expand Distill & Reset panel and enable channel wiki sync.
    await xray.getByRole("button", { name: "Distill & Reset" }).click();
    await xray.getByLabel("Also update channel wiki").check();
    await xray.locator(".distill-focus-input").fill("Preserve benchmark regression baseline & branch name");

    // Step 1: Distill to memory -> sends prompt to Aster DM without closing the drawer.
    await xray.getByRole("button", { name: "1. Distill to memory" }).click();
    await xray.getByText(/Distillation request sent to @Aster/).waitFor();
    assert.deepEqual(dmOpens, [aster.id]);
    const distillMsg = sentMessages.find((m) => m.channelId === asterDmId);
    assert.ok(distillMsg, "distillation prompt was sent to agent DM");
    assert.match(distillMsg.body, /MEMORY\.md/);
    assert.match(distillMsg.body, /wiki-read/);
    assert.match(distillMsg.body, /Preserve benchmark regression baseline/);

    // Step 2: Reset session now -> confirms and calls reset_agent_session.
    await xray.getByRole("button", { name: "2. Reset session now" }).click();
    const confirmDialog = page.getByRole("dialog");
    await confirmDialog.getByText("Start a new session for @Aster?", { exact: true }).waitFor();
    await confirmDialog.getByRole("button", { name: "New session", exact: true }).click();
    await page.waitForTimeout(100);
    assert.deepEqual(resetCalls, [aster.id]);

    assert.deepEqual(errors, []);
    await browser.close();
    browser = null;
    console.log(`✓ ${engineName} desktop`);
  }

  // Mobile WebKit iPhone check.
  state = freshState();
  browser = await webkit.launch();
  const mobileContext = await browser.newContext({
    serviceWorkers: "block",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const mobilePage = await mobileContext.newPage();
  mobilePage.setDefaultTimeout(10_000);
  const mobileErrors = [];
  mobilePage.on("pageerror", (error) => mobileErrors.push(error.message));

  await mobilePage.goto(baseUrl, { waitUntil: "domcontentloaded" });
  assert.equal(await mobilePage.locator(".mobile-voice-trigger").count(), 0, "no mobile voice trigger");
  await mobilePage.getByRole("button", { name: "@Aster’s profile", exact: true }).first().click();
  await mobilePage.getByRole("tab", { name: /^Profile/ }).click();
  const mobileXray = mobilePage.locator(".context-xray-section");
  await mobileXray.waitFor();
  await mobileXray.getByRole("button", { name: "Distill & Reset" }).click();
  assert.ok(
    await mobileXray.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    "iPhone Context X-Ray has no horizontal overflow",
  );

  assert.deepEqual(mobileErrors, []);
  await browser.close();
  browser = null;
  console.log("✓ webkit iphone");
} finally {
  await browser?.close();
  api.close();
  for (const client of clients) client.end();
}
