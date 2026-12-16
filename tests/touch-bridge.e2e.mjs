// Verifies the macOS 27 native touch bridge, dual-screen adaptive desktop touch
// layout, Settings touch preference/status, multi-finger gestures, and touch-only
// pull-to-refresh across Chromium desktop, WebKit desktop, and WebKit iPhone.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const channelId = id(1000);
const createdAt = "2026-01-05T09:00:00.000Z";
const minutesAgo = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

const root = {
  id: id(1), seq: 1, channel_id: channelId, thread_root_id: null, sender_agent_id: null,
  sender_name: "Dylan", sender_role: "owner",
  body: "Check code:\n```ts\nconst a = 1;\nconst b = 2;\nconst c = a + b;\n```",
  is_task: false, thread_followed: false, delivery_state: "complete", stream_key: "",
  task_number: null, task_status: null, attachments: [], artifacts: [],
  created_at: createdAt, updated_at: createdAt,
};

const agent = {
  id: id(800), handle: "Speed", display_name: "Speed", role: "agent", status: "idle", runtime: "claude",
  model: "", reasoning_effort: "", service_tier: "", avatar: "S", description: "", launch_command: "",
  environment_variables: "", working_directory: "", workspace_exists: false, workspace_memory_path: "",
  workspace_memory_exists: false, workspace_entries: [], details_loaded: true, daily_budget_micros: 0,
  subscription_status: null,
};

const inboxItems = () => [
  {
    thread_id: "101", repository: "org/repo", subject_type: "PullRequest",
    title: "Add native macOS 27 touch bridge", number: 101,
    url: "https://github.com/org/repo/pull/101", reason: "review_requested",
    unread: true, updated_at: minutesAgo(3), thread_root_id: null, channel_id: channelId,
  },
  {
    thread_id: "102", repository: "org/docs", subject_type: "Issue",
    title: "Document dual-screen touch behavior", number: 102,
    url: "https://github.com/org/docs/issues/102", reason: "mention",
    unread: false, updated_at: minutesAgo(25), thread_root_id: null, channel_id: null,
  },
];

let refreshCount = 0;
const state = () => ({
  db_url: "synthetic://touch-bridge",
  web_base_url: null,
  owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels: [{
    id: channelId, name: "lantor-dev", kind: "channel", dm_agent_id: null, description: "",
    unread_count: 0, github_unread_count: 1, github_unread_from_inbox: true,
    github_review_synced_at: new Date().toISOString(), github_issue_synced_at: new Date().toISOString(),
  }],
  messages: [root],
  channel_message_history: [{ channel_id: channelId, before_seq: null, has_more: false }],
  agents: [agent],
  tasks: [],
  channel_members: [{ channel_id: channelId, agent_id: agent.id }],
  thread_activities: [],
  saved_messages: [],
  dismissed_inbox_items: {},
  read_inbox_items: {},
  artifacts: [],
  reminders: [],
  agent_runs: [],
  agent_work_items: [],
  agent_activities: [],
  supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false },
  ui_event_cursor: 0,
  github_inbox: {
    enabled: true, account_login: "octo", synced_at: new Date().toISOString(),
    error: null, items: inboxItems(),
  },
});

