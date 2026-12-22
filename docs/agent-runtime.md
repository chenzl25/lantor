# Agent Runtime Model

Lantor runs agents as local processes. Each agent profile stores runtime
configuration, a model, Codex reasoning and speed preferences, an optional
custom launch command, an optional working directory, and profile metadata. The
desktop app starts the same binary in
`--supervisor` mode; the supervisor owns process launch, stop commands, run
logs, event ingestion, work-item scheduling, and background reminder/loop
execution (so reminders and loops keep running even when the desktop app is
closed).

Codex model presets cover GPT-6 and newer: GPT-6 Astra, GPT-6.1 Sol,
GPT-6.1 Terra, GPT-6 Sol and GPT-6 Luna. The default is GPT-6 Sol. The Codex
app-server catalog exposes reasoning efforts through `ultra` for Astra, Sol
and Terra, and through `max` for Luna. These are the CLI's ranges, which can
differ from the direct API's. GPT models older than GPT-6 cannot be saved in
a Codex profile. An existing older model remains visible as a disabled,
retired option until the owner selects a replacement; changing the presets
does not rewrite existing profiles or run history.

## Dispatch

Dispatch is work-item based:

- Human messages create work items by mentioning an agent handle, such as `@Hancock`.
- DMs, thread follow-ups, reminders, tasks, channel messages, and handoffs can wake agents.
- One active run is allowed per agent. Extra mentions, retries, and manual dispatches stay queued.
- The supervisor schedules the oldest queued work item for each idle agent.
  It looks for work when its own process queues a request or ends a turn,
  and when the app queues a request or a command. The app is another
  process, so the supervisor watches the database for that
  (`runtime/wake.rs`): every 50 ms while work arrived in the last 30
  seconds, every 250 ms otherwise. A check that finds no commit reads no
  table. It also looks every 2 seconds regardless.
- Cancellation marks queued work as cancelled or sends a stop command for a running run.
- Retry creates a new queued work item instead of mutating historical state.

Warm Codex, Claude and Antigravity runtimes reply with normal assistant text
for the current channel or thread. Lantor routes that text into the correct
chat surface. They may also emit standalone `LANTOR_EVENT` control lines for
structured side effects.

The warm runtimes keep one long-lived process per agent, and they share its
handling in `src-tauri/src/runtime/warm.rs`: the per-agent registry, reusing
or retiring a process before a start, the stderr log, what happens when the
process exits, and the idle stop. `claude.rs`, `codex.rs` and
`antigravity.rs` implement `WarmProvider` and keep what depends on their
protocol: spawning and the handshake, stdout parsing, turns, follow-ups and
interrupts. The supervisor holds one registry per runtime in
`WarmRegistries`.

### Antigravity

Antigravity agents run Google's `agy` CLI over its Agent Client Protocol
(`runtime/antigravity.rs`):
`agy acp --stdio --dangerously-skip-permissions`. Install `agy` and sign in
once interactively (or with `agy acp --login`); ACP silently reuses the cached
keyring credentials.

- **Turns.** After `initialize` and `session/new` (or `session/resume`), each
  turn sends a `session/prompt` JSON-RPC request. `agy` streams
  `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`,
  `tool_call`, `tool_call_update`, `usage_update`, `available_commands_update`)
  and finishes with the prompt's JSON-RPC response. Shell commands (with exit
  code and output snippets), file edits (with compact unified diffs and `+N -M`
  summaries), `update_steps` plan checklists, file reads, searches, subagent
  calls, and tool failures show as structured activities.
- **Native multimodal attachments & slash commands.** Image attachments
  (`image/png`, `jpeg`, `webp`, `gif`, up to 10 MiB, max 4 per turn) and small
  UTF-8 text/code attachments (up to 64 KiB, max 4 per turn) on the triggering
  owner message(s) are embedded directly as ACP `image` and `resource` prompt
  blocks (both on primary turns and mid-turn steers). When an owner message
  starts with a known Antigravity slash command or skill (e.g. `/plan`,
  `/compact`, `/boost`, `/grill-me`, or custom skills discovered from
  `available_commands_update`), Lantor sends that command as the first text
  block so `agy acp` expands it natively, followed by Lantor's turn context block
  and any attachments. The channel and thread composers offer `/` autocomplete
  for Antigravity DMs and channels.
