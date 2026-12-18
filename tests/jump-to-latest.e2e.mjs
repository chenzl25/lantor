// Production UI against an isolated API: verifies that general thread opens
// (channel, Topics, Live Fleet) settle cleanly at the latest reply even across
// delayed thread page hydration and long content-visibility rows, and that
// clicking "Jump to latest" while actively scrolling with trackpad/touch
// momentum reliably snaps to bottom in both ThreadPanel and Conversation.
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const channelId = id(1000);
const agentId = id(2001);
const start = Date.now() - 120 * 60_000;
let seq = 0;
const makeMsg = (body, extra = {}) => {
  seq += 1;
  const at = new Date(start + seq * 30_000).toISOString();
  return {
    id: id(seq),
    seq,
    channel_id: channelId,
    thread_root_id: null,
    sender_agent_id: null,
    sender_name: "Dylan",
    sender_role: "owner",
    body,
    is_task: false,
    thread_followed: true,
    delivery_state: "complete",
    stream_key: "",
    task_number: null,
    task_status: null,
    attachments: [],
    artifacts: [],
    created_at: at,
    updated_at: at,
    ...extra,
  };
};

const agent = {
  id: agentId,
  handle: "Neon",
  display_name: "Pro-Neon",
  role: "agent",
  status: "running",
  runtime: "antigravity",
  model: "gemini-3",
  reasoning_effort: "high",
  service_tier: "",
  avatar: "N",
  description: "Scroll & runtime verification",
  launch_command: "",
  environment_variables: "",
  working_directory: "",
  workspace_exists: true,
  workspace_memory_path: "",
  workspace_memory_exists: true,
  workspace_entries: [],
  details_loaded: true,
  daily_budget_micros: 0,
  subscription_status: null,
};

// Build 60 top-level channel messages so the channel itself is tall and scrollable.
const channelRoots = [];
for (let i = 0; i < 60; i += 1) {
  channelRoots.push(makeMsg(
    `Channel update #${i}\n\n${"Paragraph filler for realistic row height and content-visibility estimation. ".repeat(4)}`,
  ));
}
const longRoot = channelRoots[58];

// Build 55 tall replies with code blocks so content-visibility height estimates
// differ meaningfully from actual rendered row heights.
const longReplies = [];
for (let i = 0; i < 55; i += 1) {
  const isAgent = i % 2 === 1;
  longReplies.push(makeMsg(
    [
      `Reply #${i} in long thread`,
      "",
      "```ts",
      `export function step_${i}(x: number) {`,
      `  return x + ${i};`,
      "}",
      "```",
      "",
      "Detailed commentary line to ensure rendered row height exceeds 160px intrinsic estimate.",
    ].join("\n"),
    {
      thread_root_id: longRoot.id,
      sender_agent_id: isAgent ? agent.id : null,
      sender_name: isAgent ? "Pro-Neon" : "Dylan",
      sender_role: isAgent ? "agent" : "owner",
    },
  ));
}
const earlyTargetReply = longReplies[5];
const refRoot = makeMsg(`Jump specifically to [[message:${earlyTargetReply.id}]]`);
channelRoots.push(refRoot);

const allMessages = [...channelRoots, ...longReplies];
const latestReply = longReplies.at(-1);

const threadActivity = {
  thread_root_id: longRoot.id,
  channel_id: channelId,
  reply_count: longReplies.length,
  unread_count: 0,
  agent_unread_count: 0,
  first_unread_agent_message_id: null,
  latest_message_id: latestReply.id,
  latest_activity_at: latestReply.created_at,
  participants: [{ sender_role: "agent", sender_name: "Pro-Neon", sender_agent_id: agent.id }],
};

