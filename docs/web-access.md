# Tailscale Web Access

Lantor exposes a browser-accessible web UI from the same desktop process so you
can open it locally or proxy it to another device. It listens only on
`127.0.0.1:8787` by default.

```bash
npm run build
npm run tauri:dev
```

Lantor checks for `dist/index.html` at startup. If you see **Lantor Web
build not found**, run `npm run build` and restart the desktop app. For
later frontend updates, rebuild and refresh the browser page.

Loopback requests from the same Mac can use:

```text
http://127.0.0.1:8787/
```

## Tailscale Serve

Install Tailscale on the Mac and the other device, sign both into the same
tailnet, then proxy Lantor's loopback listener:

```bash
tailscale serve --bg http://127.0.0.1:8787
tailscale serve status
```

Open the HTTPS URL reported by Tailscale from the other device:

```text
https://<mac-name>.<tailnet-name>.ts.net/
```

Tailscale Serve keeps the endpoint inside the tailnet; Lantor does not need to
listen on the Mac's LAN or Tailscale IP. Use tailnet grants or ACLs when access
should be narrower than the entire tailnet.

## Cloudflare Tunnel

A Cloudflare Tunnel running on the same Mac can also use
`http://127.0.0.1:8787` as its origin. Protect the hostname with Cloudflare
Access: a Tunnel without Access would expose Lantor's unauthenticated API to
the public internet.

When requests arrive through Cloudflare Access (carrying `Cf-Access-Jwt-Assertion`
or `Cf-Access-Authenticated-User-Email`), **Settings → Cloudflare Access** shows
the authenticated email and a **Sign out** button. Confirming sign-out unsubscribes
Web Push on that device, clears cached offline resume snapshots and local unsent
drafts, and navigates to `/cdn-cgi/access/logout` (bypassing the app-shell service
worker so it works in both browser tabs and Home Screen web apps).

## Bind overrides

To turn the web server off, set `LANTOR_WEB_BIND=off` (also accepts `none`,
`disabled`, `false`, or `0`). You can explicitly set a different address, but
non-loopback binds should only be used on a trusted network.

The web UI does not perform its own token check. Only expose Lantor on a
trusted private path such as loopback, Tailscale Serve, or a Cloudflare Tunnel
protected by Cloudflare Access.

The UI calls HTTP endpoints under `/api/`. Browsers reach them over the
network; the desktop window sends the same requests over Tauri IPC, where
`desktop_api.rs` serves them with the same router. They include:

- bootstrap and runtime health checks
- sending messages, creating/updating/deleting channels and agents
- managing channel agent membership and saved messages
- inbox dismissal and read state, channel read state
- reminders (completing) and tasks (status, title, claim)
- cancelling and retrying agent work
- installing and uninstalling the supervisor LaunchAgent
- opening agent DMs
- reading artifacts and attachment preview
- agent workspace listing and file preview
- owner profile updates

Live refresh is delivered over an SSE stream at `/api/events`. Desktop Tauri
still uses native IPC for the same operations.

## Supervisor LaunchAgent

The Runtime panel can install a user LaunchAgent at:

```text
~/Library/LaunchAgents/local.lantor.supervisor.plist
```

That lets macOS keep the `--supervisor` process alive via `launchctl`.
Uninstall removes the plist and unloads the service.

## Push notifications

The web UI can notify you about a new decision card or a task moved to
review. On each device that should receive alerts, open **Settings →
Notifications** and tap **Turn on**. Use **Test** to send a sample
notification. Tapping an alert opens the conversation.

- Push needs HTTPS (Tailscale Serve or a Cloudflare Tunnel) and the production
  web build, because it runs in the app-shell service worker.
- On iPhone and iPad, Safari only offers push to the installed web app: use
  Share → **Add to Home Screen**, open Lantor from the Home Screen icon, then
  turn notifications on there. The icon badge shows the Needs-you count.
- The server keeps its VAPID key and subscriptions in the SQLite database and
  delivers through `curl`. It only accepts browser push services (Apple,
  Google, Mozilla, Microsoft) as endpoints. Set `LANTOR_PUSH_CONTACT` to a
  `mailto:` or `https:` contact if you want one other than the project URL.
- Items already waiting when the web process starts, or older than ten
  minutes, are not announced, so a restart never floods the phone.

## Expired proxy sessions

When Cloudflare Access expires a browser session, Lantor shows **Sign in again**
and pauses API calls and event-stream retries. Sign in in the new tab, then
return to the original tab: Lantor checks the session and resumes synchronization
without discarding unsent text or attachments. Failed mutations are not
automatically resubmitted. Text drafts are also [saved locally](#unsent-drafts);
attachments are not, so keep the original tab open until you have sent them.

The Home Screen web app has no tabs, so there **Sign in again** signs in on the
same page and Lantor reloads afterwards. Unsent text comes back after the
reload; attachments do not, so add them again.

The sign-in navigation uses `/?lantor-auth=1`, which bypasses the app-shell
service worker cache so the request reaches Access. API requests send
`X-Requested-With: XMLHttpRequest` so Access returns an explicit `401` on
expiry instead of a background login redirect. Event-stream failures trigger a
throttled check of `/api/health`; this endpoint must be protected by the same
Access policy as the rest of the application. Network failures, `403` policy
denials, and server errors are not treated as session expiry.

See [Cloudflare Access session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#ajax).

## Unsent drafts

Composer text is saved in the browser's local storage, per channel and per
thread, shortly after you stop typing and at once when the page is hidden. It
comes back after a reload, after iOS discards the Home Screen app in the
background, and after the sign-in reload above. Sending clears it; a send that
fails puts it back. Attachments are kept in memory only. Saved drafts are
removed after 30 days, and at most 50 are kept, newest first. Each tab writes
only the drafts it changed, so two tabs do not erase each other's drafts for
different channels or threads.
