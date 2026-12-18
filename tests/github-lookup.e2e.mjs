// Production App against an isolated API: ad-hoc GitHub PR/Issue lookup and review
// from both a channel's GitHub tab and the global GitHub Inbox (desktop + mobile).
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date().toISOString();
const vllmChannelId = id(1000);
const lantorChannelId = id(1001);
const hancock = {
  id: id(800),
  handle: "Hancock",
  display_name: "Hancock",
  role: "agent",
  status: "idle",
  runtime: "codex",
  model: "gpt-5.6-sol",
  reasoning_effort: "high",
  service_tier: "",
  avatar: "H",
  description: "",
  launch_command: "",
  environment_variables: "",
  working_directory: "",
  workspace_exists: false,
  workspace_memory_path: "",
  workspace_memory_exists: false,
  workspace_entries: [],
  details_loaded: true,
  daily_budget_micros: 0,
  subscription_status: null,
};

const channels = [
  {
    id: vllmChannelId,
    name: "vllm-dev",
    kind: "channel",
    dm_agent_id: null,
    description: "",
    unread_count: 0,
    github_unread_count: 0,
    github_review_synced_at: now,
  },
  {
    id: lantorChannelId,
    name: "lantor-dev",
    kind: "channel",
    dm_agent_id: null,
    description: "",
    unread_count: 0,
    github_unread_count: 0,
    github_review_synced_at: now,
  },
];

const state = {
  db_url: "synthetic://github-lookup",
  web_base_url: null,
  owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels,
  messages: [],
  channel_message_history: channels.map((c) => ({ channel_id: c.id, before_seq: null, has_more: false })),
  agents: [hancock],
  tasks: [],
  channel_members: [
    { channel_id: vllmChannelId, agent_id: hancock.id },
    { channel_id: lantorChannelId, agent_id: hancock.id },
  ],
  thread_activities: [],
  saved_messages: [],
  dismissed_inbox_items: {},
  read_inbox_items: {},
  artifacts: [],
  reminders: [],
  decisions: [],
  agent_runs: [],
  agent_work_items: [],
  agent_activities: [],
  github_inbox: {
    enabled: true,
    account_login: "chenzl25",
    synced_at: now,
    error: null,
    items: [],
    bound_repositories: ["vllm-project/vllm", "chenzl25/lantor"],
  },
  supervisor: { pid: 42, status: "running", updated_at: now, started_at: now, update_waiting_since: null, update_error: "" },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
  ui_event_cursor: 0,
};

let createdThreadRootId = null;
const requests = [];
const clients = new Set();
let cursor = 0;

