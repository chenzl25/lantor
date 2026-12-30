// Production App against an isolated API: panel state, task workflows and app modals.
// Run npm run build first. No live workspace data is read or mutated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium, webkit } from "playwright";
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date().toISOString(), channelId = id(1000), dmId = id(1001);
const agent = { id: id(800), handle: "Hancock", display_name: "Hancock", role: "agent", status: "idle", runtime: "codex",
  model: "gpt-5.6-sol", reasoning_effort: "ultra", service_tier: "", avatar: "H", description: "", launch_command: "", environment_variables: "",
  working_directory: "", workspace_exists: false, workspace_memory_path: "", workspace_memory_exists: false,
  workspace_entries: [], details_loaded: true, daily_budget_micros: 0, subscription_status: null };
const message = (n, extra = {}) => ({ id: id(n), seq: n, channel_id: channelId, thread_root_id: null, sender_agent_id: null,
  sender_name: "Dylan", sender_role: "owner", body: `Discussion ${n}`, is_task: false, thread_followed: false,
  delivery_state: "complete", stream_key: "", task_number: null, task_status: null, attachments: [], artifacts: [], created_at: now, updated_at: now, ...extra });
const root = message(1), reply = message(2, { thread_root_id: root.id, body: "Thread reply" });
const channels = [{ id: channelId, name: "ui-review", kind: "channel", dm_agent_id: null },
  { id: dmId, name: `dm:${agent.id}`, kind: "dm", dm_agent_id: agent.id }].map(c => ({ ...c, description: "", unread_count: 0, github_unread_count: 0, github_review_synced_at: null }));
const initialTasks = ["in_review", "in_review", "in_progress", "todo", "done"].map((status, index) => ({ id: id(900 + index), number: index + 1,
  message_id: root.id, channel_id: channelId, title: index === 0 ? "Web: agent_runs / agent_work_items 按需加载，保留完整任务标题以及所有验收条件和状态变化说明" : `Review the ${status.replace(/_/g, " ")} workflow`,
  status, version: 1, channel_name: "ui-review", assignee_id: index === 3 ? null : agent.id, assignee_name: index === 3 ? null : "Hancock", created_at: now, updated_at: now }));
const state = { db_url: "synthetic://ui-panels", web_base_url: null, owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
  channels, messages: [root, reply, message(3, { channel_id: dmId, body: "Direct conversation" })],
  channel_message_history: channels.map(c => ({ channel_id: c.id, before_seq: null, has_more: false })),
  agents: [agent], tasks: structuredClone(initialTasks), channel_members: [{ channel_id: channelId, agent_id: agent.id }],
  thread_activities: [], saved_messages: [{ id: id(501), message_id: reply.id, channel_id: channelId, channel_name: "ui-review",
    thread_root_id: root.id, sender_name: "Dylan", sender_role: "owner", body: "Saved thread reply for compact typography check",
    message_created_at: now, created_at: now }], dismissed_inbox_items: {}, read_inbox_items: {}, artifacts: [], reminders: [],
  agent_runs: [], agent_work_items: [], agent_activities: [], supervisor: { pid: 42, status: "running", updated_at: now, started_at: now, update_waiting_since: now, update_error: "" },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false }, ui_event_cursor: 0 };
let cursor = 0;
const clients = new Set(), requests = [];
const publish = event => { cursor++; for (const client of clients) client.write(`id: ${cursor}\nevent: lantor\ndata: ${JSON.stringify(event)}\n\n`); };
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
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": ready\n\n"); clients.add(res); res.on("close", () => clients.delete(res)); return;
  }
  let raw = "";
  try { for await (const chunk of req) raw += chunk; }
  catch (error) {
    // Closing a panel or browser can cancel an in-flight profile read.
    if (req.aborted && error.code === "ECONNRESET") return;
    throw error;
  }
  const args = raw ? JSON.parse(raw) : {}; requests.push({ path: url.pathname, args });
  // A slow commit proves the Needs you row hides before the server answers.
  if (url.pathname === "/api/update_task_status" && args.taskId === id(901)) await new Promise(done => setTimeout(done, 600));
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = { ...state, ui_event_cursor: cursor }; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages": result = []; break;
    case "/api/load_channel_messages": result = { messages: state.messages.filter(m => m.channel_id === args.channelId), next_before_seq: null, has_more: false }; break;
    case "/api/load_thread_page": result = { messages: state.messages.filter(m => m.id === args.threadRootId || m.thread_root_id === args.threadRootId), next_before_seq: null, has_more: false }; break;
    case "/api/load_ui_state": result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope]])); break;
    case "/api/replay_ui_events": result = { cursor, replayGap: false, events: [] }; break;
    case "/api/refresh_github_inbox": result = { viewer_login: "owner", synced_at: now, error: null, items: [] }; break;
    case "/api/open_dm_with_agent": result = dmId; break;
    case "/api/update_agent":
      state.agents = [{ ...agent, avatar: args.avatar, model: args.model }];
      publish({ type: "refresh", reason: "agent_updated" });
      break;
    case "/api/update_task_status": state.tasks = state.tasks.map(t => t.id === args.taskId ? { ...t, status: args.status } : t); publish({ type: "refresh", reason: "task_status_updated" }); break;
    case "/api/update_task_title": state.tasks = state.tasks.map(t => t.id === args.taskId ? { ...t, title: args.title } : t); publish({ type: "refresh", reason: "task_title_updated" }); break;
    case "/api/update_ui_preferences":
      result = { font_preset: args.fontPreset ?? null, channel_sort: args.channelSort ?? null };
      state.owner_profile = { ...state.owner_profile, ...result };
      break;
    case "/api/claim_task": state.tasks = state.tasks.map(t => t.id === args.taskId ? { ...t, assignee_id: args.agentId } : t); publish({ type: "refresh", reason: "task_claimed" }); break;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});
