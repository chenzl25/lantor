// Production App against an isolated API: the GitHub panel lists the owner's
// notifications with GitHub's filters and counts, and marks threads read or
// done; a channel bound to a repository shares that unread state in its GitHub
// tab. Run npm run build first. No live workspace data or GitHub account is used.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const channelId = id(1000);
const createdAt = "2026-01-05T09:00:00.000Z";
const root = { id: id(1), seq: 1, channel_id: channelId, thread_root_id: null, sender_agent_id: null, sender_name: "Dylan",
  sender_role: "owner", body: "Review org/repo#101", is_task: false, thread_followed: false, delivery_state: "complete",
  stream_key: "", task_number: null, task_status: null, attachments: [], artifacts: [], created_at: createdAt, updated_at: createdAt };
const reply = { ...root, id: id(2), seq: 2, thread_root_id: root.id, body: "Review notes for the spill sort" };
const agent = { id: id(800), handle: "Speed", display_name: "Speed", role: "agent", status: "idle", runtime: "claude",
  model: "", reasoning_effort: "", service_tier: "", avatar: "S", description: "", launch_command: "", environment_variables: "",
  working_directory: "", workspace_exists: false, workspace_memory_path: "", workspace_memory_exists: false,
  workspace_entries: [], details_loaded: true, daily_budget_micros: 0, subscription_status: null };

const minutesAgo = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const notification = (threadId, reason, unread, extra = {}) => ({
  thread_id: threadId, repository: "org/repo", subject_type: "PullRequest", title: `Pull request ${threadId}`,
  number: Number(threadId), url: `https://github.com/org/repo/pull/${threadId}`, reason, unread,
  updated_at: minutesAgo(Number(threadId) - 100), thread_root_id: null, channel_id: null, ...extra,
});
const initialItems = () => [
  notification("101", "review_requested", true, { title: "Make the spilling sort an external merge sort", thread_root_id: root.id,
    url: "https://github.com/org/repo/pull/101#issuecomment-5" }),
  notification("102", "mention", true, { repository: "org/docs", subject_type: "Issue", title: "Document spilling",
    url: "https://github.com/org/docs/issues/102" }),
  notification("103", "author", false, { title: "An older pull request" }),
  notification("104", "comment", true, { subject_type: "RepositoryAdvisory", number: null, title: "Advisory: pgwire frame",
    url: "https://github.com/org/repo/security" }),
  notification("105", "assign", true, { title: "Assigned pull request" }),
];
const teamMention = notification("100", "team_mention", true, { title: "Team review" });

let state;
let requests = [];
let cursor = 0;
let releaseRefresh = null;
let detailMode = "normal";
let detailRevalidated = false;
const clients = new Set();
const publish = event => { cursor++; for (const client of clients) client.write(`id: ${cursor}\nevent: lantor\ndata: ${JSON.stringify(event)}\n\n`); };
// As the backend counts a bound channel's GitHub unread state.
const channelUnread = () => state.github_inbox.items.filter(entry => entry.unread && entry.repository === "org/repo"
  && (entry.subject_type === "PullRequest" || entry.subject_type === "Issue")).length;
const withChannelCounts = () => {
  if (state.linked) state.channels[0].github_unread_count = channelUnread();
  return state.channels;
};
const pullRequest = (number, title, extra = {}) => ({ number, title, url: `https://github.com/org/repo/pull/${number}`,
  author_login: "alice", is_draft: false, state: "OPEN", updated_at: createdAt, head_sha: `sha${number}`,
  checks: { status: "success", total: 1, pending: 0, failed: 0, failing_checks: [] }, is_review_requested: true, is_authored: false,
  linked_thread_root_id: null, linked_task_id: null, linked_task_number: null, linked_task_status: null, linked_assignee_id: null,
  linked_assignee_name: null, review_anchor_sha: null, review_is_stale: false, review_commits_ahead: null, ...extra });
const issue = (number, title, extra = {}) => ({ number, title, url: `https://github.com/org/repo/issues/${number}`,
  author_login: "grace", assignee_logins: [], labels: [], state: "OPEN", created_at: createdAt, updated_at: createdAt,
  comments_count: 2, is_related: true, linked_thread_root_id: null, linked_task_id: null, linked_task_number: null,
  linked_task_status: null, linked_assignee_id: null, linked_assignee_name: null, ...extra });
const overview = () => ({ account: { login: "octo", host: "github.com" },
  binding: { channel_id: channelId, repository_id: "R_1", name_with_owner: "org/repo", url: "https://github.com/org/repo", local_path: "",
    account_login: "octo", review_login: "octo", review_queue_synced_at: new Date().toISOString(),
    issue_queue_synced_at: new Date().toISOString(), created_at: createdAt, updated_at: createdAt },
  review_requests: [pullRequest(105, "Assigned pull request"), pullRequest(107, "A quiet pull request"),
    ...(state.extraPullRequests ?? [])],
  issues: [issue(106, "Spill files leak")] });

/** `linked`: the channel is bound to org/repo and counts the inbox's unread threads. */
function resetState({ linked = false, holdRefresh = false, inlineDetails = false, swr = false } = {}) {
  const items = initialItems();
  if (linked) {
    items.push(notification("106", "mention", true, { subject_type: "Issue", title: "Spill files leak",
      url: "https://github.com/org/repo/issues/106" }));
    for (const entry of items) if (entry.repository === "org/repo") entry.channel_id = channelId;
    const pr101 = items.find(entry => entry.thread_id === "101");
    if (pr101) {
      pr101.review_channel_id = channelId;
      pr101.review_anchor_sha = "old11112222";
      pr101.linked_task_number = 7;
      pr101.linked_task_status = "in_review";
      pr101.linked_assignee_name = "Speed";
    }
  }
  const fixtures = detailFixtures();
  const seededDetails = inlineDetails ? Object.values(fixtures) : [];
  detailMode = swr ? "swr" : "normal";
  detailRevalidated = false;
  state = { linked, db_url: "synthetic://github-inbox", web_base_url: null, owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
    channels: [{ id: channelId, name: "repo", kind: "channel", dm_agent_id: null, description: "", unread_count: 0, github_unread_count: 0,
      github_unread_from_inbox: linked, github_review_synced_at: null, github_issue_synced_at: null }],
    messages: [root], channel_message_history: [{ channel_id: channelId, before_seq: null, has_more: false }],
    agents: linked ? [agent] : [], tasks: [], channel_members: linked ? [{ channel_id: channelId, agent_id: agent.id }] : [],
    thread_activities: [{ thread_root_id: root.id, channel_id: channelId, reply_count: 1, unread_count: 0, agent_unread_count: 0,
      first_unread_agent_message_id: null, latest_message_id: reply.id, latest_activity_at: createdAt }],
    saved_messages: [], dismissed_inbox_items: {}, read_inbox_items: {}, artifacts: [], reminders: [], agent_runs: [],
    agent_work_items: [], agent_activities: [], supervisor: { pid: null, status: "stopped", updated_at: null },
    launch_agent: { label: "", plist_path: "", installed: false, loaded: false }, ui_event_cursor: 0,
    // Synced long enough ago that opening the panel checks GitHub again.
    github_inbox: { enabled: true, account_login: "octo", synced_at: linked ? new Date().toISOString() : minutesAgo(10), error: null, items,
      repository_filter_mode: "all", hidden_repositories: [], watched_repositories: [],
      bound_repositories: linked ? ["org/repo"] : [],
      ...(seededDetails.length ? { details: seededDetails } : {}) } };
  requests = [];
  releaseRefresh = holdRefresh ? null : "released";
}

