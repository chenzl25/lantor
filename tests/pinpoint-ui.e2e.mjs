// Verifies Pinpoint UI ("指哪改哪") end-to-end across Chromium desktop,
// simulated macOS 27 Tauri (native Retina snapshot + 0ms coalesced direct touch),
// ImageLightbox -> Annotate flow (To draft + Send), WebKit desktop, and WebKit iPhone.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const lantorDevId = id(1000);
const vllmDevId = id(1001);
const pedroDmId = id(1002);
const archDmId = id(1003);
const createdAt = "2026-01-05T09:00:00.000Z";
const screenshotsDir = process.env.LANTOR_UI_SCREENSHOTS || "";

// Synthetic SVG preview served as a message image attachment for ImageLightbox -> Annotate testing.
const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1b2230"/>
      <stop offset="100%" stop-color="#10141c"/>
    </linearGradient>
  </defs>
  <rect width="960" height="540" fill="url(#bg)"/>
  <rect x="44" y="42" width="872" height="72" rx="14" fill="#252e40" stroke="#3c4963"/>
  <text x="72" y="86" fill="#f2f6ff" font-family="system-ui, sans-serif" font-size="24" font-weight="700">Lantor Dashboard Preview</text>
  <rect x="44" y="142" width="420" height="340" rx="16" fill="#202838" stroke="#364259"/>
  <text x="72" y="188" fill="#8fb7ff" font-family="system-ui, sans-serif" font-size="18" font-weight="600">Latency Panel</text>
  <rect x="72" y="218" width="364" height="220" rx="12" fill="#161c28"/>
  <polyline points="94,392 162,336 226,358 302,268 378,292 414,244" fill="none" stroke="#30d158" stroke-width="5" stroke-linecap="round"/>
  <rect x="496" y="142" width="420" height="340" rx="16" fill="#202838" stroke="#364259"/>
  <text x="524" y="188" fill="#ffd180" font-family="system-ui, sans-serif" font-size="18" font-weight="600">Action Buttons</text>
  <rect x="524" y="226" width="160" height="48" rx="12" fill="#0a84ff"/>
  <text x="564" y="256" fill="#ffffff" font-family="system-ui, sans-serif" font-size="17" font-weight="600">Deploy</text>
