// Production App against an isolated synthetic API: verifies Focus-first
// desktop thread reading, unified `← #channel / Thread` breadcrumb header,
// docked Live Fleet cross-channel jump, sidebar channel switching never
// hijacking into a remembered full-screen thread, optional Split view toggle
// persistence, compact desktop behavior, and iPhone mobile parity.
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

const captureDir = process.env.LANTOR_CAPTURE_DIR ? resolve(process.env.LANTOR_CAPTURE_DIR) : null;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

const chLantor = id(100);
const chVllm = id(101);
const chRw = id(102);
const dmTheo = id(103);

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
  avatar: "dicebear:dylan:Neon", description: "Runtime & inference systems", launch_command: "",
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
  task_status: null, attachments: [], artifacts: [], created_at: minutesAgo(30 - n),
  updated_at: minutesAgo(30 - n), ...extra,
});

const lantorRootA = msg(1, {
  body: "@Theo Can we make desktop threads default to a focused reading layout with a clear `← #channel` breadcrumb and keep Split view optional?",
});
const lantorReply1 = msg(2, {
  thread_root_id: lantorRootA.id,
  sender_agent_id: agentTheo.id,
  sender_name: "Theo",
  sender_role: "agent",
  body: [
    "Implemented Focus-first desktop threads with unified breadcrumb navigation:",
    "",
    "```diff tsx",
    "@@ -970,6 +970,12 @@",
    "-  const [threadExpanded, setThreadExpanded] = useState(false);",
    "+  const [threadExpanded, setThreadExpanded] = useState(",
    "+    () => getStoredThreadLayoutMode() === \"focus\",",
    "+  );",
    "```",
    "",
    "- **Focus default**: threads open in a centered `920px` reading column with `← #channel / Thread` and history arrows.",
    "- **Single action set**: `Find`, `Save as image`, and labeled `Split` toggle — no duplicate `×` or `🎯` clutter.",
    "- **No channel hijacking**: clicking any channel in the sidebar opens its feed directly.",
  ].join("\n"),
});
const lantorReply2 = msg(3, {
  thread_root_id: lantorRootA.id,
  sender_agent_id: agentArch.id,
  sender_name: "arch",
  sender_role: "agent",
  body: "Verified single-mounted `FleetIsland` routing between `Conversation` and `ThreadPanel` so live agent status stays visible across Focus and Split modes.",
});
const lantorReply3 = msg(4, {
  thread_root_id: lantorRootA.id,
  sender_agent_id: agentTheo.id,
  sender_name: "Theo",
  sender_role: "agent",
  body: "All CSS tokens are semantic (Light + Dark parity) and compact desktop (`761px–1100px`) shares the exact same breadcrumb header.",
});
const lantorRootB = msg(5, {
  body: "@arch Confirm sidebar unread badges stay cleared after returning to the channel feed.",
});
const lantorReplyB1 = msg(6, {
  thread_root_id: lantorRootB.id,
  sender_agent_id: agentArch.id,
  sender_name: "arch",
  sender_role: "agent",
  body: "Confirmed — channel feed reads update the watermark cleanly without touching remembered split threads.",
});

const vllmRoot = msg(7, {
  channel_id: chVllm,
  body: "@Neon Verify KV-cache prefix reuse latency after zero-copy staging buffer alignment.",
});
const vllmReply1 = msg(8, {
  channel_id: chVllm,
  thread_root_id: vllmRoot.id,
  sender_agent_id: agentNeon.id,
  sender_name: "Neon",
  sender_role: "agent",
  body: [
    "Benchmarked 64 concurrent prefix-shared prompts with aligned staging buffers:",
    "",
    "| Metric | Baseline | Aligned Staging | Delta |",
    "| --- | ---: | ---: | ---: |",
    "| TTFT p50 | 42.8 ms | 31.4 ms | -26.6% |",
    "| TTFT p99 | 118.2 ms | 84.9 ms | -28.2% |",
    "| Prefix hit rate | 91.2% | 91.4% | +0.2% |",
  ].join("\n"),
});
const vllmReply2 = msg(9, {
  channel_id: chVllm,
  thread_root_id: vllmRoot.id,
  sender_agent_id: agentNeon.id,
  sender_name: "Neon",
  sender_role: "agent",
  body: "Memory overhead stayed flat across 16k-token prefills; running final regression sweep now.",
});

