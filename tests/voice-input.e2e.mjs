// Production App against an isolated API: dictating into the composers.
// Run npm run build first. The microphone is a synthetic tone and the
// transcripts are canned; nothing is sent to OpenAI.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date().toISOString(), alphaId = id(1000), betaId = id(1001);
let nextSeq = 10;
const message = (channelId, body, extra = {}) => ({ id: id(nextSeq), seq: nextSeq++, channel_id: channelId, thread_root_id: null,
  sender_agent_id: null, sender_name: "Owner", sender_role: "owner", body, is_task: false, thread_followed: false,
  delivery_state: "complete", stream_key: "", task_number: null, task_status: null, attachments: [], artifacts: [],
  created_at: now, updated_at: now, ...extra });
const channel = (channelId, name) => ({ id: channelId, name, kind: "channel", dm_agent_id: null, description: "",
  unread_count: 0, github_unread_count: 0, github_review_synced_at: null });
const alphaRoot = message(alphaId, "Alpha discussion"), betaRoot = message(betaId, "Beta discussion");
const state = { db_url: "synthetic://voice-input", web_base_url: null,
  owner_profile: { display_name: "Owner", avatar: "D", description: "", voice_input_key_hint: null },
  channels: [channel(alphaId, "alpha"), channel(betaId, "beta")], messages: [alphaRoot, betaRoot],
  channel_message_history: [{ channel_id: alphaId, before_seq: null, has_more: false }, { channel_id: betaId, before_seq: null, has_more: false }],
  agents: [], tasks: [], channel_members: [], thread_activities: [], saved_messages: [], dismissed_inbox_items: {}, read_inbox_items: {},
  artifacts: [], reminders: [], agent_runs: [], agent_work_items: [], agent_activities: [], supervisor: { pid: null, status: "stopped", updated_at: null },
  launch_agent: { label: "", plist_path: "", installed: false, loaded: false }, ui_event_cursor: 0 };

