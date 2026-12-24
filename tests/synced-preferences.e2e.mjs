// Font and channel order shared between devices, against a synthetic API.
// Run npm run build first. Each browser context stands for one device.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = minutes => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const channels = [["alpha", 1], ["bravo", 3], ["charlie", 2]].map(([name, minutes], n) => ({
  id: id(1000 + n), name, kind: "channel", dm_agent_id: null, description: "", unread_count: 0,
  github_unread_count: 0, github_review_synced_at: null, latest_message_at: at(minutes) }));
const byName = ["alpha", "bravo", "charlie"], byRecent = ["bravo", "charlie", "alpha"];
const freshOwner = () => ({ display_name: "Owner", avatar: "D", description: "", watched_apps: [], font_preset: null, channel_sort: null });
const state = { db_url: "synthetic://synced-preferences", web_base_url: null, owner_profile: freshOwner(),
  channels, messages: [], channel_message_history: channels.map(c => ({ channel_id: c.id, before_seq: null, has_more: false })),
  agents: [], tasks: [], channel_members: [], thread_activities: [], saved_messages: [], dismissed_inbox_items: {},
  read_inbox_items: {}, artifacts: [], reminders: [], agent_runs: [], agent_work_items: [], agent_activities: [],
  supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false }, ui_event_cursor: 0 };