const rwRoot = msg(10, {
  channel_id: chRw,
  body: "Track watermark alignment checkpoints on multi-shard backfill.",
});
const dmMsg = msg(11, {
  channel_id: dmTheo,
  body: "Quick DM check from @Theo.",
});

const messages = [
  lantorRootA, lantorReply1, lantorReply2, lantorReply3,
  lantorRootB, lantorReplyB1,
  vllmRoot, vllmReply1, vllmReply2,
  rwRoot, dmMsg,
];

const channels = [
  { id: chLantor, name: "lantor-dev", kind: "channel", dm_agent_id: null, description: "Lantor desktop & mobile interface", unread_count: 0, github_unread_count: 0, github_review_synced_at: null },
  { id: chVllm, name: "vllm-dev", kind: "channel", dm_agent_id: null, description: "vLLM inference engine & tokenizer", unread_count: 2, github_unread_count: 0, github_review_synced_at: null },
  { id: chRw, name: "rw-dev", kind: "channel", dm_agent_id: null, description: "RisingWave streaming SQL runtime", unread_count: 0, github_unread_count: 0, github_review_synced_at: null },
  { id: dmTheo, name: `dm:${agentTheo.id}`, kind: "dm", dm_agent_id: agentTheo.id, description: "", unread_count: 0, github_unread_count: 0, github_review_synced_at: null },
];