const activeTopics = [
  {
    thread_root_id: longRoot.id,
    channel_id: channelId,
    channel_name: "scroll-lab",
    channel_kind: "channel",
    title: "Long scroll verification topic",
    custom_title: false,
    root_preview: longRoot.body,
    latest_preview: latestReply.body,
    latest_sender_name: latestReply.sender_name,
    latest_sender_role: latestReply.sender_role,
    reply_count: longReplies.length,
    agent_unread_count: 0,
    open_decision_count: 0,
    has_active_work: true,
    created_at: longRoot.created_at,
    latest_activity_at: latestReply.created_at,
    pinned: false,
    archived_at: null,
    is_archived: false,
    participants: threadActivity.participants,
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
];

// Bootstrap carries only the 2 preview replies (like production) so opening the
// thread forces an async load_thread_page that expands scrollHeight dramatically.
const state = {
  db_url: "synthetic://jump-to-latest",
  web_base_url: null,
  owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels: [
    {
      id: channelId,
      name: "scroll-lab",
      kind: "channel",
      dm_agent_id: null,
      description: "",
      unread_count: 0,
      agent_unread_count: 0,
      github_unread_count: 0,
      github_review_synced_at: null,
      latest_message_at: latestReply.created_at,
    },
  ],
  messages: [...channelRoots, ...longReplies.slice(-2)],
  channel_message_history: [{ channel_id: channelId, before_seq: null, has_more: false }],
  agents: [agent],
  channel_members: [{ channel_id: channelId, agent_id: agent.id }],
  tasks: [],
  decisions: [],
  thread_activities: [threadActivity],
  saved_messages: [],
  dismissed_inbox_items: {},
  read_inbox_items: {},
  artifacts: [],
  reminders: [],
  agent_runs: [
    {
      id: id(9001),
      agent_id: agent.id,
      provider: "antigravity",
      status: "running",
      summary: "",
      started_at: new Date(Date.now() - 60_000).toISOString(),
      stopped_at: null,
    },
  ],
  agent_work_items: [
    {
      id: id(9002),
      agent_id: agent.id,
      agent_handle: "Neon",
      agent_display_name: "Pro-Neon",
      channel_id: channelId,
      channel_name: "scroll-lab",
      thread_root_id: longRoot.id,
      source_message_id: longRoot.id,
      task_id: null,
      task_number: null,
      kind: "mention",
      title: "Working on long thread",
      status: "running",
      priority: 80,
      attempt_count: 1,
      last_error: "",
      context: "",
      source_kind: "manual",
      run_id: id(9001),
      created_at: new Date(Date.now() - 60_000).toISOString(),
      started_at: new Date(Date.now() - 60_000).toISOString(),
      finished_at: null,
    },
  ],
  agent_activities: [],
  supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
  ui_event_cursor: 0,
};

let threadPageDelayMs = 120;
const dist = resolve("dist");

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(dist + "/")) {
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
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const args = raw ? JSON.parse(raw) : {};
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap":
      result = state;
      break;
    case "/api/load_channel_previews":
    case "/api/load_activity_messages":
    case "/api/search_messages":
      result = [];
      break;
    case "/api/load_channel_messages":
      result = {
        messages: channelRoots,
        next_before_seq: null,
        has_more: false,
        thread_activities: state.thread_activities,
      };
      break;
    case "/api/load_thread_page": {
      if (threadPageDelayMs > 0) {
        await new Promise((done) => setTimeout(done, threadPageDelayMs));
      }
      const replies = longReplies.filter((m) => m.thread_root_id === args.threadRootId);
      const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
      const newest = replies.slice(-limit);
      const from = newest.length ? Math.min(newest[0].seq, args.sinceSeq ?? Infinity) : Infinity;
      const page = replies.filter((m) => m.seq >= from);
      const oldest = page[0]?.seq ?? null;
      const hasMore = oldest !== null && replies.some((m) => m.seq < oldest);
      result = {
        messages: [allMessages.find((m) => m.id === args.threadRootId), ...page].filter(Boolean),
        next_before_seq: hasMore ? oldest : null,
        has_more: hasMore,
      };
      break;
    }
    case "/api/load_message":
      result = allMessages.find((m) => m.id === args.messageId);
      break;
    case "/api/load_active_topics":
      result = activeTopics;
      break;
    case "/api/load_ui_state":
      result = Object.fromEntries(args.scopes.map((scope) => [scope, state[scope]]));
      break;
    case "/api/replay_ui_events":
      result = { cursor: 0, replayGap: false, events: [] };
      break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;

async function run(engine, name, contextOptions) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const mobile = Boolean(contextOptions.isMobile);

    const distanceFromBottom = (selector) => page.locator(selector).evaluate((el) => (
      el.scrollHeight - el.scrollTop - el.clientHeight
    ));
    const waitAtBottom = async (selector, label) => {
      await page.waitForFunction((sel) => {
        const el = document.querySelector(sel);
        if (!el || el.clientHeight <= 0) return false;
        return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
      }, selector);
      await page.waitForTimeout(180);
      const dist = await distanceFromBottom(selector);
      assert.ok(dist <= 2, `${name}: ${label} should settle at bottom (distance=${dist})`);
    };

    const showChannel = async () => {
      if (mobile) {
        await page.locator(".sidebar .channel").filter({ hasText: "scroll-lab" }).first().click();
      }
      await page.locator(`.conversation [data-message-id="${refRoot.id}"]`).waitFor();
      await waitAtBottom(".conversation .message-list", "initial channel bottom");
    };

    // 1. Opening a thread directly from the channel with delayed page hydration settles at latest reply.
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await showChannel();
    const row = page.locator(`.conversation [data-message-id="${longRoot.id}"]`);
    if (mobile) {
      await row.locator(".thread-reply-summary").first().click();
    } else {
      await row.hover();
      await row.getByRole("button", { name: "View replies", exact: true }).click();
    }
    await page.waitForFunction(() => document.querySelectorAll(".thread .reply-list article[data-message-id]").length >= 50);
    await waitAtBottom(".thread .thread-scroll", "channel-opened thread lands on latest reply");
    assert.equal(await page.locator(".thread-back-to-bottom").count(), 0, `${name}: no Jump to latest button after opening at bottom`);

    // 2. Clicking "Jump to latest" in ThreadPanel WHILE active momentum scroll + upward wheel events are firing.
    await page.locator(".thread .thread-scroll").evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      el.scrollTop = 200;
      el.dispatchEvent(new Event("scroll"));
    });
    const threadJumpBtn = page.locator(".thread-back-to-bottom");
    await threadJumpBtn.waitFor();

    // Start simulated trackpad/touch inertia (upward scroll + wheel ticks for 140ms) right before clicking.
    await page.locator(".thread .thread-scroll").evaluate((el) => {
      let ticks = 0;
      const pushMomentum = () => {
        if (ticks >= 8) return;
        ticks += 1;
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -45, bubbles: true }));
        el.scrollTop = Math.max(0, el.scrollTop - 35);
        el.dispatchEvent(new Event("scroll"));
        requestAnimationFrame(pushMomentum);
      };
      requestAnimationFrame(pushMomentum);
    });
    await threadJumpBtn.click();
    await waitAtBottom(".thread .thread-scroll", "Thread Jump to latest succeeds mid-momentum");
    assert.equal(await threadJumpBtn.count(), 0, `${name}: Thread Jump to latest hides after jumping`);

    // After the guard window expires (~320ms), deliberate upward scrolling detaches follow normally.
    await page.waitForTimeout(360);
    await page.locator(".thread .thread-scroll").evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -140, bubbles: true }));
      el.scrollTop = Math.max(0, el.scrollTop - 600);
      el.dispatchEvent(new Event("scroll"));
    });
    await threadJumpBtn.waitFor();

    // Close thread and return to channel.
    await page.locator(".thread").getByRole("button", { name: "Back to channel", exact: true }).click();
    await page.locator(".thread").waitFor({ state: "detached" });

    // 3. Opening the thread from Topics tab lands on the latest reply (NOT stuck at root message at top).
    await page.locator(".conversation .tabs").getByRole("button", { name: "Topics", exact: true }).click();
    const topicRow = page.locator(".topics-panel .topic-row").filter({ hasText: "Long scroll verification topic" });
    await topicRow.waitFor();
    await topicRow.click();
    await page.waitForFunction(() => document.querySelectorAll(".thread .reply-list article[data-message-id]").length >= 50);
    await waitAtBottom(".thread .thread-scroll", "Topics-opened thread lands on latest reply");
    assert.equal(await page.locator(".thread-back-to-bottom").count(), 0, `${name}: Topics open does not leave Jump to latest visible`);

    // 4. Opening the thread from Live Fleet pill lands on latest reply (NOT yanked to source_message_id root).
    await page.locator(".thread").getByRole("button", { name: "Back to channel", exact: true }).click();
    await page.locator(".thread").waitFor({ state: "detached" });
    await page.locator(".fleet-island-pill").first().click();
    const fleetEntry = page.locator(".fleet-island-popover .fleet-entry-main").filter({ hasText: "@Neon" });
    await fleetEntry.waitFor();
    await fleetEntry.click();
    await page.waitForFunction(() => document.querySelectorAll(".thread .reply-list article[data-message-id]").length >= 50);
    await waitAtBottom(".thread .thread-scroll", "Live Fleet-opened thread lands on latest reply");

    // Return to channel to test Channel "Jump to latest" under momentum + referenced message jump.
    await page.locator(".thread").getByRole("button", { name: "Back to channel", exact: true }).click();
    await page.locator(".thread").waitFor({ state: "detached" });

    // 5. Clicking "Jump to latest" in Channel Conversation WHILE active momentum scroll is running.
    await page.locator(".conversation .message-list").evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -160, bubbles: true }));
      el.scrollTop = 300;
      el.dispatchEvent(new Event("scroll"));
    });
    const channelJumpBtn = page.locator(".message-list-back-to-bottom");
    await channelJumpBtn.waitFor();

    await page.locator(".conversation .message-list").evaluate((el) => {
      let ticks = 0;
      const pushMomentum = () => {
        if (ticks >= 8) return;
        ticks += 1;
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -45, bubbles: true }));
        el.scrollTop = Math.max(0, el.scrollTop - 35);
        el.dispatchEvent(new Event("scroll"));
        requestAnimationFrame(pushMomentum);
      };
      requestAnimationFrame(pushMomentum);
    });
    await channelJumpBtn.click();
    await waitAtBottom(".conversation .message-list", "Channel Jump to latest succeeds mid-momentum");
    assert.equal(await channelJumpBtn.count(), 0, `${name}: Channel Jump to latest hides after jumping`);

    // 6. Specific message reference still focuses the referenced early reply, AND
    // clicking Jump to latest immediately afterward returns cleanly to bottom.
    await page.locator(`.conversation [data-message-id="${refRoot.id}"] .message-reference-card`).click();
    await page.waitForFunction((targetId) => {
      const target = document.querySelector(`.thread [data-message-id="${targetId}"]`);
      const view = document.querySelector(".thread .thread-scroll")?.getBoundingClientRect();
      if (!target || !view) return false;
      const box = target.getBoundingClientRect();
      return box.bottom > view.top && box.top < view.bottom;
    }, earlyTargetReply.id);
    await threadJumpBtn.waitFor();
    await threadJumpBtn.click();
    await waitAtBottom(".thread .thread-scroll", "Jump to latest overrides active message focus cleanly");

    assert.deepEqual(errors, []);
    await context.close();
    return browser.version();
  } finally {
    await browser.close();
  }
}

try {
  const versions = {};
  for (const [name, engine, options] of [
    ["chromium desktop", chromium, { viewport: { width: 1440, height: 900 } }],
    ["webkit desktop", webkit, { viewport: { width: 1440, height: 900 } }],
    ["webkit iPhone", webkit, devices["iPhone 15"]],
  ]) {
    versions[name] = await run(engine, name, options);
  }
  console.log(JSON.stringify({
    versions,
    checks: "channel open settles at latest, Topics open lands at latest, Fleet open lands at latest, Thread Jump to latest mid-momentum, Channel Jump to latest mid-momentum, reference jump keeps focus & Jump to latest overrides focus",
  }));
} finally {
  api.close();
}
