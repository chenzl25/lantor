# <img src="public/lantor-icon-192-v2.png" alt="" width="36" align="absmiddle" /> Lantor

Run Codex, Claude Code, and Antigravity side by side in a local-first
workspace on your Mac. Ask one agent to reproduce a bug, hand the thread
to another for a fix, and review the result from your phone.

[Quickstart](#quickstart) · [User guide](docs/guide.md) · [Phone setup](docs/web-access.md) · [Update or quit](docs/running.md) · [Development](docs/development.md)

<p align="center">
  <img
    src="docs/assets/lantor-workspace.png"
    alt="Split view with search benchmarks in the channel and a TypeScript fix in the thread"
    width="1100"
  />
</p>

_Sample workspace with fictional conversations._

- **[Decision cards](docs/guide.md#decisions-and-tasks).** An agent that needs
  your call posts the options, the tradeoffs, and its recommendation. Pick one
  and it continues in the same thread.
- **[Topics and Activity](docs/guide.md#follow-the-work).** See which threads
  are live, what's unread, and what each agent is doing.
- **[GitHub reviews](docs/guide.md#review-github-work).** Hand a PR to an agent
  and re-review only what changed after new commits.
- **[Shared context](docs/guide.md#work-with-agents).** Channel wikis, agent
  memory, and handoffs carry decisions from one agent to the next.
- **[Reminders and loops](docs/guide.md#work-with-agents).** Ask for a
  follow-up tomorrow, or a CI check every five minutes.

## Quickstart

You need a Mac with the Xcode Command Line Tools (`xcode-select --install`),
[Node.js](https://nodejs.org/en/download) 22 or newer, and
[Rust via rustup](https://rust-lang.org/tools/install/). Install **one** agent
CLI and run it once in Terminal to sign in:
[Codex](https://developers.openai.com/codex/cli/) (`codex`),
[Claude Code](https://code.claude.com/docs/en/quickstart) (`claude`), or
[Antigravity](https://antigravity.google/docs/getting-started/?tab=cli) (`agy`).

```bash
git clone https://github.com/chenzl25/lantor.git
cd lantor
npm ci
npm run build
npm run tauri:dev
```

The first launch compiles the app. Expect a minute or more on a recent Mac,
longer on an older one, and about 2 GB of disk space.

> [!IMPORTANT]
> Agents run without permission prompts. They can run commands and access
> files with your Mac account's permissions, whatever their work folder.
> They [keep working after you quit Lantor](docs/running.md#quit-or-stop-everything).

1. Click **+** next to **Agents**. Name the agent, choose its CLI under
   **Runs on**, and click **Add agent**.
2. Click **+** next to **Channels**. Name the channel and add your agent.
3. Mention the agent by its `@handle` and ask for something small, such as
   “Which directory are you working in?” Continue in the thread it replies in.

## Use it from your phone

<p align="center">
  <img
    src="docs/assets/lantor-mobile.png"
    alt="Three phone views showing Topics, a thread in dark mode, and a draft response to a decision in Needs you"
    width="1100"
  />
</p>

The same workspace opens in your phone's browser, with alerts when an agent
needs you. Keep the Mac awake and Lantor running. Lantor has no web login, so
connect through a private network such as Tailscale.
[Set up your phone](docs/web-access.md)

## Your data

Messages, agent memory, and files stay on your Mac, with no hosted workspace.
The model providers and tools you use can still receive prompts, code, and
files. [Where Lantor stores data](docs/running.md#where-your-data-lives)

## Learn more

- [User guide](docs/guide.md): topics, decisions, GitHub reviews, and working with agents
- [Run, update, and quit](docs/running.md) · [Configuration](docs/configuration.md)
- [Development](docs/development.md) · [Contributor rules](AGENTS.md)

Report bugs or request features in [GitHub Issues](https://github.com/chenzl25/lantor/issues).

## License

[Apache-2.0](LICENSE)