await new Promise(done => api.listen(0, "127.0.0.1", done));
let browser;
try {
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    state.agents = [agent];
    state.tasks = structuredClone(initialTasks);
    state.messages = state.messages.map(message => message.id === reply.id ? reply : message);
    browser = await engine.launch();
    const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block", viewport: { width: 1440, height: 960 } });
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${api.address().port}`, { waitUntil: "domcontentloaded" });
    const row = page.locator(`.conversation [data-message-id="${root.id}"]`);
    await row.waitFor(); assert.equal(await page.locator(".thread").count(), 0, "initial channel has no empty thread column");
    // New profiles expose only current GPT models; older saved profiles require a replacement.
    const currentModels = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"];
    await page.locator('.sidebar button[title="New agent"]').click();
    const newAgent = page.getByRole("dialog", { name: "New agent", exact: true });
    await newAgent.waitFor();
    const gallery = newAgent.getByRole("group", { name: "Adventure avatars" });
    assert.equal(await gallery.count(), 0);
    const toggle = newAgent.getByRole("button", { name: "Adventure avatars" });
    await toggle.click();
    const collection = name => gallery.getByRole("button", { name, exact: true });
    assert.equal(await collection("Classic").getAttribute("aria-pressed"), "true");
    const portraits = [];
    for (const name of ["Classic", "Forest", "Mystic"]) {
      await collection(name).click();
      const visible = await gallery.locator("img").evaluateAll(images => Promise.all(images.map(async img => {
        await img.decode();
        return img.src;
      })));
      assert.equal(visible.length, 16);
      portraits.push(...visible);
    }
    assert.equal(new Set(portraits).size, 48);
    const wolf = gallery.getByRole("button", { name: "Ice Wolf" });
    await wolf.click();
    const wolfSrc = await wolf.locator("img").getAttribute("src");
    await collection("Forest").click();
    assert.equal(await newAgent.locator(".agent-avatar-image").getAttribute("src"), wolfSrc);
    await toggle.click();
    await toggle.click();
    assert.equal(await collection("Mystic").getAttribute("aria-pressed"), "true");
    assert.equal(await wolf.getAttribute("aria-pressed"), "true");
    await collection("Classic").click();
    const slime = gallery.getByRole("button", { name: "Green Slime" });
    await slime.click();
    assert.equal(await slime.getAttribute("aria-pressed"), "true");
    assert.equal(await newAgent.locator(".agent-avatar-image").getAttribute("src"), await slime.locator("img").getAttribute("src"));
    await newAgent.getByRole("button", { name: "Random avatar" }).click();
    assert.equal(await slime.getAttribute("aria-pressed"), "false");
    await newAgent.locator('.agent-avatar-image[src^="data:image/svg"]').waitFor();
    await toggle.click();
    const newModel = newAgent.getByRole("combobox", { name: /^Model/ });
    assert.equal(await newModel.inputValue(), "gpt-6-sol");
    assert.deepEqual(await newModel.locator("option").evaluateAll(options => options.map(option => option.value)), currentModels);
    // Antigravity exposes base models alongside a per-model Thinking selector.
    const newRuntime = newAgent.getByRole("combobox", { name: /^Runs on/ });
    await newRuntime.selectOption("antigravity");
    assert.equal(await newModel.inputValue(), "gemini-4-carbon");
    const newThinking = newAgent.getByRole("combobox", { name: /^Thinking/ });
    assert.equal(await newThinking.inputValue(), "medium");
    assert.deepEqual(
      await newThinking.locator("option").evaluateAll(options => options.map(option => option.value)),
      ["low", "medium", "high"],
    );
    await newModel.selectOption("gemini-4-neon");
    assert.deepEqual(
      await newThinking.locator("option").evaluateAll(options => options.map(option => option.value)),
      ["low", "medium", "high", "xhigh"],
    );
    await newThinking.selectOption("xhigh");
    await newModel.selectOption("gemini-3.1-pro");
    assert.equal(await newThinking.inputValue(), "high", "switching from Neon Extra High to 3.1 Pro clamps to High");
    assert.deepEqual(
      await newThinking.locator("option").evaluateAll(options => options.map(option => option.value)),
      ["low", "high"],
    );
    await newAgent.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "@Hancock’s profile", exact: true }).click();
    await page.getByRole("button", { name: "Edit @Hancock", exact: true }).click();
    const editAgent = page.getByRole("dialog", { name: "Edit agent", exact: true });
    await editAgent.waitFor();
    const editModel = editAgent.getByRole("combobox", { name: /^Model/ });
    assert.equal(await editModel.inputValue(), "gpt-5.6-sol");
    assert.equal(await editModel.locator('option[value="gpt-5.6-sol"]').evaluate(option => option.disabled), true);
    assert.equal(await editAgent.getByRole("button", { name: "Save", exact: true }).isDisabled(), true);
    await editAgent.getByText("Choose a GPT-6 or newer model to save this agent.", { exact: true }).waitFor();
    await editModel.selectOption("gpt-6.1-terra");
    assert.equal(await editAgent.getByRole("button", { name: "Save", exact: true }).isEnabled(), true);
    const thinking = editAgent.getByRole("combobox", { name: /^Thinking/ });
    await thinking.selectOption("ultra");
    await editModel.selectOption("gpt-6-luna");
    assert.equal(await thinking.inputValue(), "max", "switching from Terra to Luna clamps Ultra to Max");
    assert.equal(await thinking.locator('option[value="ultra"]').count(), 0);
    await editAgent.getByRole("button", { name: "Adventure avatars" }).click();
    const pig = editAgent.getByRole("button", { name: "Ribbon Pig" });
    const pigSrc = await pig.locator("img").getAttribute("src");
    await pig.click();
    await editAgent.getByRole("button", { name: "Save", exact: true }).click();
    await editAgent.waitFor({ state: "detached" });
    assert.equal(state.agents[0].avatar, "adventure:ribbon-pig");
    const sidebarAvatar = page.getByRole("button", { name: "Message @Hancock", exact: true }).locator("img");
    await sidebarAvatar.waitFor();
    assert.equal(await sidebarAvatar.getAttribute("src"), pigSrc);
    await page.locator(".agent-close").click();
    const openThread = async () => {
      if (page.viewportSize().width <= 760) await row.locator(".markdown-body").click();
      else { await row.hover(); await row.getByRole("button", { name: "View replies", exact: true }).click(); }
      await page.locator(".thread").waitFor();
    };
    await openThread();
    const threadHeader = page.locator(".thread header");
    for (const name of ["Expand all messages in this thread", "Fold all messages in this thread", "Reference this thread"]) {
      assert.equal(await threadHeader.getByRole("button", { name, exact: true }).count(), 0);
    }
    // Focus-first thread: takes the conversation column by default on wide desktop, with optional split mode remembered across reload.
    const conversation = page.locator(".conversation");
    const box = selector => page.locator(selector).first().evaluate(e => { const r = e.getBoundingClientRect(); return { left: r.left, width: r.width }; });
    const shot = async label => { if (process.env.LANTOR_UI_SCREENSHOTS) { await mkdir(process.env.LANTOR_UI_SCREENSHOTS, { recursive: true }); await page.screenshot({ path: join(process.env.LANTOR_UI_SCREENSHOTS, `${label}-${name}.png`) }); } };
    await page.locator("main.app.thread-expanded").waitFor();
    assert.equal(await conversation.isVisible(), false, "focus thread hides the conversation column by default");
    assert.equal(await page.locator(".thread-resize-handle").isVisible(), false, "no resize handle while focused");
    assert.equal(await threadHeader.getByRole("button", { name: "Close thread", exact: true }).count(), 0, "focus header uses Back to channel instead of Close");
    const sidebarBox = await box(".sidebar"), expandedThread = await box(".thread"), content = await box(".thread-scroll-content");
    assert.ok(Math.abs(expandedThread.left - (sidebarBox.left + sidebarBox.width)) <= 1, "thread fills the conversation column");
    assert.ok(content.width <= 920 && Math.abs((content.left - expandedThread.left) - (expandedThread.left + expandedThread.width - content.left - content.width)) <= 20, "reading column is capped and centered");
    const textarea = await box(".reply-composer textarea");
    assert.ok(textarea.left >= content.left && textarea.left + textarea.width <= content.left + content.width + 1, "composer lines up with the reading column");
    await shot("thread-expanded");
    await page.setViewportSize({ width: 1024, height: 960 });
    assert.equal(await threadHeader.getByRole("button", { name: "Split view", exact: true }).isVisible(), false, "compact layout has no split toggle");
    await page.setViewportSize({ width: 1440, height: 960 });
    await threadHeader.getByRole("button", { name: "Split view", exact: true }).click();
    await page.locator("main.app.thread-expanded").waitFor({ state: "detached" });
    assert.equal(await conversation.isVisible(), true);
    const sideBySideThread = await box(".thread");
    assert.ok(expandedThread.width > sideBySideThread.width + 300, "focus thread is wider than split thread");
    assert.equal(await page.evaluate(() => localStorage.getItem("lantor.threadLayoutMode")), "split", "split state is remembered");
    await page.reload(); await row.waitFor();
    await openThread();
    assert.equal(await conversation.isVisible(), true, "reopening a thread keeps remembered split layout");
    await threadHeader.getByRole("button", { name: "Focus thread", exact: true }).click();
    await page.locator("main.app.thread-expanded").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("lantor.threadLayoutMode")), "focus", "focus state is remembered");
    await threadHeader.getByRole("button", { name: "Split view", exact: true }).click();
    await page.locator("main.app.thread-expanded").waitFor({ state: "detached" });
    await threadHeader.getByRole("button", { name: "Show in channel", exact: true }).click();
    assert.equal(await conversation.isVisible(), true, "Locate keeps the channel visible");
    assert.equal(await page.locator(".thread").count(), 1, "Locate keeps the thread open beside the channel");
    // Export as SVG previews in the file sheet first; Close goes back to the thread, Download saves the file.
    const exportSheet = page.getByRole("dialog", { name: "thread-in-ui-review.svg", exact: true });
    await threadHeader.getByRole("button", { name: "Save as image", exact: true }).click();
    await exportSheet.locator("img.attachment-sheet-media").waitFor();
    assert.ok(await exportSheet.locator("img.attachment-sheet-media").evaluate(img => img.complete && img.naturalWidth > 0), "the SVG preview renders");
    await shot("thread-svg-preview");
    await exportSheet.getByRole("button", { name: "Close", exact: true }).click();
    await exportSheet.waitFor({ state: "detached" });
    assert.equal(await page.locator(".thread").count(), 1, "closing the preview keeps the thread open");
    await threadHeader.getByRole("button", { name: "Save as image", exact: true }).click();
    const [svgDownload] = await Promise.all([page.waitForEvent("download"), exportSheet.getByRole("button", { name: "Download", exact: true }).click()]);
    assert.equal(svgDownload.suggestedFilename(), "thread-in-ui-review.svg");
    assert.match(await readFile(await svgDownload.path(), "utf8"), /^<\?xml[\s\S]*<foreignObject[\s\S]*Thread reply/);
    await page.keyboard.press("Escape"); await exportSheet.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Message @Hancock", exact: true }).click();
    await page.locator(".dm-conversation").waitFor();
    await page.locator('.sidebar .channel').filter({ hasText: "ui-review" }).click();
    await page.getByRole("button", { name: "Close thread" }).waitFor();
    await page.getByRole("button", { name: "Close thread" }).click(); await page.locator(".thread").waitFor({ state: "detached" });
    await page.reload(); await row.waitFor(); assert.equal(await page.locator(".thread").count(), 0, "closing is remembered across reload");
    const loadsAllo = (target) => target.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].some((face) => face.family.includes("Allo") && face.status === "loaded");
    });
    const pickFont = async (name) => {
      await page.getByRole("button", { name: "Open settings", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
      await dialog.getByRole("button", { name, exact: true }).click();
      await page.keyboard.press("Escape"); await dialog.waitFor({ state: "detached" });
    };
    assert.equal(await loadsAllo(page), false, "a font that is not selected is not loaded");
    await pickFont("Allo");
    // A second page, because reloading this one can cancel a request, which WebKit reports as a page error.
    const nextVisit = await context.newPage();
    await nextVisit.goto(page.url()); await nextVisit.locator(".sidebar").waitFor();
    assert.equal(await loadsAllo(nextVisit), true, "the selected font is remembered on the next visit");
    await nextVisit.close();
    await pickFont("System");
    await page.locator(".tabs").getByRole("button", { name: "Topics", exact: true }).click();
    await page.locator(".topics-panel").waitFor();
    assert.equal(await page.locator(".topic-row").count(), 4);
    const capture = async label => { if (process.env.LANTOR_UI_SCREENSHOTS) { await mkdir(process.env.LANTOR_UI_SCREENSHOTS, { recursive: true }); await page.screenshot({ path: join(process.env.LANTOR_UI_SCREENSHOTS, `${label}-${name}.png`) }); } };
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 960 });
      await page.waitForTimeout(150);
      assert.ok(await page.locator(".topics-panel").evaluate(e => e.scrollWidth <= e.clientWidth + 1), "topics panel has no horizontal overflow");
      await capture(`topics-${width}-light`);
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByRole("tab", { name: /^Archive/ }).click();
    assert.equal(await page.locator(".topic-row").count(), 1);
    await page.getByRole("combobox", { name: "Task #5 status", exact: true }).selectOption("in_progress");
    await page.getByRole("tab", { name: /^Active/ }).click();
    await page.waitForFunction(() => document.querySelector('select[aria-label="Task #5 status"]')?.value === "in_progress");
    await page.getByRole("button", { name: "Assign task #4", exact: true }).click();
    await page.getByRole("option", { name: /Hancock/ }).click();
    await page.waitForTimeout(200);
    assert.ok(requests.some(r => r.path === "/api/claim_task" && r.args.taskId === id(903) && r.args.agentId === agent.id));
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await page.getByRole("button", { name: "Message @Hancock", exact: true }).click();
    await page.locator(".dm-conversation").waitFor();
    assert.equal(await page.locator(".conversation .tabs").count(), 0);
    const composer = page.getByRole("button", { name: "Send message", exact: true });
    assert.ok(await composer.evaluate(e => { const r = e.getBoundingClientRect(); return r.top > 0 && r.bottom <= innerHeight; }), "DM composer stays in view");
    await page.getByRole("button", { name: "Open settings", exact: true }).focus();
    await page.keyboard.press("Enter");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true }); await settings.waitFor();
    await settings.getByText("A newer build is ready. It takes over when no agent is working.", { exact: true }).waitFor();
    const waitingSupervisor = state.supervisor;
    state.supervisor = { ...waitingSupervisor, update_waiting_since: null };
    publish({ type: "refresh", reason: "supervisor_update" });
    await settings.getByText("A newer build is ready", { exact: false }).waitFor({ state: "detached" });
    assert.match(await settings.getByRole("group", { name: "Supervisor" }).locator(".settings-status").innerText(), /^Running since /, "the supervisor line follows its refresh event");
    state.supervisor = waitingSupervisor;
    await settings.getByRole("button", { name: "Dark", exact: true }).click();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("lantor-ui-error", { detail: "Could not open attachment: permission denied" })));
    await page.getByRole("alert").filter({ hasText: "Could not open attachment" }).waitFor();
    await page.waitForTimeout(200);
    await capture("settings-dark-error");
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("dialog", { name: "Search", exact: true }); await search.waitFor();
    await page.keyboard.press("Escape"); await search.waitFor({ state: "detached" }); assert.equal(await settings.count(), 1, "one Escape closes only the top app dialog");
    await page.keyboard.press("Escape"); await settings.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Open settings");
    for (const [button, label] of [["Activity", "Activity"], ["Topics", "Topics"]]) {
      const trigger = page.locator(".sidebar").getByRole("button", { name: new RegExp(`^${button}`) });
      await trigger.focus(); await page.keyboard.press("Enter"); const dialog = page.getByRole("dialog", { name: label, exact: true }); await dialog.waitFor();
      const box = await dialog.boundingBox();
      assert.deepEqual({ x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) }, { x: 0, y: 0, w: 1440, h: 960 }, `${label} fills desktop viewport`);
      if (button === "Topics") {
        await dialog.getByRole("tab", { name: /^Saved/ }).click();
        await dialog.locator(".saved-row").first().waitFor();
        const deskSaved = await dialog.evaluate(el => ({
          h2: parseFloat(getComputedStyle(el.querySelector(".dialog-header h2")).fontSize),
          body: parseFloat(getComputedStyle(el.querySelector(".saved-row p")).fontSize),
          dupHeading: el.querySelectorAll(".saved-row h3").length,
        }));
        assert.ok(deskSaved.h2 <= 16 && deskSaved.body <= 13 && deskSaved.dupHeading === 0, `desktop saved typography: ${JSON.stringify(deskSaved)}`);
      }
      await page.keyboard.press("Tab"); assert.ok(await dialog.evaluate(e => e.contains(document.activeElement)));
      await page.keyboard.press("Escape"); await dialog.waitFor({ state: "detached" });
      assert.equal(await trigger.evaluate(e => e === document.activeElement), true, `${label} returns focus`);
    }
    // Desktop workspace views switch in place via the top bar, while Search stays a centered Command Palette.
    await page.locator(".sidebar").getByRole("button", { name: /^Activity/ }).click();
    const wsActivity = page.getByRole("dialog", { name: "Activity", exact: true }); await wsActivity.waitFor();
    await wsActivity.getByRole("navigation", { name: "Workspace views" }).getByRole("button", { name: /^Needs you/ }).click();
    const wsNeeds = page.getByRole("dialog", { name: "Needs you", exact: true }); await wsNeeds.waitFor();
    const wsNeedsBox = await wsNeeds.boundingBox();
    assert.deepEqual({ x: Math.round(wsNeedsBox.x), y: Math.round(wsNeedsBox.y), w: Math.round(wsNeedsBox.width), h: Math.round(wsNeedsBox.height) }, { x: 0, y: 0, w: 1440, h: 960 }, "Needs you fills desktop viewport");
    await wsNeeds.getByRole("navigation", { name: "Workspace views" }).getByRole("button", { name: /^GitHub/ }).click();
    const wsGithub = page.getByRole("dialog", { name: "GitHub notifications", exact: true }); await wsGithub.waitFor();
    const wsGithubBox = await wsGithub.boundingBox();
    assert.deepEqual({ x: Math.round(wsGithubBox.x), y: Math.round(wsGithubBox.y), w: Math.round(wsGithubBox.width), h: Math.round(wsGithubBox.height) }, { x: 0, y: 0, w: 1440, h: 960 }, "GitHub fills desktop viewport");
    await wsGithub.getByRole("button", { name: "Open search", exact: true }).click();
    const paletteSearch = page.getByRole("dialog", { name: "Search", exact: true }); await paletteSearch.waitFor();
    const paletteBox = await paletteSearch.boundingBox();
    assert.ok(paletteBox.width <= 860 && paletteBox.x > 100 && paletteBox.y > 20, `Search stays a centered command palette: ${JSON.stringify(paletteBox)}`);
    await page.keyboard.press("Escape"); await paletteSearch.waitFor({ state: "detached" });
    await page.locator(".sidebar").getByRole("button", { name: /^Topics/ }).click();
    const wsTopics = page.getByRole("dialog", { name: "Topics", exact: true }); await wsTopics.waitFor();
    await wsTopics.locator(".workspace-back-button").click();
    await wsTopics.waitFor({ state: "detached" });
    // Portaled modals must follow Settings -> Text size (e.g. Small shrinks Saved typography inside Topics).
    await page.getByRole("button", { name: "Open settings" }).click();
    const textSizeSettings = page.getByRole("dialog", { name: "Settings", exact: true }); await textSizeSettings.waitFor();
    await textSizeSettings.getByRole("button", { name: "Small", exact: true }).click();
    await page.keyboard.press("Escape"); await textSizeSettings.waitFor({ state: "detached" });
    await page.locator(".sidebar").getByRole("button", { name: /^Topics/ }).click();
    const compactTopicsDialog = page.getByRole("dialog", { name: "Topics", exact: true }); await compactTopicsDialog.waitFor();
    await compactTopicsDialog.getByRole("tab", { name: /^Saved/ }).click();
    await compactTopicsDialog.locator(".saved-row p").waitFor();
    const compactSavedBody = await compactTopicsDialog.locator(".saved-row p").evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    assert.ok(compactSavedBody <= 12, `small chatTextSize should scale portaled Topics Saved tab (got ${compactSavedBody}px)`);
    await page.keyboard.press("Escape"); await compactTopicsDialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Open settings" }).click();
    await textSizeSettings.waitFor();
    await textSizeSettings.getByRole("button", { name: "Default", exact: true }).click();
    await page.keyboard.press("Escape"); await textSizeSettings.waitFor({ state: "detached" });
    await page.locator('.sidebar .channel').filter({ hasText: "ui-review" }).click();
    await page.locator(".tabs").getByRole("button", { name: "Topics", exact: true }).click(); await capture("topics-desktop-dark");
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileNav = page.getByRole("navigation", { name: "Primary mobile navigation" });
    await mobileNav.getByRole("button", { name: /Needs you/ }).click();
    const needsDialog = page.getByRole("dialog", { name: "Needs you", exact: true });
    await needsDialog.waitFor();
    assert.equal(await needsDialog.locator(".mobile-bottom-nav").count(), 1, "mobile navigation stays inside the active dialog");
    assert.equal(await needsDialog.locator(".workspace-switcher").isVisible(), false, "desktop workspace switcher stays hidden on mobile");
    const doneButtons = needsDialog.locator(".needs-you-task-done"), reviewCount = await doneButtons.count(), marked = requests.length;
    await needsDialog.getByRole("button", { name: "Mark task #2 done", exact: true }).click();
    assert.equal(await doneButtons.count(), reviewCount - 1, "Done hides the row before the server answers");
    await page.waitForTimeout(900);
    assert.equal(await doneButtons.count(), reviewCount - 1, "the row stays hidden once the task reloads as done");
    const afterDone = requests.slice(marked);
    assert.ok(afterDone.some(r => r.path === "/api/update_task_status" && r.args.taskId === id(901) && r.args.status === "done"));
    assert.ok(afterDone.some(r => r.path === "/api/load_ui_state" && r.args.scopes.includes("tasks")));
    assert.ok(!afterDone.some(r => r.path === "/api/load_ui_state" && r.args.scopes.includes("thread_activities")), "a status change does not reload thread activities");
    await mobileNav.getByRole("button", { name: /Activity/ }).click();
    await page.getByRole("dialog", { name: "Activity", exact: true }).waitFor();
    await needsDialog.waitFor({ state: "detached" });
    await mobileNav.getByRole("button", { name: "Search", exact: true }).click();
    const mobileSearch = page.getByRole("dialog", { name: "Search", exact: true });
    await mobileSearch.waitFor();
    await mobileNav.getByRole("button", { name: "Home", exact: true }).click();
    await mobileSearch.waitFor({ state: "detached" });
    await page.locator(".mobile-topics-entry").getByRole("button", { name: /^Topics/ }).click();
    const mobileTopics = page.getByRole("dialog", { name: "Topics", exact: true });
    await mobileTopics.waitFor();
    await mobileTopics.getByRole("tab", { name: /^Saved/ }).click();
    await mobileTopics.locator(".saved-row").first().waitFor();
    const mobileSavedMetrics = await mobileTopics.evaluate(el => {
      const row = el.querySelector(".saved-row");
      const unsave = el.querySelector(".saved-unsave");
      return {
        h2: parseFloat(getComputedStyle(el.querySelector(".dialog-header h2")).fontSize),
        metaStrong: parseFloat(getComputedStyle(el.querySelector(".saved-row-meta strong")).fontSize),
        body: parseFloat(getComputedStyle(el.querySelector(".saved-row p")).fontSize),
        dupHeading: el.querySelectorAll(".saved-row h3").length,
        unsaveVisible: Boolean(unsave && getComputedStyle(unsave).display !== "none" && unsave.getBoundingClientRect().width > 0),
        overflows: el.scrollWidth > el.clientWidth + 1 || (row && row.scrollWidth > row.clientWidth + 1),
      };
    });
    assert.ok(
      mobileSavedMetrics.h2 <= 15 && mobileSavedMetrics.metaStrong <= 12 && mobileSavedMetrics.body <= 12
        && mobileSavedMetrics.dupHeading === 0 && mobileSavedMetrics.unsaveVisible && !mobileSavedMetrics.overflows,
      `mobile saved layout: ${JSON.stringify(mobileSavedMetrics)}`,
    );
    await mobileNav.getByRole("button", { name: "Home", exact: true }).click();
    await mobileTopics.waitFor({ state: "detached" });
    await page.locator('.sidebar .channel').filter({ hasText: "ui-review" }).click();
    await openThread();
    await capture("thread-mobile-before-reference");
    await page.getByRole("button", { name: "Thread options", exact: true }).click();
    await capture("thread-mobile-menu");
    assert.equal(await page.getByRole("menuitem", { name: "Save as image", exact: true }).count(), 1);
    await page.getByRole("menuitem", { name: "Save as image", exact: true }).click();
    const mobileExport = page.getByRole("dialog", { name: "thread-in-ui-review.svg", exact: true });
    await mobileExport.locator("img.attachment-sheet-media").waitFor();
    // The preview is scaled down by transform (WebKit clips foreignObject in a downsized <img>) and fits the sheet.
    await page.waitForFunction(() => document.querySelector("img.attachment-sheet-svg")?.style.transform.startsWith("scale("));
    const fit = await mobileExport.locator(".attachment-sheet-svg-frame").evaluate(frame => {
      const img = frame.querySelector("img"), box = img.getBoundingClientRect(), frameBox = frame.getBoundingClientRect();
      return { scaled: box.width < img.naturalWidth, inside: box.left >= frameBox.left - 1 && box.right <= frameBox.right + 1, height: Math.abs(box.height - frameBox.height) <= 1 };
    });
    assert.deepEqual(fit, { scaled: true, inside: true, height: true });
    await capture("thread-mobile-svg-preview");
    await mobileExport.getByRole("button", { name: "Close", exact: true }).click();
    await mobileExport.waitFor({ state: "detached" });
    assert.equal(await page.locator(".thread").count(), 1, "closing the mobile preview returns to the thread");
    await page.getByRole("button", { name: "Thread options", exact: true }).click();
    assert.equal(await page.getByRole("menuitem", { name: "Show in channel", exact: true }).count(), 1);
    for (const name of ["Expand all messages", "Fold all messages", "Reference thread"]) {
      assert.equal(await page.getByRole("menuitem", { name, exact: true }).count(), 0);
    }
    await page.getByRole("button", { name: "Thread options", exact: true }).click();
    await page.locator(".reply-composer textarea").fill(`[[thread:${root.id}]]`);
    await page.waitForTimeout(200);
    assert.equal(await page.locator(".thread").count(), 1, "reference kind must not become another fullscreen panel");
    const preview = page.locator(".reply-composer .message-reference-stack");
    await preview.waitFor();
    const referenceGeometry = await preview.evaluate(e => {
      const rect = e.getBoundingClientRect(), composer = e.closest(".reply-composer").getBoundingClientRect();
      const token = document.querySelector(".reply-composer .composer-reference-token");
      return { height: rect.height, withinComposer: rect.top >= composer.top && rect.bottom <= composer.bottom,
        tokenPosition: getComputedStyle(token).position, tokenDisplay: getComputedStyle(token).display };
    });
    assert.ok(referenceGeometry.height < 150 && referenceGeometry.withinComposer, "preview stays inside the reply composer");
    assert.equal(referenceGeometry.tokenPosition, "static"); assert.equal(referenceGeometry.tokenDisplay, "inline");
    assert.ok(await page.locator(".thread-scroll").evaluate(e => e.clientHeight > 200), "conversation stays visible after inserting reference");
    assert.ok((await page.locator(".reply-composer textarea").inputValue()).includes(`[[thread:${root.id}]]`));
    await capture("thread-mobile-referenced");
    await page.locator(".reply-composer textarea").evaluate(e => { e.focus(); e.setSelectionRange(e.value.length, e.value.length); });
    await page.keyboard.insertText("Keep this unsaved reply");
    await preview.getByRole("button", { name: "Remove quote", exact: true }).click();
    await preview.waitFor({ state: "detached" });
    assert.equal((await page.locator(".reply-composer textarea").inputValue()).trim(), "Keep this unsaved reply");
    await page.locator(".reply-composer textarea").fill("");
    await page.locator(".reply-composer textarea").blur();
    await page.getByRole("button", { name: "Back to channel", exact: true }).click();
    await page.locator(".thread").waitFor({ state: "detached" });
    const channelComposer = page.locator(".conversation .composer textarea");
    await channelComposer.fill(`Context [[thread:${root.id}]] and [[message:${reply.id}]]`);
    assert.equal(await page.locator(".thread").count(), 0, "a channel draft reference must not create a thread panel");
    // Both chips are labelled "Remove quote"; the thread reference is first.
    await page.getByRole("button", { name: "Remove quote", exact: true }).first().click();
    assert.equal(await channelComposer.inputValue(), `Context  and [[message:${reply.id}]]`);
    await channelComposer.fill(""); await channelComposer.blur();
    const referencedReply = { ...reply, body: `Attached [[thread:${root.id}]]` };
    state.messages = state.messages.map(message => message.id === reply.id ? referencedReply : message);
    publish({ type: "message_upsert", message: referencedReply });
    await openThread();
    const inline = page.locator(".reply-list .message-reference-card.reference-thread"); await inline.waitFor();
    assert.equal(await page.locator(".thread").count(), 1);
    assert.ok(await inline.evaluate(e => e.getBoundingClientRect().height < 80 && getComputedStyle(e).position !== "fixed"));
    assert.deepEqual(errors, []);
    console.log(`${name}: empty/restored/closed/mobile thread, expanded thread toggle/reload/locate, SVG export preview/close/download (desktop + mobile menu), DM composer, wrapping task titles at 1440/1024/390, status groups/filters/edit/reopen, app modal layering/history/focus, mobile bottom navigation, thread reference entry/remove/paste/inline layout passed`);
    await browser.close(); browser = null;
  }
} finally { await browser?.close(); for (const client of clients) client.end(); api.closeAllConnections(); await new Promise(done => api.close(done)); }
