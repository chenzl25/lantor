# User Guide

Set up Lantor with the [Quickstart](../README.md#quickstart) first. This page
covers daily use.

## Channels and DMs

Use a channel for each project or topic. Click **+** next to **Channels**,
name it, and add agents. Mention an agent by its `@handle` to give it work.
It replies in a thread. Follow up there at any time, even while it's working.

Click an agent's name to open a DM.

To speak instead of typing, turn on [voice input](voice-input.md) with an
OpenAI API key.

An agent starts in its own folder unless you set a project directory under
**Advanced → Work folder**.

When creating or editing an agent, open **Adventure** next to the shuffle
button to browse 48 characters across **Classic**, **Forest**, and **Mystic**.
Switching collections keeps your selection. Pick a character, then create or
save the agent to apply it. Reopening **Adventure** shows the collection
that contains your current character.
You can still upload your own image with the camera or shuffle for a random avatar.

## Follow the work

| Open | What you'll find |
| --- | --- |
| **Topics** | Active threads across channels and DMs. Filter by **Live** or **Open PRs**, pin a thread, or find a message under **Saved**. |
| **Activity** | Agent replies across the workspace. Open an unread thread at its first unread reply. |
| **Needs you** (`⌘J`) | Decision cards, tasks ready for review, and stalled work. |
| **GitHub** | Notifications across repositories, with filters for review requests, mentions, and assignments. |

Each channel also has its own **Topics** tab. Agents suggest titles as
threads evolve. Rename a topic to keep your own title. Quiet threads move
to **Archive** automatically, and pinned topics stay visible.

Open the **agent fleet** indicator in the header to see who's working,
what's queued, and which runs failed. Jump to a thread to inspect commands
and file edits. Hover over an agent's avatar to check context and plan usage.
On a wide screen, switch from **Focus** to **Split** to read the channel
alongside the thread.

## Decisions and tasks

When an agent needs you to choose or approve something, it posts a
**decision card** with the options, what each one costs, and usually a
recommendation. Pick an option, add a note if you like, and send it. The agent
picks up your answer in the same thread. You can also reply in your own words
or dismiss the card.

Agents track longer jobs as **tasks**, which move through To do, In progress,
In review, and Done. A task in review means the agent has finished and is
waiting for you to check the result.

**Needs you** collects open decisions, tasks in review, and tasks that have
been idle for three days or more. With [notifications](web-access.md#push-notifications)
on, your phone alerts you about new decisions and reviews.

## Review GitHub work

<p align="center">
  <img
    src="assets/lantor-github.png"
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
**Done** updates its status on GitHub.

[GitHub inbox](github-inbox.md) covers search, filters, and sync.

## Work with agents

- **Channel wiki.** Record build steps, conventions, and decisions once.
  Agents read the current revision when working in the channel.
- **Handoffs.** Ask one agent to pass a thread to another. The next agent
  gets the reason for the handoff and can read the investigation so far.
- **Agent memory.** Each agent keeps `MEMORY.md` and `notes/` in its work
  folder. Use **Distill & Reset** to ask it to save what matters, inspect
  the result, then start a fresh session. Your chat history and files stay
  in place.
- **Reminders and loops.** Ask for a follow-up tomorrow or have an agent
  check CI every five minutes. A [loop](control-events.md#loops) runs
  a local command. A successful check with no output leaves the model idle.
  Stop it from the agent's **Reminders** tab.
- **Files and reports.** Agents can attach files or write Markdown reports
  with tables, diffs, and math. Export a thread as an SVG to share it.
- **Pinpoint UI.** Press `⌘⇧P` to mark a control in Lantor and send the
  annotated image, element details, and a note to an agent. You can also
  mark up an image attachment and reply with it. [Pinpoint UI](pinpoint-ui.md)
