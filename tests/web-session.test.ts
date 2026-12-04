import assert from "node:assert/strict";
import test from "node:test";
import { apiInvoke, apiInvokeMeasured, sendMessage } from "../src/apiClient";
import {
  DEFAULT_CLOUDFLARE_ACCESS_LOGOUT_URL,
  checkWebSession,
  isWebSessionExpired,
  isWebSigningOut,
  resetWebSigningOutForTests,
  safeSameOriginLogoutUrl,
  sessionFetch,
  signOutWebAccess,
  subscribeWebSession,
} from "../src/web-session";

test("proxy expiry pauses requests, preserves mutations, and recovers only on a valid health response", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let now = 100_000;
  Date.now = () => now;
  t.after(() => { globalThis.fetch = originalFetch; Date.now = originalNow; });
  const requests: { url: string; init?: RequestInit }[] = [];
  let respond: () => Promise<Response> = async () => Response.json({ ok: true });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return respond();
  }) as typeof fetch;
  const states: boolean[] = [];
  const unsubscribe = subscribeWebSession(() => states.push(isWebSessionExpired()));
  t.after(unsubscribe);

  await apiInvoke("bootstrap");
  await apiInvokeMeasured("bootstrap");
  await apiInvoke("replay_ui_events", { cursor: 3 });
  await apiInvokeMeasured("replay_ui_events", { cursor: 3 });
  for (const request of requests) {
    const headers = new Headers(request.init?.headers);
    assert.equal(headers.get("X-Requested-With"), "XMLHttpRequest");
    if (request.init?.method === "POST") assert.equal(headers.get("content-type"), "application/json");
  }

  // An old successful probe must not clear a newer API authentication failure.
  let finishProbe: (response: Response) => void = () => {};
  respond = () => new Promise((resolve) => { finishProbe = resolve; });
  const oldProbe = checkWebSession();
  assert.strictEqual(checkWebSession(), oldProbe, "concurrent probes are shared");
  respond = async () => new Response("sign in", { status: 401 });
  await assert.rejects(apiInvoke("bootstrap"), /session has expired/);
  finishProbe(Response.json({ ok: true }));
  await oldProbe;
  assert.equal(isWebSessionExpired(), true);
  const beforeMutation = requests.length;
  await assert.rejects(sendMessage({ channelId: "channel", body: "unsent", asTask: false }, [new File(["bytes"], "draft.txt")]), /session has expired/);
  assert.equal(requests.length, beforeMutation, "expired uploads are not sent or retried");

  for (const response of [
    new Response("login HTML", { headers: { "content-type": "text/html" } }),
    Response.json({ ok: false }),
    new Response("forbidden", { status: 403 }),
    new Response("unavailable", { status: 503 }),
  ]) {
    now += 6_000;
    respond = async () => response;
    await checkWebSession();
    assert.equal(isWebSessionExpired(), true, "only authenticated Lantor health clears expiry");
  }
  now += 6_000;
  respond = async () => { throw new TypeError("Failed to fetch"); };
  await checkWebSession();
  assert.equal(isWebSessionExpired(), true);

  now += 6_000;
  respond = async () => Response.json({ ok: true });
  await checkWebSession();
  assert.equal(isWebSessionExpired(), false);
  assert.deepEqual(states, [true, false]);
  assert.equal(requests.at(-1)?.url, "/api/health");
  assert.equal(requests.at(-1)?.init?.cache, "no-store");

  // Offline/CORS/server/permission failures never trigger a login loop. A
  // proxy's own 5xx page means the Mac is out of reach.
  for (const status of [403, 502, 503]) {
    respond = async () => new Response("error", { status });
    if (status === 403) assert.equal((await sessionFetch("/api/probe")).status, status);
    else await assert.rejects(sessionFetch("/api/probe"), /Can’t reach your Mac/);
    now += 6_000;
    await checkWebSession();
    assert.equal(isWebSessionExpired(), false);
  }
  respond = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(sessionFetch("/api/probe"), /Can’t reach your Mac/);
  now += 6_000;
  await checkWebSession();
  assert.equal(isWebSessionExpired(), false);

  now += 6_000;
  respond = async () => new Response("sign in", { status: 401 });
  await checkWebSession();
  assert.equal(isWebSessionExpired(), true, "SSE's health probe can discover expiry");
  const beforeThrottle = requests.length;
  await checkWebSession();
  assert.equal(requests.length, beforeThrottle);
  now += 6_000;
  respond = async () => Response.json({ ok: true });
  await checkWebSession();
  assert.deepEqual(states, [true, false, true, false]);
});

test("safeSameOriginLogoutUrl allows only same-origin relative paths", () => {
  assert.equal(safeSameOriginLogoutUrl("/cdn-cgi/access/logout"), "/cdn-cgi/access/logout");
  assert.equal(safeSameOriginLogoutUrl("  /cdn-cgi/access/logout?returnTo=/  "), "/cdn-cgi/access/logout?returnTo=/");
  assert.equal(safeSameOriginLogoutUrl("https://evil.example/logout"), DEFAULT_CLOUDFLARE_ACCESS_LOGOUT_URL);
  assert.equal(safeSameOriginLogoutUrl("//evil.example/logout"), DEFAULT_CLOUDFLARE_ACCESS_LOGOUT_URL);
  assert.equal(safeSameOriginLogoutUrl("/bad\npath"), DEFAULT_CLOUDFLARE_ACCESS_LOGOUT_URL);
  assert.equal(safeSameOriginLogoutUrl(""), DEFAULT_CLOUDFLARE_ACCESS_LOGOUT_URL);
});

test("signOutWebAccess runs cleanup in order, survives failures, and navigates to logout", async (t) => {
  t.after(() => resetWebSigningOutForTests());
  const order: string[] = [];
  let navigatedTo = "";

  await signOutWebAccess("/cdn-cgi/access/logout", {
    disablePush: async () => {
      assert.equal(isWebSigningOut(), true);
      order.push("push");
      throw new Error("offline");
    },
    clearResumeCache: async () => {
      order.push("resume");
    },
    clearAppBadge: async () => {
      order.push("badge");
    },
    clearDrafts: () => {
      order.push("drafts");
    },
    navigate: (url) => {
      order.push("navigate");
      navigatedTo = url;
    },
  });

  assert.equal(navigatedTo, "/cdn-cgi/access/logout");
  assert.deepEqual(order.slice(0, 3).sort(), ["badge", "push", "resume"]);
  assert.deepEqual(order.slice(3), ["drafts", "navigate"]);

  // A stalled push/cache operation must not block sign-out past the timeout.
  resetWebSigningOutForTests();
  let timedOutNav = "";
  await signOutWebAccess("https://evil.example/logout", {
    disablePush: () => new Promise(() => {}),
    cleanupTimeoutMs: 20,
    navigate: (url) => { timedOutNav = url; },
  });
  assert.equal(timedOutNav, DEFAULT_CLOUDFLARE_ACCESS_LOGOUT_URL);
});