const avatarDataUrl = label => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#2563eb"/><text x="16" y="21" font-size="16" text-anchor="middle" fill="#fff">${label}</text></svg>`)}`;
const detailFixtures = () => ({
  "org/repo#101": {
    name_with_owner: "org/repo", number: 101, kind: "pull", state: "open", is_draft: false,
    author_login: "alice", author_avatar_url: avatarDataUrl("A"), author_association: "CONTRIBUTOR",
    author_org: "Acme Corp", author_org_source: "company", author_orgs: ["org", "acme-hq"],
    author_pr_count: 14, author_merged_pr_count: 11,
    additions: 412, deletions: 38, changed_files: 9, head_sha: "new22223333",
    diff_breakdown: {
      files: 9, test_files: 2, test_additions: 90, test_deletions: 2,
      generated_files: 1, generated_additions: 22, generated_deletions: 6,
    },
    review_decision: "APPROVED",
    approvers: [
      { login: "bob", avatar_url: avatarDataUrl("B") },
      { login: "carol", avatar_url: avatarDataUrl("C") },
    ],
    changes_requested_by: [],
    reactions: [{ content: "THUMBS_UP", count: 3 }, { content: "ROCKET", count: 1 }],
    comments_count: 4, reviews_count: 2,
    last_comment_at: minutesAgo(15), last_comment_author: "carol",
    last_activity_kind: "pushed", last_activity_at: minutesAgo(5), last_activity_author: "alice",
    updated_at: minutesAgo(1),
  },
  "org/docs#102": {
    name_with_owner: "org/docs", number: 102, kind: "issue", state: "open", is_draft: false,
    author_login: "eve", author_avatar_url: avatarDataUrl("E"), author_association: "NONE",
    author_org: "", author_org_source: "", author_orgs: [],
    author_pr_count: null, author_merged_pr_count: null, review_decision: "",
    approvers: [], changes_requested_by: [],
    reactions: [{ content: "EYES", count: 2 }],
    comments_count: 1, reviews_count: 0,
    last_comment_at: minutesAgo(30), last_comment_author: "alice",
    last_activity_kind: "commented", last_activity_at: minutesAgo(30), last_activity_author: "alice",
    updated_at: minutesAgo(2),
  },
  "org/repo#103": {
    name_with_owner: "org/repo", number: 103, kind: "pull", state: "merged", is_draft: false,
    author_login: "henry", author_avatar_url: avatarDataUrl("H"), author_association: "MEMBER",
    author_org: "Core Labs", author_org_source: "company", author_orgs: ["core-labs"],
    author_pr_count: 25, author_merged_pr_count: 24,
    additions: 64, deletions: 12, changed_files: 3, head_sha: "merged9999",
    review_decision: "APPROVED",
    approvers: [{ login: "alice", avatar_url: avatarDataUrl("A") }], changes_requested_by: [],
    reactions: [], comments_count: 1, reviews_count: 1,
    last_comment_at: minutesAgo(90), last_comment_author: "alice",
    last_activity_kind: "merged", last_activity_at: minutesAgo(80), last_activity_author: "henry",
    updated_at: minutesAgo(80),
  },
  "org/repo#105": {
    name_with_owner: "org/repo", number: 105, kind: "pull", state: "open", is_draft: false,
    author_login: "frank", author_avatar_url: avatarDataUrl("F"), author_association: "FIRST_TIME_CONTRIBUTOR",
    author_org: "cloud-labs.io", author_org_source: "commit_email", author_orgs: ["cloud-labs"],
    author_pr_count: 1, author_merged_pr_count: 0,
    additions: 1136, deletions: 96, changed_files: 14, head_sha: "sha105",
    review_decision: "CHANGES_REQUESTED",
    approvers: [], changes_requested_by: [{ login: "bob", avatar_url: avatarDataUrl("B") }],
    reactions: [],
    comments_count: 0, reviews_count: 1,
    last_comment_at: minutesAgo(40), last_comment_author: "bob",
    last_activity_kind: "changes_requested", last_activity_at: minutesAgo(40), last_activity_author: "bob",
    updated_at: minutesAgo(5),
  },
  "org/repo#106": {
    name_with_owner: "org/repo", number: 106, kind: "issue", state: "open", is_draft: false,
    author_login: "grace", author_avatar_url: avatarDataUrl("G"), author_association: "MEMBER",
    author_org: "Core Team", author_org_source: "public_org", author_orgs: ["Core Team"],
    author_pr_count: null, author_merged_pr_count: null, review_decision: "",
    approvers: [], changes_requested_by: [],
    reactions: [{ content: "THUMBS_UP", count: 2 }],
    comments_count: 2, reviews_count: 0,
    last_comment_at: minutesAgo(20), last_comment_author: "alice",
    last_activity_kind: "commented", last_activity_at: minutesAgo(20), last_activity_author: "alice",
    updated_at: minutesAgo(6),
  },
  "example-organization/a-repository-with-a-very-long-name-docs#107": {
    name_with_owner: "example-organization/a-repository-with-a-very-long-name-docs", number: 107,
    kind: "pull", state: "open", is_draft: false,
    author_login: "alice", author_avatar_url: avatarDataUrl("A"), author_association: "CONTRIBUTOR",
    author_org: "Acme Corp", author_org_source: "company", author_orgs: ["acme-hq"],
    author_pr_count: 192, author_merged_pr_count: 180,
    additions: 15420, deletions: 12880, changed_files: 120, head_sha: "sha107",
    diff_breakdown: {
      files: 100, test_files: 12, test_additions: 4120, test_deletions: 1680,
      generated_files: 2, generated_additions: 0, generated_deletions: 0,
    },
    review_decision: "CHANGES_REQUESTED",
    approvers: [], changes_requested_by: [{ login: "bob", avatar_url: avatarDataUrl("B") }],
    reactions: [], comments_count: 12, reviews_count: 2,
    last_comment_at: minutesAgo(10), last_comment_author: "bob",
    last_activity_kind: "commented", last_activity_at: minutesAgo(10), last_activity_author: "bob",
    updated_at: minutesAgo(1),
  },
});

const inboxResponse = () => structuredClone(state.github_inbox);
const dist = resolve("dist");
const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(dist + "/")) { res.writeHead(404).end(); return; }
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
  requests.push({ path: url.pathname, args });
  let result = { ok: true };
  const item = () => state.github_inbox.items.find(entry => entry.thread_id === args.threadId);
  switch (url.pathname) {
    case "/api/bootstrap": withChannelCounts(); result = { ...state, ui_event_cursor: cursor }; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages": result = []; break;
    case "/api/load_channel_messages": result = { messages: [root], next_before_seq: null, has_more: false, thread_activities: state.thread_activities }; break;
    case "/api/load_thread_page": result = { messages: [root, reply], next_before_seq: null, has_more: false }; break;
    case "/api/load_message": result = [root, reply].find(m => m.id === args.messageId); break;
    case "/api/load_ui_state": withChannelCounts(); result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope]])); break;
    case "/api/replay_ui_events": result = { cursor, replayGap: false, events: [] }; break;
    case "/api/load_github_review_queue": case "/api/refresh_github_review_queue": case "/api/refresh_github_issue_queue":
      result = overview(); break;
    case "/api/load_github_review_comparisons": result = { repository_id: "R_1", comparisons: [] }; break;
    case "/api/mark_github_inbox_repository_read":
      for (const entry of state.github_inbox.items) {
        if (entry.repository === args.repository && (entry.subject_type === "PullRequest" || entry.subject_type === "Issue")) entry.unread = false;
      }
      publish({ type: "refresh", reason: "github_inbox_updated" });
      result = inboxResponse();
      break;
    case "/api/update_github_inbox_preferences":
      state.github_inbox.repository_filter_mode = args.repositoryFilterMode === "watched" ? "watched" : "all";
      state.github_inbox.hidden_repositories = Array.isArray(args.hiddenRepositories) ? [...args.hiddenRepositories] : [];
      state.github_inbox.watched_repositories = Array.isArray(args.watchedRepositories) ? [...args.watchedRepositories] : [];
      publish({ type: "refresh", reason: "github_inbox_updated" });
      result = inboxResponse();
      break;
    case "/api/create_github_review_task":
      result = { thread_root_id: root.id, task_id: id(900), task_number: 7, head_sha: `sha${args.pullNumber}`, created: true };
      break;
    case "/api/rereview_github_pull_request": {
      const target = state.github_inbox.items.find(entry => entry.repository === "org/repo" && entry.number === args.pullNumber);
      const previousHeadSha = target?.review_anchor_sha ?? "old11112222";
      const nextHeadSha = "new22223333";
      if (target) {
        target.review_anchor_sha = nextHeadSha;
        target.linked_task_status = "in_progress";
      }
      publish({ type: "refresh", reason: "github_review_task_reanchored" });
      result = {
        thread_root_id: root.id,
        task_id: id(900),
        task_number: 7,
        previous_head_sha: previousHeadSha,
        head_sha: nextHeadSha,
        commits_ahead: 2,
      };
      break;
    }
    case "/api/load_github_references": result = { repositories: [], items: [] }; break;
    case "/api/lookup_github_references":
      result = { error: null, items: args.references.filter(ref => ref.number === 101).map(ref => ({ name_with_owner: ref.nameWithOwner,
        number: ref.number, kind: "pull", title: "Make the spilling sort an external merge sort", url: "https://github.com/org/repo/pull/101",
        state: "open", state_reason: "", is_draft: false, checks_status: "success", updated_at: createdAt })) };
      break;
    case "/api/lookup_github_inbox_details": {
      const fixtures = detailFixtures();
      if (detailMode === "swr" && !detailRevalidated) {
        const items = (args.items ?? [])
          .map(entry => {
            const base = fixtures[`${entry.nameWithOwner.toLowerCase()}#${entry.number}`];
            if (!base) return null;
            return base.number === 101
              ? { ...base, review_decision: "", approvers: [], stale: true }
              : base;
          })
          .filter(Boolean);
        result = { error: null, items, revalidating: true };
        detailRevalidated = true;
        setTimeout(() => {
          state.github_inbox.details = Object.values(detailFixtures());
          publish({ type: "refresh", reason: "github_inbox_details_updated" });
        }, 80);
        break;
      }
      result = {
        error: null,
        items: (args.items ?? [])
          .map(entry => fixtures[`${entry.nameWithOwner.toLowerCase()}#${entry.number}`])
          .filter(Boolean),
      };
      break;
    }
    case "/api/refresh_github_inbox":
      // Hold until the test has checked the cached threads first.
      await new Promise(done => {
        if (releaseRefresh === "released") done();
        else releaseRefresh = done;
      });
      if (!state.github_inbox.items.some(entry => entry.thread_id === teamMention.thread_id)) state.github_inbox.items.push(teamMention);
      // As the backend lists them: newest first.
      state.github_inbox.items.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
      state.github_inbox.synced_at = new Date().toISOString();
      result = inboxResponse();
      break;
    case "/api/mark_github_inbox_read":
      item().unread = false;
      publish({ type: "refresh", reason: "github_inbox_updated" });
      result = inboxResponse();
      break;
    case "/api/mark_github_inbox_done":
      if (args.threadId === "105") {
        // GitHub refuses: the row comes back with the error.
        await new Promise(done => setTimeout(done, 150));
        // As web.rs answers a failed operation.
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, message: "GitHub CLI request failed: HTTP 403" }));
        return;
      }
      state.github_inbox.items = state.github_inbox.items.filter(entry => entry.thread_id !== args.threadId);
      result = inboxResponse();
      break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});
