// Production UI with isolated API/SSE: Active Topics channel tab & global modal,
// composer Task flag removal, GitHub PR thread decoupling, Pin/Archive/Rename,
// instant filtering, and zero Needs-you noise for GitHub-linked reviews.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = Date.now();
const at = minsAgo => new Date(now - minsAgo * 60_000).toISOString();

const vllmChannelId = id(101);
const lantorChannelId = id(102);
const speed = {
  id: id(801), handle: "Speed", display_name: "Pro-Speed", role: "agent", status: "working", runtime: "codex",
  model: "", reasoning_effort: "", service_tier: "", avatar: "S", description: "", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: false, workspace_memory_path: "",
  workspace_memory_exists: false, workspace_entries: [], details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};
const arch = {
  id: id(802), handle: "arch", display_name: "Pro-Arch", role: "agent", status: "idle", runtime: "claude",
  model: "", reasoning_effort: "", service_tier: "", avatar: "A", description: "", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: false, workspace_memory_path: "",
  workspace_memory_exists: false, workspace_entries: [], details_loaded: true, daily_budget_micros: 0, subscription_status: null,
};

const msg = (n, channelId, extra = {}) => ({
  id: id(n), seq: n, channel_id: channelId, thread_root_id: null,
  sender_agent_id: null, sender_name: "Dylan", sender_role: "owner", body: `Root ${n}`,
  is_task: false, thread_followed: true, delivery_state: "complete", stream_key: "",
  task_number: null, task_status: null, attachments: [], artifacts: [], created_at: at(60 - n), updated_at: at(60 - n),
  ...extra,
});

const prRoot = msg(10, vllmChannelId, { is_task: true, task_number: 168, task_status: "in_review", body: "Review vllm#75219" });
const prReply = msg(11, vllmChannelId, { thread_root_id: prRoot.id, sender_agent_id: speed.id, sender_name: "Pro-Speed", sender_role: "agent", body: "Initial review findings" });
const designRoot = msg(20, lantorChannelId, { body: "@Neon Task first-principles redesign" });
const designReply = msg(21, lantorChannelId, { thread_root_id: designRoot.id, sender_agent_id: arch.id, sender_name: "Pro-Arch", sender_role: "agent", body: "Active Topics architecture" });
const mergedRoot = msg(30, vllmChannelId, { is_task: true, task_number: 163, task_status: "done", body: "Review vllm#74264" });

const initialTopics = () => ([
  {
    thread_root_id: prRoot.id,
    channel_id: vllmChannelId,
    channel_name: "vllm-dev",
    channel_kind: "channel",
    title: "[Rust Frontend] LoRA prefix support",
    custom_title: false,
    root_preview: "Review vllm#75219",
    latest_preview: "Initial review findings",
    latest_sender_name: "Pro-Speed",
    latest_sender_role: "agent",
    reply_count: 12,
    agent_unread_count: 1,
    open_decision_count: 0,
    has_active_work: true,
    created_at: at(120),
    latest_activity_at: at(5),
    pinned: false,
    archived_at: null,
    is_archived: false,
    participants: [{ sender_role: "agent", sender_name: "Pro-Speed", sender_agent_id: speed.id }],
    github_url: "https://github.com/vllm-project/vllm/pull/75219",
    github_kind: "pull_request",
    github_number: 75219,
    github_repository: "vllm-project/vllm",
    github_state: "open",
    github_review_decision: "REVIEW_REQUIRED",
    github_checks_status: "success",
    task_id: id(901),
    task_number: 168,
    task_status: "in_review",
    task_assignee_id: speed.id,
  },
  {
    thread_root_id: designRoot.id,
    channel_id: lantorChannelId,
    channel_name: "lantor-dev",
    channel_kind: "channel",
    title: "Task first-principles redesign",
    custom_title: false,
    root_preview: "@Neon Task first-principles redesign",
    latest_preview: "Active Topics architecture",
    latest_sender_name: "Pro-Arch",
    latest_sender_role: "agent",
    reply_count: 8,
    agent_unread_count: 0,
    open_decision_count: 0,
    has_active_work: false,
    created_at: at(240),
    latest_activity_at: at(20),
    pinned: false,
    archived_at: null,
    is_archived: false,
    participants: [{ sender_role: "agent", sender_name: "Pro-Arch", sender_agent_id: arch.id }],
    github_url: null,
    github_kind: null,
    github_number: null,
    github_repository: null,
    github_state: null,
    github_review_decision: null,
    github_checks_status: null,
    task_id: null,
    task_number: null,
    task_status: null,
    task_assignee_id: null,
  },
  {
    thread_root_id: mergedRoot.id,
    channel_id: vllmChannelId,
    channel_name: "vllm-dev",
    channel_kind: "channel",
    title: "Merged cleanup PR",
    custom_title: false,
    root_preview: "Review vllm#74264",
    latest_preview: "Merged!",
    latest_sender_name: "Pro-Speed",
    latest_sender_role: "agent",
    reply_count: 4,
    agent_unread_count: 0,
    open_decision_count: 0,
    has_active_work: false,
    created_at: at(600),
    latest_activity_at: at(400),
    pinned: false,
    archived_at: null,
    is_archived: true,
    participants: [{ sender_role: "agent", sender_name: "Pro-Speed", sender_agent_id: speed.id }],
    github_url: "https://github.com/vllm-project/vllm/pull/74264",
    github_kind: "pull_request",
    github_number: 74264,
    github_repository: "vllm-project/vllm",
    github_state: "merged",
    github_review_decision: "APPROVED",
    github_checks_status: "success",
    task_id: id(902),
    task_number: 163,
    task_status: "done",
    task_assignee_id: speed.id,
  },
]);

