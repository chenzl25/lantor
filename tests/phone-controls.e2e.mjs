// Production App against an isolated API, on a phone: the bottom bar badges
// leave their icons visible, no form control is small enough for iOS to zoom
// the page, a followed thread stays on its latest reply while the reply box
// grows, the layout covers what the keyboard leaves visible, a tapped
// thread message offers Quote, Copy link and Save, a swipe from the left edge
// drags the thread back and finishes or snaps back like a native one,
// pages slide in and out like a navigation stack, an opened channel's
// messages rise into place once they sit at the latest message, and neither
// the thread nor the channel pans sideways.
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date().toISOString(), channelId = id(1000);
const agent = { id: id(800), handle: "Hancock", display_name: "Hancock", role: "agent", status: "idle", runtime: "codex",
  model: "gpt-6-sol", reasoning_effort: "high", service_tier: "", avatar: "H", description: "", launch_command: "", environment_variables: "",
  working_directory: "", workspace_exists: false, workspace_memory_path: "", workspace_memory_exists: false,
  workspace_entries: [], details_loaded: true, daily_budget_micros: 0, subscription_status: null };
const channelAgents = [
  { ...agent, display_name: "Air-Hancock", description: "product/code agent" },
  ...Array.from({ length: 12 }, (_, index) => ({
    ...agent,
    id: id(801 + index),
    handle: `reviewer-${index + 1}`,
    display_name: `Reviewer ${index + 1}`,
    avatar: "R",
    description: index % 2 === 0 ? "systems and performance reviewer" : "",
  })),
];
const sevenAgents = channelAgents.slice(0, 7);
const lastAgent = channelAgents.at(-1);
const message = (n, extra = {}) => ({ id: id(n), seq: n, channel_id: channelId, thread_root_id: null, sender_agent_id: null,
  sender_name: "Dylan", sender_role: "owner", body: `Discussion ${n}`, is_task: false, thread_followed: false,
  delivery_state: "complete", stream_key: "", task_number: null, task_status: null, attachments: [], artifacts: [], created_at: now, updated_at: now, ...extra });
const root = message(1, { body: "Toolbar review" });
// Enough replies that the thread scrolls on a phone. Senders alternate so each row keeps its header.
const replies = Array.from({ length: 14 }, (_, index) => message(2 + index, { thread_root_id: root.id,
  ...(index % 2 ? { sender_agent_id: agent.id, sender_name: "Hancock", sender_role: "agent" } : {}),
  body: `Reply ${index + 1}: the toolbar keeps one line at 320 px and every button is 44 pt.` }));
const target = replies[11];
// A reply links a pull request under a label wider than the screen.
const linkReply = replies[3];
linkReply.body = "Background: [org/repo#101 (keeps the toolbar on one line at 320 px with every button at 44 pt)](https://github.com/org/repo/pull/101)";
// A second channel long enough to scroll, which loads only when opened.
const notesId = id(1001);
const notes = Array.from({ length: 20 }, (_, index) => message(100 + index, { channel_id: notesId,
  ...(index % 2 ? { sender_agent_id: agent.id, sender_name: "Hancock", sender_role: "agent" } : {}), body: `Note ${index + 1}` }));
const channel = (id, name) => ({ id, name, kind: "channel", dm_agent_id: null, description: "", unread_count: 0,
  github_unread_count: 0, github_review_synced_at: null });
const channels = [channel(channelId, "ui-review"), channel(notesId, "ui-notes")];
const notification = (threadId, repository) => ({ thread_id: String(threadId), repository, subject_type: "PullRequest",
  title: `Pull request ${threadId}`, number: threadId, url: `https://github.com/${repository}/pull/${threadId}`, reason: "review_requested",
  unread: true, updated_at: now, thread_root_id: null, channel_id: null });
const githubInbox = { enabled: true, account_login: "octo", synced_at: now, error: null,
  items: [notification(101, "org/repo"), notification(102, "org/docs"), notification(103, "org/repo")] };
const freshState = () => ({ db_url: "synthetic://phone-controls", web_base_url: null, owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels, messages: [root, ...replies, ...notes], channel_message_history: [{ channel_id: channelId, before_seq: null, has_more: false }],
  agents: channelAgents, channel_members: [
    ...channelAgents.map(member => ({ channel_id: channelId, agent_id: member.id })),
    ...sevenAgents.map(member => ({ channel_id: notesId, agent_id: member.id })),
  ],
  // A task in review puts a count on Needs you and a status menu in the Tasks tab.
  tasks: [{ id: id(900), number: 1, message_id: root.id, channel_id: channelId, title: "Review the toolbar", status: "in_review", version: 1,
    channel_name: "ui-review", assignee_id: agent.id, assignee_name: "Hancock", created_at: now, updated_at: now }],
  thread_activities: [{ thread_root_id: root.id, channel_id: channelId, unread_count: 0, reply_count: replies.length,
    latest_message_id: replies.at(-1).id, latest_activity_at: now }],
  saved_messages: [], dismissed_inbox_items: {}, read_inbox_items: {}, artifacts: [], reminders: [], decisions: [],
  github_inbox: structuredClone(githubInbox), agent_runs: [], agent_work_items: [], agent_activities: [],
  supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false }, ui_event_cursor: 0 });
let state = freshState(), requests = [];
// The second channel's first page waits until the test releases it.
let notesLoaded = Promise.resolve(), releaseNotes = () => {};
const threadMessages = rootId => state.messages.filter(m => m.id === rootId || m.thread_root_id === rootId);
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
  if (url.pathname === "/api/events") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": ready\n\n"); return; }
  let raw = "";
  try { for await (const chunk of req) raw += chunk; }
  catch (error) { if (req.aborted && error.code === "ECONNRESET") return; throw error; }
  const args = raw ? JSON.parse(raw) : {}; requests.push({ path: url.pathname, args });
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = state; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages":
    case "/api/search_channel_wikis": case "/api/load_github_references": result = []; break;
    case "/api/load_channel_messages":
      if (args.channelId === notesId) await notesLoaded;
      result = { messages: state.messages.filter(m => m.channel_id === args.channelId), next_before_seq: null, has_more: false }; break;
    case "/api/load_thread_messages": result = threadMessages(args.threadRootId); break;
    case "/api/load_thread_page": result = { messages: threadMessages(args.threadRootId), next_before_seq: null, has_more: false }; break;
    case "/api/load_ui_state": result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope] ?? []])); break;
    case "/api/replay_ui_events": result = { cursor: 0, replayGap: false, events: [] }; break;
    case "/api/load_github_inbox": case "/api/refresh_github_inbox": result = state.github_inbox; break;
    case "/api/check_runtime": result = { runtime: args.runtime, command: args.runtime, available: true, detail: "" }; break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});