await new Promise(done => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;
const calls = path => requests.filter(r => r.path === path).map(r => r.args);

async function run(engine, name, contextOptions) {
  resetState({ holdRefresh: true });
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      window.__opened = [];
      window.open = url => { window.__opened.push(String(url)); return null; };
    });
    const mobile = Boolean(contextOptions.isMobile);
    await page.goto(origin);
    // The sidebar, or the bottom bar on phones, counts unread threads before
    // the panel opens.
    const entry = mobile
      ? page.getByRole("navigation", { name: "Primary mobile navigation" }).getByRole("button", { name: /GitHub/ })
      : page.locator(".quick-actions").getByRole("button", { name: /GitHub/ });
    await entry.filter({ hasText: "4" }).waitFor();
    await entry.click();
    const panel = page.getByRole("dialog", { name: "GitHub notifications" });
    await panel.waitFor();
    if (mobile) await page.locator(".mobile-bottom-nav button.active", { hasText: "GitHub" }).waitFor();
    const rows = panel.locator(".github-inbox-row");
    const visibleIds = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.threadId));
    // Cached threads show at once, newest first as on GitHub; the stale
    // cache is checked again.
    assert.deepEqual(await visibleIds(), ["101", "102", "103", "104", "105"], `${name}: cached threads, newest first`);
    if (typeof releaseRefresh === "function") releaseRefresh();
    releaseRefresh = "released";
    await panel.locator('.github-inbox-row[data-thread-id="100"]').waitFor();
    assert.deepEqual(await visibleIds(), ["100", "101", "102", "103", "104", "105"], `${name}: a new thread on top`);
    assert.equal(calls("/api/refresh_github_inbox").length, 1, `${name}: opening a stale inbox checks GitHub once`);
    await panel.getByText("@octo · 5 unread").waitFor();

    // GitHub's filters, each with its unread count.
    const tab = label => panel.getByRole("tab", { name: new RegExp(`^${label}`) });
    const tabCounts = await panel.getByRole("tab").evaluateAll(nodes => nodes.map(node => node.textContent));
    assert.deepEqual(tabCounts, ["Participating5", "Review requested1", "Assigned1", "Mentioned1", "Team mentioned1"], name);
    await tab("Review requested").click();
    assert.deepEqual(await visibleIds(), ["101"], `${name}: review requests only`);
    // The pull request shows its state from the reference lookup and rich
    // metadata (author, repo PR count, approvals, reactions, recent activity).
    const row101 = panel.locator('.github-inbox-row[data-thread-id="101"]');
    await row101.locator('.github-reference[data-status="open"]').waitFor();
    await row101.locator(".github-inbox-author", { hasText: "@alice" }).waitFor();
    const row101Org = row101.locator(".github-inbox-author-org", { hasText: "Acme Corp" });
    await row101Org.waitFor();
    assert.ok((await row101Org.getAttribute("title"))?.includes("GitHub profile company"), name);
    await row101.locator(".github-inbox-pr-count", { hasText: "14 PRs" }).waitFor();
    await row101.locator(".github-inbox-diff-add", { hasText: "+412" }).waitFor();
    await row101.locator(".github-inbox-diff-del", { hasText: "-38" }).waitFor();
    await row101.locator(".github-inbox-diff-files", { hasText: "9 files" }).waitFor();
    const code101 = row101.locator(".github-inbox-diff-code");
    await code101.locator(".github-inbox-diff-add", { hasText: "+300" }).waitFor();
    await code101.locator(".github-inbox-diff-del", { hasText: "-30" }).waitFor();
    assert.match(
      await row101.locator(".github-inbox-diff").getAttribute("title") ?? "",
      /Tests: \+90 \/ -2 in 2 files/,
      `${name}: diff tooltip splits out test lines`,
    );
    await row101.locator(".github-inbox-review-badge.approved", { hasText: "2 approved" }).waitFor();
    await row101.locator(".github-inbox-reaction", { hasText: "👍" }).filter({ hasText: "3" }).waitFor();
    await row101.locator(".github-inbox-activity", { hasText: "@carol" }).waitFor();
    await row101.locator(".github-inbox-activity-event", { hasText: "pushed" }).waitFor();
    await tab("Participating").click();
    const row102 = panel.locator('.github-inbox-row[data-thread-id="102"]');
    await row102.locator(".github-inbox-author", { hasText: "@eve" }).waitFor();
    assert.equal(await row102.locator(".github-inbox-author-org").count(), 0, `${name}: omits empty org badge`);
    assert.equal(await row102.locator(".github-inbox-diff").count(), 0, `${name}: omits PR diff stats on issues`);
    const row105 = panel.locator('.github-inbox-row[data-thread-id="105"]');
    await row105.locator(".github-inbox-author-org", { hasText: "cloud-labs.io" }).waitFor();
    await row105.locator(".github-inbox-pr-count.first-time", { hasText: "1st PR" }).waitFor();
    await row105.locator(".github-inbox-diff-add", { hasText: "+1,136" }).waitFor();
    await row105.locator(".github-inbox-diff-del", { hasText: "-96" }).waitFor();
    assert.equal(await row105.locator(".github-inbox-diff-code").count(), 0, `${name}: no code line without a split`);
    await row105.locator(".github-inbox-review-badge.changes", { hasText: "Changes requested" }).waitFor();
    // Desktop renders aligned table columns under a sticky header; phones hide
    // the header and stack cleanly without horizontal overflow.
    const tableMetrics = await panel.evaluate(node => {
      const list = node.querySelector(".github-inbox-list");
      const head = node.querySelector(".github-inbox-table-head");
      const listBox = list.getBoundingClientRect();
      const headVisible = getComputedStyle(head).display !== "none";
      const rows = [...node.querySelectorAll(".github-inbox-row")];
      const cols = ["diff", "author", "review", "activity", "lantor", "updated"]
        .map(col => {
          const th = head.querySelector(`.github-inbox-th-${col}`);
          if (!th || getComputedStyle(th).display === "none") return null;
          const thBox = th.getBoundingClientRect();
          const boxes = rows.map(row => row.querySelector(`.github-inbox-cell-${col}`).getBoundingClientRect());
          return {
            col,
            thLeft: thBox.left,
            maxDeltaFromHeader: Math.max(...boxes.map(box => Math.abs(box.left - thBox.left))),
            maxRightOverflow: Math.max(...boxes.map(box => box.right - listBox.right)),
          };
        })
        .filter(Boolean);
      const badgeOverflow = Math.max(
        0,
        ...[...node.querySelectorAll(".github-inbox-review-badge")].map(
          badge => badge.getBoundingClientRect().right - badge.parentElement.getBoundingClientRect().right,
        ),
      );
      return {
        headVisible,
        cols,
        badgeOverflow,
        pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    if (mobile) {
      assert.equal(tableMetrics.headVisible, false, `${name}: mobile hides table column header`);
      assert.ok(tableMetrics.pageOverflowX <= 0, `${name}: mobile has no horizontal overflow (${tableMetrics.pageOverflowX})`);
    } else {
      assert.equal(tableMetrics.headVisible, true, `${name}: desktop shows table column header`);
      assert.deepEqual(tableMetrics.cols.map(col => col.col), ["diff", "author", "review", "lantor", "updated"], `${name}: full-viewport 1280px desktop columns fit Diff alongside Lantor`);
      for (const col of tableMetrics.cols) {
        assert.ok(col.maxDeltaFromHeader <= 1, `${name}: ${col.col} cells align with header (${col.maxDeltaFromHeader}px)`);
        assert.ok(col.maxRightOverflow <= 1, `${name}: ${col.col} stays inside table (${col.maxRightOverflow}px)`);
      }
      assert.ok(tableMetrics.badgeOverflow <= 1, `${name}: review badges fit inside column (${tableMetrics.badgeOverflow}px)`);
    }
    // One repository: the rail lists them beside the list; phones use a menu.
    const repositories = panel.getByRole("group", { name: "Repositories" });
    if (mobile) await panel.getByRole("combobox", { name: "Repository" }).selectOption("org/docs");
    else await repositories.getByRole("button", { name: /^org\/docs/ }).click();
    assert.deepEqual(await visibleIds(), ["102"], `${name}: one repository`);

    // Search narrows by title, author, organization, #number, and qualifiers;
    // Escape clears search first before closing the dialog.
    const searchInput = panel.getByRole("searchbox", { name: "Search GitHub notifications" });
    await searchInput.fill("Acme Corp");
    assert.deepEqual(await visibleIds(), [], `${name}: org/docs has no Acme Corp match`);
    // Cross-filter discovery offers to widen scope when matches exist elsewhere.
    await panel.getByRole("button", { name: "Show all 1 match" }).click();
    assert.deepEqual(await visibleIds(), ["101"], `${name}: widening search scope finds #101`);
    await searchInput.fill("spilling is:open");
    assert.deepEqual(await visibleIds(), ["101", "102"], `${name}: multi-word + qualifier search`);
    assert.equal(await panel.locator('.github-inbox-row[data-thread-id="101"] mark.github-inbox-match').count(), 1, `${name}: highlights search term in title`);
    await searchInput.focus();
    await page.keyboard.press("Escape");
    assert.equal(await searchInput.inputValue(), "", `${name}: Escape clears search without closing panel`);
    assert.equal(await panel.isVisible(), true, `${name}: panel stays open after Escape clears search`);

    // Open only hides merged/closed threads, and type filter narrows PRs vs Issues.
    const openOnly = panel.getByRole("button", { name: "Open only" });
    await openOnly.click();
    assert.deepEqual(await visibleIds(), ["100", "101", "102", "104", "105"], `${name}: Open only hides merged #103`);
    await panel.getByRole("group", { name: "Filter by type" }).getByRole("button", { name: "Issues" }).click();
    assert.deepEqual(await visibleIds(), ["102"], `${name}: Issues filter narrows to issues`);
    await panel.getByRole("button", { name: "Reset" }).click();
    assert.deepEqual(await visibleIds(), ["100", "101", "102", "103", "104", "105"], `${name}: Reset restores full view`);

    if (!mobile) {
      // Desktop keyboard navigation: `/` focuses search, ArrowDown/j moves selection.
      await page.keyboard.press("/");
      assert.equal(await searchInput.evaluate(el => document.activeElement === el), true, `${name}: / focuses search`);
      await searchInput.fill("#105");
      assert.deepEqual(await visibleIds(), ["105"], `${name}: #number search finds #105`);
      await page.keyboard.press("ArrowDown");
      await panel.locator('.github-inbox-row.selected[data-thread-id="105"]').waitFor();
      await panel.getByRole("button", { name: "Clear search" }).click();
    }

    // Opening a thread opens GitHub at the latest comment and marks it read
    // there; it keeps its place until the panel opens again.
    await panel.locator('.github-inbox-row[data-thread-id="101"] h3').click();
    await panel.locator('.github-inbox-row[data-thread-id="101"]:not(.unread)').waitFor();
    assert.deepEqual(await page.evaluate(() => window.__opened), ["https://github.com/org/repo/pull/101#issuecomment-5"], name);
    assert.deepEqual(calls("/api/mark_github_inbox_read"), [{ threadId: "101" }], name);
    await panel.getByText("@octo · 4 unread").waitFor();
    await entry.filter({ hasText: "4" }).waitFor({ state: "attached" });
    assert.deepEqual(await visibleIds(), ["100", "101", "102", "103", "104", "105"], `${name}: a read row stays put`);
    // One action per row: Done. Opening a thread is what marks it read.
    assert.equal(await rows.getByRole("button", { name: "Mark as read" }).count(), 0, name);

    // Done hides a thread; a refused write brings it back with the error.
    await panel.locator('.github-inbox-row[data-thread-id="102"]').getByRole("button", { name: "Done" }).click();
    await panel.locator('.github-inbox-row[data-thread-id="102"]').waitFor({ state: "detached" });
    await panel.locator('.github-inbox-row[data-thread-id="105"]').getByRole("button", { name: "Done" }).click();
    await panel.locator('.github-inbox-row[data-thread-id="105"]').waitFor({ state: "detached" });
    await panel.getByRole("alert").filter({ hasText: "HTTP 403" }).waitFor();
    await panel.locator('.github-inbox-row[data-thread-id="105"].unread').waitFor();
    assert.deepEqual(calls("/api/mark_github_inbox_done"), [{ threadId: "102" }, { threadId: "105" }], name);


    // Opened again, read threads are still in place until they are done.
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    await entry.click();
    await panel.waitFor();
    assert.deepEqual(await visibleIds(), ["100", "101", "103", "104", "105"], `${name}: reopened, newest first`);

    // Unread only; a thread read meanwhile stays until the view is turned off.
    const unreadOnly = panel.getByRole("button", { name: "Unread only" });
    await unreadOnly.click();
    assert.deepEqual(await visibleIds(), ["100", "104", "105"], `${name}: unread only`);
    await panel.locator('.github-inbox-row[data-thread-id="104"] h3').click();
    await panel.locator('.github-inbox-row[data-thread-id="104"]:not(.unread)').waitFor();
    assert.deepEqual(await visibleIds(), ["100", "104", "105"], `${name}: a row read here stays`);
    await unreadOnly.click();
    await unreadOnly.click();
    assert.deepEqual(await visibleIds(), ["100", "105"], `${name}: unread only again`);
    await unreadOnly.click();

    // A pull request with a Lantor review thread opens it.
    await panel.locator('.github-inbox-row[data-thread-id="101"]').getByRole("button", { name: "Open thread" }).click();
    await panel.waitFor({ state: "detached" });
    await page.locator(`.thread [data-message-id="${reply.id}"]`).waitFor();
    assert.deepEqual(errors, []);
    console.log(`ok - ${name}`);
  } finally {
    await browser.close();
  }
}

async function openInbox(page, mobile) {
  if (mobile) {
    await page.getByRole("navigation", { name: "Primary mobile navigation" }).getByRole("button", { name: /GitHub/ }).click();
  } else {
    await page.locator(".quick-actions").getByRole("button", { name: /GitHub/ }).click();
  }
  const panel = page.getByRole("dialog", { name: "GitHub notifications" });
  await panel.waitFor();
  return panel;
}

/** Whether taps 20px above, at and below the link's middle land on it. */
async function tapArea(link) {
  return link.evaluate(node => {
    node.scrollIntoView({ block: "center" });
    const box = node.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
    return [y - 20, y, y + 20].map(at => node.contains(document.elementFromPoint(x, at)));
  });
}

// The channel bound to org/repo: its GitHub tab counts the inbox's unread
// threads there, the inbox links to it, and either side reads them on GitHub.
async function runLinked(engine, name, contextOptions) {
  resetState({ linked: true });
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      window.__opened = [];
      window.open = url => { window.__opened.push(String(url)); return null; };
    });
    const mobile = Boolean(contextOptions.isMobile);
    await page.goto(origin);

    // Inbox rows in the bound repository name the channel; pull requests
    // without a Lantor thread can go to an agent.
    let panel = await openInbox(page, mobile);
    const inboxRow = threadId => panel.locator(`.github-inbox-row[data-thread-id="${threadId}"]`);
    await inboxRow("106").getByRole("button", { name: "repo" }).waitFor();
    assert.equal(await inboxRow("102").locator(".github-inbox-channel").count(), 0, `${name}: org/docs has no channel`);
    assert.equal(await inboxRow("104").locator(".github-inbox-channel").count(), 0, `${name}: the tab lists no advisories`);
    assert.equal(await inboxRow("101").getByRole("button", { name: "Review with agent" }).count(), 0, `${name}: reviewed already`);
    // A finished review task does not mean the pull request is settled, so the
    // button only opens the thread; the task stays in its tooltip.
    const thread101 = inboxRow("101").locator(".github-inbox-cell-lantor .github-inbox-thread");
    await thread101.filter({ hasText: "Open thread" }).waitFor();
    assert.equal(await thread101.getAttribute("title"), "Open Lantor thread · Task #7 · in review · Speed", `${name}: task in the tooltip`);
    assert.equal(await thread101.filter({ hasText: "Task #7" }).count(), 0, `${name}: task status is not the label`);
    await inboxRow("101").locator(".github-inbox-cell-lantor .github-inbox-rereview", { hasText: "Re-review" }).filter({ hasText: "New" }).waitFor();
    await inboxRow("103").locator(".github-inbox-author", { hasText: "@henry" }).waitFor();
    assert.equal(await inboxRow("103").getByRole("button", { name: "Review with agent" }).count(), 0, `${name}: merged PR hides Review with agent`);
    assert.equal(await inboxRow("103").getByRole("button", { name: "Re-review" }).count(), 0, `${name}: merged PR hides Re-review`);
    await inboxRow("105").locator(".github-inbox-cell-lantor").getByRole("button", { name: "Review with agent" }).waitFor();
    if (!mobile) {
      // Clicking empty space inside the dedicated Lantor action column must not open GitHub or mark read.
      await inboxRow("103").locator(".github-inbox-cell-lantor").click({ position: { x: 8, y: 8 } });
      assert.deepEqual(await page.evaluate(() => window.__opened), [], `${name}: Lantor column click does not open GitHub`);
      const lantorBtnBox = await inboxRow("105").locator(".github-inbox-cell-lantor .github-inbox-review").boundingBox();
      assert.ok(lantorBtnBox && lantorBtnBox.height >= 28, `${name}: desktop Lantor button is at least 28px tall (${lantorBtnBox?.height}px)`);
    }
    if (mobile) {
      // A tap just above or below a link still hits it, not the row that
      // would open GitHub and mark the thread read.
      for (const link of [inboxRow("105").getByRole("button", { name: "Review with agent" }),
        inboxRow("101").getByRole("button", { name: "Re-review" }),
        inboxRow("101").getByRole("button", { name: "Open thread" }), inboxRow("106").getByRole("button", { name: "repo" })]) {
        assert.ok((await tapArea(link)).every(Boolean), `${name}: a 44px tall tap area`);
      }
      // Mobile cards anchor compact ~30px Lantor actions on one footer row below metadata,
      // and pair Review + Diff side-by-side on one row.
      const row101 = inboxRow("101");
      const [rereviewBox, threadBox, authorBox, reviewBox, diffBox] = await Promise.all([
        row101.locator(".github-inbox-cell-lantor .github-inbox-rereview").boundingBox(),
        row101.locator(".github-inbox-cell-lantor .github-inbox-thread").boundingBox(),
        row101.locator(".github-inbox-cell-author").boundingBox(),
        row101.locator(".github-inbox-cell-review").boundingBox(),
        row101.locator(".github-inbox-cell-diff").boundingBox(),
      ]);
      assert.ok(rereviewBox && threadBox && authorBox && reviewBox && diffBox, `${name}: mobile row 101 boxes present`);
      assert.ok(rereviewBox.height >= 28 && rereviewBox.height <= 34, `${name}: mobile Lantor button stays visually compact (${rereviewBox.height}px)`);
      assert.ok(Math.abs(rereviewBox.y - threadBox.y) < 4, `${name}: mobile Lantor buttons stay on one single row`);
      assert.ok(rereviewBox.y > authorBox.y && rereviewBox.y > diffBox.y, `${name}: mobile Lantor footer sits below metadata`);
      assert.ok(Math.abs(reviewBox.y - diffBox.y) < 4, `${name}: mobile Review and Diff share one row`);
    }

    // The channel chip opens the channel's GitHub tab at that thread.
    await inboxRow("106").getByRole("button", { name: "repo" }).click();
    await panel.waitFor({ state: "detached" });
    const githubTab = page.locator(".tabs button", { hasText: "GitHub" });
    await githubTab.locator(".tab-unread-badge", { hasText: "3" }).waitFor();
    const notificationsTab = page.getByRole("tab", { name: /^Notifications/ });
    assert.equal(await notificationsTab.getAttribute("aria-selected"), "true", `${name}: opens Notifications`);
    const list = page.locator(".github-notification-list");
    await list.locator('.github-inbox-row.highlighted[data-thread-id="106"]').waitFor();
    // Pull requests and issues of org/repo; not its advisory, not org/docs.
    assert.deepEqual(await list.locator(".github-inbox-row").evaluateAll(nodes => nodes.map(node => node.dataset.threadId)),
      ["101", "103", "105", "106"], `${name}: newest first`);
    // Rich details and stale review actions also render in the channel's Notifications tab, even when a PR is not in review_requests.
    const channelRow101 = list.locator('.github-inbox-row[data-thread-id="101"]');
    await channelRow101.locator(".github-inbox-review-badge.approved", { hasText: "2 approved" }).waitFor();
    await channelRow101.locator(".github-inbox-cell-lantor .github-inbox-thread", { hasText: "Open thread" }).waitFor();
    await channelRow101.locator(".github-inbox-cell-lantor .github-inbox-rereview", { hasText: "Re-review" }).filter({ hasText: "New" }).waitFor();
    const notifSearch = page.getByRole("searchbox", { name: "Search GitHub notifications" });
    await notifSearch.fill("Acme Corp");
    assert.deepEqual(
      await list.locator(".github-inbox-row").evaluateAll(nodes => nodes.map(node => node.dataset.threadId)),
      ["101"],
      `${name}: channel Notifications tab searches by author org`,
    );
    await page.getByRole("button", { name: "Clear search" }).click();
    assert.equal(await list.locator(".github-inbox-row").count(), 4, `${name}: clearing Notifications search restores list`);
    // Channel Notifications tab shares the modal's type filter pills.
    await page.getByRole("group", { name: "Filter notifications by type" }).getByRole("button", { name: "Issues" }).click();
    assert.deepEqual(
      await list.locator(".github-inbox-row").evaluateAll(nodes => nodes.map(node => node.dataset.threadId)),
      ["106"],
      `${name}: channel Notifications Issues type filter`,
    );
    await page.getByRole("group", { name: "Filter notifications by type" }).getByRole("button", { name: "All" }).click();
    assert.equal(await list.locator(".github-inbox-row").count(), 4, `${name}: All restores channel notifications`);

    // Pull requests tab uses the same unified table, qualifier search, and rich details; opening reads it on GitHub.
    await page.getByRole("tab", { name: /^Pull requests/ }).click();
    const resourceTabsBox = await page.locator(".github-resource-tabs").boundingBox();
    assert.ok(resourceTabsBox && resourceTabsBox.height >= 36, `${name}: resource tabs keep full height (${resourceTabsBox?.height}px)`);
    const card = page.locator(".github-pull-card", { hasText: "Assigned pull request" });
    await card.locator("mark.notification", { hasText: "assigned" }).waitFor();
    await card.locator(".github-inbox-author", { hasText: "@frank" }).waitFor();
    await card.locator(".github-inbox-author-org", { hasText: "cloud-labs.io" }).waitFor();
    await card.locator(".github-inbox-pr-count.first-time", { hasText: "1st PR" }).waitFor();
    await card.locator(".github-inbox-diff-add", { hasText: "+1,136" }).waitFor();
    await card.locator(".github-inbox-diff-del", { hasText: "-96" }).waitFor();
    await card.locator(".github-inbox-diff-files", { hasText: "14 files" }).waitFor();
    await card.locator(".github-inbox-review-badge.changes", { hasText: "Changes requested" }).waitFor();
    if (!mobile) {
      const pullTable = await page.locator(".github-pull-list").evaluate(listNode => {
        const head = listNode.querySelector(".github-inbox-table-head");
        const rows = [...listNode.querySelectorAll(".github-inbox-row")];
        const cols = ["diff", "author", "review", "lantor", "updated"]
          .map(col => {
            const th = head.querySelector(`.github-inbox-th-${col}`);
            if (!th || getComputedStyle(th).display === "none") return null;
            const thBox = th.getBoundingClientRect();
            const boxes = rows.map(row => row.querySelector(`.github-inbox-cell-${col}`).getBoundingClientRect());
            return { col, maxDelta: Math.max(...boxes.map(box => Math.abs(box.left - thBox.left))) };
          })
          .filter(Boolean);
        return { headVisible: getComputedStyle(head).display !== "none", cols };
      });
      assert.equal(pullTable.headVisible, true, `${name}: PR tab shows unified table header`);
      assert.ok(pullTable.cols.some(col => col.col === "lantor"), `${name}: PR tab includes aligned Lantor column`);
      assert.ok(pullTable.cols.every(col => col.maxDelta <= 1), `${name}: PR table columns align ${JSON.stringify(pullTable.cols)}`);
    }
    // PR search matches by org, qualifiers (review:changes, checks:pass), and highlights matching text.
    const prSearch = page.getByLabel("Search GitHub pull requests");
    await prSearch.fill("assigned review:changes checks:pass org:cloud-labs");
    assert.equal(await page.locator(".github-pull-card").count(), 1, `${name}: PR qualifier + org search`);
    assert.equal(await card.locator("mark.github-inbox-match").count(), 1, `${name}: PR search highlights title`);
    await prSearch.fill("");
    assert.equal(await page.locator(".github-pull-card").count(), 2, `${name}: clearing PR search restores PR list`);
    assert.equal(await page.locator(".github-pull-card.unread").count(), 1, `${name}: only #105 is unread`);
    if (!mobile) {
      await page.keyboard.press("/");
      assert.equal(await prSearch.evaluate(el => document.activeElement === el), true, `${name}: / focuses PR search`);
      await page.keyboard.press("ArrowDown");
      await page.locator(".github-pull-list .github-inbox-row.selected").waitFor();
    }
    await card.locator(".github-pull-title").click();
    await page.locator(".github-pull-card.unread").waitFor({ state: "detached" });
    assert.deepEqual(calls("/api/mark_github_inbox_read"), [{ threadId: "105" }], name);
    assert.deepEqual(await page.evaluate(() => window.__opened), ["https://github.com/org/repo/pull/105"], name);
    await githubTab.locator(".tab-unread-badge", { hasText: "2" }).waitFor();

    // Issues tab renders with the unified issues table layout (Labels | Author | Activity | Updated).
    await page.getByRole("tab", { name: /^Issues/ }).click();
    const issueCard = page.locator(".github-issue-card", { hasText: "Spill files leak" });
    await issueCard.locator(".github-inbox-author", { hasText: "@grace" }).waitFor();
    await issueCard.locator(".github-inbox-reaction", { hasText: "👍" }).filter({ hasText: "2" }).waitFor();
    await issueCard.locator(".github-inbox-activity", { hasText: "@alice" }).waitFor();
    if (!mobile) {
      const issueHeadVisible = await page.locator('.github-issue-list[data-layout="issues"] .github-inbox-table-head')
        .evaluate(node => getComputedStyle(node).display !== "none");
      assert.equal(issueHeadVisible, true, `${name}: Issues tab shows unified table header`);
    }

    // Mark all read reads the rest of the repository's threads.
    await notificationsTab.click();
    if (mobile) {
      const box = await page.getByRole("button", { name: "Mark all read" }).boundingBox();
      assert.ok(box.height >= 44, `${name}: Mark all read is ${box.height}px tall`);
    }
    await page.getByRole("button", { name: "Mark all read" }).click();
    await githubTab.locator(".tab-unread-badge").waitFor({ state: "detached" });
    assert.equal(await list.locator(".github-inbox-row.unread").count(), 0, name);
    assert.deepEqual(calls("/api/mark_github_inbox_repository_read"), [{ repository: "org/repo" }], name);
    // The tab does not clear the old review-request badge on open.
    assert.equal(calls("/api/mark_github_review_attention_read").length, 0, name);
    // The inbox's request shows the thread once; the tab opens as usual later.
    await page.locator(".tabs button", { hasText: "Chat" }).click();
    await githubTab.click();
    await page.getByRole("tab", { name: /^Pull requests/, selected: true }).waitFor();

    // Review with agent from the inbox starts a review task in the channel.
    panel = await openInbox(page, mobile);
    await inboxRow("105").getByRole("button", { name: "Review with agent" }).click();
    const dialog = page.getByRole("dialog", { name: "Review org/repo#105" });
    await dialog.getByText("by @frank · cloud-labs.io").waitFor();
    await dialog.getByRole("button", { name: "Start review" }).click();
    await panel.waitFor({ state: "detached" });
    assert.deepEqual(calls("/api/create_github_review_task"), [{ channelId, pullNumber: 105, agentId: agent.id }], name);
    await page.locator(`.thread [data-message-id="${reply.id}"]`).waitFor();

    // Starting a review with an optional focus note from the GitHub tab sends the trimmed focus.
    // Desktop threads default to Focus mode, so both desktop and mobile return via Back to channel.
    await page.getByRole("button", { name: "Back to channel" }).click();
    await githubTab.click();
    const tabCard = page.locator(".github-pull-card", { hasText: "Assigned pull request" });
    await tabCard.getByRole("button", { name: "Review with agent" }).click();
    const focusDialog = page.getByRole("dialog", { name: "Review org/repo#105" });
    await focusDialog.getByLabel("Focus (optional)").fill("  Check locking and skip fixtures  ");
    await focusDialog.getByRole("button", { name: "Start review" }).click();
    await focusDialog.waitFor({ state: "detached" });
    assert.deepEqual(calls("/api/create_github_review_task"), [
      { channelId, pullNumber: 105, agentId: agent.id },
      { channelId, pullNumber: 105, agentId: agent.id, focus: "Check locking and skip fixtures" },
    ], name);

    // Re-review from the global GitHub inbox re-anchors the existing review task, opens the thread, and clears staleness.
    panel = await openInbox(page, mobile);
    await inboxRow("101").getByRole("button", { name: "Re-review" }).click();
    await panel.waitFor({ state: "detached" });
    assert.deepEqual(calls("/api/rereview_github_pull_request"), [{ channelId, pullNumber: 101 }], name);
    await page.locator(`.thread [data-message-id="${reply.id}"]`).waitFor();
    panel = await openInbox(page, mobile);
    // While the agent works, the button says so.
    await inboxRow("101").locator(".github-inbox-cell-lantor .github-inbox-thread.is-running", { hasText: "Reviewing…" }).waitFor();
    assert.equal(await inboxRow("101").getByRole("button", { name: "Re-review" }).count(), 0, `${name}: Re-review button clears after re-anchor`);
    assert.deepEqual(errors, []);
    console.log(`ok - ${name}: channel link`);
  } finally {
    await browser.close();
  }
}

