# Development

Setup and the first launch are in the [README](../README.md#quickstart). This
page covers the other ways to run Lantor while you work on it and the test
suites. [AGENTS.md](../AGENTS.md) has the rules for every change.

## How Lantor works inside

- **Agents:** [runtime, sessions, and memory](agent-runtime.md) · [control events](control-events.md)
- **Interface:** [navigation and Topics](navigation.md) · [Activity](activity-feed.md) · [GitHub inbox](github-inbox.md) · [Pinpoint UI](pinpoint-ui.md) · [theme tokens](theme-tokens.md) · [touch bridge](touch-bridge.md)
- **Messages and files:** [streaming replies](streaming-reply-display.md) · [attachments](attachment-delivery.md) · [voice input](voice-input.md)
- **Web client:** [bootstrap payload](bootstrap-payload.md) · [state sync](web-state-sync.md) · [UI events](ui-event-delivery.md) · [Home Screen app](web-app-shell.md)
- **Performance:** [benchmarks](benchmarks.md)

## Commands

```bash
npm run build                                              # frontend bundle
cargo check --manifest-path src-tauri/Cargo.toml           # rust typecheck
cargo test  --manifest-path src-tauri/Cargo.toml --no-run  # compile tests
npm test                                                   # frontend unit tests
npm run tauri:dev                                          # desktop app
npm run web:dev                                            # built web UI + backend, no desktop window
npm run web:backend                                        # backend only for Vite hot reload
npm run dev                                                # Vite frontend; proxies /api to web backend
```

## Browser-only mode

```bash
npm run web:dev
```

This builds the web bundle, starts the same local SQLite database, supervisor,
reminder worker, event pruning, and web server, then serves Lantor at
`http://127.0.0.1:8787/` by default. Set `LANTOR_WEB_BIND` only when you need
another bind address, or set it to `off` to disable browser access. Web-only
mode skips the Tauri window and the desktop-only event listener; browsers keep
using the web SSE stream.

During `npm run tauri:dev`, the desktop window uses Vite, while browser access
on port 8787 serves `dist/`. After pulling frontend updates, run `npm run build`
and refresh those browser pages to load the updates; restarting the desktop
development app alone does not rebuild the browser bundle.

The desktop app opens a splash window and keeps the main window hidden until
its page has loaded the workspace and calls `complete_startup_splash`. WebKit
starts suspending a hidden page's process a few seconds after the page
finishes loading and suspends it fully about 20 seconds later (macOS 14 and
later), so the main window turns `backgroundThrottling` off in
`src-tauri/tauri.conf.json`. Without that, a page that had not finished
starting by then, such as Vite's first, uncached load right after a reboot,
stayed suspended and the splash never closed.

## Frontend hot reload

For hot reload in browser-only development, run two terminals:

```bash
# Terminal 1: local backend and API/SSE server, no desktop window
npm run web:backend

# Terminal 2: Vite frontend with /api proxied to the backend above
npm run dev
```

Open `http://127.0.0.1:5173/` for the hot-reload UI. The Vite dev server
proxies `/api` and `/api/events` to `http://127.0.0.1:8787/` by default. If
the backend uses a non-default bind, set `LANTOR_WEB_BIND` in both terminals
or set `LANTOR_WEB_PROXY_TARGET=http://127.0.0.1:<port>` for the Vite terminal.

Do not run `npm run tauri:dev` and `npm run web:dev` / `npm run web:backend`
at the same time against the same SQLite database. Use one backend-owning
process at a time so the local supervisor and background workers have a single
owner.

## Web bundle

`npm run build` also generates gzip/Brotli sidecars for text assets. The web
server negotiates them via `Accept-Encoding` and keeps the original files for
other clients; API/SSE routes are not affected. Serve the complete `dist/`
directory, including the sidecars and local icon assets. Installation metadata
uses the public GitHub copies of the icons so Home Screen setup can fetch them
without the site's Cloudflare Access cookie; startup and in-app images stay
local. See [`web-app-shell.md`](web-app-shell.md) for cache behavior.

Math rendering is loaded on demand, including KaTeX CSS/fonts. Messages use the
existing `$$...$$` / `math` fenced-code syntax; single-dollar prices stay plain
text. While the math chunk loads (or if it fails), the message remains readable
as ordinary Markdown.

Code blocks are highlighted on demand with Shiki (JavaScript regex engine; one
lazy chunk per grammar, colors from the `--shiki-*` tokens). The fence info
string adds a header and line numbers: `rust path=src/lib.rs#L42` (also
`:42-50`, `start=42`, `title="…"`, or a GitHub permalink). `diff rust` (or a
`path=` with a known extension) renders unified diffs with old/new line numbers
from `@@` hunk headers and highlights the changed code. Completed blocks over 30
lines collapse to 20; streaming blocks stay plain and expanded. A block is
tokenized after the frame that first shows it, newest first, about 8ms at a
time, so opening a thread full of code is not held up by highlighting blocks
above the screen; tokens are cached, so a block met again is highlighted at
once.

Message text links GitHub references: `#123` resolves to the repository bound to
the message's channel, `short-name#123` to the binding with that short name
(set in the GitHub binding dialog; hyphenated repository names also get their
initials, e.g. `iceberg-rust` → `ir`), and `owner/repo#123` to any repository.
PRs and issues in the synced GitHub queues show their state and CI from the
local queue cache. Other referenced items (usually merged or closed ones) are
looked up in batches through `lookup_github_references`, one `gh api graphql`
query per repository, and cached in `github_reference_state_cache`: merged PRs
for good, closed items and unknown numbers for a day, open items for ten
minutes. Until a lookup answers, or when `gh` is unavailable, they stay plain
links. Absolute UTC times (`2026-10-13T19:00:00+00:00`,
`07:46Z`) are shown in local time with the UTC value as a tooltip. Code spans
and existing links are left alone. List previews (Activity, Saved, threads,
search, reference chips) show the Markdown as plain text.

The GitHub panel in the sidebar lists the owner's GitHub notifications from
every repository; see [GitHub inbox](github-inbox.md).

## README screenshots

The [capture script](../scripts/readme-screenshots.mjs) opens the built UI
in Playwright Chromium and iPhone WebKit. It uses English sample messages,
a simulated GitHub queue, and a fixed clock. A separate [HTML template](../scripts/readme-frames.html)
adds window and phone frames. No Lantor backend or GitHub account is needed.

```bash
npx playwright install chromium webkit
npm run build
node scripts/readme-screenshots.mjs
```

This writes the workspace, GitHub, and mobile images to `docs/assets/`.
To preview them elsewhere, run `node scripts/readme-screenshots.mjs /tmp/lantor-preview`.

The default avatars come from DiceBear. To reproduce the custom avatars in
the README, pass `--avatars-stdin` before the optional output directory and
pipe in a JSON object keyed by the owner's display name and each agent's
handle. Values are PNG data URLs or DiceBear specifications. The script
keeps the source images in memory. Only the rendered screenshots are saved.

## Browser tests

The `tests/*.e2e.mjs` suites run the built app from `dist/` in Playwright
against a synthetic API, so they never read or change your workspace. Run
`npm run build` first; Playwright Chromium (and WebKit for some suites) must be
installed. Each suite has an npm script, for example:

- `npm run test:web-math` checks the math bundle graph and rendering.
- `npm run test:code-blocks` checks the highlighter bundle graph and code block
  rendering (header, line numbers, diff rows, collapse, failed chunk, and a
  new block shown plain first while a cached one is highlighted at once).
- `npm run test:message-text` checks GitHub references, local times and
  Markdown-free previews.
- `npm run test:github-inbox` checks the GitHub notifications panel: filters
  and counts, opening and marking threads read or done, a refused write.
- `npm run test:avatar-cache` checks avatar memoization, warm-remount first
  frames, stale asynchronous requests and formatter reuse with React's
  profiling build and test-only counters. It builds a synthetic fixture in a
  temporary directory, without touching the app's `dist/` or local database.
  Avatar results use bounded caches (256 DiceBear images and 1,024 identicons).
- `npm run test:navigation` checks where back, forward and the in-app close
  buttons land on desktop and phones (see [`navigation.md`](navigation.md)).
- `npm run test:agent-loops` checks loop rows (cadence, action, last check,
  command) in the agent drawer's Reminders tab and the Stop confirmation.
- `npm run test:agent-tools` checks lazy tool discovery, partial failures,
  plugin and skill disclosures, tool search and Restart on desktop and phones.
- `npm run test:cli-updates` checks the CLI version row in the agent profile
  and the avatar hover card: the update offer, the request it sends to the
  agent's DM, and the version read again afterwards (see
  [`agent-runtime.md`](agent-runtime.md#cli-updates)).
- `npm run test:agent-context` checks the context size in the avatar hover
  card and the profile: the newest run's size, a usage update while the card
  is open, an agent without a recent run, and one that never reported a size
  (see [`agent-runtime.md`](agent-runtime.md#usage-and-cost)).
- `npm run test:subscription-usage` checks the usage card for an account
  without usage windows in the profile and the avatar hover card: credits,
  the agent's and the account's spend, and a stopped account (see
  [`agent-runtime.md`](agent-runtime.md#plan-usage)).
- `npm run test:reply-progress-menu` checks that the menu a working thread's
  reply summary opens on hover stays above the next message and is not cut
  off, with one agent and with three.
- `npm run test:composer-drafts` checks that unsent channel and thread text
  comes back after a reload, that sending clears it, and that two tabs keep
  each other's drafts (see [`web-access.md`](web-access.md#unsent-drafts)).
- `npm run test:thread-pages` checks that a long thread opens with its newest
  replies and loads earlier ones without moving the replies on screen (see
  [`bootstrap-payload.md`](bootstrap-payload.md#thread-pages)).
- `npm run test:resume-cache` checks the phone's resume copy in Chromium and
  WebKit: a reload of the Home Screen app draws the last workspace with the
  same thread open before the bootstrap answers, and the bootstrap replaces
  it; a Safari tab and a desktop keep no copy; a week-old copy or another
  build's is not shown; an expired session clears it (see
  [`web-app-shell.md`](web-app-shell.md#resume-copy-on-phones)).
- `npm run test:idle-animations` checks in Chromium and WebKit that a page
  left alone animates only opacity and transform, which the compositor runs
  without the main thread, and in Chromium that an idle second needs no style
  recalculation. A thread summary with unread replies still pulses: two rings
  cross-fade around it.
- `npm run test:phone-controls` checks phone details in Chromium and WebKit:
  bottom bar badges leave their icons visible, the floating bottom bar and
  composer use frosted glass blur over full-height scrollable message lists
  while Home stays opaque with no backdrop blur during slide navigation, no
  form control is under 16px
  (iOS zooms the page for a smaller one), a thread's replies are asked for
  when the finger lands on its reply summary, a followed thread stays on its
  latest reply while the reply box grows, the layout covers what the
  on-screen keyboard leaves visible (see
  [`web-app-shell.md`](web-app-shell.md#on-screen-keyboard)), and a tapped
  thread message offers Quote, Copy link and Save, and a swipe from the left
  edge drags the thread back, snaps back or finishes, and pages slide in and
  out like a navigation stack (see
  [`navigation.md`](navigation.md#phone-navigation)).
- `npm run test:thread-find` checks that Cmd+F finds text across a long
  thread, including replies that are not loaded and collapsed text (see
  [`bootstrap-payload.md`](bootstrap-payload.md#finding-in-a-thread)).
- `npm run test:ui-panels`, `test:dialogs`, `test:image-lightbox`,
  `test:attachment-sheet`, `test:artifacts`, `test:activity`,
  `test:app-shell`, `test:streaming`, `test:web-sync`, `test:message-rows`,
  `test:message-state-races`,
  `test:channel-reading` and `test:mobile-performance` cover the matching UI
  areas.

Composer input latency benchmarks are described in
[`benchmarks.md`](benchmarks.md).
