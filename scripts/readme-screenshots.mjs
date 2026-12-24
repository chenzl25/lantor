// Capture the built app with a sample workspace. The only socket is a local
// EventSource heartbeat. All conversations and GitHub responses are synthetic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

const now = new Date("2026-05-14T10:36:00Z");
const ago = minutes => new Date(+now - minutes * 60_000).toISOString();
// A local JSON map lets maintainers reuse avatars without publishing source images or private seeds.
const cliArgs = process.argv.slice(2);
const useAvatars = cliArgs[0] === "--avatars-stdin";
if (useAvatars) cliArgs.shift();
const avatars = useAvatars ? JSON.parse(readFileSync(0, "utf8")) : {};
function avatar(handle) {
  if (!useAvatars) return "dicebear:dylan:" + handle;
  const spec = avatars[handle];
  assert.ok(/^(?:dicebear:|data:image\/png;base64,)/.test(spec), "Missing or invalid avatar for " + handle);
  return spec;
}

const owner = { display_name: "Dylan", avatar: avatar("Dylan"), description: "" };
const agents = ["Hancock", "Speed", "Theo", "Vegapunk", "Neon", "Pedro", "arch"].map((handle, i) => ({
  id: handle, handle, display_name: handle === "arch" ? "Arch" : handle, avatar: avatar(handle), role: "agent",
  status: i < 2 ? "running" : "idle", runtime: ["codex", "claude", "antigravity"][i % 3],
  model: "", reasoning_effort: "", service_tier: "", description: "",
  workspace_exists: true, workspace_entries: [], subscription_status: null,
}));
const channels = ["trail-map", "api", "design", "ios"].map((name, i) => ({
  id: name, name, kind: "channel", description: i ? "" : "Trail search",
  unread_count: [0, 2, 0, 1][i], github_unread_count: 0,
}));

const messages = [];
function post(minutes, agent, body, root = null, channel = "trail-map") {
  const message = {
    id: "m" + messages.length, seq: messages.length + 1, channel_id: root?.channel_id ?? channel,
    thread_root_id: root?.id ?? null, sender_agent_id: agent, sender_name: agent ?? owner.display_name,
    sender_role: agent ? "agent" : "owner", body, delivery_state: "complete", stream_key: "",
    created_at: ago(minutes), updated_at: ago(minutes), attachments: [], artifacts: [],
  };
  messages.push(message);
  return message;
}

post(46, null, "@Speed How fast is trail search on a phone now? Try the same 10,000 routes as last week.");
post(35, "Speed", [
  "**Search is under 100 ms** on the test phone. We now build the index once when the map opens.",
  "",
  "| Search | Before | Now |",
  "| --- | ---: | ---: |",
  "| First result | 340 ms | 82 ms |",
  "| Next letter | 116 ms | 24 ms |",
  "| Clear filters | 92 ms | 18 ms |",
].join("\n"));
post(28, "Theo", "I checked the map in light and dark mode. The selected trail now stays visible above the results sheet.");
const search = post(18, null, "@Hancock When I type **Pine** quickly, the results sometimes jump back to **Pi**. Can you reproduce it?");
post(7, "Hancock", [
  "**Fixed the race.** The response for `Pi` arrived after `Pine`. Each search now gets an ID so only the latest result updates the map.",
  "",
  "```diff ts path=src/search.ts",
  "@@ -18,4 +18,5 @@",
  " async function search(query: string) {",
  "+  const id = ++latestId;",
  "   const rows = await findTrails(query);",
  "-  showResults(rows);",
  "+  if (id === latestId) showResults(rows);",
  " }",
  "```",
].join("\n"), search);
post(4, "Vegapunk", "**12 tests passed.** The new test returns the two responses in reverse order and checks that Pine Ridge stays first.", search);
post(3, "Hancock", "I also cleared the field before the first request finished. The list stayed empty and the search box kept focus.", search);

const rollout = post(29, null, "@Theo Check the size of the offline map pack.", null, "ios");
const question = post(5, "Theo", "Should offline maps download automatically?", rollout);
const decision = {
  id: "offline", task_number: null, channel_id: "ios", channel_name: "ios",
  thread_root_id: rollout.id, message_id: question.id,
  requester_agent_id: "Theo", requester_handle: "Theo", status: "open", title: question.body,
  context: "The first region takes 84 MB. Downloading it when someone saves a trail would keep the route available without cell service.",
  options: [
    { id: "1", label: "Download on Wi-Fi", detail: "Save the region when a hiker bookmarks a trail.", recommended: true },
    { id: "2", label: "Ask every time", detail: "Show the size before each download." },
    { id: "3", label: "Keep downloads manual", detail: "Add a Save offline button to each trail." },
  ],
  created_at: question.created_at,
};