// Long repository names on a large window: the panel grows with the window,
// and each repository button stays inside the rail with its count showing.
// A review task's thread links back to its pull request in the channel's
// GitHub tab, where the author's organization, pull request count and diff
// size are, even when the current filter hides that pull request.
async function runTaskGithubLink(engine, name, contextOptions) {
  resetState({ linked: true });
  state.tasks = [{ id: id(900), number: 7, message_id: root.id, channel_id: channelId, title: "Review org/repo#101",
    status: "in_review", version: 1, channel_name: "repo", assignee_id: agent.id, assignee_name: "Speed",
    github_url: "https://github.com/org/repo/pull/101", created_at: createdAt, updated_at: createdAt }];
  // Not waiting for the owner's review, so the default filter hides it.
  state.extraPullRequests = [pullRequest(101, "Make the spilling sort an external merge sort", {
    is_review_requested: false, linked_thread_root_id: root.id, linked_task_id: id(900), linked_task_number: 7,
    linked_task_status: "in_review", linked_assignee_id: agent.id, linked_assignee_name: "Speed" })];
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    const panel = await openInbox(page, Boolean(contextOptions.isMobile));
    await panel.locator('.github-inbox-row[data-thread-id="101"]').getByRole("button", { name: "Open thread" }).click();
    await panel.waitFor({ state: "detached" });
    const link = page.locator(".thread-task-card .task-card-github");
    await link.filter({ hasText: "PR #101 in GitHub tab" }).waitFor();
    assert.match(await link.getAttribute("title"), /^Open pull request #101 in the GitHub tab/, `${name}: link tooltip`);
    await link.click();
    const pullsTab = page.getByRole("tab", { name: /^Pull requests/ });
    await page.locator('.github-pull-list .github-inbox-row.selected[data-number="101"]').waitFor();
    assert.equal(await pullsTab.getAttribute("aria-selected"), "true", `${name}: opens Pull requests`);
    const linkedFilter = page.getByRole("group", { name: "Filter pull requests" }).getByRole("button", { name: /^Linked/ });
    assert.equal(await linkedFilter.getAttribute("aria-pressed"), "true", `${name}: falls back to the Linked filter`);
    const row = page.locator('.github-pull-list .github-inbox-row[data-number="101"]');
    await row.locator(".github-inbox-author-org", { hasText: "Acme Corp" }).waitFor();
    await row.locator(".github-inbox-pr-count", { hasText: "14 PRs" }).waitFor();
    assert.deepEqual(errors, []);
    console.log(`ok - ${name}: review task links to its pull request`);
  } finally {
    await browser.close();
    state.extraPullRequests = null;
  }
}