</svg>`;

const rootMessage = {
  id: id(1),
  seq: 1,
  channel_id: lantorDevId,
  thread_root_id: null,
  sender_agent_id: id(800),
  sender_name: "Pedro",
  sender_role: "agent",
  body: "Here is the latest UI preview screenshot for review.",
  is_task: false,
  thread_followed: false,
  delivery_state: "complete",
  stream_key: "",
  task_number: null,
  task_status: null,
  attachments: [
    {
      id: id(501),
      storage_path: "sample-preview.svg",
      original_name: "dashboard-preview.svg",
      mime_type: "image/svg+xml",
      size_bytes: Buffer.byteLength(SAMPLE_SVG),
    },
  ],
  artifacts: [],
  created_at: createdAt,
  updated_at: createdAt,
};

const vllmRootMessage = {
  id: id(2),
  seq: 1,
  channel_id: vllmDevId,
  thread_root_id: null,
  sender_agent_id: null,
  sender_name: "Dylan",
  sender_role: "owner",
  body: "Reviewing kernel benchmarks here.",
  is_task: false,
  thread_followed: false,
  delivery_state: "complete",
  stream_key: "",
  task_number: null,
  task_status: null,
  attachments: [],
  artifacts: [],
  created_at: createdAt,
  updated_at: createdAt,
};

const agents = [
  {
    id: id(800),
    handle: "Pedro",
    display_name: "Pedro",
    role: "agent",
    status: "idle",
    runtime: "antigravity",
    model: "",
    reasoning_effort: "",
    service_tier: "",
    avatar: "P",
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
  },
  {
    id: id(801),
    handle: "arch",
    display_name: "arch",
    role: "agent",
    status: "idle",
    runtime: "claude",
    model: "",
    reasoning_effort: "",
    service_tier: "",
    avatar: "A",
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
  },
];

let sentMessages = [];
let messageSeq = 10;

function parseMultipartSendMessage(contentType, bodyBuffer) {
  const match = /boundary=([^;\s]+)/i.exec(contentType || "");
  if (!match) {
    return { request: JSON.parse(bodyBuffer.toString("utf8")), files: [] };
  }
  const boundary = Buffer.from(`--${match[1].replace(/^"|"$/g, "")}`);
  const files = [];
  let request = null;

  let offset = bodyBuffer.indexOf(boundary);
  while (offset !== -1) {
    const start = offset + boundary.length;
    if (bodyBuffer[start] === 0x2d && bodyBuffer[start + 1] === 0x2d) break;
    const headerStart = bodyBuffer[start] === 0x0d && bodyBuffer[start + 1] === 0x0a ? start + 2 : start;
    const headerEnd = bodyBuffer.indexOf(Buffer.from("\r\n\r\n"), headerStart);
    if (headerEnd === -1) break;
    const headersText = bodyBuffer.subarray(headerStart, headerEnd).toString("utf8");
    const nextBoundary = bodyBuffer.indexOf(boundary, headerEnd + 4);
    if (nextBoundary === -1) break;
    // Strip trailing \r\n before the next boundary
    const partEnd = nextBoundary >= 2 && bodyBuffer[nextBoundary - 2] === 0x0d && bodyBuffer[nextBoundary - 1] === 0x0a
      ? nextBoundary - 2
      : nextBoundary;
    const partData = bodyBuffer.subarray(headerEnd + 4, partEnd);

    const nameMatch = /name="([^"]+)"/.exec(headersText);
    const filenameMatch = /filename="([^"]+)"/.exec(headersText);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headersText);
    if (nameMatch?.[1] === "request") {
      request = JSON.parse(partData.toString("utf8"));
    } else if (filenameMatch) {
      files.push({
        name: filenameMatch[1],
        contentType: typeMatch?.[1]?.trim() || "application/octet-stream",
        bytes: Buffer.from(partData),
      });
    }
    offset = nextBoundary;
  }
  return { request, files };
}

function buildState() {
  return {
    db_url: "synthetic://pinpoint-ui",
    web_base_url: null,
    owner_profile: { display_name: "Dylan", avatar: "D", description: "" },
    channels: [
      {
        id: lantorDevId,
        name: "lantor-dev",
        kind: "channel",
        dm_agent_id: null,
        description: "",
        unread_count: 0,
        github_unread_count: 0,
        github_unread_from_inbox: false,
        github_review_synced_at: null,
        github_issue_synced_at: null,
      },
      {
        id: vllmDevId,
        name: "vllm-dev",
        kind: "channel",
        dm_agent_id: null,
        description: "",
        unread_count: 0,
        github_unread_count: 0,
        github_unread_from_inbox: false,
        github_review_synced_at: null,
        github_issue_synced_at: null,
      },
      {
        id: pedroDmId,
        name: `dm:${agents[0].id}`,
        kind: "dm",
        dm_agent_id: agents[0].id,
        description: "",
        unread_count: 0,
        github_unread_count: 0,
        github_unread_from_inbox: false,
        github_review_synced_at: null,
        github_issue_synced_at: null,
      },
      {
        id: archDmId,
        name: `dm:${agents[1].id}`,
        kind: "dm",
        dm_agent_id: agents[1].id,
        description: "",
        unread_count: 0,
        github_unread_count: 0,
        github_unread_from_inbox: false,
        github_review_synced_at: null,
        github_issue_synced_at: null,
      },
    ],
    messages: [rootMessage, vllmRootMessage],
    channel_message_history: [
      { channel_id: lantorDevId, before_seq: null, has_more: false },
      { channel_id: vllmDevId, before_seq: null, has_more: false },
    ],
    agents,
    tasks: [],
    channel_members: [
      { channel_id: lantorDevId, agent_id: agents[0].id },
      { channel_id: lantorDevId, agent_id: agents[1].id },
      { channel_id: vllmDevId, agent_id: agents[0].id },
    ],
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
    github_inbox: { enabled: false, account_login: null, synced_at: null, error: null, items: [] },
  };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngSize(buffer) {
  assert.ok(buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_MAGIC), "expected valid PNG header");
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}
const dist = resolve("dist");
const uploadedBlobs = new Map();

const api = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/attachments/")) {
    const key = decodeURIComponent(url.pathname.slice("/api/attachments/".length));
    if (key === "sample-preview.svg" || key === id(501)) {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end(SAMPLE_SVG);
      return;
    }
    const stored = uploadedBlobs.get(key);
    if (stored) {
      res.writeHead(200, { "content-type": stored.contentType }).end(stored.bytes);
      return;
    }
    res.writeHead(404).end();
    return;
  }

  if (!url.pathname.startsWith("/api/")) {
    const file = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!file.startsWith(dist + "/")) {
      res.writeHead(404).end();
      return;
    }
    try {
      const mime = {
        html: "text/html",
        js: "application/javascript",
        css: "text/css",
        png: "image/png",
        svg: "image/svg+xml",
        woff: "font/woff",
        woff2: "font/woff2",
      };
      res.writeHead(200, { "content-type": mime[file.split(".").pop()] || "application/octet-stream" }).end(
        await readFile(file),
      );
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

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bodyBuffer = Buffer.concat(chunks);

  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap":
      result = buildState();
      break;
    case "/api/load_channel_messages": {
      const payload = JSON.parse(bodyBuffer.toString("utf8") || "{}");
      const channelMessages = payload.channelId === vllmDevId ? [vllmRootMessage] : [rootMessage];
      result = { messages: channelMessages, next_before_seq: null, has_more: false, thread_activities: [] };
      break;
    }
    case "/api/load_channel_previews":
    case "/api/load_activity_messages":
    case "/api/search_messages":
      result = [];
      break;
    case "/api/replay_ui_events":
      result = { cursor: 0, replayGap: false, events: [] };
      break;
    case "/api/load_github_references":
      result = { repositories: [], items: [] };
      break;
    case "/api/lookup_github_references":
    case "/api/lookup_github_inbox_details":
      result = { error: null, items: [] };
      break;
    case "/api/load_channel_wiki":
      result = { channel_id: lantorDevId, revision: null, history_count: 0 };
      break;
    case "/api/send_message": {
      const parsed = parseMultipartSendMessage(req.headers["content-type"], bodyBuffer);
      const reqPayload = parsed.request || {};
      const persistedAttachments = parsed.files.map((file, index) => {
        const attachmentId = id(9000 + messageSeq + index);
        const storagePath = `uploaded-${Date.now()}-${index}-${file.name}`;
        uploadedBlobs.set(storagePath, { contentType: file.contentType, bytes: file.bytes });
        uploadedBlobs.set(attachmentId, { contentType: file.contentType, bytes: file.bytes });
        return {
          id: attachmentId,
          storage_path: storagePath,
          original_name: file.name,
          mime_type: file.contentType,
          size_bytes: file.bytes.length,
        };
      });
      const persisted = {
        id: reqPayload.messageId || id(5000 + messageSeq),
        seq: ++messageSeq,
        channel_id: reqPayload.channelId,
        thread_root_id: reqPayload.threadRootId ?? null,
        sender_agent_id: null,
        sender_name: "Dylan",
        sender_role: "owner",
        body: reqPayload.body || "",
        is_task: Boolean(reqPayload.asTask),
        thread_followed: false,
        delivery_state: "complete",
        stream_key: "",
        task_number: null,
        task_status: null,
        attachments: persistedAttachments,
        artifacts: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      sentMessages.push({ request: reqPayload, files: parsed.files, persisted });
      result = persisted;
      break;
    }
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
});

await new Promise((done) => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;
if (screenshotsDir) await mkdir(screenshotsDir, { recursive: true });

async function drawCircle(page, cx, cy, r) {
  await page.mouse.move(cx + r, cy);
  await page.mouse.down();
  for (let i = 1; i <= 16; i++) {
    const angle = (i / 16) * Math.PI * 2;
    await page.mouse.move(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
  }
  await page.mouse.up();
}

async function runDesktopBrowserFlow(engine, name, captureShots = false) {
  sentMessages = [];
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin);
    await page.locator(".quick-actions").getByRole("button", { name: /Needs you/ }).waitFor();

    // Desktop sidebar omits a dedicated Pinpoint button (triggered via Cmd/Ctrl+Shift+P instead).
    assert.equal(
      await page.locator(".quick-actions").getByRole("button", { name: "Pinpoint" }).count(),
      0,
      `${name}: desktop sidebar should not render a Pinpoint quick-action row`,
    );

    // Locate a real target button in the live UI BEFORE opening Pinpoint.
    const needsYouBtn = page.locator(".quick-actions").getByRole("button", { name: /Needs you/ });
    const targetBox = await needsYouBtn.boundingBox();
    assert.ok(targetBox, `${name}: Needs you button should be visible`);

    // 1. Open Live Pinpoint UI via global Cmd/Ctrl+Shift+P shortcut.
    await page.keyboard.press("Control+Shift+KeyP");
    const dialog = page.getByRole("dialog", { name: "Pinpoint UI" });
    await dialog.waitFor();

    // 1b. Simulate a macOS 27 WKWebView cursor-warp jump: pointerdown at stale far-right cursor,
    //     immediately followed by pointermove on Needs you -> must re-anchor and NOT keep the stale tail!
    await page.evaluate(({ tx, ty }) => {
      const canvas = document.querySelector('[data-testid="pinpoint-canvas"]');
      canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 33, clientX: 980, clientY: 620 }));
      canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 33, clientX: tx, clientY: ty }));
      canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 33, clientX: tx + 14, clientY: ty + 8 }));
      canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 33, clientX: tx + 18, clientY: ty + 10 }));
    }, { tx: targetBox.x + targetBox.width / 2, ty: targetBox.y + targetBox.height / 2 });
    await dialog.locator(".pinpoint-chip").first().waitFor();
    const warpedChipText = await dialog.locator(".pinpoint-chip-text").first().textContent();
    assert.ok(
      warpedChipText && warpedChipText.includes("button.channel.quick-action-row"),
      `${name}: cursor-warp re-anchor should inspect target under finger instead of stale cursor, got "${warpedChipText}"`,
    );
    await dialog.getByRole("button", { name: "Clear all marks" }).click();

    // 2. Circle the Needs you button with default Pen tool -> auto-detects DOM element through inert layer!
    await drawCircle(page, targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, 26);
    await dialog.locator(".pinpoint-chip").first().waitFor();
    const firstChipText = await dialog.locator(".pinpoint-chip-text").first().textContent();
    assert.ok(
      firstChipText && firstChipText.includes("button.channel.quick-action-row"),
      `${name}: DOM hit-test through inert should detect Needs you button, got "${firstChipText}"`,
    );

    // 3. Draw an Arrow pointing at the message card + drop a Pin, then Undo the Pin.
    await dialog.getByRole("button", { name: "Arrow" }).click();
    await page.mouse.move(720, 320);
    await page.mouse.down();
    await page.mouse.move(540, 220, { steps: 6 });
    await page.mouse.up();
    assert.equal(await dialog.locator(".pinpoint-chip").count(), 2, `${name}: arrow adds second chip`);

    await dialog.getByRole("button", { name: "Pin", exact: true }).click();
    await page.mouse.click(860, 460);
    assert.equal(await dialog.locator(".pinpoint-chip").count(), 3, `${name}: pin adds third chip`);

    await dialog.getByRole("button", { name: "Undo last mark" }).click();
    assert.equal(await dialog.locator(".pinpoint-chip").count(), 2, `${name}: undo removes last mark`);

    // Verify Destination popover clearly separates Channels vs Direct messages, renders DM agent
    // avatars + names instead of raw dm:<uuid>, and Escape closes only the popover.
    const destTrigger = dialog.getByRole("button", { name: "Destination" });
    await destTrigger.click();
    const destMenu = dialog.getByRole("listbox", { name: "Destination options" });
    await destMenu.waitFor();
    const destMenuText = await destMenu.textContent();
    assert.ok(destMenuText && destMenuText.includes("Channels") && destMenuText.includes("Direct messages"), `${name}: destination menu groups channels and DMs`);
    assert.ok(!destMenuText.includes("dm:"), `${name}: destination menu must not leak raw dm:<uuid> identifiers, got "${destMenuText}"`);
    assert.ok((await destMenu.locator(".pinpoint-picker-option-avatar.agent-avatar").count()) >= 2, `${name}: DM options render agent avatars`);
    if (captureShots) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-dest-picker-desktop-light.png") });
    }
    await page.keyboard.press("Escape");
    await destMenu.waitFor({ state: "hidden" });
    assert.equal(await dialog.isVisible(), true, `${name}: Escape closes open destination popover without closing Pinpoint overlay`);

    // Select @Pedro via custom avatar-bearing Mention agent popover and type a note.
    const agentTrigger = dialog.getByRole("button", { name: "Mention agent" });
    await agentTrigger.click();
    const agentMenu = dialog.getByRole("listbox", { name: "Mention agent options" });
    await agentMenu.waitFor();
    assert.ok((await agentMenu.locator(".pinpoint-picker-option-avatar.agent-avatar").count()) >= 2, `${name}: agent picker renders agent avatars`);
    if (captureShots) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-agent-picker-desktop-light.png") });
    }
    await agentMenu.getByRole("option", { name: /@Pedro/ }).click();
    await agentMenu.waitFor({ state: "hidden" });
    assert.equal(await agentTrigger.locator(".agent-avatar").count(), 1, `${name}: selected @agent trigger displays agent avatar`);
    const noteInput = dialog.getByLabel("Pinpoint note");
    await noteInput.fill("Please tighten this sidebar spacing");

    // Verify macOS WebKit Pinyin IME confirmation (keyCode 229, isComposing, or immediate
    // post-compositionend Enter) NEVER prematurely submits the Pinpoint note.
    await noteInput.evaluate((input) => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false, bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, isComposing: true, bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", keyCode: 229, isComposing: false, bubbles: true, cancelable: true }));
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "zhongwen" }));
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, isComposing: false, bubbles: true, cancelable: true }));
    });
    assert.equal(await dialog.isVisible(), true, `${name}: IME confirmation Enter must keep Pinpoint open`);
    assert.equal(sentMessages.length, 0, `${name}: IME confirmation Enter must not send message`);

    if (captureShots) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-live-desktop-light.png") });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await page.waitForTimeout(100);
      await destTrigger.click();
      await destMenu.waitFor();
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-live-desktop-dark.png") });
      await page.keyboard.press("Escape");
      await destMenu.waitFor({ state: "hidden" });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    }

    // 4. Plain Enter (after IME ends) sends -> uploads real PNG + structured DOM message!
    await page.waitForTimeout(50);
    await noteInput.focus();
    await noteInput.press("Enter");
    await dialog.waitFor({ state: "hidden" });

    assert.equal(sentMessages.length, 1, `${name}: one pinpoint message sent`);
    const sent = sentMessages[0];
    assert.equal(sent.request.channelId, lantorDevId);
    assert.ok(sent.request.body.startsWith("@Pedro Please tighten this sidebar spacing\n"), `${name}: body mentions @Pedro`);
    assert.ok(sent.request.body.includes("**Pinpoint UI**"), `${name}: structured header present`);
    assert.ok(sent.request.body.includes("button.channel.quick-action-row"), `${name}: DOM selector included`);
    assert.equal(sent.files.length, 1, `${name}: one PNG attachment uploaded`);
    assert.equal(sent.files[0].contentType, "image/png");
    assert.ok(sent.files[0].bytes.subarray(0, 8).equals(PNG_MAGIC), `${name}: uploaded file is a valid PNG`);
    assert.ok(sent.files[0].bytes.length > 4000, `${name}: schematic PNG should have substantial image bytes`);

    // 5. Test global Cmd/Ctrl+Shift+P toggle AND DM destination routing (disables cross-mention).
    await page.keyboard.press("Control+Shift+KeyP");
    const dmDialog = page.getByRole("dialog", { name: "Pinpoint UI" });
    await dmDialog.waitFor();
    await dmDialog.getByRole("button", { name: "Mention agent" }).click();
    await dmDialog.getByRole("listbox", { name: "Mention agent options" }).getByRole("option", { name: /@arch/ }).click();
    await dmDialog.getByRole("button", { name: "Destination" }).click();
    await dmDialog.getByRole("listbox", { name: "Destination options" }).getByRole("option", { name: /@Pedro/ }).click();
    const lockedAgentBtn = dmDialog.getByRole("button", { name: "Mention agent" });
    assert.equal(await lockedAgentBtn.isDisabled(), true, `${name}: DM destination locks Mention agent picker`);
    assert.ok((await lockedAgentBtn.textContent())?.includes("@Pedro"), `${name}: DM destination shows direct agent handle`);
    assert.equal(await dmDialog.getByRole("button", { name: "Destination" }).locator(".agent-avatar").count(), 1, `${name}: DM destination trigger displays agent avatar`);
    await dmDialog.getByLabel("Pinpoint note").fill("Check DM route");
    await dmDialog.getByRole("button", { name: "Send" }).click();
    await dmDialog.waitFor({ state: "hidden" });
    assert.equal(sentMessages.length, 2, `${name}: DM pinpoint message sent`);
    assert.equal(sentMessages[1].request.channelId, pedroDmId, `${name}: DM pinpoint routes to Pedro DM channel`);
    assert.ok(!sentMessages[1].request.body.startsWith("@arch"), `${name}: DM send must not prepend unrelated @agent mention`);

    // 5b. Test configurable Live UI default target (★ button + Settings) and verify
    //     saved defaults apply to Live UI from other channels while Image Lightbox ignores them.
    await page.locator(".sidebar").getByRole("button", { name: /vllm-dev/ }).click();
    await page.keyboard.press("Control+Shift+KeyP");
    const defaultSetupDialog = page.getByRole("dialog", { name: "Pinpoint UI" });
    await defaultSetupDialog.waitFor();
    assert.ok(
      (await defaultSetupDialog.getByRole("button", { name: "Destination" }).textContent())?.includes("vllm-dev"),
      `${name}: before saving defaults, Live UI starts on active channel #vllm-dev`,
    );
    await defaultSetupDialog.getByRole("button", { name: "Destination" }).click();
    await defaultSetupDialog.getByRole("listbox", { name: "Destination options" }).getByRole("option", { name: /lantor-dev/ }).click();
    await defaultSetupDialog.getByRole("button", { name: "Mention agent" }).click();
    await defaultSetupDialog.getByRole("listbox", { name: "Mention agent options" }).getByRole("option", { name: /@Pedro/ }).click();
    const saveDefaultBtn = defaultSetupDialog.getByRole("button", { name: "Set as default Live UI target" });
    await saveDefaultBtn.click();
    const clearDefaultBtn = defaultSetupDialog.getByRole("button", { name: "Clear default Live UI target" });
    await clearDefaultBtn.waitFor();
    assert.equal(await clearDefaultBtn.getAttribute("aria-pressed"), "true", `${name}: star button reflects saved default`);
    if (captureShots) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-default-starred-desktop-light.png") });
    }
    await page.keyboard.press("Escape");
    await defaultSetupDialog.waitFor({ state: "hidden" });

    // Re-open Live UI while still on #vllm-dev -> must auto-select #lantor-dev + @Pedro!
    await page.keyboard.press("Control+Shift+KeyP");
    const defaultAppliedDialog = page.getByRole("dialog", { name: "Pinpoint UI" });
    await defaultAppliedDialog.waitFor();
    assert.ok(
      (await defaultAppliedDialog.getByRole("button", { name: "Destination" }).textContent())?.includes("lantor-dev"),
      `${name}: Live UI opens with saved default channel #lantor-dev even from #vllm-dev`,
    );
    assert.ok(
      (await defaultAppliedDialog.getByRole("button", { name: "Mention agent" }).textContent())?.includes("@Pedro"),
      `${name}: Live UI opens with saved default @Pedro`,
    );
    await page.keyboard.press("Escape");
    await defaultAppliedDialog.waitFor({ state: "hidden" });

    // Verify Settings modal reflects saved Pinpoint defaults and supports editing/resetting.
    await page.getByRole("button", { name: "Open settings" }).click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await settingsDialog.waitFor();
    const settingsDestSelect = settingsDialog.getByLabel("Pinpoint default destination");
    const settingsAgentSelect = settingsDialog.getByLabel("Pinpoint default agent");
    assert.equal(await settingsDestSelect.inputValue(), lantorDevId, `${name}: Settings shows saved default channel`);
    assert.equal(await settingsAgentSelect.inputValue(), "Pedro", `${name}: Settings shows saved default @agent`);
    if (captureShots) {
      await settingsDestSelect.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(screenshotsDir, "settings-pinpoint-defaults-light.png") });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(screenshotsDir, "settings-pinpoint-defaults-dark.png") });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    }
    // Keep a different default channel (#vllm-dev) saved while opening ImageLightbox in #lantor-dev
    // to verify Image Lightbox ignores Live UI defaults and stays on #lantor-dev!
    await settingsDestSelect.selectOption(vllmDevId);
    await settingsAgentSelect.selectOption("Pedro");
    await page.keyboard.press("Escape");
    await settingsDialog.waitFor({ state: "hidden" });

    // Return to #lantor-dev for ImageLightbox test.
    await page.locator(".sidebar").getByRole("button", { name: /lantor-dev/ }).click();

    // 6. Test ImageLightbox -> Annotate -> To draft AND Send!
    await page.getByRole("button", { name: "Preview dashboard-preview.svg" }).click();
    const lightbox = page.getByRole("dialog", { name: "Image preview" });
    await lightbox.waitFor();
    await lightbox.locator(".attachment-lightbox-annotate").click();

    const imgDialog = page.getByRole("dialog", { name: "Annotate image" });
    await imgDialog.waitFor();
    assert.ok(
      (await imgDialog.getByRole("button", { name: "Destination" }).textContent())?.includes("lantor-dev"),
      `${name}: Image Lightbox must ignore Live UI defaults and stay anchored to #lantor-dev`,
    );
    assert.ok(
      (await imgDialog.getByRole("button", { name: "Mention agent" }).textContent())?.includes("No @agent"),
      `${name}: Image Lightbox must not auto-apply Live UI default @agent`,
    );
    assert.equal(
      await imgDialog.locator(".pinpoint-default-btn").count(),
      0,
      `${name}: Image Lightbox hides Live UI default star button`,
    );
    await imgDialog.locator(".pinpoint-image-backdrop").evaluate((img) => img.decode());
    const imgCanvasBox = await imgDialog.getByTestId("pinpoint-canvas").boundingBox();
    assert.ok(imgCanvasBox && imgCanvasBox.width > 300, `${name}: image canvas fitted over image`);

    // Draw a Box + Arrow on the preview image.
    await imgDialog.getByRole("button", { name: "Box" }).click();
    await imgDialog.getByRole("button", { name: "Amber ink" }).click();
    await page.mouse.move(imgCanvasBox.x + imgCanvasBox.width * 0.54, imgCanvasBox.y + imgCanvasBox.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(imgCanvasBox.x + imgCanvasBox.width * 0.74, imgCanvasBox.y + imgCanvasBox.height * 0.56, { steps: 6 });
    await page.mouse.up();

    await imgDialog.getByRole("button", { name: "Arrow" }).click();
    await imgDialog.getByRole("button", { name: "Red ink" }).click();
    await page.mouse.move(imgCanvasBox.x + imgCanvasBox.width * 0.35, imgCanvasBox.y + imgCanvasBox.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(imgCanvasBox.x + imgCanvasBox.width * 0.53, imgCanvasBox.y + imgCanvasBox.height * 0.45, { steps: 6 });
    await page.mouse.up();

    await imgDialog.getByRole("button", { name: "Mention agent" }).click();
    await imgDialog.getByRole("listbox", { name: "Mention agent options" }).getByRole("option", { name: /@arch/ }).click();
    await imgDialog.getByLabel("Pinpoint note").fill("Make this Deploy button wider");

    if (captureShots) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-image-annotate-desktop.png") });
    }

    // First test "To draft": closes overlay and populates root composer draft + attachment preview without sending.
    await imgDialog.getByRole("button", { name: "To draft" }).click();
    await imgDialog.waitFor({ state: "hidden" });
    assert.equal(sentMessages.length, 2, `${name}: To draft must not send immediately`);
    await page.locator(".draft-attachment-item, .draft-attachment, .composer-attachments img").first().waitFor();
    const composerText = await page.locator(".composer textarea").first().inputValue();
    assert.ok(composerText.includes("@arch Make this Deploy button wider"), `${name}: To draft sets composer text`);
    assert.ok(composerText.includes("**Pinpoint Image**"), `${name}: To draft includes image summary`);

    // Re-open ImageLightbox -> Annotate -> Send directly!
    await page.getByRole("button", { name: "Preview dashboard-preview.svg" }).click();
    await page.getByRole("dialog", { name: "Image preview" }).locator(".attachment-lightbox-annotate").click();
    const imgDialog2 = page.getByRole("dialog", { name: "Annotate image" });
    await imgDialog2.waitFor();
    await imgDialog2.locator(".pinpoint-image-backdrop").evaluate((img) => img.decode());
    const imgBox2 = await imgDialog2.getByTestId("pinpoint-canvas").boundingBox();
    await page.mouse.click(imgBox2.x + imgBox2.width * 0.6, imgBox2.y + imgBox2.height * 0.48);
    await imgDialog2.getByLabel("Pinpoint note").fill("Looks good here");
    await imgDialog2.getByRole("button", { name: "Send" }).click();
    await imgDialog2.waitFor({ state: "hidden" });

    assert.equal(sentMessages.length, 3, `${name}: annotated image message sent`);
    assert.ok(sentMessages[2].request.body.includes("**Pinpoint Image**"));
    assert.ok(sentMessages[2].files[0].bytes.subarray(0, 8).equals(PNG_MAGIC));

    // Reset Pinpoint defaults via Settings and confirm Live UI returns to following active channel.
    await page.getByRole("button", { name: "Open settings" }).click();
    const settingsResetDialog = page.getByRole("dialog", { name: "Settings" });
    await settingsResetDialog.waitFor();
    await settingsResetDialog.getByRole("button", { name: "Reset" }).click();
    assert.equal(await settingsResetDialog.getByLabel("Pinpoint default destination").inputValue(), "", `${name}: Reset clears default destination`);
    assert.equal(await settingsResetDialog.getByLabel("Pinpoint default agent").inputValue(), "", `${name}: Reset clears default agent`);
    await page.keyboard.press("Escape");
    await settingsResetDialog.waitFor({ state: "hidden" });

    assert.deepEqual(errors, [], `${name}: zero uncaught page errors`);
    console.log(`✓ ${name} browser flow (live UI + DOM hit-test + ImageLightbox Annotate + To draft + Send)`);
  } finally {
    await browser.close();
  }
}