await new Promise(done => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;

// iOS zooms the page for a focused control under 16px.
const smallControls = page => page.evaluate(() => [...document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="hidden"]), textarea, select')]
  .filter(control => control.getBoundingClientRect().width > 0 && parseFloat(getComputedStyle(control).fontSize) < 16)
  .map(control => `${control.tagName.toLowerCase()}[${control.getAttribute("aria-label") || control.placeholder || control.className}] ${getComputedStyle(control).fontSize}`));
// How far the thread is from its latest reply, and how much of that reply the reply box hides.
const threadBottom = page => page.evaluate(() => {
  const scroll = document.querySelector(".thread-scroll");
  const last = [...scroll.querySelectorAll("[data-message-id]")].at(-1).getBoundingClientRect();
  return { fromBottom: Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight), hidden: Math.round(last.bottom - scroll.getBoundingClientRect().bottom) };
});
const waitForThreadBottom = async (page, when) => {
  await page.waitForFunction(() => { const scroll = document.querySelector(".thread-scroll"); return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 2; }, null, { timeout: 3000 })
    .catch(async () => assert.fail(`${when}: the thread left its latest reply ${JSON.stringify(await threadBottom(page))}`));
  assert.ok((await threadBottom(page)).hidden <= 0, `${when}: the latest reply stays in view`);
};

