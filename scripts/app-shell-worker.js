// The build injects a version and integrity-checked, static allowlist here.
const { version, entries } = self.__LANTOR_APP_SHELL__;
const PREFIX = "lantor-shell-v1-";
const CACHE = PREFIX + version;
const paths = new Set(entries.map((entry) => entry.url));
const hashedAsset = /^\/assets\/[^/]+-[\w-]{8,}\.(?:js|css|woff2?|ttf|otf|png|svg|webp|avif|ico)$/;
const privatePath = (path) => /^(?:\/api|\/attachments|\/cdn-cgi)(?:\/|$)/.test(path);

async function matchesIntegrity(response, expectedIntegrity) {
  if (!response?.ok || !expectedIntegrity?.startsWith("sha256-") || !self.crypto?.subtle) return false;
  const bytes = await response.clone().arrayBuffer();
  const digest = new Uint8Array(await self.crypto.subtle.digest("SHA-256", bytes));
  let binary = "";
  for (let i = 0; i < digest.length; i += 1) binary += String.fromCharCode(digest[i]);
  return `sha256-${btoa(binary)}` === expectedIntegrity;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    try {
      // Carry over unchanged content-hashed assets from prior shell caches
      // after verifying their SHA-256 digest so deploys only download changed
      // bundles instead of re-fetching megabytes of immutable fonts/chunks.
      const priorNames = (await caches.keys()).filter((name) => name.startsWith(PREFIX) && name !== CACHE);
      const priorCaches = await Promise.all(priorNames.map((name) => caches.open(name)));
      const missing = [];
      await Promise.all(entries.map(async (entry) => {
        if (hashedAsset.test(entry.url) && priorCaches.length > 0) {
          for (const prior of priorCaches) {
            const existing = await prior.match(entry.url);
            if (existing && await matchesIntegrity(existing, entry.integrity)) {
              await cache.put(entry.url, existing);
              return;
            }
          }
        }
        missing.push(entry);
      }));
      // addAll is atomic; integrity rejects a partial deploy or SPA fallback
      // masquerading as a missing bundle. Leave the active version intact.
      if (missing.length > 0) {
        await cache.addAll(missing.map(({ url, integrity }) => new Request(url, { integrity, cache: "reload", credentials: "same-origin" })));
      }
      await self.skipWaiting();
    } catch (error) {
      await caches.delete(CACHE);
      throw error;
    }
  })());
});

function reportedVersion(target, type) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (value) => { clearTimeout(timer); channel.port1.close(); resolve(value); };
    const timer = setTimeout(() => finish(null), 1500);
    channel.port1.onmessage = (event) => finish(typeof event.data?.version === "string" ? event.data.version : null);
    try { target.postMessage({ type }, [channel.port2]); }
    catch { channel.port2.close(); finish(null); }
  });
}

let cleanup;
function cleanUnusedVersions() {
  if (cleanup) return cleanup;
  cleanup = (async () => {
    const active = self.registration.active;
    const updating = () => self.registration.installing || self.registration.waiting || self.registration.active !== active;
    // An old worker's foreground cleanup can overlap installation/activation
    // of its replacement. Only the current worker may remove retired caches.
    if (!active || updating() || await reportedVersion(active, "LANTOR_SHELL_VERSION") !== version) return;
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const versions = await Promise.all(clients.map((client) => reportedVersion(client, "LANTOR_SHELL_CLIENT_VERSION")));
    // A suspended/starting tab may still need its old lazy chunks. Be
    // conservative until every live client can identify its loaded document.
    if (versions.includes(null)) return;
    const keep = new Set([CACHE, ...versions.map((value) => PREFIX + value)]);
    for (const name of await caches.keys()) {
      if (updating()) return;
      if (name.startsWith(PREFIX) && !keep.has(name)) await caches.delete(name);
    }
  })().catch(() => {}).finally(() => { cleanup = null; }); // Optional GC must not fail activation.
  return cleanup;
}

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await cleanUnusedVersions();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "LANTOR_SHELL_VERSION") event.ports[0]?.postMessage({ version });
  if (event.data?.type === "LANTOR_SHELL_READY") event.waitUntil(cleanUnusedVersions());
});