async function runLongNames(engine, name) {
  resetState();
  state.github_inbox.items.push(notification("107", "mention", false, {
    repository: "example-organization/a-repository-with-a-very-long-name-docs", title: "Long name",
    url: "https://github.com/example-organization/a-repository-with-a-very-long-name-docs/pull/107" }));
  const browser = await engine.launch();
  try {
    const page = await (await browser.newContext({ serviceWorkers: "block", viewport: { width: 1680, height: 1020 } })).newPage();
    page.setDefaultTimeout(8000);
    await page.goto(origin);
    const panel = await openInbox(page, false);
    const repositories = panel.getByRole("group", { name: "Repositories" });
    await repositories.getByRole("button").first().waitFor();
    const fit = await panel.evaluate(node => {
      const rail = node.querySelector(".github-inbox-rail").getBoundingClientRect();
      return { panelWidth: node.getBoundingClientRect().width,
        buttons: [...node.querySelectorAll(".github-inbox-repositories button")].map(button => {
          const box = button.getBoundingClientRect(), count = button.querySelector(".github-inbox-repository-count").getBoundingClientRect();
          return { inside: box.right <= rail.right && count.right <= rail.right, counted: count.width > 0 };
        }) };
    });
    assert.ok(fit.panelWidth > 1400, `${name}: the panel is ${fit.panelWidth}px wide`);
    assert.equal(fit.buttons.length, 3, name);
    assert.ok(fit.buttons.every(button => button.inside && button.counted), `${name}: ${JSON.stringify(fit.buttons)}`);
    // Wide desktop shows all 7 columns including Diff, Activity, and Lantor aligned under the header.
    const wideCols = await panel.evaluate(node => {
      const head = node.querySelector(".github-inbox-table-head");
      const rows = [...node.querySelectorAll(".github-inbox-row")];
      return ["diff", "author", "review", "activity", "lantor", "updated"].map(col => {
        const th = head.querySelector(`.github-inbox-th-${col}`);
        const thBox = th.getBoundingClientRect();
        const boxes = rows.map(row => row.querySelector(`.github-inbox-cell-${col}`).getBoundingClientRect());
        return {
          col,
          visible: getComputedStyle(th).display !== "none",
          maxDelta: Math.max(...boxes.map(box => Math.abs(box.left - thBox.left))),
        };
      });
    });
    assert.ok(wideCols.every(col => col.visible && col.maxDelta <= 1), `${name}: wide 7-col alignment ${JSON.stringify(wideCols)}`);
    // Large diff stats (`+15.4k -12.9k` + `code ≈ +11.3k -11.2k`) must not clip in wide, standard, or medium table layouts.
    const row107 = panel.locator('.github-inbox-row[data-thread-id="107"]');
    await row107.locator(".github-inbox-diff-code", { hasText: "code ≈" }).waitFor();
    const checkDiffNoClip = async (label) => {
      const stats = await row107.evaluate(row => {
        const cell = row.querySelector(".github-inbox-cell-diff").getBoundingClientRect();
        return [".github-inbox-diff-counts", ".github-inbox-diff-code"].map(sel => {
          const el = row.querySelector(sel);
          const del = el.querySelector(".github-inbox-diff-del");
          const delBox = del.getBoundingClientRect();
          return {
            sel,
            text: el.textContent,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            cellWidth: Math.round(cell.width),
            delFits: delBox.right <= cell.right + 0.5,
          };
        });
      });
      assert.ok(
        stats.every(s => s.scrollWidth <= s.clientWidth && s.delFits),
        `${name} (${label}): diff clipped ${JSON.stringify(stats)}`,
      );
    };
    await checkDiffNoClip("wide 1680px");
    await page.setViewportSize({ width: 1280, height: 820 });
    await checkDiffNoClip("standard 1280px");
    await page.setViewportSize({ width: 980, height: 820 });
    await checkDiffNoClip("medium 980px");
    console.log(`ok - ${name}: long names`);
  } finally {
    await browser.close();
  }
}

