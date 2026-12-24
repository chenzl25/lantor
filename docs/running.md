# Run, Update, and Quit

Lantor runs from a source checkout. There is no packaged download yet.

## What runs on your Mac

`npm run tauri:dev` starts the desktop app, which also serves the web UI at
`http://127.0.0.1:8787/`. The app starts a **supervisor** in the background.
It runs the agent CLIs, schedules reminders and loops, and routes replies back
to their conversations.

Different agents work in parallel. Each agent runs one turn at a time and
queues other requests. Its session can span several channels and threads. See
[Agent runtime](agent-runtime.md) for the details.

## Update

Quit Lantor, then run this in the repository:

```bash
git pull
npm ci
npm run build
npm run tauri:dev
```

`npm run build` updates the web UI. Without it, your phone and browser keep
the old version while the desktop window shows the new one. Reload open pages
afterwards.

The database is migrated when Lantor starts. The supervisor switches to the
new build once no agent is working.

## Quit or stop everything

Quitting Lantor with `⌘Q` closes the window and the web UI, but the supervisor
and its agents keep going. Running work finishes, queued requests start, and
reminders and loops still fire. You'll see the results the next time you open
Lantor.

To stop everything:

1. Wait for running work to finish, or ask the agent to stop in its thread.
   The **agent fleet** indicator disappears from the header when nothing is
   running or queued.
2. Quit Lantor.
3. Stop the supervisor:

   ```bash
   pkill -f "lantor --supervisor"
   ```

Reminders and loops stay paused until you start Lantor again.

Pressing `Ctrl+C` in the Terminal that runs Lantor can stop the supervisor
too, which interrupts any agent that's still working.

## Sleep

Agents, reminders, and the web UI all stop while the Mac sleeps, and your
phone shows “Can’t reach your Mac.” For long runs or phone use, keep the
Mac plugged in and prevent automatic sleep in **System Settings**.

## Where your data lives

By default Lantor stores its data under
`~/Library/Application Support/Lantor/`.

| Path | Contents |
| --- | --- |
| `lantor.sqlite` | Messages, topics, decisions, wikis, reminders, and agent profiles |
| `attachments/` | Uploaded files and snapshots of eligible files linked in agent replies |
| `agents/<handle>/` | The agent's default work folder, including its memory and notes |

No `.env` file is required. The [configuration reference](configuration.md)
covers other storage locations and turning the web UI off.