let cursor = 0, saves = [], failSaves = false, saveDelays = [], bootstrapGate = null;
const clients = new Set();
const publish = event => { cursor++; for (const client of clients) client.write(`id: ${cursor}\nevent: lantor\ndata: ${JSON.stringify(event)}\n\n`); };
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
    res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": ready\n\n");
    clients.add(res); res.on("close", () => clients.delete(res)); return;
  }
  let raw = ""; for await (const chunk of req) raw += chunk;
  const args = raw ? JSON.parse(raw) : {};
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": await bootstrapGate; result = { ...state, ui_event_cursor: cursor }; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages": result = []; break;
    case "/api/load_channel_messages": case "/api/load_thread_page": result = { messages: [], next_before_seq: null, has_more: false }; break;
    case "/api/load_ui_state": result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope]])); break;
    case "/api/replay_ui_events": result = { cursor, replayGap: false, events: [] }; break;
    case "/api/load_antigravity_capabilities": result = { models: [], modes: [], commands: [] }; break;
    case "/api/load_cli_version": result = { runtime: args.runtime, command: args.runtime, installed: "1.0.0", latest: null, update_available: false, problem: null, checked_at: at(0) }; break;
    case "/api/update_ui_preferences": {
      const delay = saveDelays.shift();
      if (delay) await new Promise(done => setTimeout(done, delay));
      if (failSaves) { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, message: "fixture failure" })); return; }
      saves.push(args);
      state.owner_profile = { ...state.owner_profile,
        font_preset: args.fontPreset ?? state.owner_profile.font_preset,
        channel_sort: args.channelSort ?? state.owner_profile.channel_sort };
      result = { font_preset: state.owner_profile.font_preset, channel_sort: state.owner_profile.channel_sort };
      publish({ type: "refresh", reason: "owner_profile_updated" });
      break;
    }
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});
await new Promise(done => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;

let browser;
try {
  for (const [engineName, engine] of Object.entries({ chromium, webkit })) {
    state.owner_profile = freshOwner(); saves = [];
    browser = await engine.launch();
    const errors = [];
    const device = async (stored = {}, width = 1440) => {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: 900 } });
      await context.addInitScript(values => {
        if (sessionStorage.getItem("seeded")) return;
        sessionStorage.setItem("seeded", "1");
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
      }, stored);
      const page = await context.newPage(); page.setDefaultTimeout(10000);
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      return page;
    };
    const sidebarReady = page => page.getByRole("button", { name: "A–Z", exact: true }).waitFor();
    const font = page => page.evaluate(() => document.documentElement.dataset.fontPreset);
    const fontIs = (page, value) => page.waitForFunction(value => document.documentElement.dataset.fontPreset === value, value);
    const order = page => page.evaluate(names => [...document.querySelectorAll(".sidebar button")]
      .map(button => button.textContent.trim()).filter(text => names.includes(text)), byName);
    const orderIs = async (page, expected, message) => {
      for (let n = 0; n < 100 && JSON.stringify(await order(page)) !== JSON.stringify(expected); n++) await page.waitForTimeout(50);
      assert.deepEqual(await order(page), expected, message);
    };
    const pickFont = async (page, label) => {
      const dialog = page.getByRole("dialog", { name: "Settings" });
      if (!await dialog.count()) await page.getByRole("button", { name: "Open settings" }).click();
      await dialog.getByRole("group", { name: "Font" }).getByRole("button", { name: label, exact: true }).click();
    };

    // An upgrade leaves every device as it was.
    const mac = await device({ "lantor.fontPreset": "space-grotesk", "lantor.themePreference": "dark" });
    const other = await device({ "lantor.fontPreset": "allo", "lantor.sidebarChannelSort": "recent" });
    await sidebarReady(mac); await sidebarReady(other);
    assert.deepEqual([await font(mac), await font(other)], ["space-grotesk", "allo"], "devices keep their own font until one changes");
    await orderIs(mac, byName, "and their own order"); await orderIs(other, byRecent);
    assert.deepEqual(saves, [], "opening a device stores nothing");

    // A change on either device reaches the other without a reload.
    await mac.getByRole("button", { name: "Latest first", exact: true }).click();
    await other.getByRole("button", { name: "A–Z", exact: true }).click();
    await orderIs(other, byName); await orderIs(mac, byName, "the channel order follows the latest choice");
    assert.equal(await font(other), "allo", "changing the order does not touch the font");
    await pickFont(mac, "System");
    await fontIs(mac, "system"); await fontIs(other, "system");
    assert.equal(await other.evaluate(() => localStorage.getItem("lantor.fontPreset")), "system", "the shared value is cached");
    assert.deepEqual(await Promise.all([mac, other].map(page => page.evaluate(() => document.documentElement.dataset.theme))),
      ["dark", "light"], "the theme stays with each device");
    assert.deepEqual(saves, [{ channelSort: "recent" }, { channelSort: "name" }, { fontPreset: "system" }]);

    // A device that never chose starts with the shared values, on a phone too.
    await pickFont(mac, "Allo"); await fontIs(other, "allo");
    const phone = await device({}, 390);
    await fontIs(phone, "allo");

    // The cached value paints before the backend answers.
    let openGate; bootstrapGate = new Promise(done => { openGate = done; });
    await phone.reload({ waitUntil: "domcontentloaded" });
    await phone.waitForFunction(() => document.documentElement.dataset.fontPreset);
    assert.equal(await font(phone), "allo", "a restart does not flash the default font");
    openGate(); bootstrapGate = null;

    // Quick changes settle on the last one even when an earlier save is slow.
    saves = []; saveDelays = [400, 0];
    await pickFont(mac, "System"); await pickFont(mac, "Space Grotesk");
    await fontIs(other, "space-grotesk");
    assert.deepEqual(saves, [{ fontPreset: "system" }, { fontPreset: "space-grotesk" }], "saves keep their order");
    assert.equal(await font(mac), "space-grotesk");

    // A choice that could not be saved does not stay on one device.
    failSaves = true;
    await pickFont(mac, "Allo");
    await fontIs(mac, "space-grotesk");
    await mac.getByText("fixture failure").first().waitFor();
    assert.equal(await font(other), "space-grotesk");
    failSaves = false;
    assert.deepEqual(errors, []);
    await browser.close(); browser = null;
    console.log(`${engineName}: synced preferences passed`);
  }
} finally {
  await browser?.close();
  for (const client of clients) client.destroy();
  api.close();
}