const dist = resolve("dist");
const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    const file = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(dist + "/")) { res.writeHead(404).end(); return; }
    try {
      const mime = { html: "text/html", js: "application/javascript", css: "text/css", png: "image/png", woff: "font/woff", woff2: "font/woff2" };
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
  for await (const chunk of req) raw += chunk;
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = state(); break;
    case "/api/load_channel_messages": result = { messages: [root], next_before_seq: null, has_more: false, thread_activities: [] }; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages": result = []; break;
    case "/api/replay_ui_events": result = { cursor: 0, replayGap: false, events: [] }; break;
    case "/api/load_github_references": result = { repositories: [], items: [] }; break;
    case "/api/lookup_github_references": case "/api/lookup_github_inbox_details": result = { error: null, items: [] }; break;
    case "/api/load_github_review_queue":
      result = { account: { login: "octo", host: "github.com" }, binding: null, review_requests: [], issues: [] };
      break;
    case "/api/load_channel_wiki":
      result = { channel_id: channelId, revision: null, history_count: 0 };
      break;
    case "/api/refresh_github_inbox":
      refreshCount += 1;
      result = state().github_inbox;
      break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise(done => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;

async function runDesktopAdaptive(engine, name) {
  refreshCount = 0;
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    await page.locator(".message-card").first().waitFor();

    // 1. Desktop starts in compact pointer mode; hover-only actions and touch Pinpoint stay hidden.
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "pointer", `${name}: default pointer mode`);
    const hoverActionsOpacityPointer = await page.locator(".message-card .message-hover-actions").first().evaluate(el => Number(getComputedStyle(el).opacity));
    assert.equal(hoverActionsOpacityPointer, 0, `${name}: message hover actions hidden in pointer mode`);
    const floatingCopyOpacityPointer = await page.locator(".code-block-copy.floating").first().evaluate(el => Number(getComputedStyle(el).opacity));
    assert.equal(floatingCopyOpacityPointer, 0, `${name}: floating code copy hidden in pointer mode`);
    assert.equal(await page.locator(".topbar-touch-pinpoint").isVisible(), false, `${name}: touch Pinpoint button hidden in pointer mode`);

    // 2. Direct touch flips to touch mode, reveals floating code copy + touch Pinpoint, and enables channel message tap-focus.
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 11, clientX: 400, clientY: 300 }));
    });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "touch", `${name}: touch switches inputMode`);
    await page.waitForFunction(() => {
      const btn = document.querySelector(".message-card .message-hover-actions button");
      const copy = document.querySelector(".code-block-copy.floating");
      return Boolean(
        btn
        && parseFloat(getComputedStyle(btn).width) >= 36
        && copy
        && Number(getComputedStyle(copy).opacity) > 0.8,
      );
    });
    assert.equal(await page.locator(".topbar-touch-pinpoint").isVisible(), true, `${name}: touch Pinpoint button visible in desktop touch mode`);

    // Tapping a channel message in desktop touch mode reveals its top-right hover actions cleanly.
    const firstCard = page.locator(".message-card").first();
    await firstCard.evaluate(el => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await page.waitForFunction(() => {
      const card = document.querySelector(".message-card.tap-focused");
      const actions = card?.querySelector(".message-hover-actions");
      return Boolean(card && actions && Number(getComputedStyle(actions).opacity) === 1);
    });
    // Tapping the same card toggles tap-focus back off.
    await firstCard.evaluate(el => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await page.waitForFunction(() => !document.querySelector(".message-card.tap-focused"));

    // 2b. Channel tabs support Liquid Glass scrubbing for both touch PointerEvents
    // and macOS 27 WKWebView's mouse-spoofed `pointermove`-before-`mousedown` sequence.
    const tabsBar = page.locator(".tabs");
    const chatTabBox = await tabsBar.getByRole("button", { name: "Chat" }).boundingBox();
    const tasksTabBox = await tabsBar.getByRole("button", { name: "Tasks" }).boundingBox();
    await tabsBar.evaluate((el, pts) => {
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 15, clientX: pts.fromX, clientY: pts.y }));
      el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", pointerId: 15, clientX: pts.toX, clientY: pts.y }));
    }, { fromX: chatTabBox.x + chatTabBox.width / 2, toX: tasksTabBox.x + tasksTabBox.width / 2, y: chatTabBox.y + chatTabBox.height / 2 });
    await page.locator('.tabs[data-scrubbing="true"]').waitFor();
    await tabsBar.evaluate((el, pts) => {
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 15, clientX: pts.toX, clientY: pts.y }));
    }, { toX: tasksTabBox.x + tasksTabBox.width / 2, y: chatTabBox.y + chatTabBox.height / 2 });
    await page.locator(".tabs button.active", { hasText: "Tasks" }).waitFor();

    // Verify macOS 27 WKWebView spoofed mouse drag (pointermove arrives before delayed mousedown) promotes cleanly.
    await page.waitForTimeout(360);
    await page.mouse.move(chatTabBox.x + 10, chatTabBox.y + 10);
    await page.mouse.move(chatTabBox.x + 30, chatTabBox.y + 10);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "pointer", `${name}: mouse move returns to pointer before probe`);
    await tabsBar.evaluate((el, pts) => {
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0, buttons: 1, pointerId: 16, clientX: pts.fromX, clientY: pts.y }));
      el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", button: 0, buttons: 1, pointerId: 16, clientX: pts.toX, clientY: pts.y }));
    }, { fromX: tasksTabBox.x + tasksTabBox.width / 2, toX: chatTabBox.x + chatTabBox.width / 2, y: chatTabBox.y + chatTabBox.height / 2 });
    await page.locator('.tabs[data-scrubbing="true"]').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "touch", `${name}: pre-mousedown pointermove promotes touch mode`);
    await tabsBar.evaluate((el, pts) => {
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 0, buttons: 0, pointerId: 16, clientX: pts.toX, clientY: pts.y }));
    }, { toX: chatTabBox.x + chatTabBox.width / 2, y: chatTabBox.y + chatTabBox.height / 2 });
    await page.locator(".tabs button.active", { hasText: "Chat" }).waitFor();

    // 3. GitHub inbox reveals Done beside timestamp without overlapping, and supports touch pull-to-refresh.
    await page.locator(".quick-actions").getByRole("button", { name: /GitHub/ }).click();
    const panel = page.getByRole("dialog", { name: "GitHub notifications" });
    await panel.waitFor();
    const row101 = panel.locator('.github-inbox-row[data-thread-id="101"]');
    await row101.waitFor();
    // Re-trigger touch mode because Playwright's `.click()` above dispatches a synchronous mouse press.
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 22, clientX: 500, clientY: 300 }));
    });
    await page.waitForFunction(() => {
      const done = document.querySelector('.github-inbox-row[data-thread-id="101"] .github-inbox-done');
      return done && Number(getComputedStyle(done).opacity) > 0.5;
    });
    const doneLayout = await row101.evaluate(row => {
      const done = row.querySelector(".github-inbox-done");
      const time = row.querySelector(".github-inbox-row-end time");
      const doneRect = done.getBoundingClientRect();
      const timeRect = time.getBoundingClientRect();
      return {
        opacity: Number(getComputedStyle(done).opacity),
        width: doneRect.width,
        overlap: !(timeRect.right <= doneRect.left + 1 || doneRect.right <= timeRect.left + 1),
      };
    });
    assert.ok(doneLayout.opacity > 0.5, `${name}: Done visible in touch mode`);
    assert.ok(doneLayout.width >= 36, `${name}: Done hit target expanded`);
    assert.equal(doneLayout.overlap, false, `${name}: timestamp and Done do not overlap in touch mode`);

    // Verify #361/#368 adaptive touch targets + WorkspaceSwitcher touch-scrubbing.
    const lantorBtnHeight = await row101.locator(".github-lantor-btn").first().evaluate(el => el.getBoundingClientRect().height);
    assert.ok(lantorBtnHeight >= 36, `${name}: GitHub Lantor action button expanded to >=36px in touch mode (got ${lantorBtnHeight})`);
    const switcherTabHeight = await panel.locator(".workspace-switcher-tab").first().evaluate(el => el.getBoundingClientRect().height);
    assert.ok(switcherTabHeight >= 36, `${name}: WorkspaceSwitcher tab expanded to >=36px in touch mode (got ${switcherTabHeight})`);
    assert.equal(await panel.locator(".workspace-switcher-pinpoint").isVisible(), true, `${name}: WorkspaceSwitcher Pinpoint trigger visible in touch mode`);

    const switcher = panel.locator(".workspace-switcher");
    const ghSwitcherBox = await switcher.getByRole("button", { name: /GitHub/ }).boundingBox();
    const needsSwitcherBox = await switcher.getByRole("button", { name: /Needs you/ }).boundingBox();
    await switcher.evaluate((el, pts) => {
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 25, clientX: pts.fromX, clientY: pts.y }));
      el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", pointerId: 25, clientX: pts.toX, clientY: pts.y }));
    }, { fromX: ghSwitcherBox.x + ghSwitcherBox.width / 2, toX: needsSwitcherBox.x + needsSwitcherBox.width / 2, y: ghSwitcherBox.y + ghSwitcherBox.height / 2 });
    await panel.locator('.workspace-switcher[data-scrubbing="true"]').waitFor();
    await switcher.evaluate((el, pts) => {
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 25, clientX: pts.toX, clientY: pts.y }));
    }, { toX: needsSwitcherBox.x + needsSwitcherBox.width / 2, y: ghSwitcherBox.y + ghSwitcherBox.height / 2 });
    const needsPanel = page.getByRole("dialog", { name: "Needs you" });
    await needsPanel.waitFor();
    await needsPanel.locator(".workspace-switcher").getByRole("button", { name: /GitHub/ }).click();
    await panel.waitFor();
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 26, clientX: 500, clientY: 300 }));
    });

    // Touch pull-to-refresh triggers refresh_github_inbox.
    const refreshesBefore = refreshCount;
    const scrollBox = panel.locator(".github-inbox-scroll");
    const box = await scrollBox.boundingBox();
    await scrollBox.evaluate((node, coords) => {
      node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 33, clientX: coords.x, clientY: coords.y }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", pointerId: 33, clientX: coords.x, clientY: coords.y + 95 }));
    }, { x: box.x + 120, y: box.y + 40 });
    await panel.locator(".touch-pull-indicator.armed", { hasText: "Release to refresh" }).waitFor();
    await scrollBox.evaluate((node, coords) => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 33, clientX: coords.x, clientY: coords.y + 95 }));
    }, { x: box.x + 120, y: box.y + 40 });
    await page.waitForTimeout(100);
    assert.equal(refreshCount, refreshesBefore + 1, `${name}: touch pull-to-refresh refreshes GitHub inbox`);

    // Mouse downward drag must NOT trigger pull-to-refresh.
    await page.waitForTimeout(360);
    await page.mouse.move(box.x + 120, box.y + 40);
    await page.mouse.move(box.x + 140, box.y + 40);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "pointer", `${name}: mouse move snaps back to pointer mode`);
    await scrollBox.evaluate((node, coords) => {
      node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 44, clientX: coords.x, clientY: coords.y }));
      node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: coords.x, clientY: coords.y }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 44, clientX: coords.x, clientY: coords.y + 110 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 44, clientX: coords.x, clientY: coords.y + 110 }));
    }, { x: box.x + 120, y: box.y + 40 });
    await page.waitForTimeout(80);
    assert.equal(refreshCount, refreshesBefore + 1, `${name}: mouse drag never triggers pull-to-refresh`);

    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });

    // 4. Settings -> Touchscreen layout -> Always compact suppresses touch mode.
    await page.getByRole("button", { name: /Settings/i }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.waitFor();
    await settings.getByRole("button", { name: "Always compact" }).click();
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 55, clientX: 200, clientY: 200 }));
    });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "pointer", `${name}: Always compact suppresses touch layout`);
    await settings.getByRole("button", { name: "Adaptive" }).click();
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 56, clientX: 200, clientY: 200 }));
    });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "touch", `${name}: Adaptive restores touch layout`);

    assert.deepEqual(errors, []);
    console.log(`ok - ${name}`);
  } finally {
    await browser.close();
  }
}