function topic(root, title, agent, count, minutes, preview) {
  return {
    thread_root_id: root.id, title, channel_id: root.channel_id, channel_name: root.channel_id,
    channel_kind: "channel", pinned: false, is_archived: false, created_at: root.created_at, latest_activity_at: ago(minutes),
    root_preview: root.body, latest_preview: preview, latest_sender_name: agent, latest_sender_role: "agent",
    reply_count: count, agent_unread_count: 0, open_decision_count: 0,
    participants: [{ sender_role: "agent", sender_name: agent, sender_agent_id: agent }],
  };
}

const cache = post(32, null, "@Speed How much faster is the second visit to the same map?", null, "api");
post(22, "Speed", [
  "**All 64 tiles came from disk.** I opened the same route twice on a phone with a slow connection.",
  "",
  "| Map load | First | Repeat |",
  "| --- | ---: | ---: |",
  "| Time | 1.8 s | 96 ms |",
  "| Download | 4.2 MB | 0 B |",
].join("\n"), cache);
post(16, null, "What happens if I switch to airplane mode and reopen the app?", cache);
post(9, "Speed", "The saved route still opens. New areas stay blank until the phone reconnects.", cache);
const legend = post(27, null, "Simplify the map legend.", null, "design");
const design = post(90, null, "Check the contrast of trail markers in dark mode.", null, "design");
const release = post(105, null, "Prepare the beta release.", null, "ios");
const review = {
  id: "check", number: 18, message_id: design.id, channel_id: "design", channel_name: "design",
  title: "Check trail markers in dark mode", status: "in_review", version: 1,
  assignee_id: "Vegapunk", assignee_name: "Vegapunk", created_at: design.created_at, updated_at: ago(16),
};
const cacheTopic = topic(cache, "Route cache on repeat visits", "Speed", 3, 9, "The saved route still opens offline.");
const topics = [
  topic(search, "Out-of-order search results", "Hancock", 3, 3, "Clearing the field works too."),
  { ...topic(rollout, "Offline map downloads", "Theo", 1, 5, question.body), open_decision_count: 1 },
  { ...cacheTopic, agent_unread_count: 2, pinned: true },
  topic(legend, "Map legend on small screens", "Hancock", 3, 6, "Checking the labels in landscape."),
  topic(design, "Trail markers in dark mode", "Vegapunk", 6, 16, "The blue markers pass on both map styles."),
  topic(release, "Beta release checklist", "Speed", 4, 28, "Both builds passed the smoke tests."),
];
const work = [legend, release].map((root, i) => ({
  id: "work" + i, agent_id: agents[i].id, agent_handle: agents[i].handle, channel_id: root.channel_id,
  thread_root_id: root.id, source_message_id: root.id, source_kind: "mention", status: "running",
  run_id: "run" + i, title: i ? "Checking the beta build" : "Map QA",
  created_at: ago(2), updated_at: ago(0),
}));
// The GitHub tab renders the same sample repository without contacting GitHub.
const repository = "trail-labs/trail-map";
const repoUrl = "https://github.com/" + repository;
const login = owner.display_name;
const pulls = [
  [248, "Keep the latest search results on screen", "maya", 48, 12, 3, "success", "stale"],
  [246, "Save map tiles for offline use", "robin", 214, 37, 8, "pending"],
  [243, "Restore route filters after a reload", "jules", 86, 24, 5, "success", "approved"],
  [241, "Improve trail contrast in dark mode", "sam", 62, 19, 4, "success"],
  [239, "Handle interrupted GPX imports", "lee", 132, 46, 6, "failure", "changes"],
  [236, "Show elevation gain in route previews", "maya", 79, 21, 3, "success"],
  [231, "Add keyboard shortcuts to the map", "eli", 109, 17, 4, "success", "approved"],
].map(([number, title, author_login, additions, deletions, changed_files, status, review], i) => {
  const linked = Boolean(review);
  const updated_at = ago([2, 8, 15, 29, 47, 84, 125][i]);
  const head_sha = String(number).padEnd(40, "0");
  const pr = {
    number, title, author_login, updated_at, head_sha, url: repoUrl + "/pull/" + number,
    state: "OPEN", is_draft: false, is_review_requested: true, is_authored: false,
    checks: { status, total: 8, pending: status === "pending" ? 2 : 0, failed: status === "failure" ? 1 : 0,
      failing_checks: status === "failure" ? ["Import tests"] : [] },
    linked_thread_root_id: linked ? "review-" + number : null,
    linked_task_number: linked ? 31 - i : null, linked_task_status: linked ? "in_review" : null,
    linked_assignee_id: linked ? "Hancock" : null, linked_assignee_name: linked ? "Hancock" : null,
    review_anchor_sha: review === "stale" ? "a".repeat(40) : linked ? head_sha : null,
    review_is_stale: review === "stale", review_commits_ahead: review === "stale" ? 2 : null,
  };
  const reviewer = { login: "jo", avatar_url: "" };
  const detail = {
    name_with_owner: repository, kind: "pull", state: "open", number, updated_at, head_sha, is_draft: false,
    author_login, author_avatar_url: "", author_association: "MEMBER", author_orgs: [],
    additions, deletions, changed_files, author_pr_count: 18 + i, author_merged_pr_count: 15 + i,
    review_decision: review === "approved" ? "APPROVED" : review === "changes" ? "CHANGES_REQUESTED" : "REVIEW_REQUIRED",
    approvers: review === "approved" ? [reviewer] : [], changes_requested_by: review === "changes" ? [reviewer] : [],
    reactions: [], comments_count: [5, 2, 3, 1, 7, 2, 3][i], reviews_count: linked ? 1 : 0,
    last_activity_kind: linked && review !== "stale" ? "commented" : "pushed", last_activity_at: updated_at,
    last_activity_author: linked && review !== "stale" ? reviewer.login : author_login,
  };
  return { pr, detail };
});
const binding = {
  channel_id: search.channel_id, repository_id: "trail-map", name_with_owner: repository, url: repoUrl,
  account_login: login, review_login: login, local_path: "", review_queue_synced_at: ago(1), issue_queue_synced_at: ago(1),
};
const overview = {
  account: { login, host: "github.com" }, binding, review_requests: pulls.map(p => p.pr),
  details: pulls.map(p => p.detail), issues: [],
};
const inbox = {
  enabled: true, account_login: login, synced_at: ago(1), bound_repositories: [repository],
  items: overview.review_requests.slice(0, 2).map(({ number, title, url, updated_at }) => ({
    thread_id: String(number), repository, channel_id: search.channel_id, subject_type: "PullRequest",
    reason: "review_requested", unread: true, number, title, url, updated_at,
  })),
};