const initialBootstrap = () => ({
  db_url: "synthetic://topics",
  web_base_url: null,
  owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels: [
    { id: vllmChannelId, name: "vllm-dev", kind: "channel", dm_agent_id: null, description: "", unread_count: 0, agent_unread_count: 0, github_unread_count: 0, github_unread_from_inbox: false, github_review_synced_at: null, github_issue_synced_at: null, latest_message_at: at(5) },
    { id: lantorChannelId, name: "lantor-dev", kind: "channel", dm_agent_id: null, description: "", unread_count: 0, agent_unread_count: 0, github_unread_count: 0, github_unread_from_inbox: false, github_review_synced_at: null, github_issue_synced_at: null, latest_message_at: at(20) },
  ],
  messages: [prRoot, prReply, designRoot, designReply, mergedRoot],
  channel_message_history: [],
  agents: [speed, arch],
  channel_members: [
    { channel_id: vllmChannelId, agent_id: speed.id, agent_handle: speed.handle, agent_display_name: speed.display_name, created_at: at(1000) },
    { channel_id: lantorChannelId, agent_id: arch.id, agent_handle: arch.handle, agent_display_name: arch.display_name, created_at: at(1000) },
  ],
  tasks: [
    {
      id: id(901), number: 168, message_id: prRoot.id, channel_id: vllmChannelId,
      title: "Review vllm-project/vllm#75219: [Rust Frontend] LoRA prefix support",
      status: "in_review", version: 1, channel_name: "vllm-dev",
      assignee_id: speed.id, assignee_name: "Pro-Speed",
      github_url: "https://github.com/vllm-project/vllm/pull/75219",
      created_at: at(120), updated_at: at(5),
    },
  ],
  decisions: [],
  reminders: [],
  thread_activities: [
    { thread_root_id: prRoot.id, channel_id: vllmChannelId, reply_count: 12, unread_count: 1, agent_unread_count: 1, latest_message_id: prReply.id, latest_activity_at: at(5) },
    { thread_root_id: designRoot.id, channel_id: lantorChannelId, reply_count: 8, unread_count: 0, agent_unread_count: 0, latest_message_id: designReply.id, latest_activity_at: at(20) },
  ],
  saved_messages: [
    {
      id: id(501), message_id: prReply.id, channel_id: vllmChannelId, channel_name: "vllm-dev",
      thread_root_id: prRoot.id, sender_name: "Pro-Speed", sender_role: "agent",
      body: "Saved LoRA finding from #vllm-dev", message_created_at: at(5), created_at: at(4),
    },
    {
      id: id(502), message_id: designReply.id, channel_id: lantorChannelId, channel_name: "lantor-dev",
      thread_root_id: designRoot.id, sender_name: "Pro-Arch", sender_role: "agent",
      body: "Saved Topics checklist from #lantor-dev", message_created_at: at(20), created_at: at(10),
    },
  ],
  github_inbox: { enabled: false, account_login: null, synced_at: null, error: null, items: [], repositories: [] },
  dismissed_inbox_items: {},
  read_inbox_items: {},
  artifacts: [],
  agent_runs: [],
  agent_work_items: [
    {
      id: id(701), agent_id: speed.id, agent_handle: "Speed", agent_display_name: "Pro-Speed",
      channel_id: vllmChannelId, channel_name: "vllm-dev", thread_root_id: prRoot.id, source_message_id: prRoot.id,
      task_id: id(901), task_number: 168, kind: "mention", title: "Review PR #75219",
      status: "running", priority: 80, attempt_count: 1, last_error: "", context: "",
      source_kind: "manual", created_at: at(6), started_at: at(6), finished_at: null,
    },
  ],
  agent_activities: [],
  supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
  ui_event_cursor: 0,
});