async function runSimulatedTauriDirectTouch() {
  sentMessages = [];
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 820 } });
    const errors = [];
    const page2 = await context.newPage();
    page2.setDefaultTimeout(8000);
    page2.on("pageerror", (error) => errors.push(error.message));
    await page2.addInitScript(() => {
      const callbacks = new Map();
      const listeners = new Map();
      let nextId = 1;
      window.__TAURI_STREAM_CALLS = [];
      window.__TAURI_SNAPSHOT_CALLS = 0;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        transformCallback(fn) {
          const id = nextId++;
          callbacks.set(id, fn);
          return id;
        },
        unregisterCallback(id) {
          callbacks.delete(id);
        },
        convertFileSrc(path) {
          return `/api/attachments/${encodeURIComponent(path)}`;
        },
        async invoke(cmd, args, options) {
          if (cmd === "plugin:event|listen") {
            const list = listeners.get(args.event) || [];
            list.push(args.handler);
            listeners.set(args.event, list);
            return args.handler;
          }
          if (cmd === "plugin:event|unlisten" || cmd === "complete_startup_splash") return null;
          if (cmd === "get_touch_bridge_state") {
            return {
              nativeAvailable: true,
              screenTouchCapable: true,
              screenBuiltin: true,
              screenName: "Built-in Retina Display",
              displayId: 1,
              inputMode: "touch",
              activeTouchCount: 0,
              touchSwipeNavigationEnabled: true,
              streamMovesEnabled: false,
            };
          }
          if (cmd === "set_direct_touch_stream") {
            window.__TAURI_STREAM_CALLS.push(Boolean(args?.enabled));
            return null;
          }
          if (cmd === "capture_webview_snapshot") {
            window.__TAURI_SNAPSHOT_CALLS += 1;
            // Simulate a Retina 2x snapshot that still carries an extra 32pt (64px) bottom band
            // (2560x1704 for a 1280x820 viewport) to assert zero vertical squash and clean crop.
            const c = document.createElement("canvas");
            c.width = 2560;
            c.height = 1704;
            const ctx = c.getContext("2d");
            ctx.fillStyle = "#161c26";
            ctx.fillRect(0, 0, 2560, 1640);
            ctx.fillStyle = "#0a84ff";
            ctx.fillRect(96, 120, 520, 192);
            ctx.fillStyle = "#ff00ff";
            ctx.fillRect(0, 1640, 2560, 64);
            return c.toDataURL("image/png");
          }
          if (cmd === "api_request") {
            const rawHeaders = options?.headers || args?.headers || {};
            const getHeader = (name) =>
              typeof rawHeaders.get === "function" ? rawHeaders.get(name) : rawHeaders[name];
            const method = getHeader("lantor-method") || "GET";
            const path = getHeader("lantor-path") || "/api/bootstrap";
            const contentType = getHeader("lantor-content-type");
            const fetchHeaders = contentType ? { "content-type": contentType } : undefined;
            const payloadBytes = args instanceof Uint8Array || args instanceof ArrayBuffer
              ? args
              : args?.body
                ? new Uint8Array(args.body)
                : undefined;
            const body = method === "GET" ? undefined : payloadBytes;
            const resp = await fetch(path, { method, headers: fetchHeaders, body });
            return await resp.arrayBuffer();
          }
          return null;
        },
      };
      window.__EMIT_TOUCH_BRIDGE = (payload) => {
        for (const handlerId of listeners.get("lantor://touch-bridge") || []) {
          const fn = callbacks.get(handlerId);
          if (fn) fn({ event: "lantor://touch-bridge", payload });
        }
      };
    });

    await page2.goto(origin);
    await page2.locator(".quick-actions").getByRole("button", { name: /Needs you/ }).waitFor();
    await page2.keyboard.press("Control+Shift+KeyP");
    const dialog = page2.getByRole("dialog", { name: "Pinpoint UI" });
    await dialog.waitFor();

    // Native Retina snapshot backdrop rendered & direct touch stream acquired!
    assert.equal(await page2.evaluate(() => window.__TAURI_SNAPSHOT_CALLS), 1, "Tauri: capture_webview_snapshot invoked once");
    assert.deepEqual(await page2.evaluate(() => window.__TAURI_STREAM_CALLS), [true], "Tauri: direct touch stream enabled on open");
    await dialog.locator(".pinpoint-snapshot-backdrop").waitFor();
    const backdropStyle = await dialog.locator(".pinpoint-snapshot-backdrop").evaluate((img) => {
      const style = getComputedStyle(img);
      return { objectFit: style.objectFit, objectPosition: style.objectPosition };
    });
    assert.equal(backdropStyle.objectFit, "cover", "Tauri: snapshot backdrop must use object-fit: cover instead of fill");
    assert.equal(backdropStyle.objectPosition, "0% 0%", "Tauri: snapshot backdrop must anchor at top-left (0% 0%)");

    // Emit native 0ms coalesced direct-touch stroke + delayed synthesized mouse event -> must deduplicate to 1 mark!
    await page2.evaluate(() => {
      const now = Date.now();
      window.__EMIT_TOUCH_BRIDGE({
        kind: "direct_touch",
        phase: "began",
        activeTouchCount: 1,
        displayId: 1,
        timestampMs: now,
        points: [{ id: "finger-1", x: 520, y: 260, phase: "began", coalesced: false }],
      });
      window.__EMIT_TOUCH_BRIDGE({
        kind: "direct_touch",
        phase: "moved",
        activeTouchCount: 1,
        displayId: 1,
        timestampMs: now + 8,
        points: [
          { id: "finger-1", x: 560, y: 270, phase: "moved", coalesced: true },
          { id: "finger-1", x: 600, y: 295, phase: "moved", coalesced: false },
        ],
      });
      window.__EMIT_TOUCH_BRIDGE({
        kind: "direct_touch",
        phase: "ended",
        activeTouchCount: 0,
        displayId: 1,
        timestampMs: now + 16,
        points: [{ id: "finger-1", x: 640, y: 310, phase: "ended", coalesced: false }],
      });
      // Delayed WKWebView synthesized mouse click 40ms later must be ignored (no duplicate mark!).
      const canvas = document.querySelector('[data-testid="pinpoint-canvas"]');
      canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 1, clientX: 640, clientY: 310 }));
      canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 0, pointerId: 1, clientX: 640, clientY: 310 }));
    });

    assert.equal(await dialog.locator(".pinpoint-chip").count(), 1, "Tauri: coalesced direct touch + synthesized mouse produces exactly 1 mark");

    await dialog.getByLabel("Pinpoint note").fill("Native snapshot + direct touch check");
    await dialog.getByRole("button", { name: "Send" }).click();
    await dialog.waitFor({ state: "hidden" });

    assert.equal(sentMessages.length, 1, "Tauri: native snapshot pinpoint message sent");
    const exportedSize = readPngSize(sentMessages[0].files[0].bytes);
    assert.deepEqual(exportedSize, { width: 2560, height: 1640 }, "Tauri: exported PNG crops extra bottom strip cleanly to 1280x820@2x");
    assert.deepEqual(await page2.evaluate(() => window.__TAURI_STREAM_CALLS), [true, false], "Tauri: direct touch stream released on close");
    assert.deepEqual(errors, [], "Tauri: zero uncaught page errors");
    console.log("✓ simulated macOS 27 Tauri (WKWebView snapshot + 0ms coalesced direct touch + mouse dedup)");
  } finally {
    await browser.close();
  }
}