channels[0].github_unread_from_inbox = true;
channels[0].github_unread_count = inbox.items.length;
const state = {
  db_url: "synthetic://readme", owner_profile: owner, channels, agents, messages,
  channel_message_history: channels.map(c => ({ channel_id: c.id, has_more: false, before_seq: null })),
  channel_members: agents.map(a => ({
    channel_id: search.channel_id, agent_id: a.id, agent_handle: a.handle, agent_display_name: a.display_name,
  })),
  thread_activities: topics.map(t => ({ ...t, unread_count: t.agent_unread_count })),
  thread_topics: topics, decisions: [decision], agent_work_items: work,
  agent_runs: work.map(w => ({ id: w.run_id, agent_id: w.agent_id, status: w.status, started_at: w.created_at })),
  agent_activities: work.map(w => ({
    id: "activity-" + w.id, agent_id: w.agent_id, agent_handle: w.agent_handle, run_id: w.run_id,
    status: "active", kind: "command", phase: "command", title: w.title,
    detail: "", summary: "", metadata: {}, created_at: ago(0),
  })),
  supervisor: { pid: 1, status: "running", updated_at: ago(0) }, ui_event_cursor: 0,
  saved_messages: [], tasks: [review], reminders: [], artifacts: [], dismissed_inbox_items: {}, read_inbox_items: {},
  github_inbox: inbox, launch_agent: { installed: false, loaded: false },
};

const dist = resolve("dist");
await access(join(dist, "index.html"));

// Only serve a heartbeat to EventSource. Intercept all other requests in Playwright.
const stream = createServer((_, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(": ready\n\n");
});
await new Promise(done => stream.listen(0, "127.0.0.1", done));
const origin = "http://127.0.0.1:" + stream.address().port;
async function intercept(route) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== origin) return route.abort();
  const path = url.pathname;
  if (path === "/api/events") return route.continue();
  if (!path.startsWith("/api/")) {
    const file = resolve(dist, path === "/" ? "index.html" : path.slice(1));
    if (!file.startsWith(dist + "/")) return route.abort();
    return route.fulfill({ path: file });
  }
  const args = request.postDataJSON() ?? {};
  const pageOf = rows => ({ messages: rows, has_more: false, next_before_seq: null });
  let json = [];
  switch (path) {
    case "/api/load_github_review_queue":
    case "/api/refresh_github_review_queue": json = overview; break;
    case "/api/load_github_inbox":
    case "/api/refresh_github_inbox": json = inbox; break;
    case "/api/load_github_review_comparisons": json = { repository_id: binding.repository_id, comparisons: [] }; break;
    case "/api/load_github_references": json = { repositories: [binding], items: [] }; break;
    case "/api/bootstrap": json = state; break;
    case "/api/load_ui_state": json = Object.fromEntries(args.scopes.map(k => [k, state[k]])); break;
    case "/api/load_active_topics": json = topics; break;
    case "/api/load_channel_messages": json = pageOf(messages.filter(m => m.channel_id === args.channelId)); break;
    case "/api/load_thread_page":
      json = pageOf(messages.filter(m => m.id === args.threadRootId || m.thread_root_id === args.threadRootId));
      break;
    case "/api/replay_ui_events": json = { cursor: 0, replayGap: false, events: [] }; break;
  }
  return route.fulfill({ json });
}