- **Reply.** Text streams into the reply as it arrives. When notes were written
  before tool calls or a mid-turn steer, the finished reply keeps only the
  final post-tool answer while earlier notes remain in activity progress.
- **Live steering and graceful cancel.** A same-surface follow-up arriving
  during a turn sends a steering `session/prompt` directly into the running ACP
  session; the active run stays open until all in-flight prompts conclude. A
  stop sends `session/cancel` to abort the active turn without killing the warm
  process (falling back to terminating the process group if ignored).
- **Conversation.** The ACP `sessionId` is stored as the agent's runtime
  session, and a respawn resumes it with `session/resume`. When `agy` no longer
  has that session, Lantor clears saved session context, falls back to
  `session/new`, and logs a "Started a new Antigravity conversation" activity.
- **Standing prompt.** Lantor passes its standing prompt through ACP's
  `_meta.antigravity.systemPrompt.append` on both `session/new` and
  `session/resume`, without touching `GEMINI.md` or `AGENTS.md`. Any legacy
  Lantor-generated `GEMINI.md` (identified by Lantor's marker comment) is
  automatically cleaned up on spawn so instructions are never duplicated.
- **Dynamic models, effort, and execution mode.** Live warm ACP sessions
  publish available models (including `gemini-pro-orchestrator`), execution
  modes (`default`, `accept-edits`, `auto`, `plan`), and slash commands into
  `antigravity_capabilities_cache` (`POST /api/load_antigravity_capabilities`,
  with `agy models` CLI fallback). Profiles store a base model, thinking effort
  (`thought_level`), and execution mode (`execution_mode`). Legacy profiles
  saved with a suffixed id such as `gemini-4-neon-xhigh` are split into base
  model and effort automatically. Changing model, thinking effort, or execution
  mode via Edit applies live via `session/set_config_option` without restarting
  the warm process. Profile displays the same read-only Model cards as Claude
  and Codex.
- **Usage, retries, and auth.** Per-turn token counts (`inputTokens`,
  `cachedReadTokens`, `cachedWriteTokens`, `outputTokens`, where `outputTokens`
  already includes `thoughtTokens`) come from each `session/prompt` response,
  and context occupancy comes from `usage_update` (`used` / 1M window). `agy`
  reports no cost, so run cost stays 0. Expired credentials (`-32000`) pause
  Antigravity dispatch via `provider_auth` and raise a login card; transient
  connection drops requeue with backoff via `network_retry`.

Restart in the agent panel asks for a fresh process. The request is stored on
the agent (`runtime_restart_requested_at`), so it survives the order in which
the supervisor picks up queued starts. The next start retires the agent's idle
process and spawns a new one, which resumes the same Claude session or Codex
thread. A process that is in a turn is replaced at the first start after that
turn. Use it when something the provider reads only at startup has changed,
such as an MCP login.

**New session** in the agent's Profile Context card (`reset_agent_session`)
clears the agent's saved provider session (`runtime_sessions`) and surface
context watermarks (`agent_target_watermarks`), marks `session_reset_at`, and
sets `runtime_restart_requested_at`. It is disabled while the agent has an
active run or pending start. The next turn retires any idle warm process and
starts a fresh Claude session, Codex thread, or Antigravity conversation while
preserving `MEMORY.md`, workspace files, and chat history.

Below the Context card, **Context & Memory X-Ray** (`src/distill-reset.ts`)
summarizes the current warm session footprint since `session_reset_at` (context
fill progress against the configured cap or default warning threshold, turn
count, cumulative command/file-edit counts, touched channels, and workspace
`MEMORY.md` occupancy against the 8,000-character snapshot limit). Owners can
inspect `MEMORY.md` inline (`agent_workspace_read_file`) and run a two-step
**Distill & Reset** flow: first send a structured distillation prompt to the
agent's DM so it updates `MEMORY.md` (and optionally a channel wiki via
`wiki-read` / `wiki-write`), then explicitly click **Reset session now** once
saved so no context is lost before the session is wiped.