async function runIphoneWebkitFlow() {
  sentMessages = [];
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext({
      ...devices["iPhone 14"],
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin);

    // Open mobile sidebar -> owner menu -> Pinpoint UI.
    await page.locator(".mobile-bottom-nav").getByRole("button", { name: "Home" }).click();
    await page.locator(".mobile-owner-trigger").click();
    await page.getByRole("menuitem", { name: /Pinpoint UI/ }).click();

    const dialog = page.getByRole("dialog", { name: "Pinpoint UI" });
    await dialog.waitFor();

    // Check zero horizontal overflow, visible Close button, and iOS 16px anti-zoom font size on note input.
    const metrics = await page.evaluate(() => {
      const input = document.querySelector(".pinpoint-note-input");
      const toolbar = document.querySelector(".pinpoint-toolbar");
      const closeBtn = document.querySelector(".pinpoint-close-btn");
      const dock = document.querySelector(".pinpoint-dock");
      return {
        inputFontSize: input ? parseFloat(getComputedStyle(input).fontSize) : 0,
        toolbarFits: toolbar ? toolbar.getBoundingClientRect().width <= window.innerWidth && toolbar.scrollWidth <= toolbar.clientWidth + 1 : false,
        closeVisible: closeBtn ? closeBtn.getBoundingClientRect().right <= window.innerWidth : false,
        dockFits: dock ? dock.getBoundingClientRect().width <= window.innerWidth : false,
      };
    });
    assert.ok(metrics.inputFontSize >= 16, `iPhone: note input must be >= 16px to prevent Safari zoom, got ${metrics.inputFontSize}`);
    assert.ok(metrics.toolbarFits, "iPhone: toolbar fits completely without clipping");
    assert.ok(metrics.closeVisible, "iPhone: close button stays fully visible inside viewport");
    assert.ok(metrics.dockFits, "iPhone: dock fits within mobile viewport");

    // Verify custom destination picker popover stays inside mobile viewport with zero horizontal overflow.
    await dialog.getByRole("button", { name: "Destination" }).click();
    const mobileDestMenu = dialog.getByRole("listbox", { name: "Destination options" });
    await mobileDestMenu.waitFor();
    const mobileMenuFits = await mobileDestMenu.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth + 0.5 && rect.top >= 0;
    });
    assert.ok(mobileMenuFits, "iPhone: destination popover stays within viewport bounds");
    if (screenshotsDir) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-mobile-dest-iphone.png") });
    }
    await dialog.getByRole("button", { name: "Destination" }).click();
    await mobileDestMenu.waitFor({ state: "hidden" });

    // Touch-draw a stroke on the canvas.
    await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="pinpoint-canvas"]');
      canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 7, clientX: 120, clientY: 260 }));
      canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", pointerId: 7, clientX: 210, clientY: 310 }));
      canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 7, clientX: 240, clientY: 270 }));
    });
    await dialog.locator(".pinpoint-chip").first().waitFor();
    await dialog.getByLabel("Pinpoint note").fill("Mobile alignment tweak");

    if (screenshotsDir) {
      await page.screenshot({ path: join(screenshotsDir, "pinpoint-mobile-iphone.png") });
    }

    await dialog.getByRole("button", { name: "Send" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(sentMessages.length, 1, "iPhone: pinpoint message sent");
    assert.ok(sentMessages[0].files[0].bytes.subarray(0, 8).equals(PNG_MAGIC));
    assert.deepEqual(errors, [], "iPhone: zero uncaught page errors");
    console.log("✓ WebKit iPhone (mobile menu entry + touch stroke + 16px anti-zoom + responsive layout)");
  } finally {
    await browser.close();
  }
}

try {
  await runDesktopBrowserFlow(chromium, "Chromium", Boolean(screenshotsDir));
  await runSimulatedTauriDirectTouch();
  await runDesktopBrowserFlow(webkit, "WebKit", false);
  await runIphoneWebkitFlow();
  console.log("All Pinpoint UI E2E checks passed.");
} finally {
  api.close();
}