const captures = new Map();
async function capture(engine, options, run) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({
      ...options, locale: "en-US", timezoneId: "UTC", colorScheme: "light",
      deviceScaleFactor: 2, serviceWorkers: "block", reducedMotion: "reduce",
    });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.clock.setFixedTime(now);
    await page.route("**/*", intercept);
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(".sidebar .workspace").waitFor();
    await page.waitForFunction(count => document.querySelectorAll(".sidebar img.agent-avatar-image").length >= count,
      agents.length + 1);
    await run(page, async (name, selector) => {
      await page.locator(selector).first().waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map(img => img.decode()));
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      const text = await page.evaluate(() => [
        document.body.innerText,
        ...Array.from(document.querySelectorAll("input, textarea"), el => el.value + " " + el.placeholder),
      ].join("\n"));
      assert.doesNotMatch(text, /(?![a-zA-Z])\p{Letter}/u, name + " contains letters outside A-Z and a-z");
      assert.doesNotMatch(text, /\bPro-/i);
      captures.set(name, await page.screenshot({ animations: "disabled" }));
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

try {
  await capture(chromium, { viewport: { width: 1490, height: 990 } }, async (page, save) => {
    const row = page.locator(`.conversation [data-message-id="${search.id}"]`);
    await row.hover();
    await row.getByRole("button", { name: "View replies", exact: true }).click();
    await page.getByRole("button", { name: "Split view", exact: true }).click();
    await page.mouse.move(0, 0);
    await save("workspace", ".thread pre.is-highlighted");
    await page.getByRole("button", { name: "Close thread", exact: true }).click();
    await page.setViewportSize({ width: 1490, height: 1040 });
    await page.locator(".tabs").getByRole("button", { name: /^GitHub/ }).click();
    await page.mouse.move(0, 0);
    await page.locator(".github-pull-card").getByText("Changes requested", { exact: true }).waitFor();
    await page.getByText(pulls.at(-1).pr.title, { exact: true }).waitFor();
    await save("github", ".github-pull-card.stale");
  });
  await capture(webkit, { ...devices["iPhone 13"], viewport: { width: 430, height: 884 } }, async (page, save) => {
    await page.locator(".mobile-topics-entry").getByRole("button", { name: /^Topics/ }).tap();
    await save("mobile-topics", ".topic-row");
    await page.locator(".topic-row").filter({ hasText: cacheTopic.title }).tap();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await save("mobile-thread", ".thread table");
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.locator(".mobile-bottom-nav button").filter({ hasText: "Needs you" }).tap();
    await page.locator(".decision-option").first().tap();
    await page.locator(".decision-note").fill("Let hikers switch this off in Settings.");
    await page.locator(".decision-note").blur();
    await page.locator(".needs-you-panel .mobile-bottom-nav").waitFor();
    await save("mobile-decision", ".decision-send");
  });
} finally {
  stream.closeAllConnections();
  stream.close();
}

// Render the frames separately so none of the app's layout or styles change.
const output = cliArgs[0] ?? "docs/assets";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1700, height: 1200 }, deviceScaleFactor: 2 });
  await page.goto(new URL("./readme-frames.html", import.meta.url).href);
  await mkdir(output, { recursive: true });
  for (const [name, screens] of [
    ["workspace", ["workspace"]],
    ["github", ["github"]],
    ["mobile", ["mobile-topics", "mobile-thread", "mobile-decision"]],
  ]) {
    const images = screens.map(key => ({
      src: "data:image/png;base64," + captures.get(key).toString("base64"),
      dark: key === "mobile-thread",
    }));
    await page.evaluate(async images => {
      const frame = document.getElementById(images.length === 1 ? "mac" : "phone");
      document.body.replaceChildren();
      for (const { src, dark } of images) {
        const node = frame.content.firstElementChild.cloneNode(true);
        node.classList.toggle("dark", dark);
        const img = node.querySelector("img");
        document.body.append(node);
        img.src = src;
        await img.decode();
        img.width = img.naturalWidth / window.devicePixelRatio;
      }
    }, images);
    const path = join(output, "lantor-" + name + ".png");
    await page.locator("body").screenshot({ path, omitBackground: true });
    console.log(path);
  }
} finally {
  await browser.close();
}