const state = {
  db_url: "synthetic://thread-focus",
  web_base_url: null,
  owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels,
  messages,
  channel_message_history: channels.map((c) => ({ channel_id: c.id, before_seq: null, has_more: false })),
  agents: [agentTheo, agentNeon, agentArch],
  channel_members: [
    { channel_id: chLantor, agent_id: agentTheo.id },
    { channel_id: chLantor, agent_id: agentNeon.id },
    { channel_id: chLantor, agent_id: agentArch.id },
    { channel_id: chVllm, agent_id: agentNeon.id },
    { channel_id: chRw, agent_id: agentArch.id },
  ],
  tasks: [],
  thread_activities: [
    { thread_root_id: lantorRootA.id, channel_id: chLantor, unread_count: 0, reply_count: 3, latest_message_id: lantorReply3.id, latest_activity_at: lantorReply3.created_at },
    { thread_root_id: lantorRootB.id, channel_id: chLantor, unread_count: 0, reply_count: 1, latest_message_id: lantorReplyB1.id, latest_activity_at: lantorReplyB1.created_at },
    { thread_root_id: vllmRoot.id, channel_id: chVllm, unread_count: 2, reply_count: 2, latest_message_id: vllmReply2.id, latest_activity_at: vllmReply2.created_at },
  ],
  saved_messages: [],
  dismissed_inbox_items: {},
  read_inbox_items: {},
  artifacts: [],
  reminders: [],
  decisions: [],
  github_inbox: { enabled: false, account_login: null, synced_at: null, error: null, items: [] },
  agent_runs: [
    { id: id(801), agent_id: agentTheo.id, provider: "antigravity", status: "running", summary: "", started_at: minutesAgo(3), stopped_at: null },
    { id: id(802), agent_id: agentNeon.id, provider: "claude", status: "running", summary: "", started_at: minutesAgo(2), stopped_at: null },
  ],
  agent_work_items: [
    {
      id: id(811), agent_id: agentTheo.id, agent_handle: "Theo", channel_id: chLantor, thread_root_id: lantorRootA.id,
      source_message_id: lantorRootA.id, source_kind: "mention", title: "Verify Focus-first thread UX",
      status: "running", priority: 80, task_number: null, run_id: id(801),
      created_at: minutesAgo(3), updated_at: minutesAgo(0.2),
    },
    {
      id: id(812), agent_id: agentNeon.id, agent_handle: "Neon", channel_id: chVllm, thread_root_id: vllmRoot.id,
      source_message_id: vllmRoot.id, source_kind: "mention", title: "Verify KV-cache prefix reuse metrics",
      status: "running", priority: 80, task_number: null, run_id: id(802),
      created_at: minutesAgo(2), updated_at: minutesAgo(0.1),
    },
  ],
  agent_activities: [
    {
      id: id(821), agent_id: agentTheo.id, agent_handle: "Theo", run_id: id(801),
      kind: "command", phase: "command", status: "active",
      title: "Running Playwright thread focus checks", summary: "", detail: "npm run test:thread-focus",
      metadata: { run_command_count: 4, run_file_edit_count: 3 }, created_at: minutesAgo(0.2),
    },
    {
      id: id(822), agent_id: agentNeon.id, agent_handle: "Neon", run_id: id(802),
      kind: "command", phase: "command", status: "active",
      title: "Benchmarking prefix cache hit rate", summary: "", detail: "cargo test -p vllm-frontend",
      metadata: { run_command_count: 2, run_file_edit_count: 1 }, created_at: minutesAgo(0.1),
    },
  ],
  supervisor: { pid: 4242, status: "running", updated_at: minutesAgo(0.1) },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
  ui_event_cursor: 0,
};

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve("dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(resolve("dist") + "/")) { res.writeHead(404).end(); return; }
    try {
      const mime = {
        html: "text/html", js: "application/javascript", css: "text/css",
        png: "image/png", svg: "image/svg+xml", woff: "font/woff", woff2: "font/woff2",
      };
      res.writeHead(200, { "content-type": mime[file.split(".").pop()] || "application/octet-stream" }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
    return;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": ready\n\n");
    return;
  }
  let raw = "";
  try { for await (const chunk of req) raw += chunk; } catch { return; }
  const args = raw ? JSON.parse(raw) : {};
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = state; break;
    case "/api/load_channel_previews":
    case "/api/load_activity_messages":
    case "/api/search_messages":
      result = []; break;
    case "/api/load_channel_messages":
      result = { messages: messages.filter((m) => m.channel_id === args.channelId), next_before_seq: null, has_more: false }; break;
    case "/api/load_thread_page":
      result = {
        messages: messages.filter((m) => m.id === args.threadRootId || m.thread_root_id === args.threadRootId),
        next_before_seq: null,
        has_more: false,
      };
      break;
    case "/api/load_message":
      result = messages.find((m) => m.id === args.messageId) ?? null; break;
    case "/api/load_ui_state":
      result = Object.fromEntries((args.scopes ?? []).map((scope) => [scope, state[scope]])); break;
    case "/api/replay_ui_events":
      result = { cursor: 0, replayGap: false, events: [] }; break;
    case "/api/open_dm_with_agent":
      result = dmTheo; break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const appUrl = `http://127.0.0.1:${api.address().port}`;

async function saveCapture(page, filename) {
  if (!captureDir) return;
  await mkdir(captureDir, { recursive: true });
  await page.screenshot({ path: join(captureDir, filename) });
}

async function runDesktop(browserType, label, captureScreenshots) {
  const browser = await browserType.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: captureScreenshots ? 2 : 1,
      colorScheme: "light",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    const lantorRowA = page.locator(`.conversation [data-message-id="${lantorRootA.id}"]`);
    await lantorRowA.waitFor();

    // 1. Opening a thread defaults to Focus mode on wide desktop.
    await lantorRowA.hover();
    await lantorRowA.getByRole("button", { name: "View replies", exact: true }).click();
    await page.locator("main.app.thread-expanded .thread.thread-focus-mode").waitFor();

    const conversation = page.locator(".conversation");
    const threadHeader = page.locator(".thread header");
    assert.equal(await conversation.isVisible(), false, `${label}: focus mode hides conversation`);
    assert.equal(await page.locator(".thread-resize-handle").isVisible(), false, `${label}: focus mode hides resize handle`);

    // Single-action header invariants: breadcrumb + history + docked Fleet + Find + Save + Split; no Close (×) or Locate (🎯).
    await threadHeader.getByRole("button", { name: "Go back", exact: true }).waitFor();
    await threadHeader.getByRole("button", { name: "Go forward", exact: true }).waitFor();
    const backPill = threadHeader.getByRole("button", { name: "Back to channel", exact: true });
    await backPill.waitFor();
    assert.match(await backPill.textContent(), /lantor-dev/, `${label}: breadcrumb names #lantor-dev`);
    assert.match(await threadHeader.locator(".thread-breadcrumb-title").textContent(), /Thread.*3 replies/, `${label}: breadcrumb shows Thread + reply count`);
    await threadHeader.getByRole("button", { name: "Split view", exact: true }).waitFor();
    assert.equal(await threadHeader.getByRole("button", { name: "Close thread", exact: true }).count(), 0, `${label}: no redundant Close button in focus header`);
    assert.equal(await threadHeader.getByRole("button", { name: "Show in channel", exact: true }).count(), 0, `${label}: no redundant Locate button in focus header`);

    // Single-mounted Live Fleet pill is docked inside the Focus Thread header.
    assert.equal(await page.locator(".fleet-island").count(), 1, `${label}: FleetIsland stays single-mounted`);
    assert.equal(await threadHeader.locator(".thread-desktop-fleet .fleet-island").isVisible(), true, `${label}: Live Fleet pill is visible in Focus header`);

    // Centered <=920px reading column + aligned composer + zero horizontal overflow.
    const box = (sel) => page.locator(sel).first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width };
    });
    const sidebarBox = await box(".sidebar");
    const threadBox = await box(".thread");
    const contentBox = await box(".thread-scroll-content");
    const composerBox = await box(".reply-composer textarea");
    assert.ok(Math.abs(threadBox.left - sidebarBox.right) <= 1, `${label}: focus thread starts right after sidebar`);
    assert.ok(contentBox.width <= 920, `${label}: reading column capped at <= 920px`);
    assert.ok(Math.abs((contentBox.left - threadBox.left) - (threadBox.right - contentBox.right)) <= 24, `${label}: reading column centered`);
    assert.ok(composerBox.left >= contentBox.left && composerBox.right <= contentBox.right + 2, `${label}: composer aligned to reading column`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${label}: no desktop horizontal overflow`);

    if (captureScreenshots) {
      await page.waitForTimeout(250);
      await saveCapture(page, "01-desktop-thread-focus-light.png");
    }

    // 1b. Find in thread + floating ActivityProgressDock coexist on the exact same top row without shoving the dock down.
    const rect = (sel) => page.locator(sel).first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    });
    const dockBeforeFind = await rect(".thread .activity-progress-dock");
    // Topbar Fleet pill primary label ("2 working") must not truncate while subtext is shown.
    assert.equal(
      await threadHeader.locator(".fleet-island-copy strong").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      true,
      `${label}: Fleet primary label stays untruncated alongside subtext`,
    );

    await page.keyboard.press("ControlOrMeta+f");
    const findBar = page.locator(".thread .thread-find-bar");
    await findBar.waitFor();
    await findBar.locator("input").fill("Focus");
    await findBar.locator(".thread-find-count").filter({ hasText: /^\d+\/\d+$/ }).waitFor();

    const dockDuringFind = await rect(".thread .activity-progress-dock");
    const findDuringFocus = await rect(".thread .thread-find-bar");
    assert.ok(Math.abs(dockDuringFind.top - dockBeforeFind.top) <= 1, `${label}: Find does not push floating progress dock down`);
    assert.ok(Math.abs(dockDuringFind.left - dockBeforeFind.left) <= 1, `${label}: Find does not shift floating progress dock on wide desktop`);
    assert.ok(Math.abs(dockDuringFind.top - findDuringFocus.top) <= 2, `${label}: Find and floating progress dock share the same top baseline`);
    assert.ok(dockDuringFind.right + 10 <= findDuringFocus.left, `${label}: Find and floating progress dock have clean horizontal separation`);
    assert.ok(findDuringFocus.width <= 272, `${label}: Find bar is compact (${findDuringFocus.width}px)`);

    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await saveCapture(page, "01b-desktop-focus-find-progress-light.png");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
      await page.waitForTimeout(200);
      await saveCapture(page, "02b-desktop-focus-find-progress-dark.png");
      await page.emulateMedia({ colorScheme: "light" });
      await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    }

    await findBar.getByRole("button", { name: "Close find", exact: true }).click();
    await findBar.waitFor({ state: "detached" });

    // 2. Cross-channel jump via docked Live Fleet pill opens #vllm-dev thread with unmistakable `← #vllm-dev` breadcrumb.
    await threadHeader.locator(".fleet-island-pill").click();
    const neonEntry = page.locator(".fleet-island-popover .fleet-entry-main").filter({ hasText: "@Neon" });
    await neonEntry.waitFor();
    await neonEntry.click();
    await page.locator(`.thread [data-message-id="${vllmRoot.id}"]`).waitFor();
    assert.match(await backPill.textContent(), /vllm-dev/, `${label}: cross-channel jump updates breadcrumb to #vllm-dev`);
    assert.equal(
      await page.locator(".sidebar .channel.selected").textContent().then((t) => t.includes("vllm-dev")),
      true,
      `${label}: sidebar highlights #vllm-dev after cross-channel jump`,
    );

    if (captureScreenshots) {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
      await page.waitForTimeout(250);
      await saveCapture(page, "02-desktop-thread-cross-channel-dark.png");
      await page.emulateMedia({ colorScheme: "light" });
      await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    }

    // 3. Clicking `#lantor-dev` in Sidebar from `#vllm-dev` Focus Thread lands on `#lantor-dev` feed (NEVER hijacking into old full-screen thread!).
    await page.locator(".sidebar .channel").filter({ hasText: "lantor-dev" }).first().click();
    await page.locator(".thread").waitFor({ state: "detached" });
    assert.equal(await conversation.isVisible(), true, `${label}: sidebar channel click opens channel feed directly`);
    assert.equal(await page.locator(".conversation .channel-title h1").textContent(), "lantor-dev");

    // 4. Open `#lantor-dev` thread again and click `← #lantor-dev` breadcrumb: returns to channel AND highlights the root message.
    await lantorRowA.hover();
    await lantorRowA.getByRole("button", { name: "View replies", exact: true }).click();
    await page.locator("main.app.thread-expanded .thread.thread-focus-mode").waitFor();
    await backPill.click();
    await page.locator(".thread").waitFor({ state: "detached" });
    await page.locator(`.conversation [data-message-id="${lantorRootA.id}"][data-jump-focused="true"]`).waitFor();

    // 5. Optional Split view toggle: restores 50/50 split, moves Fleet back to Conversation topbar, persists `"split"`, shows Focus + Show in channel + Close.
    await lantorRowA.hover();
    await lantorRowA.getByRole("button", { name: "View replies", exact: true }).click();
    await page.locator("main.app.thread-expanded .thread.thread-focus-mode").waitFor();
    await threadHeader.getByRole("button", { name: "Split view", exact: true }).click();
    await page.locator("main.app.thread-expanded").waitFor({ state: "detached" });
    await page.locator(".thread.thread-split-mode").waitFor();
    assert.equal(await conversation.isVisible(), true, `${label}: split mode shows conversation beside thread`);
    assert.equal(await page.locator(".fleet-island").count(), 1, `${label}: FleetIsland stays single-mounted in split mode`);
    assert.equal(await page.locator(".conversation .topbar .fleet-island").isVisible(), true, `${label}: FleetIsland docks back in Conversation topbar in split mode`);
    await threadHeader.getByRole("button", { name: "Focus thread", exact: true }).waitFor();
    await threadHeader.getByRole("button", { name: "Show in channel", exact: true }).waitFor();
    await threadHeader.getByRole("button", { name: "Close thread", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("lantor.threadLayoutMode")), "split");

    if (captureScreenshots) {
      await page.waitForTimeout(250);
      await saveCapture(page, "03-desktop-thread-split-light.png");
    }

    // 5b. Even in 50/50 Split mode, Find + floating Progress dock stay on one single top row without vertical push.
    await page.keyboard.press("ControlOrMeta+f");
    await findBar.waitFor();
    await findBar.locator("input").fill("Focus");
    await findBar.locator(".thread-find-count").filter({ hasText: /^\d+\/\d+$/ }).waitFor();
    const splitDock = await rect(".thread .activity-progress-dock");
    const splitFind = await rect(".thread .thread-find-bar");
    assert.ok(Math.abs(splitDock.top - splitFind.top) <= 2, `${label}: split mode keeps Find and progress dock on one top row`);
    assert.ok(splitDock.right + 6 <= splitFind.left, `${label}: split mode keeps Find and progress dock non-overlapping`);
    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await saveCapture(page, "03b-desktop-split-find-progress-light.png");
    }
    await findBar.getByRole("button", { name: "Close find", exact: true }).click();
    await findBar.waitFor({ state: "detached" });

    // 6. Compact desktop (1024×900): Focus breadcrumb header stays active, Split toggle hidden, sidebar channel switch still lands on channel feed.
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.locator(".thread.thread-focus-mode").waitFor();
    await threadHeader.getByRole("button", { name: "Back to channel", exact: true }).waitFor();
    assert.equal(await threadHeader.getByRole("button", { name: "Split view", exact: true }).isVisible(), false, `${label}: compact desktop hides Split toggle`);
    await page.locator(".sidebar .channel").filter({ hasText: "vllm-dev" }).first().click();
    await page.locator(".thread").waitFor({ state: "detached" });
    assert.equal(await page.locator(".conversation .channel-title h1").textContent(), "vllm-dev");

    // Restore wide desktop & Focus mode to confirm persistence.
    await page.setViewportSize({ width: 1440, height: 900 });
    const vllmRow = page.locator(`.conversation [data-message-id="${vllmRoot.id}"]`);
    await vllmRow.waitFor();
    await vllmRow.hover();
    await vllmRow.getByRole("button", { name: "View replies", exact: true }).click();
    await threadHeader.getByRole("button", { name: "Focus thread", exact: true }).click();
    await page.locator("main.app.thread-expanded .thread.thread-focus-mode").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("lantor.threadLayoutMode")), "focus");

    assert.deepEqual(errors, [], `${label}: zero pageerrors`);
    console.log(`ok - ${label}`);
  } finally {
    await browser.close();
  }
}