function makePr71360() {
  return {
    number: 71360,
    title: "[Frontend] Honor startup and gRPC video sampling settings",
    url: "https://github.com/vllm-project/vllm/pull/71360",
    author_login: "krishung5",
    is_draft: false,
    state: "OPEN",
    updated_at: now,
    head_sha: "76748cb62f7653d4c4fa06f88defeca42731fdb0",
    checks: { status: "success", total: 4, pending: 0, failed: 0, failing_checks: [] },
    is_review_requested: false,
    is_authored: false,
    linked_thread_root_id: createdThreadRootId,
    linked_task_id: createdThreadRootId ? id(990) : null,
    linked_task_number: createdThreadRootId ? 171 : null,
    linked_task_status: createdThreadRootId ? "in_progress" : null,
    linked_assignee_id: createdThreadRootId ? hancock.id : null,
    linked_assignee_name: createdThreadRootId ? "Hancock" : null,
    review_anchor_sha: createdThreadRootId ? "76748cb62f7653d4c4fa06f88defeca42731fdb0" : null,
    review_is_stale: false,
    review_commits_ahead: null,
  };
}

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve("dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(resolve("dist") + "/")) { res.writeHead(404).end(); return; }
    try {
      const mime = { html: "text/html", js: "application/javascript", css: "text/css", png: "image/png", woff: "font/woff", woff2: "font/woff2" };
      res.writeHead(200, { "content-type": mime[file.split(".").pop()] || "application/octet-stream" }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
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
  requests.push({ path: url.pathname, args });
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = { ...state, ui_event_cursor: cursor }; break;
    case "/api/load_channel_previews":
    case "/api/load_activity_messages":
    case "/api/load_active_topics":
    case "/api/search_messages": result = []; break;
    case "/api/load_channel_messages":
      result = { messages: state.messages.filter((m) => m.channel_id === args.channelId), next_before_seq: null, has_more: false };
      break;
    case "/api/load_thread_page":
      result = {
        messages: state.messages.filter((m) => m.id === args.threadRootId || m.thread_root_id === args.threadRootId),
        next_before_seq: null,
        has_more: false,
      };
      break;
    case "/api/load_ui_state":
      result = Object.fromEntries((args.scopes || []).map((scope) => [scope, state[scope]]));
      break;
    case "/api/replay_ui_events": result = { cursor, replayGap: false, events: [] }; break;
    case "/api/load_github_references":
      result = {
        repositories: [
          { channel_id: vllmChannelId, name_with_owner: "vllm-project/vllm", reference_alias: "vllm" },
          { channel_id: lantorChannelId, name_with_owner: "chenzl25/lantor", reference_alias: "lantor" },
        ],
        items: [],
      };
      break;
    case "/api/load_github_inbox":
    case "/api/refresh_github_inbox":
      result = state.github_inbox;
      break;
    case "/api/load_github_review_queue":
    case "/api/refresh_github_review_queue": {
      const isVllm = args.channelId === vllmChannelId;
      result = {
        account: { login: "chenzl25", host: "github.com" },
        binding: {
          channel_id: args.channelId,
          repository_id: isVllm ? "R_vllm" : "R_lantor",
          name_with_owner: isVllm ? "vllm-project/vllm" : "chenzl25/lantor",
          url: isVllm ? "https://github.com/vllm-project/vllm" : "https://github.com/chenzl25/lantor",
          local_path: "",
          account_login: "chenzl25",
          review_login: "chenzl25",
          review_queue_synced_at: now,
          issue_queue_synced_at: now,
          created_at: now,
          updated_at: now,
        },
        review_requests: isVllm && createdThreadRootId ? [makePr71360()] : [],
        issues: [],
        details: [],
      };
      break;
    }
    case "/api/lookup_github_resource": {
      const repo = String(args.repository || "").toLowerCase();
      if (repo === "other/unbound" && args.number === 5) {
        result = {
          kind: "pull",
          repository: "other/unbound",
          channel_id: null,
          channel_name: null,
          pull_request: {
            ...makePr71360(),
            number: 5,
            title: "External unbound PR",
            url: "https://github.com/other/unbound/pull/5",
            linked_thread_root_id: null,
          },
          issue: null,
        };
      } else if (args.number === 71360) {
        result = {
          kind: "pull",
          repository: "vllm-project/vllm",
          channel_id: vllmChannelId,
          channel_name: "vllm-dev",
          pull_request: makePr71360(),
          issue: null,
        };
      } else {
        res.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({ error: `${args.repository}#${args.number} was not found on GitHub` }),
        );
        return;
      }
      break;
    }
    case "/api/create_github_review_task": {
      createdThreadRootId = id(5500);
      const msg = {
        id: createdThreadRootId,
        seq: state.messages.length + 1,
        channel_id: args.channelId,
        thread_root_id: null,
        sender_agent_id: null,
        sender_name: "Dylan",
        sender_role: "owner",
        body: `Review this GitHub pull request:\n\n- Title: [Frontend] Honor startup and gRPC video sampling settings\n- Link: <https://github.com/vllm-project/vllm/pull/${args.pullNumber}>`,
        is_task: true,
        thread_followed: true,
        delivery_state: "complete",
        stream_key: "",
        task_number: 171,
        task_status: "in_progress",
        attachments: [],
        artifacts: [],
        created_at: now,
        updated_at: now,
      };
      state.messages.push(msg);
      state.tasks.push({
        id: id(990),
        number: 171,
        message_id: createdThreadRootId,
        channel_id: args.channelId,
        title: "Review vllm-project/vllm#71360: [Frontend] Honor startup and gRPC video sampling settings",
        status: "in_progress",
        version: 1,
        channel_name: "vllm-dev",
        assignee_id: args.agentId,
        assignee_name: "Hancock",
        github_url: `https://github.com/vllm-project/vllm/pull/${args.pullNumber}`,
        created_at: now,
        updated_at: now,
      });
      result = {
        thread_root_id: createdThreadRootId,
        task_id: id(990),
        task_number: 171,
        head_sha: "76748cb62f7653d4c4fa06f88defeca42731fdb0",
        created: true,
      };
      break;
    }
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const baseUrl = `http://127.0.0.1:${api.address().port}`;

async function runCase(label, engine, viewport, isMobile) {
  createdThreadRootId = null;
  state.messages = [];
  state.tasks = [];
  requests.length = 0;

  const browser = await engine.launch();
  try {
    const context = await browser.newContext({
      viewport,
      isMobile,
      hasTouch: isMobile,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    if (isMobile) {
      await page.locator(".sidebar .channel").filter({ hasText: "vllm-dev" }).click();
    }

    // 1. Open channel GitHub tab -> click Review PR -> paste full URL not in personal queue.
    await page.locator(".tabs").getByRole("button", { name: "GitHub", exact: true }).click();
    await page.getByRole("button", { name: "Review PR", exact: true }).click();
    const prSearch = page.getByRole("searchbox", { name: "Search GitHub pull requests" });
    await prSearch.fill("https://github.com/vllm-project/vllm/pull/71360");

    const lookupCard = page.locator(".github-lookup-card");
    await lookupCard.getByText("[Frontend] Honor startup and gRPC video sampling settings").waitFor();
    await lookupCard.getByText("CI passed").waitFor();

    // Unbound repository URL shows clear guidance instead of Review button.
    await prSearch.fill("https://github.com/other/unbound/pull/5");
    await lookupCard.getByText("External unbound PR").waitFor();
    await lookupCard.getByText("No connected channel").waitFor();
    assert.equal(await lookupCard.getByRole("button", { name: "Review with agent" }).count(), 0);

    // 2. Global GitHub Inbox: paste vllm#71360, auto-routes to #vllm-dev and launches standard review dialog.
    if (isMobile) {
      await page.locator(".mobile-bottom-nav").getByRole("button", { name: /^GitHub/ }).click();
    } else {
      await page.locator(".sidebar").getByRole("button", { name: /^GitHub/ }).click();
    }
    const inboxDialog = page.getByRole("dialog", { name: "GitHub notifications" });
    await inboxDialog.waitFor();
    const inboxSearch = inboxDialog.getByRole("searchbox", { name: "Search GitHub notifications" });
    await inboxSearch.fill("vllm#71360");

    const inboxLookup = inboxDialog.locator(".github-lookup-card");
    await inboxLookup.getByText("[Frontend] Honor startup and gRPC video sampling settings").waitFor();
    await inboxLookup.getByText("#vllm-dev").waitFor();
    await inboxLookup.getByRole("button", { name: "Review with agent" }).click();

    const reviewDialog = page.getByRole("dialog", { name: /Review vllm-project\/vllm#71360/ });
    await reviewDialog.waitFor();
    await reviewDialog.locator("textarea").fill("Check video encoder budget with chunked prefill");
    await reviewDialog.getByRole("button", { name: /Start review/i }).click();

    // Creates review task in #vllm-dev with focus and navigates straight into the canonical thread.
    await page.locator(".thread").waitFor();
    const createReq = requests.find((r) => r.path === "/api/create_github_review_task");
    assert.ok(createReq, "create_github_review_task was called");
    assert.equal(createReq.args.channelId, vllmChannelId);
    assert.equal(createReq.args.pullNumber, 71360);
    assert.equal(createReq.args.focus, "Check video encoder budget with chunked prefill");

    assert.deepEqual(errors, [], `unexpected pageerrors: ${errors.join("; ")}`);
    console.log(`PASS ${label}: ad-hoc PR URL lookup in GitHub tab + Global Inbox cross-channel review`);
  } finally {
    await browser.close();
  }
}

try {
  await runCase("desktop", chromium, { width: 1440, height: 900 }, false);
  await runCase("mobile", webkit, { width: 390, height: 844 }, true);
} finally {
  api.close();
}