async function shellResponse(request, path) {
  const cache = await caches.open(CACHE);
  const key = request.mode === "navigate" ? "/index.html" : path;
  const current = await cache.match(key);
  if (current) return current;
  if (hashedAsset.test(path)) {
    // skipWaiting claims old pages immediately. Their previous hashed lazy
    // imports must remain usable until the user chooses to refresh.
    for (const name of await caches.keys()) {
      if (!name.startsWith(PREFIX) || name === CACHE) continue;
      const previous = await (await caches.open(name)).match(path);
      if (previous) return previous;
    }
  }
  return fetch(request); // No runtime writes, even when a static entry is absent.
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  // Reauthentication must reach the proxy even when index.html is cached.
  // Leave the request to the browser so login redirects navigate the new tab.
  if (request.mode === "navigate" && url.searchParams.has("lantor-auth")) return;
  // Deliberately do not respondWith: API/SSE/uploads use the normal network
  // stack, including POSTs, direct navigations and streamed/Range responses.
  if (request.method !== "GET" || url.origin !== self.location.origin
    || privatePath(url.pathname) || request.headers.has("range")) return;
  const navigation = request.mode === "navigate" && (url.pathname === "/" || url.pathname === "/index.html");
  if (!navigation && !paths.has(url.pathname) && !hashedAsset.test(url.pathname)) return;
  event.respondWith(shellResponse(request, url.pathname));
});

// Web Push: the server announces decision cards and tasks moved to review.
// Payload: { title, body, tag, target: { channel_id, thread_root_id, message_id } | null, badge }.
self.addEventListener("push", (event) => {
  let payload = {};
  try { payload = event.data?.json() ?? {}; } catch { payload = { body: event.data?.text() ?? "" }; }
  const text = (value, fallback) => (typeof value === "string" && value ? value : fallback);
  const shown = self.registration.showNotification(text(payload.title, "Lantor"), {
    body: text(payload.body, ""),
    tag: text(payload.tag, undefined),
    icon: "/lantor-icon-192-v2.png",
    badge: "/lantor-badge-v2.png",
    data: { target: payload.target ?? null },
  });
  const badge = Number.isInteger(payload.badge) && self.navigator.setAppBadge
    ? (payload.badge > 0 ? self.navigator.setAppBadge(payload.badge) : self.navigator.clearAppBadge()).catch(() => {})
    : null;
  event.waitUntil(Promise.all([shown, badge]));
});

function openTargetUrl(target) {
  if (typeof target?.channel_id !== "string" || typeof target?.message_id !== "string") return "/";
  const parts = [target.channel_id, target.thread_root_id ?? "", target.message_id].map(encodeURIComponent);
  return `/#/open/${parts.join("/")}`;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.target ?? null;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find((item) => item.visibilityState === "visible") ?? windows[0];
    if (!client) {
      await self.clients.openWindow(openTargetUrl(target));
      return;
    }
    await client.focus().catch(() => {});
    if (target) client.postMessage({ type: "LANTOR_OPEN_TARGET", target });
  })());
});

self.addEventListener("pushsubscriptionchange", (event) => {
  const post = (path, body) => fetch(`/api/push/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  event.waitUntil((async () => {
    const applicationServerKey = event.oldSubscription?.options?.applicationServerKey;
    const next = event.newSubscription
      ?? (applicationServerKey ? await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }) : null);
    if (!next) return;
    await post("subscribe", next.toJSON());
    const previous = event.oldSubscription?.endpoint;
    if (previous && previous !== next.endpoint) await post("unsubscribe", { endpoint: previous });
  })().catch(() => {}));
});