async function runIphone(captureScreenshots) {
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext({
      ...devices["iPhone 13"],
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      colorScheme: "light",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    await page.locator(".sidebar .workspace").waitFor();

    // Mobile Home, Channel, and Thread headers stay sticky + 100% opaque with
    // synced theme-color & root background so iOS 26 WebKit skips its top blur.
    const topChrome = (selector) => page.evaluate((sel) => {
      const metas = [...document.head.querySelectorAll('meta[name="theme-color"]')];
      const header = document.querySelector(sel);
      const style = header ? getComputedStyle(header) : null;
      return {
        metaCount: metas.length,
        themeColor: metas[0]?.content ?? null,
        rootBg: getComputedStyle(document.documentElement).backgroundColor,
        position: style?.position ?? null,
        top: style?.top ?? null,
        headerBg: style?.backgroundColor ?? null,
      };
    }, selector);

    const homeLight = await topChrome(".workspace");
    assert.equal(homeLight.metaCount, 1, "webkit iphone: single authoritative theme-color meta");
    assert.equal(homeLight.themeColor, "#f3f5f8", "webkit iphone: light Home theme-color matches sidebar");
    assert.equal(homeLight.position, "sticky", "webkit iphone: Home header is sticky");
    assert.equal(homeLight.top, "0px", "webkit iphone: Home header pins to top: 0");
    assert.equal(homeLight.headerBg, "rgb(243, 245, 248)", "webkit iphone: light Home header is opaque");
    assert.equal(homeLight.rootBg, "rgb(243, 245, 248)", "webkit iphone: root bg matches light Home header");
    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await saveCapture(page, "01-iphone-home-light.png");
    }

    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    const homeDark = await topChrome(".workspace");
    assert.equal(homeDark.themeColor, "#242b35", "webkit iphone: dark Home theme-color matches sidebar");
    assert.equal(homeDark.headerBg, "rgb(36, 43, 53)", "webkit iphone: dark Home header is opaque");
    assert.equal(homeDark.rootBg, "rgb(36, 43, 53)", "webkit iphone: root bg matches dark Home header");
    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await saveCapture(page, "02-iphone-home-dark.png");
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");

    await page.locator(".sidebar .channel").filter({ hasText: "lantor-dev" }).first().click();
    const row = page.locator(`.conversation [data-message-id="${lantorRootA.id}"]`);
    await row.waitFor();
    const channelLight = await topChrome(".topbar");
    assert.equal(channelLight.themeColor, "#f7f8fa", "webkit iphone: light Channel theme-color matches topbar");
    assert.equal(channelLight.position, "sticky", "webkit iphone: Channel topbar is sticky");
    assert.equal(channelLight.headerBg, "rgb(247, 248, 250)", "webkit iphone: light Channel topbar is opaque");
    if (captureScreenshots) {
      await page.waitForTimeout(350);
      await saveCapture(page, "03-iphone-channel-light.png");
    }

    await row.locator(".markdown-body").first().click();
    await page.locator(".thread").waitFor();
    await page.locator(".thread").getByRole("button", { name: "Back to channel", exact: true }).waitFor();
    const threadLight = await topChrome(".thread header");
    assert.equal(threadLight.themeColor, "#f7f8fa", "webkit iphone: light Thread theme-color matches header");
    assert.equal(threadLight.position, "sticky", "webkit iphone: Thread header is sticky");
    assert.equal(threadLight.headerBg, "rgb(247, 248, 250)", "webkit iphone: light Thread header is opaque");
    assert.equal(await page.locator(".thread .thread-channel-back").count(), 0, "webkit iphone: mobile uses compact arrow header, not desktop breadcrumb pill");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, "webkit iphone: no horizontal overflow");

    if (captureScreenshots) {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
      const threadDark = await topChrome(".thread header");
      assert.equal(threadDark.themeColor, "#303844", "webkit iphone: dark Thread theme-color matches header");
      assert.equal(threadDark.headerBg, "rgb(48, 56, 68)", "webkit iphone: dark Thread header is opaque");
      await page.waitForTimeout(350);
      await saveCapture(page, "04-iphone-thread-dark.png");
      await page.emulateMedia({ colorScheme: "light" });
      await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    }

    // Mobile Find + floating Progress dock stack full-width with identical left/right edges (no diagonal stagger).
    await page.locator(".thread").getByRole("button", { name: "Thread options", exact: true }).click();
    await page.getByRole("menuitem", { name: "Find in thread", exact: true }).click();
    const mobileFindBar = page.locator(".thread .thread-find-bar");
    await mobileFindBar.waitFor();
    await mobileFindBar.locator("input").fill("Focus");
    await mobileFindBar.locator(".thread-find-count").filter({ hasText: /^\d+\/\d+$/ }).waitFor();
    const mobileRects = await page.evaluate(() => {
      const f = document.querySelector(".thread .thread-find-bar").getBoundingClientRect();
      const d = document.querySelector(".thread .activity-progress-dock").getBoundingClientRect();
      return {
        find: { top: f.top, bottom: f.bottom, left: f.left, right: f.right },
        dock: { top: d.top, bottom: d.bottom, left: d.left, right: d.right },
      };
    });
    assert.ok(Math.abs(mobileRects.find.left - mobileRects.dock.left) <= 2 && Math.abs(mobileRects.find.right - mobileRects.dock.right) <= 2,
      "webkit iphone: Find and floating progress dock align edge-to-edge");
    assert.ok(mobileRects.dock.top >= mobileRects.find.bottom + 4,
      "webkit iphone: Find sits cleanly above floating progress dock without overlap");
    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await saveCapture(page, "04b-iphone-find-progress.png");
    }
    await mobileFindBar.getByRole("button", { name: "Close find", exact: true }).click();
    await mobileFindBar.waitFor({ state: "detached" });

    await page.locator(".thread").getByRole("button", { name: "Back to channel", exact: true }).click();
    await page.locator(".thread").waitFor({ state: "detached" });
    assert.deepEqual(errors, [], "webkit iphone: zero pageerrors");
    console.log("ok - webkit iphone");
  } finally {
    await browser.close();
  }
}

try {
  await runDesktop(chromium, "chromium desktop", Boolean(captureDir));
  await runDesktop(webkit, "webkit desktop", false);
  await runIphone(Boolean(captureDir));
} finally {
  api.close();
}