// Inline cached details avoid lookup round-trips on open, and stale-while-revalidate
// renders cached data immediately then updates smoothly on SSE `github_inbox_details_updated`.
async function runCacheAndSwr(engine, name, contextOptions) {
  // 1. Fresh inline details in bootstrap render immediately with zero lookup requests for those items.
  resetState({ linked: true, inlineDetails: true });
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    const mobile = Boolean(contextOptions.isMobile);
    await page.goto(origin);
    const panel = await openInbox(page, mobile);
    const row101 = panel.locator('.github-inbox-row[data-thread-id="101"]');
    await row101.locator(".github-inbox-author", { hasText: "@alice" }).waitFor();
    await row101.locator(".github-inbox-review-badge.approved", { hasText: "2 approved" }).waitFor();
    await row101.locator(".github-inbox-cell-lantor .github-inbox-rereview", { hasText: "Re-review" }).filter({ hasText: "New" }).waitFor();
    await page.waitForTimeout(120);
    const requested101 = calls("/api/lookup_github_inbox_details")
      .flatMap(args => args.items ?? [])
      .filter(entry => entry.number === 101);
    assert.equal(requested101.length, 0, `${name}: fresh inline detail skips lookup round-trip`);

    // Pointer-down on the channel GitHub tab prefetches and deduplicates with tab mount.
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    const githubTab = page.locator(".tabs button", { hasText: "GitHub" });
    if (mobile && !(await githubTab.isVisible())) {
      await page.locator(".sidebar .channel-block").getByText("repo", { exact: true }).tap();
    }
    await githubTab.waitFor({ state: "visible" });
    const beforeLoads = calls("/api/load_github_review_queue").length;
    await githubTab.click();
    await page.locator(".github-pull-card", { hasText: "Assigned pull request" }).waitFor();
    assert.equal(calls("/api/load_github_review_queue").length - beforeLoads, 1, `${name}: pointer-down prefetch deduplicates with mount`);
    assert.deepEqual(errors, []);
    await context.close();

    // 2. SWR returns stale cache immediately, then SSE pushes the refreshed approval badge.
    resetState({ linked: true, swr: true });
    const swrContext = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const swrPage = await swrContext.newPage(); swrPage.setDefaultTimeout(8000);
    const swrErrors = []; swrPage.on("pageerror", error => swrErrors.push(error.message));
    await swrPage.goto(origin);
    const swrPanel = await openInbox(swrPage, mobile);
    const swrRow101 = swrPanel.locator('.github-inbox-row[data-thread-id="101"]');
    // First renders author from SWR stale response, then updates to "2 approved" after SSE.
    await swrRow101.locator(".github-inbox-author", { hasText: "@alice" }).waitFor();
    await swrRow101.locator(".github-inbox-review-badge.approved", { hasText: "2 approved" }).waitFor();
    assert.ok(
      calls("/api/lookup_github_inbox_details").some(args => args.staleWhileRevalidate === true),
      `${name}: lookup opts into staleWhileRevalidate`,
    );
    assert.deepEqual(swrErrors, []);
    console.log(`ok - ${name}: cache & swr`);
  } finally {
    await browser.close();
  }
}