let state, topics, requests;
const clients = new Set();

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve("dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(resolve("dist") + "/")) { res.writeHead(404).end(); return; }
    try {
      const mime = { html: "text/html", js: "application/javascript", css: "text/css", woff2: "font/woff2" };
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
      result = { ...state, ui_event_cursor: 0 };
      break;
    case "/api/load_channel_previews":
      result = [];
      break;
    case "/api/load_channel_messages":
      result = { messages: state.messages.filter(m => m.channel_id === args.channelId), next_before_seq: null, has_more: false };
      break;
    case "/api/load_thread_page":
      result = { messages: state.messages.filter(m => m.id === args.threadRootId || m.thread_root_id === args.threadRootId), next_before_seq: null, has_more: false };
      break;
    case "/api/load_message":
      result = state.messages.find(m => m.id === args.messageId);
      break;
    case "/api/load_ui_state":
      result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope]]));
      break;
    case "/api/load_active_topics":
      result = args.includeArchived ? topics : topics.filter(t => !t.is_archived);
      break;
    case "/api/update_thread_topic": {
      const target = topics.find(t => t.thread_root_id === args.threadRootId);
      if (target) {
        if (args.title !== undefined && args.title !== null) {
          target.title = args.title.trim() || target.title;
          target.custom_title = Boolean(args.title.trim());
        }
        if (args.pinned !== undefined && args.pinned !== null) {
          target.pinned = args.pinned;
          if (args.pinned) { target.is_archived = false; target.archived_at = null; }
        }
        if (args.archived !== undefined && args.archived !== null) {
          target.is_archived = args.archived;
          target.archived_at = args.archived ? new Date().toISOString() : null;
          if (args.archived) target.pinned = false;
        }
      }
      result = { thread_root_id: args.threadRootId, title: target?.title ?? "", pinned: Boolean(target?.pinned), archived_at: target?.archived_at ?? null, updated_at: new Date().toISOString() };
      break;
    }
    case "/api/load_github_references":
      result = { references: [], aliases: [] };
      break;
    case "/api/set_message_saved":
      if (!args.saved) {
        state.saved_messages = state.saved_messages.filter(item => item.message_id !== args.messageId);
      }
      result = { saved: Boolean(args.saved) };
      break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise(done => api.listen(0, "127.0.0.1", done));
