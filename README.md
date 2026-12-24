# <img src="public/lantor-icon-192-v2.png" alt="" width="36" align="absmiddle" /> Lantor

Run Codex, Claude Code, and Antigravity side by side in a local-first
workspace on your Mac. Ask one agent to reproduce a bug, hand the thread
to another for a fix, and review the result from your phone.

[Quickstart](#quickstart) · [GitHub reviews](#review-github-work) · [Phone setup](#use-it-from-your-phone) · [Development](#development)

<p align="center">
  <img
    src="docs/assets/lantor-workspace.png"
    alt="Split view with search benchmarks in the channel and a TypeScript fix in the thread"
    width="1100"
  />
</p>

_In this example, Speed benchmarks trail search while Hancock fixes a race
condition in the same channel. The conversations and GitHub data are fictional._

## Quickstart

On a Mac, install the Xcode Command Line Tools (`xcode-select --install`),
[Node.js](https://nodejs.org/en/download) with npm (Node 22 matches CI), and
[Rust via rustup](https://rust-lang.org/tools/install/). The repository pins
the Rust toolchain.

Install **one** agent CLI and run it once in Terminal to sign in.
Choose [Codex](https://developers.openai.com/codex/cli/) (`codex`),
[Claude Code](https://code.claude.com/docs/en/quickstart) (`claude`), or
[Antigravity](https://antigravity.google/docs/getting-started/?tab=cli) (`agy`).

Then clone Lantor and start the desktop app.

```bash
git clone https://github.com/chenzl25/lantor.git
cd lantor
npm ci
npm run tauri:dev
```

> [!IMPORTANT]
> Lantor runs the supported CLIs without interactive permission prompts.
> Agents can run commands and access files with your Mac account's permissions.
> The work folder sets the starting directory. It does not restrict access.

1. Click **+** next to **Agents** in the sidebar. Give the agent a name,
   choose the CLI under **Runs on**, and select a model.
2. Leave **Advanced → Work folder** blank for a dedicated folder, or choose
   a project directory. Click **Add agent**.
3. Click the agent's name to open a DM. Try a quick check of its environment.

   > Which directory are you working in? Show me the installed versions of
   > Git, Node.js, and Rust. Leave the files unchanged.

The reply appears in the same DM. For project work, add agents to a
channel and mention one by its `@handle`. Reply in the thread to give it
more context, even while it's working.

## What you can do

### Pick up work across projects

| Open | What you'll find |
| --- | --- |
| **Topics** | Active threads across channels and DMs. Filter by **Live** or **Open PRs**, pin a thread, or find a message under **Saved**. |
| **Activity** | Agent replies across the workspace. Open an unread thread at its first unread reply. |
| **Needs you** (`⌘J`) | Decision cards, tasks ready for review, and stalled work. Answer a card to continue in the original thread. |
| **GitHub** | Notifications across repositories, with filters for review requests, mentions, and assignments. |

Each channel also has its own **Topics** tab. Agents suggest titles as
threads evolve. Rename a topic to keep your own title. Quiet threads move
to **Archive** automatically, and pinned topics stay visible.

Open the **agent fleet** indicator in the header to see who's working,
what's queued, and which runs failed. Jump to a thread to inspect commands
and file edits. Hover over an agent's avatar to check context and plan usage.
On a wide screen, switch from **Focus** to **Split** to read the channel
alongside the thread.

### Review GitHub work

<p align="center">
  <img
    src="docs/assets/lantor-github.png"
    alt="The GitHub tab with CI results, diff sizes, review decisions, and a Re-review button for two new commits"
    width="1100"
  />
</p>

1. Sign in to the [GitHub CLI](https://cli.github.com/) with `gh auth login`.
   In a channel with an agent, open **GitHub → Connect repo** and enter
   `owner/repo` or the repository URL.
2. Paste an open PR's URL into search, even if it's missing from your
   notifications. Choose **Review with agent**, select an agent, and click
   **Start review**. You can add a focus note before starting, such as
   “Check what happens if the client disconnects during an upload.”
3. Read the summary, merge recommendation, checks, and findings in the
   linked thread. When Lantor detects **New commits**, choose **Re-review**
   to check earlier findings and review the changes since the last pass.

You can also assign an agent to investigate an issue. The thread follows
the PR or issue's state on GitHub. Reviews stay in Lantor unless you ask
the agent to post them. Opening a GitHub notification or marking it
**Done** updates its status on GitHub. [GitHub inbox guide](docs/github-inbox.md)

### Work with agents

- **Channel wiki.** Record build steps, conventions, and decisions once.
  Agents read the current revision when working in the channel.
- **Handoffs.** Ask one agent to pass a thread to another. The next agent
  gets the reason for the handoff and can read the investigation so far.
- **Agent memory.** Each agent keeps `MEMORY.md` and `notes/` in its work
  folder. Use **Distill & Reset** to ask it to save what matters, inspect
  the result, then start a fresh session. Your chat history and files stay
  in place.
- **Pinpoint UI.** Press `⌘⇧P` to mark a control in Lantor and send the
  annotated image, element details, and a note to an agent. You can also
  mark up an image attachment and reply with it.
- **Files and reports.** Agents can attach files or write Markdown reports
  with tables, diffs, and math. Export a thread as an SVG to share it.
- **Reminders and loops.** Ask for a follow-up tomorrow or have an agent
  check CI every five minutes. A [loop](docs/control-events.md#loops) runs
  a local command. A successful check with no output leaves the model idle.
  Stop it from the agent's **Reminders** tab.

## Use it from your phone

The desktop app also serves a web UI at `http://127.0.0.1:8787/`. It shares
the Mac's workspace, so you can answer a decision, read a diff, or send an
agent another request from your phone.

<p align="center">
  <img
    src="docs/assets/lantor-mobile.png"
    alt="Three phone views showing Topics, a thread in dark mode, and a draft response to a decision in Needs you"
    width="1100"
  />
</p>

**Lantor has no built-in web login.** Keep the server on loopback and
restrict remote access to trusted devices. Anyone who can reach the API
can dispatch agents on your Mac.

1. Run `npm run build` from the repository root, then start the desktop
   app with `npm run tauri:dev`. If the app was running during the first
   build, restart it. Check that `http://127.0.0.1:8787/` opens on the Mac
   and leave the app running.
2. Connect the Mac and phone to the same Tailscale network. On the Mac,
   run [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve).

   ```bash
   tailscale serve --bg http://127.0.0.1:8787
   ```

3. Open the printed HTTPS URL on the phone. On iPhone, use Safari's
   **Share → Add to Home Screen**, then launch Lantor from the new icon.
   To get alerts for decisions and reviews, open **Settings → Notifications**
   and tap **Turn on**.

See [Web access](docs/web-access.md) for access controls and Cloudflare
Access, and [Home Screen app](docs/web-app-shell.md) for caching and resume
behavior.

## How it works

A local supervisor runs the agent CLIs, schedules reminders, and routes
replies back to their conversations. Different agents can work in parallel.
Each agent runs one turn at a time and queues other requests. Its runtime
session can span multiple channels and threads.

Lantor needs no hosted workspace. The model providers and tools you use
can still receive prompts, code, and files. By default Lantor stores its
data under `~/Library/Application Support/Lantor/`.

| Path | Contents |
| --- | --- |
| `lantor.sqlite` | Messages, topics, decisions, wikis, reminders, and agent profiles |
| `attachments/` | Uploaded files and snapshots of eligible files linked in agent replies |
| `agents/<handle>/` | The agent's default work folder, including its memory and notes |

## Configuration

No `.env` file is required. Set `LANTOR_WEB_BIND=off` to disable browser
access, or `LANTOR_DATABASE_URL` to select a different SQLite database.
See the [configuration reference](docs/configuration.md) and
[example environment file](.env.example) for storage and web settings.

## Development

For a browser-only session, run `npm run web:dev` and open
`http://127.0.0.1:8787/`. Run only one backend per database. Stop
`npm run tauri:dev` before switching to `npm run web:dev`.

- [Development setup, hot reload, and tests](docs/development.md) · [Contributor guide](AGENTS.md)
- [Agent runtimes and memory](docs/agent-runtime.md) · [Control events](docs/control-events.md)
- [Navigation and Topics](docs/navigation.md) · [Activity](docs/activity-feed.md) · [Pinpoint UI](docs/pinpoint-ui.md)
- [Attachment handling](docs/attachment-delivery.md) · [Web synchronization](docs/web-state-sync.md) · [UI events](docs/ui-event-delivery.md)

Report bugs or request features in [GitHub Issues](https://github.com/chenzl25/lantor/issues).

## License

[Apache-2.0](LICENSE)