// Persistent repository watch/hide preferences: hide a noisy repository, sync
// sidebar/bottom-bar unread counts, peek at hidden repositories on demand,
// search across hidden items, and switch to Watched-only / Bound channels.
async function runRepositoryPreferences(engine, name, contextOptions) {
  resetState({ linked: true });
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    const mobile = Boolean(contextOptions.isMobile);
    await page.goto(origin);

    const entry = mobile
      ? page.getByRole("navigation", { name: "Primary mobile navigation" }).getByRole("button", { name: /GitHub/ })
      : page.locator(".quick-actions").getByRole("button", { name: /GitHub/ });
    // Linked initial state has 5 unread threads (101, 102 in org/docs, 104, 105, 106).
    await entry.filter({ hasText: "5" }).waitFor();

    let panel = await openInbox(page, mobile);
    const rows = panel.locator(".github-inbox-row");
    const visibleIds = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.threadId));
    assert.deepEqual(await visibleIds(), ["101", "102", "103", "104", "105", "106"], `${name}: all repos visible initially`);

    // Open Manage repositories and uncheck org/docs.
    await panel.getByRole("button", { name: "Manage repositories" }).click();
    const manager = panel.getByRole("region", { name: "Manage GitHub notification repositories" });
    await manager.waitFor();
    const docsCheckbox = manager.locator(".github-inbox-repo-check-row", { hasText: "org/docs" }).getByRole("checkbox");
    await docsCheckbox.uncheck();

    // Thread 102 disappears, unread count drops from 5 -> 4 in header and nav badge.
    await panel.locator('.github-inbox-row[data-thread-id="102"]').waitFor({ state: "detached" });
    assert.deepEqual(await visibleIds(), ["101", "103", "104", "105", "106"], `${name}: hides org/docs threads`);
    await panel.getByText("@octo · 4 unread").waitFor();
    await entry.filter({ hasText: "4" }).waitFor({ state: "attached" });
    assert.equal(calls("/api/update_github_inbox_preferences").length, 1, `${name}: persists preference`);

    // Escape closes Manage repositories without closing the modal.
    await page.keyboard.press("Escape");
    await manager.waitFor({ state: "detached" });
    assert.equal(await panel.isVisible(), true, `${name}: Escape closes manager first`);

    // Search discovers matches inside hidden repositories when widened, without changing saved preferences.
    const searchInput = panel.getByRole("searchbox", { name: "Search GitHub notifications" });
    await searchInput.fill("Document spilling");
    assert.deepEqual(await visibleIds(), [], `${name}: hidden org/docs omitted from default search`);
    await panel.getByRole("button", { name: "Show all 1 match" }).click();
    assert.deepEqual(await visibleIds(), ["102"], `${name}: Show all 1 match surfaces hidden org/docs item`);
    await panel.getByRole("button", { name: "Clear search" }).click();
    assert.deepEqual(await visibleIds(), ["101", "103", "104", "105", "106"], `${name}: clearing search restores hidden filter`);

    if (!mobile) {
      // Desktop rail collapses hidden repositories under Hidden (1) and allows peeking.
      const hiddenToggle = panel.getByRole("button", { name: "Hidden (1)" });
      await hiddenToggle.click();
      const hiddenGroup = panel.getByRole("group", { name: "Hidden repositories" });
      await hiddenGroup.getByRole("button", { name: /^org\/docs/ }).click();
      await panel.getByText("Showing hidden repository org/docs").waitFor();
      assert.deepEqual(await visibleIds(), ["102"], `${name}: peeking at hidden repo`);
      await panel.locator(".github-inbox-hidden-banner").getByRole("button", { name: "Back" }).click();
      assert.deepEqual(await visibleIds(), ["101", "103", "104", "105", "106"], `${name}: leaving hidden peek`);
    }

    // Persistence across full page reload.
    await page.reload();
    await entry.filter({ hasText: "4" }).waitFor();
    panel = await openInbox(page, mobile);
    assert.deepEqual(await visibleIds(), ["101", "103", "104", "105", "106"], `${name}: hidden repo persists after reload`);

    // Switch to Watched only via Bound channels preset, validate & add a custom repo, then Show all.
    await panel.getByRole("button", { name: "Manage repositories" }).click();
    const reopenedManager = panel.getByRole("region", { name: "Manage GitHub notification repositories" });
    await reopenedManager.getByRole("button", { name: "Bound channels (1)" }).click();
    await reopenedManager.getByRole("button", { name: "Watched only", pressed: true }).waitFor();
    const addInput = reopenedManager.getByRole("textbox", { name: "Add repository to watch" });
    await addInput.fill("invalid-repo");
    await reopenedManager.getByRole("button", { name: "Add" }).click();
    await reopenedManager.getByRole("alert").filter({ hasText: "owner/repo" }).waitFor();
    await addInput.fill("vllm-project/vllm");
    await reopenedManager.getByRole("button", { name: "Add" }).click();
    await reopenedManager.locator(".github-inbox-repo-check-row", { hasText: "vllm-project/vllm" }).waitFor();

    // Reset via Show all restores org/docs and 5 unread.
    await reopenedManager.getByRole("button", { name: "Show all" }).click();
    await panel.locator('.github-inbox-row[data-thread-id="102"]').waitFor();
    await panel.getByText("@octo · 5 unread").waitFor();
    await entry.filter({ hasText: "5" }).waitFor({ state: "attached" });

    assert.deepEqual(errors, []);
    console.log(`ok - ${name}: repository preferences`);
  } finally {
    await browser.close();
  }
}