async function runNativeBridgeSimulation(engine, name) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    // Mock Tauri IPC + event bus to verify native macOS 27 bridge events end-to-end.
    await page.addInitScript(() => {
      const callbacks = new Map();
      const listeners = new Map();
      let nextId = 1;
      window.__streamToggles = [];
      window.__emitNativeTouchEvent = (payload) => {
        const list = listeners.get("lantor://touch-bridge") || [];
        for (const cbId of list) {
          const fn = callbacks.get(cbId);
          if (fn) fn({ event: "lantor://touch-bridge", id: cbId, payload });
        }
      };
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener() {},
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback(callback) {
          const id = nextId++;
          callbacks.set(id, callback);
          return id;
        },
        unregisterCallback(id) {
          callbacks.delete(id);
        },
        async invoke(cmd, args) {
          if (cmd === "get_touch_bridge_state") {
            return {
              nativeAvailable: true,
              screenTouchCapable: true,
              screenBuiltin: true,
              screenName: "Built-in Retina Display",
              displayId: 1,
              inputMode: "pointer",
              activeTouchCount: 0,
              touchSwipeNavigationEnabled: true,
              streamMovesEnabled: false,
            };
          }
          if (cmd === "set_direct_touch_stream") {
            window.__streamToggles.push(Boolean(args?.enabled));
            return {
              nativeAvailable: true,
              screenTouchCapable: true,
              screenBuiltin: true,
              screenName: "Built-in Retina Display",
              displayId: 1,
              inputMode: "touch",
              activeTouchCount: 1,
              touchSwipeNavigationEnabled: true,
              streamMovesEnabled: Boolean(args?.enabled),
            };
          }
          if (cmd === "plugin:event|listen") {
            const list = listeners.get(args.event) || [];
            list.push(args.handler);
            listeners.set(args.event, list);
            return args.handler;
          }
          if (cmd === "plugin:event|unlisten") return null;
          if (cmd === "api_request") {
            const path = args?.headers?.["lantor-path"] || "/api/bootstrap";
            const resp = await fetch(path, {
              method: args?.headers?.["lantor-method"] || "POST",
              headers: { "content-type": "application/json" },
              body: args?.body ? new Uint8Array(args.body) : undefined,
            });
            return await resp.arrayBuffer();
          }
          return null;
        },
      };
    });

    await page.goto(origin);
    await page.waitForFunction(() => document.documentElement.dataset.touchScreen === "true");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "pointer", `${name}: initial native state is pointer on touch screen`);

    // Native direct_touch flips immediately to touch.
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "direct_touch",
      phase: "began",
      activeTouchCount: 1,
      displayId: 1,
      points: [{ id: "t1", x: 300, y: 200, phase: "began", coalesced: false }],
      timestampMs: 1234,
    }));
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "touch", `${name}: native direct_touch sets touch mode`);

    // Native direct_touch stream drives Liquid Glass tab scrubbing at 0ms even without DOM PointerEvents.
    const tabsBar = page.locator(".tabs");
    const chatBox = await tabsBar.getByRole("button", { name: "Chat" }).boundingBox();
    const wikiBox = await tabsBar.getByRole("button", { name: "Wiki" }).boundingBox();
    await page.evaluate((pts) => {
      window.__emitNativeTouchEvent({
        kind: "direct_touch", phase: "began", activeTouchCount: 1, displayId: 1,
        points: [{ id: "scrub1", x: pts.fromX, y: pts.y, phase: "began", coalesced: false }],
        timestampMs: 2000,
      });
      window.__emitNativeTouchEvent({
        kind: "direct_touch", phase: "moved", activeTouchCount: 1, displayId: 1,
        points: [{ id: "scrub1", x: pts.toX, y: pts.y, phase: "moved", coalesced: false }],
        timestampMs: 2020,
      });
    }, { fromX: chatBox.x + chatBox.width / 2, toX: wikiBox.x + wikiBox.width / 2, y: chatBox.y + chatBox.height / 2 });
    await page.locator('.tabs[data-scrubbing="true"]').waitFor();
    await page.evaluate((pts) => {
      window.__emitNativeTouchEvent({
        kind: "direct_touch", phase: "ended", activeTouchCount: 0, displayId: 1,
        points: [{ id: "scrub1", x: pts.toX, y: pts.y, phase: "ended", coalesced: false }],
        timestampMs: 2040,
      });
    }, { toX: wikiBox.x + wikiBox.width / 2, y: chatBox.y + chatBox.height / 2 });
    await page.locator(".tabs button.active", { hasText: "Wiki" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__streamToggles), [true, false], `${name}: native tab scrub acquires and releases direct touch stream`);
    // Return to Chat via 2-finger swipe tests below.
    await tabsBar.getByRole("button", { name: "Chat" }).click();
    await page.locator(".tabs button.active", { hasText: "Chat" }).waitFor();

    // Native 2-finger swipe cycles Chat -> Tasks -> GitHub and back.
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "left",
    }));
    await page.locator(".tabs button.active", { hasText: "Tasks" }).waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "left",
    }));
    await page.locator(".tabs button.active", { hasText: "GitHub" }).waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "right",
    }));
    await page.locator(".tabs button.active", { hasText: "Tasks" }).waitFor();

    // Native 3-finger swipe down opens Needs you; 2-finger swipe cycles full-viewport workspace views; 3-finger swipe up closes any workspace view.
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "three_finger_swipe", direction: "down",
    }));
    const needsYou = page.getByRole("dialog", { name: "Needs you" });
    await needsYou.waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "left",
    }));
    await page.getByRole("dialog", { name: "Activity" }).waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "left",
    }));
    await page.getByRole("dialog", { name: "Saved messages" }).waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "left",
    }));
    const ghDialog = page.getByRole("dialog", { name: "GitHub notifications" });
    await ghDialog.waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "two_finger_swipe", direction: "right",
    }));
    const savedDialog = page.getByRole("dialog", { name: "Saved messages" });
    await savedDialog.waitFor();
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "three_finger_swipe", direction: "up",
    }));
    await savedDialog.waitFor({ state: "detached" });

    // Native 3-finger tap opens Pinpoint UI hands-free.
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "gesture", gesture: "three_finger_tap",
    }));
    const pinpointDialog = page.getByRole("dialog", { name: "Pinpoint UI" });
    await pinpointDialog.waitFor();
    await page.keyboard.press("Escape");
    await pinpointDialog.waitFor({ state: "detached" });

    // Dual-screen move onto DELL P3225QE resets touchScreen + inputMode and reflects in Settings.
    await page.evaluate(() => window.__emitNativeTouchEvent({
      kind: "state",
      state: {
        nativeAvailable: true,
        screenTouchCapable: false,
        screenBuiltin: false,
        screenName: "DELL P3225QE",
        displayId: 5,
        inputMode: "pointer",
        activeTouchCount: 0,
        touchSwipeNavigationEnabled: true,
        streamMovesEnabled: false,
      },
    }));
    assert.equal(await page.evaluate(() => document.documentElement.dataset.touchScreen), "false", `${name}: DELL screen marks touchScreen=false`);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.inputMode), "pointer", `${name}: DELL screen resets inputMode=pointer`);

    await page.getByRole("button", { name: /Settings/i }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.waitFor();
    await settings.getByText("DELL P3225QE · Non-touch display").waitFor();

    assert.deepEqual(errors, []);
    console.log(`ok - ${name}: native bridge simulation`);
  } finally {
    await browser.close();
  }
}

async function runIphoneBaseline(engine, name) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", ...devices["iPhone 13"] });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    await page.waitForFunction(() => document.documentElement.dataset.inputMode === "touch");
    assert.deepEqual(errors, []);
    console.log(`ok - ${name}`);
  } finally {
    await browser.close();
  }
}

try {
  await runDesktopAdaptive(chromium, "chromium desktop");
  await runDesktopAdaptive(webkit, "webkit desktop");
  await runNativeBridgeSimulation(chromium, "chromium desktop");
  await runIphoneBaseline(webkit, "webkit iphone");
} finally {
  api.close();
}
