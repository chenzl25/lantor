# Web app shell

Production Web builds generate `/sw.js` and a version marker in `index.html`.
The worker precaches the HTML plus Vite's emitted hashed JavaScript, CSS, fonts
and images after the initial page load. This uses a small build plugin instead
of a general runtime caching library, so the allowlist is explicit and testable.
Installation icons in the manifest and HTML use the public GitHub copies of
the checked-in PNGs. Home Screen icon fetches may not carry a Cloudflare Access
cookie; pointing them at a protected application origin can produce a monogram
instead of the logo. Keep `crossorigin="use-credentials"` on the manifest link
so the manifest itself can use the site's login cookie. Startup and in-app
images remain local, and the bundled startup logo is available offline.

Installation PNGs use a full-bleed opaque square background, allowing the
platform to apply its own corner mask without a baked-in rim. Their versioned
filenames avoid reusing the prior icon URL after an artwork update. The source
is `docs/assets/lantor-install-master-v2.png`; derive the 180/192/512px files
directly from that master with high-quality downsampling.

Registration requires HTTPS (including a Tailscale HTTPS origin) or localhost.
Plain HTTP on a LAN/Tailscale IP cannot install a service worker. Vite development
and Tauri never register it. See the browser's [secure-context registration
requirements](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register).

## External links

Links in messages and code block headers are `<a target="_blank">`. Browsers
follow them natively; only the desktop app intercepts the click and opens the
URL through the system (`opensLinksNatively` in `src/apiClient.ts`). Do not
open them with `window.open` in browsers: in an iOS Home Screen web app, a
scripted window whose URL another app takes over (a universal link such as a
PropertyGuru listing or GitHub) stays behind as a blank page the user has to
close ([WebKit bug 199029](https://bugs.webkit.org/show_bug.cgi?id=199029)).
Snapshot links in a Home Screen app still open the attachment sheet
([attachment delivery](attachment-delivery.md)).

## Touch feedback

Touch screens apply `:hover` on tap and keep it until something else is
tapped, so a tapped row or button used to stay highlighted after the finger
lifted, while the press itself got only the browser's gray tap flash. Now:

- `scripts/postcss-hover-for-pointers.mjs`, a PostCSS plugin in
  `vite.config.ts`, moves every `:hover` selector in the stylesheet into
  `@media (hover: hover)`. Mice and trackpads keep every hover style; touch
  screens get none. The rule's other selectors (`:focus-visible`, `.focused`,
  `.tap-focused`, ...) stay as they were, and a `:hover` inside `:not(...)` is
  left alone. Write hover styles as usual; the build moves them.
- A control that only appears on hover needs its own touch rule under
  `@media (hover: none)`, as the attachment download button and the floating
  code copy button have.
- On touch, a pressed button, `[role="button"]`, link or `summary` dims to 55%
  opacity and comes back on release, and the gray tap highlight is off
  (`-webkit-tap-highlight-color: transparent`).

`npm run test:phone-controls` checks the pressed state, the missing tap flash
and that a touch screen shows no hover style, and that a mouse on the desktop
still does.

## On-screen keyboard

On iPhone the on-screen keyboard shrinks neither the layout viewport nor
`100dvh`; Safari pans the visual viewport so the focused field shows, which
pushed the phone layout's header off screen. While the keyboard is up (the
visual viewport is shorter than the layout or panned), `src/visual-viewport.ts`
gives the phone layout the visual viewport's height and top (Safari's pan), so
the header stays at the top of what is visible and the composer sits on the
keyboard:

- The app, Home, the channel, and the thread and agent panels take concrete
  inline `height`, `margin-top` or `top`.
- The composers and dialog backdrops take the CSS variables
  `--visual-viewport-height`, `--visual-viewport-top` and `--keyboard-inset`
  (the height the keyboard takes), which their CSS and that of the full-screen
  panels inside them read.

The values never go onto a common ancestor such as the root element: every
element below a custom property recomputes its style when it changes, which
took 26ms per keyboard move with a 50-reply thread open in WebKit, against
under 1ms for the writes above. An element that mounts while the keyboard is
up gets them too. With the keyboard down nothing is written and the CSS keeps
`100dvh`; above the phone breakpoint the keyboard is ignored. A pinch zoom
keeps the last unzoomed values, and the document is kept scrolled to the top,
because the phone layout only scrolls inside its panes. The desktop app does
not install it.

The layout also moves with the keyboard rather than after it. Measured in the
iOS Simulator, Safari reports the shorter visual viewport only once the
keyboard is up (about 160 to 330ms after the tap) and the full one about
500ms after the field lost focus. Before that it scrolled the whole page up by
the keyboard's height to reveal the composer, even one already above the
keyboard, and the app scrolled it back about 100ms later; followed alone, the
thread jumped up once the keyboard stopped, and the reply box floated over an
empty space while the keyboard slid away. Now:

- A tap on a composer field that is not focused yet focuses it with
  `preventScroll`, so Safari does not scroll the page. Drags and long presses
  (to paste) keep the browser's own handling, and the caret goes after any
  draft.
- From that tap the layout eases (300ms, ease-out) towards the keyboard height
  measured last time, kept in `localStorage` (`lantor:keyboard-height`). Until
  one has been measured it guesses 40% of the screen. Safari's report replaces
  the guess, eased to if the motion is still under way.
- From the moment the composer loses focus (and no other field takes it) the
  layout eases back to the full height over 250ms.
- If no keyboard arrives within 900ms (a hardware keyboard), the layout goes
  back.