try {
  await runLongNames(chromium, "chromium desktop");
  await runLongNames(webkit, "webkit desktop");
  await run(chromium, "chromium desktop", { viewport: { width: 1280, height: 820 } });
  await run(webkit, "webkit desktop", { viewport: { width: 1280, height: 820 } });
  await run(webkit, "webkit iphone", { ...devices["iPhone 13"] });
  await runLinked(chromium, "chromium desktop", { viewport: { width: 1280, height: 820 } });
  await runLinked(webkit, "webkit desktop", { viewport: { width: 1280, height: 820 } });
  await runLinked(webkit, "webkit iphone", { ...devices["iPhone 13"] });
  await runTaskGithubLink(chromium, "chromium desktop", { viewport: { width: 1280, height: 820 } });
  await runTaskGithubLink(webkit, "webkit iphone", { ...devices["iPhone 13"] });
  await runCacheAndSwr(chromium, "chromium desktop", { viewport: { width: 1280, height: 820 } });
  await runCacheAndSwr(webkit, "webkit iphone", { ...devices["iPhone 13"] });
  await runRepositoryPreferences(chromium, "chromium desktop", { viewport: { width: 1280, height: 820 } });
  await runRepositoryPreferences(webkit, "webkit iphone", { ...devices["iPhone 13"] });
} finally {
  api.close();
}