let browser;
try {
  for (const [name, engine, width] of [["desktop", chromium, 1440], ["mobile", webkit, 390]]) {
    state = initialBootstrap();
    topics = initialTopics();
    requests = [];
    browser = await engine.launch();
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width, height: 900 } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.goto(`http://127.0.0.1:${api.address().port}`, { waitUntil: "domcontentloaded" });

    if (width < 760) {
      await page.locator(".sidebar .channel").filter({ hasText: "vllm-dev" }).click();
    }

    // 1. Composer no longer has the unused manual Task flag button.
    await page.locator(".composer").waitFor();
    assert.equal(await page.locator(".composer .task-toggle").count(), 0, `${name}: composer has no Task flag`);

    // 2. GitHub-linked review task does NOT pollute Needs you badge.
    const needsBadge = page.locator(width < 760 ? ".mobile-bottom-nav" : ".sidebar")
      .getByRole("button", { name: /Needs you/ })
      .locator(".unread-badge");
    assert.equal(await needsBadge.count(), 0, `${name}: GitHub review task does not inflate Needs you`);

    // 3. Channel Topics tab shows active topics (PR #75219 open & working, merged PR archived).
    await page.locator(".tabs").getByRole("button", { name: "Topics", exact: true }).click();
    const rows = page.locator(".topics-panel .topic-row");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 1, `${name}: channel Topics shows 1 active topic in #vllm-dev`);
    await rows.first().getByText("Working · @Speed").waitFor();
    await rows.first().getByText("vllm#75219").waitFor();

    // Archive filter lazily loads merged PR, and Saved sub-tab scopes to this channel.
    await page.getByRole("tab", { name: /^Saved/ }).click();
    assert.equal(await page.locator(".topics-panel .saved-row").count(), 1, `${name}: channel Topics Saved tab scopes to #vllm-dev`);
    await page.locator(".topics-panel .saved-row").filter({ hasText: "Saved LoRA finding" }).waitFor();
    await page.getByRole("tab", { name: /^Archive/ }).click();
    await page.locator(".topic-row").filter({ hasText: "Merged cleanup PR" }).waitFor();
    await page.getByRole("tab", { name: /^Active/ }).click();

    // Opening the GitHub PR thread shows PR link & state pill, NOT local todo/in_review/done buttons.
    await rows.first().click();
    await page.locator(".thread-task-card .task-card-github", { hasText: "PR #75219 in GitHub tab" }).waitFor();
    assert.equal(await page.locator(".thread-task-card .status-row").count(), 0, `${name}: GitHub review thread hides local task status pills`);
    assert.equal(await page.locator(".thread-task-card .task-review-actions").count(), 0, `${name}: GitHub review thread hides Done/Needs more work buttons`);

    // Global Topics workspace view (Sidebar on desktop; Home -> Topics on mobile) — no standalone Saved entry.
    if (width >= 760) {
      assert.equal(await page.locator(".sidebar .quick-actions").getByRole("button", { name: /^Saved/ }).count(), 0, "desktop sidebar has no standalone Saved entry");
      await page.locator(".sidebar .quick-actions").getByRole("button", { name: /^Topics/ }).click();
    } else {
      await page.locator(".mobile-bottom-nav").getByRole("button", { name: "Home", exact: true }).click();
      await page.locator(".mobile-topics-entry").getByRole("button", { name: /^Topics/ }).click();
    }
    const dialog = page.getByRole("dialog", { name: "Topics", exact: true });
    await dialog.waitFor();
    if (width >= 760) {
      assert.equal(await dialog.getByRole("navigation", { name: "Workspace views" }).getByRole("button").count(), 4, "WorkspaceSwitcher has 4 streamlined views");
    }
    assert.equal(await dialog.locator(".topic-row").count(), 2, `${name}: global Topics shows both channels`);

    // Global Topics -> Saved tab shows saved messages across all channels, supports search & unsave.
    await dialog.getByRole("tab", { name: /^Saved/ }).click();
    assert.equal(await dialog.locator(".saved-row").count(), 2, `${name}: global Topics Saved tab shows both channels`);
    await dialog.getByRole("searchbox", { name: "Filter topics", exact: true }).fill("checklist");
    assert.equal(await dialog.locator(".saved-row").count(), 1);
    await dialog.getByRole("button", { name: "Clear topic filter", exact: true }).click();
    assert.equal(await dialog.locator(".saved-row").count(), 2);
    await dialog.locator(".saved-row").first().getByRole("button", { name: "Remove saved message", exact: true }).click();
    assert.equal(await dialog.locator(".saved-row").count(), 1, `${name}: unsave removes item cleanly`);
    await dialog.getByRole("tab", { name: /^Active/ }).click();

    // Instant keyword search filters across channels.
    await dialog.getByRole("searchbox", { name: "Filter topics", exact: true }).fill("first-principles");
    assert.equal(await dialog.locator(".topic-row").count(), 1);
    await dialog.getByRole("button", { name: "Clear topic filter", exact: true }).click();
    assert.equal(await dialog.locator(".topic-row").count(), 2);

    // Pin a topic and confirm it calls update_thread_topic and moves into Pinned filter.
    await dialog.getByRole("button", { name: "Pin Task first-principles redesign", exact: true }).click();
    await dialog.getByRole("tab", { name: /^Pinned/ }).click();
    assert.equal(await dialog.locator(".topic-row").count(), 1);
    assert.ok(requests.some(r => r.path === "/api/update_thread_topic" && r.args.threadRootId === designRoot.id && r.args.pinned === true));

    assert.equal(errors.length, 0, errors.join("\n"));
    console.log(`PASS ${name}: Topics workspace, channel tab, pin/search/archive, no composer Flag, decoupled GitHub PR thread`);
    await browser.close();
    browser = null;
  }
} finally {
  await browser?.close();
  for (const client of clients) client.end();
  await new Promise(done => api.close(done));
}