The `@` picker in channel and thread composers lists all matching channel
agents. The list scrolls independently, with its height bounded by the visual
viewport so the composer stays visible when the keyboard is up.

`npm run test:phone-controls` stands in for the keyboard by replacing
`window.visualViewport`, since Playwright engines show no on-screen keyboard.

## Resume copy on phones

iOS discards a Home Screen app's page while it sits in the background, and
returning to it reloads the page. The app installed on a phone's Home Screen
(standalone display mode, phone breakpoint, production build) therefore keeps
a copy of the workspace it showed last in IndexedDB (`src/resume-cache.ts`):

- **What it keeps:** every bootstrap collection, cached rich GitHub notification
  details and recently visited channel GitHub overviews, plus messages only for
  the ten channels and ten threads opened most recently (a channel's newest 30
  top-level messages, a thread's root and newest 50 replies). Unsent messages
  and local file previews are left out. It also keeps the view (channel,
  thread, Home) and those channels' reading positions.
- **When it saves:** two seconds after the workspace or the view last
  changed, and at once when the page is hidden, since iOS may discard it then.
  Nothing is saved before the page's first bootstrap.
- **On reload:** the copy is drawn at once while the bootstrap is on its
  way. Saved within the hour, it also reopens the same channel, thread and
  reading position; a thread reopened this way slides in as on any opening.
  The first bootstrap replaces the copy. Because the event stream cannot
  report what changed while the page was gone, that bootstrap drops every
  message from the copy that neither it nor a page loaded since returned.
  Until then a failed bootstrap keeps retrying as on a first load.
- **Limits:** a copy older than seven days, or written by another build, is
  deleted unread. An expired session (a 401 from Cloudflare Access) deletes
  it, and takes it off the screen if no bootstrap has replaced it. A browser
  tab and the desktop app keep no copy.

WebKit exempts a Home Screen app's own storage from Safari's seven-day removal
of script-written storage, but the browser may still drop it under storage
pressure, so the copy is only a cache; the server stays authoritative.

## Cache and network behavior

- Only `/` and `/index.html` navigations use the cached shell; hash links continue
  to work normally. Emitted hashed assets are served from the versioned cache.
- `/api/*`, `/api/events` and `/attachments/*` bypass worker handling entirely,
  including direct navigations. Other origins, non-GET requests and Range
  requests also bypass it. There are no runtime cache writes.
- Workspace messages, credentials, attachments and API responses are never
  stored by this worker. An offline cold launch shows the Lantor shell and an
  offline notice, without workspace data, except in the phone's Home Screen
  app, which keeps its own copy of the last workspace
  ([resume copy](#resume-copy-on-phones)). Returning online retries the initial
  bootstrap; an already loaded workspace retains its existing SSE reconnect
  and cursor replay behavior.
- Source maps, compression sidecars and unversioned public files are excluded.
  The existing HTTP cache still applies independently of CacheStorage.

## Deployment and refresh

Run `npm run build` and deploy the complete `dist/` directory together. The
version covers the HTML, worker code and asset contents. Legacy `.woff`/`.ttf`
font copies are omitted from precaching whenever the bundle emits a modern
`.woff2` (or `.woff` for `.ttf`-only fallbacks) for the same font face. During
an update, unchanged content-hashed `/assets/*` entries already present in an
earlier shell cache are verified against their SHA-256 manifest digest and
carried over locally so deploys only download changed bundles. Each fetched
precache request also has SHA-256 integrity, so a partial deployment or missing
chunk served as HTML rejects installation and leaves the prior worker intact.
Compression sidecars are generated after the versioned HTML and worker are
written.

The current backend already sends `no-cache` for `sw.js`/HTML and immutable
caching for hashed assets. Registration uses `updateViaCache: "none"`; navigation
checks for updates, and foreground/online checks are throttled to once a minute.
There is no additional polling timer.

Successful installation calls `skipWaiting`, then `clients.claim`. A loaded
document compares its build marker with the new controller and offers **Refresh**
only when they differ. First installation has no false update notice. Refresh
is always a user action: worker activation does not reload a page or interrupt
its draft or stream.

Because a new controller can control an older document, caches still needed by
live tabs are retained for lazy imports. Nonresponsive/frozen tabs conservatively
prevent cleanup. Once clients report their loaded versions, unused caches are
removed. Cleanup checks the active worker and any ongoing installation before
deleting caches, and never deletes the cache a replacement is installing.
Storage eviction can still require a network load; this is a cached application
shell, not an offline workspace database. The lifecycle rationale is described
in the [service worker lifecycle guide](https://web.dev/articles/service-worker-lifecycle).

## Verification

`npm test` checks generated allowlists, integrity and deterministic versioning.
`npm run test:app-shell` builds two real production deployments and exercises
Chromium's ServiceWorker, CacheStorage and EventSource against a synthetic HTTP
server. It checks offline open/reload and recovery, API/SSE/attachment bypass,
failed-install rollback, concurrent old-worker cleanup, update notification,
preserved drafts/streaming/old lazy assets, explicit refresh and old cache
cleanup, plus Tauri and Vite development exclusion. No user workspace is read.

Set `SHELL_SCREENSHOT=/absolute/path/prefix` to save offline mobile and update
screenshots. `SHELL_BROWSER=webkit npm run test:app-shell` runs the same lifecycle
checks in WebKit. Its automation offline mode fails before worker navigation
(also reproduced with a constant-response worker), so this variant disconnects
the HTTP server and supplies the online/offline UI signal instead. Chromium
uses the browser's complete offline emulation.

Run the normal build, frontend and streaming/sync E2E checks as
well: shell caching must not change message rendering or event synchronization.