// Each entry answers one transcription: text, or an error message.
let answers = [], recordings = [], sent = [], gate = null, cursor = 0;
const clients = new Set();
const publish = event => { cursor++; for (const client of clients) client.write(`id: ${cursor}\nevent: lantor\ndata: ${JSON.stringify(event)}\n\n`); };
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
    res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": ready\n\n");
    clients.add(res); res.on("close", () => clients.delete(res)); return;
  }
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  const answer = (status, result) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(result));
  if (url.pathname === "/api/transcribe_audio") {
    recordings.push({ type: req.headers["content-type"], bytes: raw });
    await gate;
    const next = answers.shift();
    if (next?.error) answer(400, { ok: false, message: next.error });
    else answer(200, { text: next });
    return;
  }
  const args = raw.length ? JSON.parse(raw) : {};
  let result = { ok: true };
  switch (url.pathname) {
    case "/api/bootstrap": result = { ...state, ui_event_cursor: cursor }; break;
    case "/api/load_channel_previews": case "/api/load_activity_messages": case "/api/search_messages": result = []; break;
    case "/api/load_channel_messages": result = { messages: state.messages.filter(m => m.channel_id === args.channelId && !m.thread_root_id), next_before_seq: null, has_more: false, thread_activities: [] }; break;
    case "/api/load_thread_page": result = { messages: state.messages.filter(m => m.id === args.threadRootId), next_before_seq: null, has_more: false }; break;
    case "/api/load_ui_state": result = Object.fromEntries(args.scopes.map(scope => [scope, state[scope]])); break;
    case "/api/replay_ui_events": result = { cursor, replayGap: false, events: [] }; break;
    case "/api/send_message": sent.push(args.body); result = message(args.channelId, args.body, { id: args.messageId }); break;
    case "/api/update_voice_input_key":
      if (args.apiKey === "wrong") { answer(400, { ok: false, message: "this is not an OpenAI API key" }); return; }
      state.owner_profile = { ...state.owner_profile, voice_input_key_hint: args.apiKey ? args.apiKey.slice(-4) : null };
      result = { voice_input_key_hint: state.owner_profile.voice_input_key_hint };
      publish({ type: "refresh", reason: "owner_profile_updated" });
      break;
  }
  answer(200, result);
});
await new Promise(done => api.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${api.address().port}`;

function syntheticMicrophone() {
  window.microphone = { opened: 0, tracks: [], error: null, live: () => window.microphone.tracks.filter(track => track.readyState === "live").length };
  MediaDevices.prototype.getUserMedia = async () => {
    window.microphone.opened++;
    if (window.microphone.error) throw new DOMException("denied", window.microphone.error);
    const context = new AudioContext(), tone = context.createOscillator(), output = context.createMediaStreamDestination();
    tone.connect(output); tone.start();
    window.microphone.tracks.push(...output.stream.getTracks());
    return output.stream;
  };
}

async function run(engine) {
  state.owner_profile = { ...state.owner_profile, voice_input_key_hint: null };
  answers = []; recordings = []; sent = []; gate = null;
  const browser = await engine.launch();
  try {
    const errors = [];
    const device = async (width = 1440, extra = {}) => {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: 900 }, ...extra });
      await context.addInitScript(syntheticMicrophone);
      const page = await context.newPage(); page.setDefaultTimeout(8000);
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      return page;
    };
    const page = await device();
    const composer = name => page.getByRole("textbox", { name: `Message #${name}`, exact: true });
    const channelMic = page.locator(".composer .voice-input"), threadMic = page.locator(".reply-composer .voice-input");
    const press = (mic, name) => mic.getByRole("button", { name, exact: true }).click();
    const openChannel = name => page.locator(".sidebar .channel-name").getByText(name, { exact: true }).click();
    const valueIs = (box, value) => box.evaluate((element, value) => new Promise((done, fail) => {
      const started = Date.now();
      const check = () => element.value === value ? done() : Date.now() - started > 6000 ? fail(new Error(`${JSON.stringify(element.value)} is not ${JSON.stringify(value)}`)) : setTimeout(check, 20);
      check();
    }), value);
    const microphoneOff = () => page.waitForFunction(() => window.microphone.live() === 0);
    // Long enough for the recorder to have sound in it.
    const speak = async (mic, start = "Dictate a message") => {
      await press(mic, start);
      await mic.getByRole("button", { name: "Stop and insert text", exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.microphone.live()), 1, "the microphone is on while recording");
      await page.waitForTimeout(300);
    };

    // Without a key there is no microphone. A saved key turns it on everywhere.
    const other = await device();
    await openChannel("alpha");
    await composer("alpha").waitFor();
    assert.equal(await page.locator(".voice-input").count(), 0);
    await page.getByRole("button", { name: "Open settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByLabel("OpenAI API key").fill("wrong");
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await settings.getByText("Couldn’t save: this is not an OpenAI API key").waitFor();
    await settings.getByLabel("OpenAI API key").fill("sk-synthetic-0123456789-wxyz");
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await settings.getByText("On, with the OpenAI key ending in wxyz").waitFor();
    await page.keyboard.press("Escape");
    await other.locator(".composer .voice-input").waitFor();

    // The transcript replaces the selection and is left for the owner to send.
    await composer("alpha").fill("Please check soon");
    await composer("alpha").evaluate(box => box.setSelectionRange(7, 12));
    await speak(channelMic);
    answers = [" review the release "];
    await press(channelMic, "Stop and insert text");
    await valueIs(composer("alpha"), "Please review the release soon");
    await microphoneOff();
    const caret = await composer("alpha").evaluate(async box => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return [document.activeElement === box, box.selectionStart, box.selectionEnd];
    });
    assert.deepEqual(caret, [true, 25, 25], "typing continues after the dictated words");
    assert.deepEqual(sent, [], "dictation never sends");
    assert.match(recordings[0].type, /^audio\/(webm|mp4)/);
    assert.ok(recordings[0].bytes.length > 500, "the recording has sound in it");

    // A failed request keeps the recording for another try.
    await composer("alpha").fill("");
    answers = [{ error: "couldn't reach OpenAI" }];
    await speak(channelMic);
    await press(channelMic, "Stop and insert text");
    await page.getByText("Couldn’t transcribe the recording: couldn't reach OpenAI").waitFor();
    answers = ["发布前再看一遍"];
    await press(channelMic, "Try transcribing again");
    await valueIs(composer("alpha"), "发布前再看一遍");
    assert.deepEqual(recordings.at(-1).bytes, recordings.at(-2).bytes, "the same recording is sent again");

    // Discarding sends nothing and turns the microphone off.
    let requests = recordings.length;
    await speak(channelMic);
    await press(channelMic, "Discard recording");
    await microphoneOff();
    await channelMic.getByRole("button", { name: "Dictate a message", exact: true }).waitFor();
    assert.equal(recordings.length, requests);

    // Leaving a channel ends the recording; the words stay with that channel.
    await speak(channelMic);
    answers = ["And tell the team"];
    await openChannel("beta");
    await microphoneOff();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem("lantor.composerDrafts.v1") ?? "{}")[key]?.text.includes("tell the team"), `channel:${alphaId}`);
    assert.equal(await composer("beta").inputValue(), "");
    await openChannel("alpha");
    await valueIs(composer("alpha"), "发布前再看一遍And tell the team");

    // The transcript waits for an input method to finish.
    await composer("alpha").fill("");
    let release; gate = new Promise(done => { release = done; });
    answers = ["稍后处理"];
    await speak(channelMic);
    await press(channelMic, "Stop and insert text");
    await composer("alpha").evaluate(box => {
      box.focus();
      box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      box.value = "ni";
    });
    release(); gate = null;
    await channelMic.getByRole("button", { name: "Dictate a message", exact: true }).waitFor();
    assert.equal(await composer("alpha").inputValue(), "ni", "an open composition is left alone");
    await composer("alpha").evaluate(box => {
      box.value = "你";
      box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }));
    });
    await valueIs(composer("alpha"), "你稍后处理");

    // A thread has its own microphone. A refused one says what to do.
    const row = page.locator(`.conversation [data-message-id="${alphaRoot.id}"]`);
    await row.hover();
    await row.getByRole("button", { name: "Reply in thread", exact: true }).click();
    await threadMic.waitFor();
    await speak(threadMic);
    answers = ["Looks good"];
    await press(threadMic, "Stop and insert text");
    await valueIs(page.getByRole("textbox", { name: "Reply in thread", exact: true }), "Looks good");
    await page.evaluate(() => { window.microphone.error = "NotAllowedError"; });
    await press(threadMic, "Dictate a message");
    await page.getByText("Couldn’t record: allow microphone access for Lantor in this device’s settings").waitFor();
    await threadMic.getByRole("button", { name: "Dictate a message", exact: true }).waitFor();

    // On a phone the control fits next to the text, idle and recording.
    const phone = await device(390, { hasTouch: true });
    await phone.locator(".mobile-home, .sidebar").getByText("alpha", { exact: true }).first().click();
    const phoneMic = phone.locator(".composer .voice-input");
    const fits = async label => {
      const boxes = await phone.evaluate(() => [".composer", ".composer .composer-reference-input", ".composer .voice-input", ".composer .send"]
        .map(selector => { const { left, right, top, bottom } = document.querySelector(selector).getBoundingClientRect(); return { left, right, top, bottom }; }));
      const [bar, input, mic, send] = boxes;
      assert.ok(input.right <= mic.left + 1 && mic.right <= send.left + 1 && send.right <= bar.right && input.right - input.left > 150, `${label}: ${JSON.stringify(boxes)}`);
      assert.ok(Math.abs((mic.top + mic.bottom) - (send.top + send.bottom)) < 4, `${label}: one row`);
    };
    await phoneMic.waitFor(); await fits("idle");
    await phoneMic.getByRole("button", { name: "Dictate a message", exact: true }).tap();
    await phoneMic.getByRole("button", { name: "Stop and insert text", exact: true }).waitFor(); await fits("recording");
    answers = ["From the phone"];
    await phoneMic.getByRole("button", { name: "Stop and insert text", exact: true }).tap();
    await phone.waitForFunction(() => document.querySelector(".composer textarea").value === "From the phone");
    assert.equal(await phone.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), false, "the keyboard stays closed");

    // A forgotten recording ends by itself after five minutes.
    await phone.clock.install();
    await phoneMic.getByRole("button", { name: "Dictate a message", exact: true }).tap();
    await phoneMic.getByRole("button", { name: "Stop and insert text", exact: true }).waitFor();
    await phone.clock.fastForward("04:58");
    await phoneMic.getByText("4:5", { exact: false }).waitFor();
    answers = ["and stop"];
    await phone.clock.fastForward("00:03");
    await phone.waitForFunction(() => document.querySelector(".composer textarea").value === "From the phone and stop");
    assert.equal(await phone.evaluate(() => window.microphone.live()), 0);

    // Removing the key takes the microphone away on every device.
    await page.getByRole("button", { name: "Open settings" }).click();
    await settings.getByRole("button", { name: "Remove key", exact: true }).click();
    await settings.getByLabel("OpenAI API key").waitFor();
    await other.locator(".composer .voice-input").waitFor({ state: "detached" });
    assert.deepEqual(sent, []);
    assert.deepEqual(errors, []);
    return browser.version();
  } finally {
    await browser.close();
  }
}

try {
  const versions = {};
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) versions[name] = await run(engine);
  console.log(JSON.stringify({ versions, checks: "key on/off across devices, insert at the selection, retry, discard, leaving a channel, input method, thread, refused microphone, phone layout, time limit" }));
} finally {
  api.closeAllConnections(); api.close();
}