// These engines show no on-screen keyboard. Stand in for Safari's: the visual
// viewport shrinks by the keyboard and pans down to show the focused field,
// while the layout viewport keeps its size.
function fakeKeyboard() {
  const viewport = new EventTarget();
  let keyboard = 0, pan = 0;
  Object.defineProperties(viewport, {
    width: { get: () => window.innerWidth }, height: { get: () => window.innerHeight - keyboard },
    offsetLeft: { get: () => 0 }, offsetTop: { get: () => pan }, pageLeft: { get: () => 0 },
    pageTop: { get: () => pan + window.scrollY }, scale: { get: () => 1 },
  });
  Object.defineProperty(window, "visualViewport", { configurable: true, get: () => viewport });
  window.setKeyboard = (height, panned) => {
    keyboard = height; pan = panned;
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  };
}
// Touches the app's edge-swipe handlers see; each call is one task, so
// consecutive calls get increasing timestamps.
const touches = (page, selector, steps) => page.evaluate(([selector, steps]) => {
  const target = document.querySelector(selector);
  for (const [type, x] of steps) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 400 }] });
    target.dispatchEvent(event);
  }
}, [selector, steps]);
const left = (page, selector) => page.locator(selector).first().evaluate(element => Math.round(element.getBoundingClientRect().left) || 0);
const swipeSettled = page => page.waitForFunction(() => !document.querySelector(".app").dataset.mobileSwipe);
const box = (page, selector) => page.locator(selector).first().evaluate(element => {
  const rect = element.getBoundingClientRect();
  return { top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
});

let browser;
try {
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    state = freshState(); requests = [];
    notesLoaded = new Promise(done => { releaseNotes = done; });
    browser = await engine.launch();
    const context = await browser.newContext({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    await context.addInitScript(fakeKeyboard);
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const bar = page.locator(".mobile-bottom-nav");
    await bar.waitFor();

    // 1. A badge sits on the corner of its icon instead of over it.
    const badges = await bar.locator("button").evaluateAll(buttons => buttons.flatMap(button => {
      const icon = button.querySelector("svg")?.getBoundingClientRect(), badge = button.querySelector(".unread-badge")?.getBoundingClientRect();
      if (!icon || !badge) return [];
      const overlapX = Math.max(0, Math.min(icon.right, badge.right) - Math.max(icon.left, badge.left));
      const overlapY = Math.max(0, Math.min(icon.bottom, badge.bottom) - Math.max(icon.top, badge.top));
      return [{ label: button.textContent.trim(), covered: overlapX * overlapY / (icon.width * icon.height) }];
    }));
    assert.deepEqual(badges.map(badge => badge.label), ["1Needs you", "3GitHub"], `${name}: both counts show`);
    for (const badge of badges) assert.ok(badge.covered < 0.3, `${name}: the ${badge.label} badge covers ${Math.round(badge.covered * 100)}% of its icon`);

    //    The floating bottom bar uses frosted Liquid Glass blur while Home stays
    //    opaque (no backdrop blur while sliding). Mobile top headers stay opaque
    //    and sticky at top: 0 with a synced theme-color so iOS 26 WebKit does not
    //    inject its Liquid Glass top scroll-pocket blur.
    const blur = selector => page.locator(selector).first().evaluate(element => getComputedStyle(element).backdropFilter);
    assert.match(await blur(".mobile-bottom-nav"), /blur\(/, `${name}: the floating bottom bar applies frosted glass blur`);
    assert.equal(await blur(".sidebar"), "none", `${name}: Home blurs nothing behind it`);
    const barGeometry = await bar.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, rightGap: window.innerWidth - rect.right, radius: parseFloat(getComputedStyle(element).borderTopLeftRadius) };
    });
    assert.ok(barGeometry.left >= 16 && barGeometry.rightGap >= 16 && barGeometry.radius >= 24,
      `${name}: bottom bar floats as an inset capsule (${JSON.stringify(barGeometry)})`);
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
    const homeLightChrome = await topChrome(".workspace");
    assert.equal(homeLightChrome.metaCount, 1, `${name}: single authoritative theme-color meta`);
    assert.equal(homeLightChrome.themeColor, "#f3f5f8", `${name}: light Home theme-color matches sidebar`);
    assert.equal(homeLightChrome.position, "sticky", `${name}: Home header is sticky at top: 0`);
    assert.equal(homeLightChrome.top, "0px", `${name}: Home header pins to top: 0`);
    assert.equal(homeLightChrome.headerBg, "rgb(243, 245, 248)", `${name}: Home header has opaque light background`);
    assert.equal(homeLightChrome.rootBg, "rgb(243, 245, 248)", `${name}: root background matches Home light header`);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    const homeDarkChrome = await topChrome(".workspace");
    assert.equal(homeDarkChrome.themeColor, "#242b35", `${name}: dark Home theme-color matches sidebar`);
    assert.equal(homeDarkChrome.headerBg, "rgb(36, 43, 53)", `${name}: dark Home header is opaque`);
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");

    //    A pressed control dims at once and comes back on release, instead of
    //    the browser's gray tap flash.
    const homeButton = bar.getByRole("button", { name: "Home", exact: true });
    assert.equal(await homeButton.evaluate(element => getComputedStyle(element).webkitTapHighlightColor), "rgba(0, 0, 0, 0)", `${name}: no gray tap flash`);
    const homeBox = await homeButton.boundingBox();
    await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2);
    await page.mouse.down();
    assert.equal(await homeButton.evaluate(element => getComputedStyle(element).opacity), "0.55", `${name}: a pressed control dims`);
    await page.mouse.up();
    await page.waitForFunction(() => getComputedStyle([...document.querySelectorAll(".mobile-bottom-nav button")].find(b => b.textContent.trim() === "Home")).opacity === "1");

    //    Pressing and sliding across the bottom bar lifts the glass droplet,
    //    highlights each tab under the finger, and switches tabs on release.
    {
      const githubButton = bar.getByRole("button", { name: /GitHub/ });
      const needsButton = bar.getByRole("button", { name: /Needs you/ });
      const needsBox = await needsButton.boundingBox();
      const githubBox = await githubButton.boundingBox();
      const y = homeBox.y + homeBox.height / 2;
      await page.mouse.move(homeBox.x + homeBox.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(needsBox.x + needsBox.width / 2, y, { steps: 6 });
      const midScrub = await bar.evaluate(nav => {
        const pill = nav.querySelector(".mobile-bottom-nav-pill");
        const target = nav.querySelector("button.scrub-target")?.textContent?.trim() ?? null;
        return { scrubbing: nav.dataset.scrubbing, target, pillTransform: pill?.style.transform ?? "" };
      });
      assert.equal(midScrub.scrubbing, "true", `${name}: sliding along bottom bar enters scrub mode`);
      assert.match(midScrub.target ?? "", /Needs you/, `${name}: sliding highlights tab under pointer (${midScrub.target})`);
      assert.match(midScrub.pillTransform, /scale\(1\./, `${name}: lifted glass droplet scales during scrub (${midScrub.pillTransform})`);
      await page.mouse.move(githubBox.x + githubBox.width / 2, y, { steps: 6 });
      await page.mouse.up();
      await page.locator("select.github-inbox-repository").waitFor();
      // Scrub back from GitHub to Home.
      const dGithub = await bar.getByRole("button", { name: /GitHub/ }).boundingBox();
      const dHome = await bar.getByRole("button", { name: "Home", exact: true }).boundingBox();
      await page.mouse.move(dGithub.x + dGithub.width / 2, dGithub.y + dGithub.height / 2);
      await page.mouse.down();
      await page.mouse.move(dHome.x + dHome.width / 2, dHome.y + dHome.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.locator("select.github-inbox-repository").waitFor({ state: "detached" });
    }

    // 2. No dialog or tab has a form control under 16px.
    const openDialog = async (trigger, title) => { await trigger.tap(); const dialog = page.getByRole("dialog", { name: title, exact: true }); await dialog.waitFor(); return dialog; };
    const closeDialog = async dialog => { await page.keyboard.press("Escape"); await dialog.waitFor({ state: "detached" }); };
    const newChannel = await openDialog(page.getByRole("button", { name: "New channel", exact: true }), "New channel");
    assert.equal(await newChannel.locator("input:not([type=checkbox])").count() > 0, true);
    assert.deepEqual(await smallControls(page), [], `${name}: New channel`);
    await closeDialog(newChannel);
    const newAgent = await openDialog(page.getByRole("button", { name: "New agent", exact: true }), "New agent");
    await newAgent.getByRole("button", { name: "Adventure avatars" }).tap();
    await newAgent.getByRole("button", { name: "Forest", exact: true }).tap();
    const hedgehog = newAgent.getByRole("button", { name: "Apple Hedgehog" });
    await hedgehog.tap();
    assert.equal(await hedgehog.getAttribute("aria-pressed"), "true");
    assert.ok(await newAgent.locator(".agent-form-preview").evaluate(panel =>
      panel.scrollWidth <= panel.clientWidth && panel.querySelector("strong").clientWidth > 0
    ), "avatar choices fit without hiding the agent name");
    assert.equal(await newAgent.locator("textarea").count() > 0, true);
    assert.deepEqual(await smallControls(page), [], `${name}: New agent`);
    await closeDialog(newAgent);
    const search = await openDialog(bar.getByRole("button", { name: "Search", exact: true }), "Search");
    assert.equal(await search.locator("select").count() > 0, true);
    assert.deepEqual(await smallControls(page), [], `${name}: Search`);
    const searchMetrics = await search.evaluate(element => {
      const head = element.querySelector(".search-panel-head")?.getBoundingClientRect();
      const body = element.querySelector(".search-panel-body")?.getBoundingClientRect();
      const nav = element.querySelector(".mobile-bottom-nav");
      return {
        headAboveBody: Boolean(head && body && head.bottom <= body.top + 1),
        closeCount: element.querySelectorAll('button[aria-label="Close search"]').length,
        navVisibleOnOpen: Boolean(nav && getComputedStyle(nav).display !== "none"),
      };
    });
    assert.deepEqual(searchMetrics, { headAboveBody: true, closeCount: 1, navVisibleOnOpen: true }, `${name}: mobile search opens top-down with one close button and visible nav`);
    const searchInput = search.locator(".search-panel-head input");
    await searchInput.focus();
    assert.equal(await search.locator(".mobile-bottom-nav").evaluate(el => getComputedStyle(el).display), "none", `${name}: focusing mobile search hides bottom nav`);
    await searchInput.evaluate(el => el.blur());
    assert.notEqual(await search.locator(".mobile-bottom-nav").evaluate(el => getComputedStyle(el).display), "none", `${name}: blurring mobile search restores bottom nav`);
    await closeDialog(search);
    await bar.getByRole("button", { name: /GitHub/ }).tap();
    await page.locator("select.github-inbox-repository").waitFor();
    assert.deepEqual(await smallControls(page), [], `${name}: GitHub`);
    await bar.getByRole("button", { name: "Home", exact: true }).tap();
    await page.locator(".sidebar .channel-block").getByText("ui-review", { exact: true }).tap();
    const rootRow = page.locator(`.conversation [data-message-id="${root.id}"]`);
    await rootRow.waitFor();
    const channelLightChrome = await topChrome(".topbar");
    assert.equal(channelLightChrome.themeColor, "#f7f8fa", `${name}: light Channel theme-color matches topbar`);
    assert.equal(channelLightChrome.position, "sticky", `${name}: Channel topbar is sticky`);
    assert.equal(channelLightChrome.top, "0px", `${name}: Channel topbar pins to top: 0`);
    assert.equal(channelLightChrome.headerBg, "rgb(247, 248, 250)", `${name}: Channel topbar is 100% opaque on mobile`);
    //    Hover styles are for pointers that can hover: a touch screen applies
    //    :hover on tap and would keep the tapped row highlighted.
    {
      const summary = rootRow.locator(".thread-reply-summary");
      await summary.waitFor({ state: "visible" });
      // Once the channel has slid in.
      await summary.evaluate(element => new Promise(done => { const check = () => { const rect = element.getBoundingClientRect(); if (rect.left >= 0 && rect.right <= innerWidth && !element.closest(".conversation").getAnimations().length) done(); else requestAnimationFrame(check); }; check(); }));
      const composerAlign = await page.evaluate(() => {
        const composerEl = document.querySelector(".conversation .composer");
        const composer = composerEl?.getBoundingClientRect();
        const nav = document.querySelector(".mobile-bottom-nav")?.getBoundingClientRect();
        const listShell = document.querySelector(".conversation .message-list-shell")?.getBoundingClientRect();
        return composer && nav && listShell ? {
          leftDelta: Math.abs(composer.left - nav.left),
          rightDelta: Math.abs(composer.right - nav.right),
          radius: parseFloat(getComputedStyle(composerEl).borderTopLeftRadius),
          backdrop: getComputedStyle(composerEl).backdropFilter,
          scrollsBehindNav: listShell.bottom >= nav.bottom - 1,
        } : null;
      });
      assert.ok(composerAlign && composerAlign.leftDelta <= 1 && composerAlign.rightDelta <= 1 && composerAlign.radius >= 20
        && /blur\(/.test(composerAlign.backdrop) && composerAlign.scrollsBehindNav,
        `${name}: floating glass composer aligns with bottom bar over full-height message list (${JSON.stringify(composerAlign)})`);
      const look = () => summary.evaluate(element => { const style = getComputedStyle(element); return [style.backgroundColor, style.borderColor, style.boxShadow].join(" | "); });
      const resting = await look();
      const where = await summary.boundingBox();
      await page.mouse.move(where.x + 12, where.y + where.height / 2);
      // A hover style would start a transition; let any finish before looking.
      await summary.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await summary.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      assert.equal(await look(), resting, `${name}: no hover style on a touch screen`);
      await page.mouse.move(0, 0);
    }
    await page.locator(".tabs button").filter({ hasText: "Topics" }).tap();
    await page.getByRole("combobox", { name: "Task #1 status", exact: true }).waitFor();
    assert.deepEqual(await smallControls(page), [], `${name}: Topics`);
    await page.locator(".tabs button").filter({ hasText: "Chat" }).tap();

    // 3. The thread's replies are asked for when the finger lands on its reply
    //    summary, and opening it on release takes that request.
    const pageRequests = () => requests.filter(request => request.path === "/api/load_thread_page").length;
    const pagesBefore = pageRequests();
    // The list stays hidden for a moment after the Chat tab returns, until its
    // reading position is restored.
    await rootRow.locator(".thread-reply-summary").waitFor({ state: "visible" });
    const summaryBox = await rootRow.locator(".thread-reply-summary").boundingBox();
    await page.mouse.move(summaryBox.x + summaryBox.width / 2, summaryBox.y + summaryBox.height / 2);
    await page.mouse.down();
    for (let tries = 0; tries < 100 && pageRequests() === pagesBefore; tries += 1) await new Promise(done => setTimeout(done, 20));
    assert.equal(pageRequests(), pagesBefore + 1, `${name}: the replies are asked for when the finger lands`);
    assert.equal(await page.locator(".thread").count(), 0, `${name}: the thread opens only on release`);
    await page.mouse.up();
    //    A followed thread stays on its latest reply while the reply box grows
    //    and while the mention list is open. WebKit does not keep it there itself.
    const thread = page.locator(".thread");
    await thread.locator(`[data-message-id="${replies.at(-1).id}"]`).waitFor();
    assert.equal(pageRequests(), pagesBefore + 1, `${name}: opening the thread reuses the request`);
    await waitForThreadBottom(page, `${name}, thread opened`);
    const replyBox = thread.locator(".reply-composer textarea");
    const height = () => replyBox.evaluate(element => element.getBoundingClientRect().height);
    await replyBox.tap();
    const oneLine = await height();
    for (const line of ["one", "two", "three", "four", "five"]) { await page.keyboard.type(line); await page.keyboard.press("Shift+Enter"); }
    await page.waitForFunction(([selector, before]) => document.querySelector(selector).getBoundingClientRect().height > before + 40, [".thread .reply-composer textarea", oneLine]);
    await waitForThreadBottom(page, `${name}, five-line reply`);
    await replyBox.fill("");
    await page.keyboard.type("@");
    const mentions = thread.locator(".mention-picker");
    await mentions.waitFor();
    assert.equal(await mentions.getByRole("button").count(), channelAgents.length, `${name}: all channel agents can be mentioned in a reply`);
    await waitForThreadBottom(page, `${name}, mention list open`);
    await replyBox.fill("");
    await page.locator(".mention-picker").waitFor({ state: "detached" });
    await replyBox.evaluate(element => element.blur());

    // 4. With the keyboard up the layout covers what stays visible: the headers
    //    at its top, the reply boxes right on the keyboard, the latest reply in view.
    //    The tap focuses the reply box without the browser scrolling the page
    //    to reveal it, and the thread starts making room for the keyboard
    //    before the keyboard reports its size.
    await replyBox.tap();
    await page.waitForFunction(() => { const thread = document.querySelector(".thread").getBoundingClientRect(); return Math.round(thread.top) === 0 && thread.bottom < 752; })
      .catch(async () => assert.fail(`${name}: the thread makes room for the keyboard ${JSON.stringify(await box(page, ".thread"))}`));
    assert.deepEqual(await page.evaluate(() => [Boolean(document.activeElement?.closest(".thread .reply-composer")), window.scrollY]), [true, 0],
      `${name}: the reply box has focus and the page did not scroll`);
    await page.evaluate(() => window.setKeyboard(336, 336));
    await page.waitForFunction(() => Math.round(document.querySelector(".thread").getBoundingClientRect().top) === 336)
      .catch(async () => assert.fail(`${name}: the thread stays under the keyboard ${JSON.stringify(await box(page, ".thread"))}`));
    assert.deepEqual(await box(page, ".thread"), { top: 336, bottom: 852 }, `${name}: the thread fills the visible part`);
    assert.equal((await box(page, ".thread .reply-composer")).bottom, 852, `${name}: the reply box sits on the keyboard`);
    assert.equal((await box(page, ".conversation .topbar")).top, 336, `${name}: the channel header stays visible`);
    assert.equal((await box(page, ".conversation .composer")).bottom, 852, `${name}: the channel composer sits on the keyboard`);
    await waitForThreadBottom(page, `${name}, keyboard up`);
    await replyBox.fill("@");
    await mentions.waitFor();
    assert.ok(await mentions.evaluate(list => list.clientHeight < list.scrollHeight && list.getBoundingClientRect().top >= 336),
      `${name}: the mention list scrolls within the space above the keyboard`);
    const lastOption = mentions.getByRole("button").filter({ hasText: `@${lastAgent.handle}` });
    await lastOption.scrollIntoViewIfNeeded();
    assert.ok(await mentions.evaluate(list => list.scrollTop > 0), `${name}: the last option is reached by scrolling the picker`);
    await lastOption.tap();
    assert.equal(await replyBox.inputValue(), `@${lastAgent.handle} `);
    await replyBox.fill("");
    //    The sizes go to the elements that use them: no message inherits them,
    //    which would restyle every message whenever the keyboard moves.
    const viewportVariables = () => page.evaluate(() => ["html", ".thread .reply-body", ".conversation .message-list"].flatMap(selector => {
      const style = getComputedStyle(document.querySelector(selector));
      return ["--visual-viewport-height", "--visual-viewport-top", "--keyboard-inset"]
        .filter(property => style.getPropertyValue(property)).map(property => `${selector} ${property}`);
    }));
    assert.deepEqual(await viewportVariables(), [], `${name}: no message inherits the keyboard's sizes`);
    //    Both composers know the keyboard's height, so neither keeps the home
    //    indicator's inset above it.
    assert.deepEqual(await page.evaluate(() => [".conversation .composer", ".thread .reply-composer"]
      .map(selector => getComputedStyle(document.querySelector(selector)).getPropertyValue("--keyboard-inset").trim())), ["336px", "336px"],
      `${name}: the composers know the keyboard's height`);
    //    The keyboard goes down with the reply box's focus, and so does the
    //    thread, without waiting for the keyboard to report it gone.
    await replyBox.evaluate(element => element.blur());
    await page.waitForFunction(() => { const thread = document.querySelector(".thread").getBoundingClientRect(); return Math.round(thread.top) === 0 && Math.round(thread.bottom) === 852; })
      .catch(async () => assert.fail(`${name}: the thread follows the keyboard down ${JSON.stringify(await box(page, ".thread"))}`));
    assert.deepEqual(await box(page, ".thread"), { top: 0, bottom: 852 }, `${name}: the thread fills the screen again`);
    await page.evaluate(() => window.setKeyboard(0, 0));
    //    A panel whose field brings the keyboard up covers the visible part too.
    await page.locator(".mobile-bottom-nav").getByRole("button", { name: "Search", exact: true }).tap();
    await page.locator(".search-backdrop").waitFor();
    await page.evaluate(() => window.setKeyboard(336, 336));
    await page.waitForFunction(() => Math.round(document.querySelector(".search-backdrop").getBoundingClientRect().top) === 336);
    assert.deepEqual(await box(page, ".search-backdrop"), { top: 336, bottom: 852 }, `${name}: search over the keyboard fills the visible part`);
    await page.keyboard.press("Escape");
    await page.locator(".search-backdrop").waitFor({ state: "detached" });
    await page.evaluate(() => window.setKeyboard(0, 0));
    assert.deepEqual(await page.evaluate(() => [".app", ".conversation", ".thread", ".thread .reply-composer"].flatMap(selector => {
      const style = document.querySelector(selector).style;
      return ["height", "margin-top", "top", "--visual-viewport-height", "--visual-viewport-top", "--keyboard-inset"]
        .filter(property => style.getPropertyValue(property)).map(property => `${selector} ${property}`);
    })), [], `${name}: with the keyboard down nothing is left inline`);
    await waitForThreadBottom(page, `${name}, keyboard down`);

    // 5. Tapping a thread message floats desktop-style top-right icon actions without shifting layout; tapping it again puts them away.
    const row = thread.locator(`[data-message-id="${target.id}"]`);
    const other = thread.locator(`[data-message-id="${replies[12].id}"]`);
    const actions = row.locator(".message-tap-actions");
    assert.equal(await page.locator(".message-tap-actions").count(), 0, `${name}: no actions until a message is tapped`);
    const nextTopBefore = await other.evaluate(el => el.getBoundingClientRect().top);
    await row.locator(".markdown-body").tap();
    await actions.waitFor();
    const nextTopAfter = await other.evaluate(el => el.getBoundingClientRect().top);
    assert.ok(Math.abs(nextTopAfter - nextTopBefore) <= 1, `${name}: floating actions do not shift following replies (${nextTopBefore} -> ${nextTopAfter})`);
    assert.deepEqual(
      await actions.getByRole("button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label"))),
      ["Quote", "Copy link", "Save"],
      `${name}: icon actions expose Quote, Copy link, Save labels`,
    );
    const pillMetrics = await actions.evaluate(pill => {
      const rowRect = pill.closest("article").getBoundingClientRect();
      const pillRect = pill.getBoundingClientRect();
      const hitHeights = [...pill.querySelectorAll("button")].map(button => {
        const rect = button.getBoundingClientRect();
        const after = getComputedStyle(button, "::after");
        return rect.height - (parseFloat(after.top) || 0) - (parseFloat(after.bottom) || 0);
      });
      return {
        atTopRight: pillRect.top <= rowRect.top + 4 && rowRect.right - pillRect.right <= 20,
        pillHeight: pillRect.height,
        hitHeights,
      };
    });
    assert.ok(pillMetrics.atTopRight && pillMetrics.pillHeight <= 40, `${name}: compact top-right floating pill (${JSON.stringify(pillMetrics)})`);
    for (const hitHeight of pillMetrics.hitHeights) {
      assert.ok(hitHeight >= 44, `${name}: an action touch target is ${hitHeight}px tall`);
    }
    await actions.getByRole("button", { name: "Save", exact: true }).tap();
    await actions.getByRole("button", { name: "Saved", exact: true }).waitFor();
    await row.locator(".mobile-message-save-tag").waitFor();
    assert.deepEqual(requests.filter(request => request.path === "/api/set_message_saved").map(request => request.args), [{ messageId: target.id, saved: true }]);
    await actions.getByRole("button", { name: "Quote", exact: true }).tap();
    await page.waitForFunction(([selector, token]) => document.querySelector(selector).value.includes(token), [".thread .reply-composer textarea", `[[message:${target.id}]]`]);
    await actions.getByRole("button", { name: "Copy link", exact: true }).tap();
    await actions.getByRole("button", { name: "Copied", exact: true }).waitFor();
    assert.equal(await actions.count(), 1, `${name}: using an action keeps the actions open`);
    await row.locator(".markdown-body").tap();
    await actions.waitFor({ state: "detached" });
    // Another message takes the actions over.
    await other.locator(".markdown-body").tap();
    await other.locator(".message-tap-actions").waitFor();
    assert.equal(await page.locator(".message-tap-actions").count(), 1);

    // 6. A swipe from the left edge drags the thread back over the channel,
    //    which slides in from a third of the way back.
    const inThread = ".thread .thread-scroll";
    await touches(page, inThread, [["touchstart", 5]]);
    await page.waitForTimeout(120); await touches(page, inThread, [["touchmove", 50]]);
    await page.waitForTimeout(120); await touches(page, inThread, [["touchmove", 95]]);
    await page.waitForFunction(() => Math.round(document.querySelector(".thread").getBoundingClientRect().left) === 90);
    const underneath = await left(page, ".conversation");
    assert.ok(underneath < -60 && underneath > -0.3 * 393, `${name}: the channel slides in under the thread, at ${underneath}`);
    //    Only the moving pages change style as the finger moves: nothing
    //    inside them takes the offset from an ancestor, which would restyle
    //    every message on every frame.
    const inherited = await page.evaluate(() => [".thread .reply-body", ".conversation .message-list", ".sidebar"].flatMap(selector => {
      const style = getComputedStyle(document.querySelector(selector));
      const names = new Set([...style].filter(property => property.startsWith("--mobile-swipe")).concat("--mobile-swipe-x", "--mobile-swipe-progress"));
      return [...names].filter(property => style.getPropertyValue(property)).map(property => `${selector} ${property}`);
    }));
    assert.deepEqual(inherited, [], `${name}: the swipe offset is not inherited`);
    //    A short drag released after the finger stopped snaps back, moved
    //    frame by frame: a CSS transition makes WebKit prepare a layer for the
    //    whole thread first, freezing a frame on a long thread.
    await page.waitForTimeout(150); await touches(page, inThread, [["touchend", 95]]);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(await page.evaluate(() => [".thread", ".conversation"].flatMap(selector =>
      document.querySelector(selector).getAnimations().map(animation => `${selector} ${animation.transitionProperty ?? animation.animationName}`))), [],
      `${name}: the thread and channel settle without CSS transitions`);
    await swipeSettled(page);
    assert.equal(await left(page, ".thread"), 0, `${name}: a short slow drag snaps back`);
    //    However far the finger got, a flick back towards the edge cancels.
    await touches(page, inThread, [["touchstart", 5]]);
    for (const x of [80, 160, 240]) { await page.waitForTimeout(40); await touches(page, inThread, [["touchmove", x]]); }
    await page.waitForTimeout(150);
    for (const x of [220, 190, 160]) await touches(page, inThread, [["touchmove", x]]);
    await touches(page, inThread, [["touchend", 160]]);
    await swipeSettled(page);
    assert.equal(await left(page, ".thread"), 0, `${name}: a flick back keeps the thread open`);
    //    A quick short flick finishes: the thread slides out, then closes.
    await touches(page, inThread, [["touchstart", 5]]);
    await touches(page, inThread, [["touchmove", 30]]);
    await touches(page, inThread, [["touchmove", 60]]);
    await touches(page, inThread, [["touchend", 60]]);
    assert.equal(await page.locator(".thread").count(), 1, `${name}: the thread slides out instead of vanishing`);
    await page.waitForFunction(() => (document.querySelector(".thread")?.getBoundingClientRect().left ?? 393) > 200);
    await page.locator(".thread").waitFor({ state: "detached" });
    await swipeSettled(page);
    assert.equal(await left(page, ".conversation"), 0, `${name}: the channel is back in place`);
    //    In a channel, the same swipe goes Home.
    const inChannel = ".conversation .message-list";
    await touches(page, inChannel, [["touchstart", 5]]);
    for (const x of [100, 200, 260]) { await page.waitForTimeout(40); await touches(page, inChannel, [["touchmove", x]]); }
    await page.waitForTimeout(150); await touches(page, inChannel, [["touchend", 260]]);
    await page.waitForFunction(() => document.querySelector(".app").classList.contains("mobile-sidebar-open"));
    await swipeSettled(page);
    assert.equal(await left(page, ".sidebar"), 0, `${name}: Home is in place`);

    // 7. A channel slides in over Home, which waits a third of the way back,
    //    and a thread slides in over the channel. Back slides each one out
    //    before it closes.
    const third = -Math.round(0.3 * 393);
    const animating = selector => page.locator(selector).first().evaluate(element => element.getAnimations().length > 0);
    const settledAt = (selector, x) => page.waitForFunction(([selector, x]) => {
      const element = document.querySelector(selector);
      return element && (Math.round(element.getBoundingClientRect().left) || 0) === x && element.getAnimations().length === 0;
    }, [selector, x]).catch(async () => assert.fail(`${name}: ${selector} did not settle at ${x}, it is at ${await left(page, selector)}`));
    await page.locator(".sidebar .channel-block").getByText("ui-review", { exact: true }).tap();
    assert.ok(await animating(".conversation"), `${name}: the channel slides in`);
    await settledAt(".conversation", 0);
    await settledAt(".sidebar", third);
    await rootRow.locator(".thread-reply-summary").tap();
    assert.ok(await animating(".thread"), `${name}: the thread slides in`);
    await settledAt(".thread", 0);
    await settledAt(".conversation", third);
    await thread.getByRole("button", { name: "Back to channel", exact: true }).tap();
    assert.equal(await page.locator(".thread").count(), 1, `${name}: Back slides the thread out before it closes`);
    await page.locator(".thread").waitFor({ state: "detached" });
    await swipeSettled(page);
    await settledAt(".conversation", 0);
    await page.locator(".conversation").getByRole("button", { name: "Back", exact: true }).tap();
    assert.ok(await animating(".sidebar"), `${name}: Home slides back`);
    await settledAt(".sidebar", 0);
    //    With reduced motion nothing slides: Back closes the thread at once.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator(".sidebar .channel-block").getByText("ui-review", { exact: true }).tap();
    assert.equal(await animating(".conversation"), false, `${name}: no slide with reduced motion`);
    await rootRow.locator(".thread-reply-summary").tap();
    assert.equal(await animating(".thread"), false, `${name}: no slide in with reduced motion`);
    await thread.getByRole("button", { name: "Back to channel", exact: true }).tap();
    await page.locator(".thread").waitFor({ state: "detached", timeout: 200 });
    await page.emulateMedia({ reducedMotion: null });

    // 8. A channel opening for the first time says it is on its way only
    //    after a pause, since a loaded one is placed within a frame or two.
    //    Its messages then rise into place from the reply box, already at the
    //    latest message: the scroller moves, so its scroll position does not.
    const opened = () => page.waitForFunction(() => {
      const list = document.querySelector(".conversation .message-list");
      if (!list || list.hasAttribute("data-restoring")) return null;
      return { animations: list.getAnimations().map(animation => animation.animationName),
        fromLatest: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight) };
    }).then(handle => handle.jsonValue());
    await page.locator(".conversation").getByRole("button", { name: "Back", exact: true }).tap();
    await settledAt(".sidebar", 0);
    await page.locator(".sidebar .channel-block").getByText("ui-notes", { exact: true }).tap();
    const notice = page.locator(".message-list-restoring");
    await notice.waitFor();
    assert.equal(await notice.evaluate(element => getComputedStyle(element).opacity), "0", `${name}: no notice at once`);
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".message-list-restoring")).opacity === "1");
    releaseNotes();
    const rising = await opened();
    assert.deepEqual(rising.animations, ["message-list-rise"], `${name}: the messages rise into place`);
    assert.ok(rising.fromLatest <= 2, `${name}: the list rises already at the latest message, ${rising.fromLatest}px away`);
    await page.waitForFunction(() => document.querySelector(".conversation .message-list").getAnimations().length === 0);
    const list = page.locator(".conversation .message-list");
    assert.equal(await list.evaluate(element => getComputedStyle(element).transform), "none", `${name}: the list comes to rest in place`);
    assert.ok(await list.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight <= 2), `${name}: the list rests at the latest message`);
    assert.ok(await list.evaluate(element => element.scrollHeight > element.clientHeight + 100), `${name}: the opened channel scrolls`);
    //    With reduced motion the messages appear in place.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator(".conversation").getByRole("button", { name: "Back", exact: true }).tap();
    await page.locator(".sidebar .channel-block").getByText("ui-review", { exact: true }).tap();
    assert.deepEqual((await opened()).animations, [], `${name}: no rise with reduced motion`);
    await page.emulateMedia({ reducedMotion: null });

    // 9. A long GitHub link label wraps inside its message, so nothing in the
    //    thread runs past the screen. Whatever still would is clipped: neither
    //    the thread nor the channel pans sideways under a horizontal scroll.
    await rootRow.locator(".thread-reply-summary").tap();
    await settledAt(".thread", 0);
    const linkRow = thread.locator(`[data-message-id="${linkReply.id}"]`);
    await linkRow.evaluate(row => { const scroll = row.closest(".thread-scroll"); scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 80; });
    const fit = await linkRow.locator("a.github-reference").evaluate(link => {
      const scroll = link.closest(".thread-scroll");
      return { overflow: Math.round(link.getBoundingClientRect().right - scroll.getBoundingClientRect().right),
        lines: link.getClientRects().length, scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth };
    });
    assert.ok(fit.overflow <= 0 && fit.lines > 1, `${name}: the long link wraps inside the thread ${JSON.stringify(fit)}`);
    assert.ok(fit.scrollWidth <= fit.clientWidth, `${name}: nothing in the thread is wider than it ${JSON.stringify(fit)}`);
    // A diagonal scroll up over a block wider and taller than the screen:
    //    once it has moved the list up, see how far it moved it sideways.
    const pannedBy = async selector => {
      const scroller = page.locator(selector);
      // The list may follow its latest message as the block grows it; wait
      // until it holds still for a few frames.
      const top = await scroller.evaluate(element => new Promise(done => {
        const wide = document.createElement("div");
        wide.className = "wide-probe"; wide.style.cssText = "width: 900px; height: 2000px";
        element.firstElementChild.append(wide);
        let last = -1, still = 0;
        const check = () => {
          still = element.scrollTop === last ? still + 1 : 0; last = element.scrollTop;
          if (still >= 3) done(last); else requestAnimationFrame(check);
        };
        check();
      }));
      const box = await scroller.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(300, -300);
      await scroller.evaluate((element, top) => new Promise(done => {
        const check = () => element.scrollTop <= top - 100 ? done() : requestAnimationFrame(check);
        check();
      }), top);
      return scroller.evaluate(element => {
        const left = element.scrollLeft;
        element.querySelector(".wide-probe").remove();
        return left;
      });
    };
    // Mobile WebKit takes no wheel input; the rule is the same in both engines.
    if (name === "chromium") assert.equal(await pannedBy(".thread .thread-scroll"), 0, `${name}: the thread does not pan sideways`);
    await thread.getByRole("button", { name: "Back to channel", exact: true }).tap();
    await page.locator(".thread").waitFor({ state: "detached" });
    await settledAt(".conversation", 0);
    if (name === "chromium") assert.equal(await pannedBy(".conversation .message-list"), 0, `${name}: the channel does not pan sideways`);
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await browser.close(); browser = null;
  }

  // Desktop keeps its hover actions and context menu; a click only highlights the message.
  state = freshState(); notesLoaded = Promise.resolve();
  browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block" })).newPage();
  page.setDefaultTimeout(8000);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  const rootRow = page.locator(`.conversation [data-message-id="${root.id}"]`);
  await rootRow.waitFor();

  // A 7-agent channel fits every @ mention candidate at once without scrolling, in both channel and split-thread composers.
  await page.locator(".sidebar").getByRole("button", { name: /ui-notes/ }).click();
  await page.locator(".conversation .composer textarea").waitFor();
  const notesComposer = page.locator(".conversation .composer textarea");
  const notesMentions = page.locator(".conversation .mention-picker");
  await notesComposer.fill("@");
  await notesMentions.waitFor();
  assert.equal(await notesMentions.getByRole("button").count(), sevenAgents.length, "all 7 channel agents appear in @ picker");
  const sevenMetrics = await notesMentions.evaluate(list => ({
    scrollHeight: list.scrollHeight,
    clientHeight: list.clientHeight,
    scrollWidth: list.scrollWidth,
    clientWidth: list.clientWidth,
    maxOptionHeight: Math.max(...Array.from(list.querySelectorAll("button"), el => el.getBoundingClientRect().height)),
  }));
  assert.ok(sevenMetrics.scrollHeight <= sevenMetrics.clientHeight + 1, `7 agents must fit without vertical scroll: ${JSON.stringify(sevenMetrics)}`);
  assert.ok(sevenMetrics.scrollWidth <= sevenMetrics.clientWidth + 1, `mention picker must not overflow horizontally: ${JSON.stringify(sevenMetrics)}`);
  assert.ok(sevenMetrics.maxOptionHeight <= 44, `compact single-line option height <= 44px: ${JSON.stringify(sevenMetrics)}`);
  if (process.env.LANTOR_UI_SCREENSHOTS) {
    await mkdir(process.env.LANTOR_UI_SCREENSHOTS, { recursive: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      await page.waitForTimeout(50);
      await page.screenshot({ animations: "disabled", path: join(process.env.LANTOR_UI_SCREENSHOTS, `mention-picker-7agents-channel-${theme}.png`) });
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  }
  await notesComposer.fill("");
  await page.locator(".sidebar").getByRole("button", { name: /ui-review/ }).click();
  await rootRow.waitFor();

  const composer = page.locator(".conversation .composer textarea");
  const mentions = page.locator(".conversation .mention-picker");
  await composer.fill("@");
  await mentions.waitFor();
  assert.equal(await mentions.getByRole("button").count(), channelAgents.length);
  await composer.press("ArrowUp");
  const lastOption = mentions.locator("button.active");
  assert.ok((await lastOption.textContent()).includes(`@${lastAgent.handle}`));
  assert.ok(await lastOption.evaluate(option => {
    const list = option.parentElement;
    return list.scrollTop > 0 && option.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom;
  }), "the keyboard-selected agent scrolls into view");
  await composer.press("Enter");
  assert.equal(await composer.inputValue(), `@${lastAgent.handle} `);
  await composer.fill("@reviewer-12");
  assert.equal(await mentions.getByRole("button").count(), 1, "typing still filters the full agent list");
  await mentions.getByRole("button").click();
  assert.equal(await composer.inputValue(), `@${lastAgent.handle} `);
  await composer.fill("");
  if (!(await page.locator(".thread").count())) {
    await rootRow.hover();
    await rootRow.getByRole("button", { name: "View replies", exact: true }).click();
    const split = page.getByRole("button", { name: /Split/ });
    if (await split.count()) await split.first().click();
  }
  const row = page.locator(`.thread [data-message-id="${target.id}"]`);
  await row.locator(".markdown-body").click();
  await page.locator(`.thread [data-message-id="${target.id}"].tap-focused`).waitFor();
  assert.equal(await page.locator(".message-tap-actions").count(), 0, "desktop shows no tap actions");
  assert.notEqual(await page.locator(".sidebar").evaluate(element => getComputedStyle(element).backdropFilter), "none", "the desktop sidebar keeps its frosted look");
  {
    // A mouse still gets hover styles.
    const summary = rootRow.locator(".thread-reply-summary");
    const look = () => summary.evaluate(element => { const style = getComputedStyle(element); return [style.backgroundColor, style.borderColor, style.boxShadow].join(" | "); });
    await page.mouse.move(0, 0);
    const resting = await look();
    await summary.hover();
    await page.waitForFunction(([selector, resting]) => { const style = getComputedStyle(document.querySelector(selector)); return [style.backgroundColor, style.borderColor, style.boxShadow].join(" | ") !== resting; },
      [`.conversation [data-message-id="${root.id}"] .thread-reply-summary`, resting], { timeout: 2000 })
      .catch(async () => assert.fail(`desktop hover still highlights the reply summary: ${await look()}`));
  }
  assert.equal(await page.locator(".conversation .message-list").evaluate(element => getComputedStyle(element).animationName), "none", "desktop channels open without the phone's rise");

  // Also verify 7 agents fit without scrolling inside a desktop Split-mode thread composer.
  await page.locator(".sidebar").getByRole("button", { name: /ui-notes/ }).click();
  const notesMsg = page.locator(`.conversation [data-message-id="${notes.at(-1).id}"]`);
  await notesMsg.waitFor();
  await notesMsg.hover();
  await notesMsg.getByRole("button", { name: /Reply in thread|View replies/ }).click();
  const splitButton = page.getByRole("button", { name: /Split/ });
  if (await splitButton.count()) await splitButton.first().click();
  const threadReply = page.locator(".thread .reply-composer textarea");
  await threadReply.waitFor();
  await page.mouse.move(1, 1);
  await threadReply.fill("@");
  const threadMentions = page.locator(".thread .mention-picker");
  await threadMentions.waitFor();
  assert.equal(await threadMentions.getByRole("button").count(), sevenAgents.length);
  assert.ok(await threadMentions.evaluate(list => list.scrollHeight <= list.clientHeight + 1), "7 agents fit without scrolling in split-thread composer");
  assert.ok(await threadMentions.evaluate(list => list.scrollWidth <= list.clientWidth + 1), "split-thread mention picker has no horizontal overflow");
  if (process.env.LANTOR_UI_SCREENSHOTS) {
    for (const theme of ["light", "dark"]) {
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      await page.waitForTimeout(50);
      await page.screenshot({ animations: "disabled", path: join(process.env.LANTOR_UI_SCREENSHOTS, `mention-picker-7agents-split-thread-${theme}.png`) });
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  }
  console.log("phone controls: ok");
} finally {
  await browser?.close();
  await new Promise(done => { api.closeAllConnections?.(); api.close(done); });
}