Lantor does not limit how large a session grows. Claude Code and Codex compact
a session themselves when it nears the model's context window, keeping a
summary of earlier turns, and each compaction shows as a "Compacting context"
activity. To compact earlier, use the provider's own setting: for Claude,
`autoCompactWindow` in Claude Code's settings or
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` in an agent's environment variables; for
Codex, `model_auto_compact_token_limit` in `~/.codex/config.toml`.

A work item's prompt carries the recent messages of its channel or thread,
read when the turn starts (`runtime/surface.rs`) for every runtime. Queued
work stores only what woke the agent, so each message appears once, including
anything posted while the work waited. The highest message in that block marks
what the agent has seen, which the freshness check compares against before
posting a reply.

A warm runtime keeps one Claude session or Codex thread across turns and
process restarts, so a prompt does not repeat what that session already holds
(`runtime/session_context.rs`):

- The memory snapshot is sent to a session once, and again only when
  `MEMORY.md` changes. A new process that resumes the session does not send
  it again.
- The block of recent messages lists only what others posted on the surface
  since the session's last successful turn there, and says so. The agent's
  own streamed replies are left out, because the same session wrote them;
  what Lantor posted in its name, such as a loop's output, is listed. With
  nothing new the block is one line.
- What a session holds is recorded when its turn succeeds: the surface's
  highest complete message (a message still being streamed is listed again
  once it is complete) and the snapshot. A failed, cancelled or requeued turn
  records nothing, so the next prompt repeats it.
- A different session gets everything: a new session, one started after the
  old one was not found, or the other runtime. So does a session the provider
  compacted, since a summary may drop what the prompt brought. The supervisor
  renders both forms and the runtime picks the short one only for the session
  it was made for.
- Follow-ups sent into a running turn and stdout-command runtimes are
  unchanged.

Stdout-command runtimes are still supported for custom scripts. They can print
one line to stdout with the `LANTOR_EVENT ` prefix followed by JSON. Non-matching
stdout and stderr are preserved only in the run log.

## Tools in the agent profile

Profile has a collapsed **Tools** section. Opening Profile does not start a
provider process. Expanding Tools calls `load_agent_tools`; **Refresh** bypasses
the three-minute, per-agent cache. Overlapping requests for the same agent share
one discovery, including concurrent refreshes. Changes to its provider, model,
working directory or environment invalidate the cached result.

Discovery runs in the application's API process, outside the supervisor and
warm runtime registry. It uses the agent's workspace and environment and shares
the provider's CLI launch helpers. It never sends a user message, calls a model,
creates a provider thread or writes a Lantor run. Each probe owns a separate
process group, which is killed and reaped on completion or timeout; dropping a
request also kills its probe group. Individual requests time out after 30 seconds,
and a whole probe after 95 seconds. A failing section does not hide the others.
Only tool names and descriptions reach the UI, without JSON schemas.

- **Claude MCP:** stream-json control requests (`initialize`, then `mcp_status`)
  read `mcpServers`. Empty and pending results are retried for about 30 seconds;
  they become **Not confirmed yet**, not a connection failure. A failed CLI or
  control request displays **Could not read status**. A `needs-auth` server
  shows **Login required** and sorts first, like `failed`; a server's `error`
  text appears under it.
- **Claude plugins and skills:** no prompt means no `init` event. These lists
  instead come from the latest archived run containing a `system/init` whose
  `cwd` matches the workspace. Repository-specific runs are skipped. The UI
  labels the snapshot's age and separates installed plugins from `@builtin`
  plugins. With no workspace snapshot it says so; unreadable archives are shown
  as unavailable. The `mcp_servers` field in that event is never used.
- **Codex:** an initialized app-server lists `mcpServerStatus/list`, then
  `plugin/list` (installed entries only), then `skills/list` with the workspace
  and `forceReload`. The order matters because plugin discovery materializes
  plugin skills in CLI 0.165.0, so skills are **Not confirmed yet** when
  `plugin/list` fails. MCP pagination is followed. Without a thread,
  `runtimeStatus` can be null: the UI shows **Unknown**, tool counts,
  `authStatus` and `toolsError`, and does not infer an online state from a
  non-empty catalog. Plugin APIs are experimental; incompatible replies display
  unavailable rather than changing provider settings.

- **Antigravity:** reads `agy plugin list --json` (and any workspace/global
  plugin manifests), scans workspace/plugin/global `mcp_config.json` files for
  configured MCP server names (without forwarding credentials or inventing live
  connection status), and discovers `SKILL.md` skills across workspace
  ancestors, enabled plugins, `~/.gemini/config/skills`, and built-in skills.

- **Apps:** what an agent can reach, by app rather than by plugin. Claude apps
  are its MCP servers: `claude.ai <App>` is a claude.ai connector, anything
  else a configured MCP server, with the MCP status mapped to the app. Codex
  apps come from `app/installed`: `callable` is **Connected**, enabled but not
  callable is **Needs setup**, and disabled is **Disabled**. Tool counts group
  the `codex_apps` tools by `_meta.connector_id`. Each installed plugin's
  `plugin/read` names the apps it provides; those reads are sent together
  because a remote plugin takes over a second. The `app/list` catalog is not
  read: it holds thousands of apps and its first page took about 30 seconds.

**Watched apps** head the section. They are the owner's list
(`owner_profile.watched_apps`, default Notion, Slack and Gmail, edited in
place through `update_watched_apps`), shared by every agent and device. A
watched app that is neither an app nor an MCP server of the same name shows
**Not connected**, with where to connect it for that runtime. Names match
ignoring case, spaces, punctuation and a `claude.ai` prefix. Other apps are
folded below, problems first. Under Plugins, the ones that provide apps are
listed with them.

MCP errors appear first. Each server's tool list opens separately and is
searchable; plugins and skills are nested disclosures. **Restart** uses the
existing agent restart action when changed logins or tools need to reach a warm
process. Lantor does not connect apps or change provider configuration, and
there is no overview or alerting here.

The synthetic browser suite is `npm run test:agent-tools`. The ignored
`application::agent_tools::tests::real_cli_inventory` test can check real CLI
discovery without starting a backend: explicitly set `LANTOR_TOOLS_TEST_DB`
and `LANTOR_TOOLS_TEST_AGENT`. It opens that database read-only and reports
counts, not transcripts or environment values.

## CLI updates

Profile shows the installed Claude Code, Codex, or Antigravity version under
Model (`load_cli_version`) and offers **Update to x.y.z** when a later release
is published. One install of each CLI serves every agent on that runtime, so
the check is per runtime, not per agent (`application/cli_updates.rs`).

- The installed version comes from `claude --version`, `codex --version`, or
  `agy --version` in a login shell, read on every request. The latest version
  comes from the npm registry manifest of `@anthropic-ai/claude-code` or
  `@openai/codex`, or from Antigravity's per-platform release manifest (the
  same manifest endpoint used by `install.sh`), cached for an hour (ten minutes
  after a failed fetch). Claude Code follows the `latest` tag unless
  `autoUpdatesChannel` in its `settings.json` is `stable`.
- Lantor does not install updates itself. **Update** opens the agent's DM and
  sends an owner message asking the agent to update its CLI from its shell:
  the versions, `claude update`, `codex update`, or `agy update` as the usual
  command, and a request to fix whatever fails and report the version
  afterwards. The agent can see and handle an error that a fixed command run by
  Lantor could only show. (`agy` also self-updates in the background during
  regular runs; Lantor still checks its manifest so Profile and hover cards
  reflect whether the installed binary is current.)
- On the desktop, the agent's avatar hover card offers the same request when a
  later release exists, so it is seen without opening Profile; otherwise the
  card shows nothing extra. Profile and the hover cards share one status per
  runtime (`src/cli-versions.ts`). Since every read runs `--version` in a
  login shell, a hover card reuses a status read in the last minute; Profile
  reads it again each time it opens, and the first view after a request
  always reads it again.
- Running agents keep their current process, including the one that ran the
  update. Each one starts the new version when its warm process next starts:
  after the ten-minute idle stop or a Restart, resuming the same session.

## Run Lifecycle

A run, the work item it carries, and its agent each have a status, and they
change together. Only `src-tauri/src/runtime/lifecycle.rs` writes those
statuses (and a run's `stopped_at`); a test in
`src-tauri/src/tests/runtime_lifecycle.rs` fails when another file does. It
has one function per transition:

- Queueing and starting: an agent is queued for a start
  (`mark_agent_queued_in_tx`), a run is created with its work item running
  (`create_run_in_tx`), and its process comes up (`mark_run_running_in_tx`).
  A Claude follow-up that becomes its own turn gets a run that starts running
  (`start_follow_up_run`). A start command that ends without leaving a run
  (its request already finished, the budget is spent, the runtime would not
  start) returns a still-queued agent to idle
  (`idle_agent_after_start_command_in_tx`).
- Follow-ups joining a running turn: a Codex steer joins the run
  (`join_work_item_to_run`), goes back to the queue if it cannot be sent
  (`return_steer_to_queue`), and settles when the turn ends
  (`settle_codex_steer`); Claude follow-ups move between their states
  (`move_follow_up_status`) and finish with the turn that consumed them
  (`finish_merged_follow_up`).
- Outcomes during a turn: no visible reply (`mark_work_item_silent`) or a
  reply held back because newer messages arrived (`mark_work_item_held_in_tx`).
- Ending: a warm turn ends (`end_turn`) or a cold process exits
  (`end_cold_run`).
- Failed launches: a cold process cannot spawn (`fail_cold_launch`), a warm
  turn fails before it starts (`fail_warm_start`), a work item fails before
  any run (`fail_work_item_before_run`) or, when sleep cut its start off, goes
  back to the queue (`requeue_work_item_after_sleep`), or a warm runtime cannot
  spawn (`mark_agent_runtime_failed`).
- Orphans: the supervisor closes runs no process owns, at startup
  (`close_orphaned_runs_at_startup`) and while running (`close_orphaned_run`).
- Stop and cancel: the run is marked stopping and its work item cancelling,
  and whatever can no longer end on its own is finished. An owner's cancel
  writes only while the work item still has the status it read; a request
  whose turn started or finished in between is read again.

A turn that lost its connection to the provider ends like a failed turn, except
that its request goes back to the queue (`end_turn` with a `network_retry`) and
its partial reply is deleted (`runtime/network_retry.rs`):

- The next turn resumes the session, and its prompt says what happened: work
  already done stands, and the reply must be written again.
- Delays after each failure grow from 1 to 15 minutes. A new message on the same
  surface merges into the request and starts it at once.
- Only failures on a Mac that is really awake count, up to 5 retries. A retry
  waits for a full wake (`pmset -g systemstate`), and a failure costs nothing if
  the run slept through it (its wall clock outran its monotonic clock) or it
  ended in a dark wake. With the lid closed the Mac only has dark wakes, a few
  seconds about every 17 minutes.
- The failure after the last retry fails the request as usual and raises a card;
  answering it runs the request again. An agent has at most one such card
  open: a later request that runs out of retries joins it (the work item's
  `network_card_id`), the card lists every request, and answering it runs them
  all again. Once the card is answered or dismissed, the next failure raises a
  new one.
- A request that only reminders or loop checks woke (every inbox item linked to
  it is `reminder_due` or `loop_check`) is not retried: its first counted
  failure fails it at once, deletes the reply with its error text and raises no
  card. Nobody waits for its answer, and during a long outage a loop would
  otherwise leave a failed reply or a card on every tick. The loop's next tick
  asks again; a one-shot reminder stays `fired` instead of `done`. Agent
  activity still records the drop. Failures that sleep caused cost nothing
  here too, so a reminder that fires with the lid closed still runs on the next
  full wake.

A warm runtime that cannot start fails its request, unless sleep cut the start
off: the attempt slept, or the Mac is in a dark wake when it fails
(`StartAttempt` in `runtime/network_retry.rs`). A dark wake is too short for
Codex to load its configuration or for `agy` to finish its handshake, so
without this a reminder that fires while the lid is closed would lose its
request. Instead the request goes back to the queue and, like a retry, waits
the shortest delay and then a full wake. It costs nothing and its prompt gets
no retry note, because no turn ran.

Usage limits, other API errors, cancels and a process that died are not retried.

Each function updates the rows and enqueues their UI events in one
transaction, or in the caller's transaction for the `_in_tx` variants. The
caller picks the outcome and does what follows the commit: task status,
reconciliation, and the activity log. A new transition is a new function in
that module.

## Usage and Cost

Each run records the tokens its turn used and their cost at list prices
(`src-tauri/src/usage.rs`). Profile sums the last 24 hours under Performance,
and an agent's daily budget is compared with the same cost.

- `input_tokens` is everything the turn sent to the model over all its
  requests, cached input included. `output_tokens` is what the model wrote.
  `current_input_tokens` is the input of the latest request, which is the size
  of the context.
- The avatar hover card and Profile show an agent's context size: the
  `current_input_tokens` of its newest run that has reported one. An agent
  loads with that figure (`context_tokens`), and run updates replace it as each
  request finishes, so an open card follows a running turn. A run that has not
  finished a request yet keeps the previous size, and a compacted session shows
  its smaller size from its next request on (`src/agent-context.ts`).
- Claude: every finished request adds to a running total, priced from the
  table as input, cache reads, cache writes and output. Claude Code keeps its
  prompt cache for an hour, so a cache write costs twice the input price. The
  turn's `result` then replaces the estimate with the turn's totals and the
  cost Claude Code reports for it (`model_usage_since_last_result`), which
  also covers requests to other models, such as the small model that reads a
  web page.
- Codex: the app-server reports the thread's running total, and a turn has
  used what that total grew by since the turn's first request. Cached input
  is priced at the model's cached rate. Codex reports no cost of its own.
- A cache read costs a tenth of the input price unless the table names the
  model's own rate. Long-context surcharges are not applied to table prices.
- Runs recorded before cached input was counted keep their figures: for
  Claude uncached input and output only, for Codex the last request only.

### Plan usage

Each agent keeps the latest usage snapshot from its provider
(`src-tauri/src/subscription_status.rs`, table `agent_subscription_status`).
The avatar hover card and Profile show it. `billing` says what kind of
account the snapshot describes:

- `windows`: a subscription with usage windows, such as five hours and a week.
  Claude sends them in `rate_limit_event`, Codex in
  `account/rateLimits/read`. The card shows how much of each is left and when
  it resets.
- `credits`: a Codex account without windows that has credits, unlimited or a
  balance in the provider's own units. Enterprise plans such as `ent26` report
  this. `spendControlReached` marks the account as stopped.
- `metered`: billed per use, with neither windows nor credits. Claude's
  `system/init` names the credentials in `apiKeySource`. Anything but `none`
  is an API key or a Console login. `none` is a claude.ai login, whose plan
  only Claude Code's own config names: the `oauthAccount` in
  `$CLAUDE_CONFIG_DIR/.claude.json` (the agent's variable first), or in
  `~/.claude.json`. A `usage_based` seat, as on most Enterprise plans, gets
  no `rate_limit_event`, so Lantor reads the config at each `init` and stores
  it as metered. A subscription keeps reporting its windows.

Without windows the card shows the credits state and the spend recorded in
`agent_runs.cost_micros` over the last 24 hours, 7 days and 30 days
(`/api/load_agent_spend`). Codex names its account (`accountId`) and a
claude.ai login its organization (`organizationUuid`), so the card also adds
up every agent whose latest snapshot names the same account. The
spend is the list-price estimate above, not the bill: Lantor does not know
discounts or contract rates.

## Supervisor Updates

The supervisor runs the app's own executable. When that file is rebuilt or
replaced, as `tauri dev` does after a Rust change, the supervisor switches to
the new build by itself once no agent is working
(`src-tauri/src/runtime/self_update.rs`):

- Every 30 seconds it compares the file with the one it started from: device,
  inode, size and modification time. A different file that is unchanged on the
  next check is a newer build. A file still being written changes between
  checks.
- While a newer build waits, every pass of the supervisor loop first checks
  that nothing is working: no run or request in progress, no command being
  carried out, no warm process in a turn, and no reminder loop check running.
  Queued requests do not count. The check comes before scheduling, and only this
  loop starts work, so nothing starts in between. Until then the loop works as
  usual.
- It then stops its idle Claude, Codex and Antigravity processes, as the
  ten-minute idle stop does, and executes the new file in place: same process
  id, arguments and environment. The supervisor lock is close-on-exec, so the
  new build takes it as it starts. It runs the migrations and starts the queued
  requests; each agent's next turn resumes its session in a new process.
- A build that cannot be executed is not tried again until the file changes.
  The error is kept for Settings.

Settings shows under Status since when the supervisor runs, whether a newer
build is waiting, and the last error. The state is in `supervisor_state`:
`started_at`, `build_modified_at`, `update_build_modified_at`,
`update_waiting_since` and `update_error`. A supervisor started before this
behavior existed has to be restarted once by hand.

`npm run test:supervisor-update` builds the app, runs a copy of it as a
supervisor on a fresh database, replaces the copy while a request runs, and
checks that the same process starts the newer build once the request is done.
It takes about 70 seconds.

## Agent Prompt

A warm runtime gets the standing prompt once, when its process starts
(`prompts.rs`: the Claude system prompt, the Codex developer instructions,
or the `GEMINI.md` an Antigravity agent loads; see [Antigravity](#antigravity)). Each turn then sends only the wake prompt: the selected inbox
item, its channel and thread, the default reply target, and the block of
recent messages on that surface. Because a session keeps every turn, a rule
belongs in the standing prompt, stated once, and the wake prompt carries only
what is new for the turn.

- How to read a wake prompt (the selected item, inbox-read and inbox-list,
  the recent-messages block) is the startup sequence's first steps.
- Agents write to the owner in the language of the owner's latest message,
  including progress notes and decision cards; commits, pull requests and
  GitHub comments follow those systems' conventions.
- Decision cards, pull request reviews and the control line formats stay in
  the standing prompt. They are used often (in November, decision cards in
  about one run in six), and a guide fetched on demand would be added to a
  session's context each time instead of once.
- A pull request review opens with what the PR does in a sentence or two,
  then the merge call, a text architecture diagram, how the change works and
  the verified findings. The diagram is drawn by default, top to bottom and at
  most 44 columns wide so it fits a phone screen; a review skips it only for a
  change inside one file or function or a purely mechanical one, and says why
  in one line. It shows at most one verbatim diff and uses a short
  before/after example where that explains a behavior faster than prose.
- Stdout-command runtimes keep no session, so every prompt includes the standing sections.

## Context Tools

The supervisor injects `LANTOR_CONTEXT_TOOL` for context access and narrow
agent-triggered Lantor actions. Agents use it to inspect the current workspace,
recover after restart, process inbox wakeups, and invoke explicit automation
requested by the user or a reminder.

```bash
"$LANTOR_CONTEXT_TOOL" --agent-context-tool inbox-list --state active --limit 20
"$LANTOR_CONTEXT_TOOL" --agent-context-tool inbox-read --inbox-id "<uuid-or-prefix>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool inbox-archive --inbox-id "<uuid-or-prefix>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool workspace-info
"$LANTOR_CONTEXT_TOOL" --agent-context-tool workspace-list --max-depth 2 --limit 80
"$LANTOR_CONTEXT_TOOL" --agent-context-tool memory-read --limit 16000
"$LANTOR_CONTEXT_TOOL" --agent-context-tool run-read --run-id "<uuid-or-prefix>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool history-read --target "#channel[:thread_id]" --limit 20
"$LANTOR_CONTEXT_TOOL" --agent-context-tool message-read --message-id "<msg id or prefix>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool message-search --query "<text>" --target "#channel" --limit 20
"$LANTOR_CONTEXT_TOOL" --agent-context-tool github sync --channel "#channel"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool github review-task --channel "#channel" --pr <number> [--agent "@handle"] [--focus "<text>"] [--no-dispatch]
"$LANTOR_CONTEXT_TOOL" --agent-context-tool github rereview --channel "#channel" --pr <number> [--no-dispatch]
"$LANTOR_CONTEXT_TOOL" --agent-context-tool attachment-info --attachment-id "<uuid>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool artifact-read --artifact-id "<uuid>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool agent-inspect --target "@handle"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool decision-request --stdin <<'JSON'
{"title":"<question>","options":[{"label":"<outcome>","detail":"<cost>","recommended":true},{"label":"<outcome>"}]}
JSON
"$LANTOR_CONTEXT_TOOL" --agent-context-tool decision-withdraw --message-id "<card msg id>" --reason "<why>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool decision-list --state open
"$LANTOR_CONTEXT_TOOL" --agent-context-tool reminder-create --stdin <<'JSON'
{"title":"<loop title>","interval_minutes":5,"check_command":"<shell command>","check_action":"wake"}
JSON
"$LANTOR_CONTEXT_TOOL" --agent-context-tool reminder-cancel --reminder-id "<id or prefix>"
"$LANTOR_CONTEXT_TOOL" --agent-context-tool reminder-list --state active
```

Message rows in wake prompts, inbox previews, history and search keep long
bodies to a bounded length by cutting the middle. The marker left in the cut
names the message: `[... Lantor omitted N chars here; message-read
--message-id <msg> prints the full message ...]`. `message-read` accepts a full
id or the 8+ character prefix shown as `msg=` and prints the whole body (up to
`--max-chars`, 40,000 by default), with its thread, task and attachments.

Inbox, workspace, and memory commands default to the current agent. Use
`--target "@handle"` only when inspecting another visible agent.
`github sync` reads the bound repository's current review requests, updates the
channel's cached review queue and badge, and returns a compact JSON result. It
does not write to GitHub.
`github review-task` creates (or returns idempotently) a native GitHub PR
review task thread in the bound channel — writing `github_resource_threads` and
caching the PR so the thread's **PR #N in GitHub tab** jump button, the GitHub
tab's **Linked** filter, and automatic completion on merge all work the same as
review tasks started from the UI. By default it assigns the current agent (or
`--agent`) and dispatches the normal review turn; pass `--no-dispatch` to link
the thread and receive `{task_number, thread_root_id, head_sha, created}`
without queuing another turn. `github rereview` re-anchors an existing linked
review thread to a newer PR head commit and posts the re-review prompt in that
thread (skipping work-item dispatch when `--no-dispatch` is set). Neither
command writes to GitHub.
`decision-request` posts a decision card (see `docs/control-events.md`) and
prints its msg id or a validation error. The payload is the `decision_request`
JSON on stdin, `--json`, or `--file`; `--title` alone makes an approve/decline
card. Cards go to the agent's in-flight turn conversation unless `--target` is
given. `decision-withdraw` and `decision-list` act only on the agent's own cards.
`reminder-create` schedules a reminder or loop from the `reminder_create` JSON
(without `type`) and prints its full id, the next run and where it posts. It
defaults to the in-flight turn's conversation, like the control line;
`--target` overrides the channel and thread. `reminder-cancel` takes the id or
a prefix of at least four hex digits, dashes optional, and `reminder-list`
shows the agent's reminders (`--state all` includes finished ones). Both act
only on reminders the agent created.

## Agent Memory

Each agent has a persistent working directory. By default Lantor uses
`~/Library/Application Support/Lantor/agents/<handle>/`, but the agent profile
can point at any directory you prefer. On first launch Lantor seeds the
directory with `MEMORY.md` and a `notes/` subdirectory.

`MEMORY.md` is the agent's note to its future self. Lantor puts it in front of
the turn prompt when a runtime session starts and again whenever the file
changes, up to 8K characters (the middle of a longer file is cut). Agents edit
the file directly with their own file tools. It should hold who the agent is,
stable user preferences and project facts, the resume point of unfinished
work, and paths to longer notes or artifacts in the workspace.

## Agent Skills

Claude and Codex both start in the agent's working directory. Besides the
user's global skill folders, they load skills from that directory, so a skill
meant for one agent goes there:

- Claude agents: `<working directory>/.claude/skills/<skill>/SKILL.md`
- Codex agents: `<working directory>/.agents/skills/<skill>/SKILL.md`

Skills in `~/.claude/skills` and `~/.codex/skills` stay visible to every agent
of that provider, so keep only shared skills there. Logins, MCP servers and
other provider settings stay shared either way. A running process may not see a
skill added after it started: use Restart in the agent panel, and the next turn
runs in a fresh process.
