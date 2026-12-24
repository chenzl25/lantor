# GitHub inbox

The **GitHub** panel (sidebar, or the bottom bar on phones) lists the owner's
GitHub notifications from every repository, not only the ones bound to
channels. It mirrors github.com/notifications: the filters are Participating,
Review requested, Assigned, Mentioned and Team mentioned, and each filter's
count is its number of unread threads in visible repositories. The badge on
the sidebar row and on the phone's bottom-bar tab counts unread participating
threads across visible repositories.

## Sync

`github/inbox.rs` reads the GitHub notifications API through `gh`, with the
account `gh` is logged in to: `notifications?participating=true&all=true`,
page by page, until a page comes back short or 20 pages (1,000 threads) are
read. GitHub returns at most 50 threads a page whatever `per_page` asks. That
is every thread GitHub lists, read or not: unread ones so the counts match
GitHub's, read ones so a thread stays listed until it is done, as on GitHub.

The answer replaces `github_inbox_threads`. A thread GitHub no longer lists
was marked done (on GitHub or elsewhere) and is dropped; when the page limit
cut the list short, threads older than its last one are kept, since the sync
did not reach them. `gh api user` is checked once an hour; another login
clears the threads. A sync publishes the `github_inbox_updated` refresh only
when the list, the account or the error changed, so a quiet minute costs no
client reloads.

The inbox is off until the owner first opens the panel: that open runs
`refresh_github_inbox`, which turns it on. From then on the process that serves
the API (desktop app or `--web-only`, not the supervisor) polls once a minute,
GitHub's requested interval, and five minutes after a failure. Opening the
panel also syncs when the last sync is over 30 seconds old. A failure keeps the
cached threads and shows the error in the panel.

## List

The panel follows github.com/notifications: the filters, each with its unread
count, and the repositories (with unread dots and thread counts) sit beside one
list; phones fold filters into a row of pills and put the repository picker
directly in the list toolbar. The list is newest first, as GitHub lists it, so a
thread keeps its place when it is read and stays listed until it is done.

Pinned controls above the scrolling list provide instant multi-field search and
quick filters:

- **Search** (`matchesGithubInboxSearch` in `src/github-inbox.ts`) filters
  across title, `#number` / `alias#number`, repository, author `@login`, author
  organization, reviewers/commenters, bound channel, reason, and state, with
  title match highlighting and optional GitHub-style qualifiers (`is:open`,
  `is:merged`, `is:closed`, `is:draft`, `is:unread`, `is:read`, `is:pr`,
  `is:issue`, `is:linked`, `is:stale`, `author:`, `org:`, `repo:`, `review:`, `channel:`,
  and `-` negation). When matches exist outside the active filter or repository,
  the panel offers a one-click **Show all matches** action; when nothing matches
  locally, it offers a direct **Search on GitHub** link.
- **Repository visibility** (`update_github_inbox_preferences`): **Manage**
  beside **Repositories** (or **Repos** on phones) persists local repository
  filtering in `github_inbox_state` without changing remote GitHub watch
  subscriptions. Two modes are supported: **All repos** (default; unchecking a
  repository adds it to `hidden_repositories`) and **Watched only** (allowlist
  in `watched_repositories`, with a one-click **Bound channels** preset and an
  `owner/repo` input). Hidden repositories are excluded from the main list,
  filter counts, and the sidebar/bottom-bar unread badge, and are collapsed
  under **Hidden (N)** on desktop so they can still be inspected on demand or
  matched via **Show all matches** when searching. Channel-bound **GitHub**
  tabs continue to show their bound repository's notifications independently.
- **Type filter** (`All / PRs / Issues`), **Open only** (hides known merged or
  closed threads), and **Unread only** narrow the list; a thread read while
  **Unread only** is on stays until it is turned off or the panel opens again
  (`useGithubInboxUnreadOnly`), so opening a row does not pull it away. When
  filtered to one repository with unread PR/issue threads, **Mark repo read**
  marks them read via `mark_github_inbox_repository_read`.
- On desktop, `/` focuses search, `Escape` clears an active query before closing
  the panel, `↑`/`↓` (`j`/`k`) steps through rows, `Enter` opens the selected
  row, and `e` marks it Done.

The list renders as a structured multi-column table (`Thread`, `Diff`, `Author`,
`Review`, `Activity`, `Lantor`, `Updated`) with a sticky header on desktop, a
single subtle vertical hairline isolating the interactive `Lantor` action column
from read-only GitHub metadata, and container-responsive collapse on narrower
panes and phones. Each row shows the thread's state icon (in GitHub's colors
once the pull request or issue state is known from cached detail or
`useGithubReferenceItem`), its title, reference, and channel link in the first
column, aligned metadata columns for pull request line additions/deletions and
changed file count (with a muted `code +x -y` line when tests, lockfiles or
generated files make up part of the diff; see Code lines under [Data path](#data-path)),
author/organization/PR count, review decision and reactions,
and latest comments/pushes, followed by 28px solid/outlined Lantor action
buttons (`Re-review`, `Open thread`, `Review with agent`, or `Investigate`) and relative update time with reason. Clicking inside
the `Lantor` column never triggers the row's external GitHub navigation. Unread
rows are brighter, with a blue dot and a bold title; read merged/closed rows are
visually quieter.

## Find a pull request or issue

Paste a GitHub pull request or issue URL or an `owner/repo#123` reference
into the inbox search field. In a channel's GitHub tab you can also enter
just the number. If the item is missing from the local list, Lantor can
fetch it directly from GitHub. The lookup card points to the connected
channel or tells you when no channel is connected.

For a connected repository, use **Review with agent** on an open PR or
**Inspect issue** on an open issue. In the issue details, choose an agent
and select **Ask agent**. If the resource already has a linked conversation,
**Open thread** takes you back to it.

## Read and done

Opening a notification opens its GitHub page at the latest comment when
available and marks it read. **Done** marks the notification done.
Both write to GitHub first (`PATCH` / `DELETE notifications/threads/{id}`) and
change nothing locally when that fails. GitHub has no API to mark a thread
unread.

Locally the mark keeps the thread's GitHub `updated_at` (`read_updated_at`,
`done_updated_at`). A sync that started before GitHub took the write still
reports the thread unread with the same `updated_at`, so the mark holds; new
activity raises `updated_at`, and the thread is unread (or back from done)
again, as on GitHub.

## Lantor threads

A pull request or issue with a review or issue task in a channel bound to its
repository (`github_resource_threads`) shows **Open thread**. A finished task
only means the agent's run ended, not that the pull request or issue is
settled, so the button does not show the task status; the task number, status
and assignee are in its tooltip. While the task is in progress the button reads
**Reviewing…** (pull requests) or **Investigating…** (issues). For open pull requests with a live review assignee,
Lantor compares the task's anchored commit SHA (`review_anchor_sha`) against
the PR's cached head commit (`head_sha`, fetched alongside PR details in
`github_inbox_detail_cache`) and automatically shows **New commits** (or
`+N commits` when channel comparison data is loaded) plus a one-click
**Re-review** action in both the global GitHub notifications panel and a
channel's **Notifications** tab. An open pull request without a Lantor thread,
in a bound repository, shows **Review with agent** (hidden once a PR is known
merged or closed): it starts the same review task as the channel's GitHub tab,
in that channel.

The way back: a task whose message starts such a thread carries the resource's
URL (`github_url`, from `github_resource_threads` when tasks load), and its
card in the thread shows **PR #N in GitHub tab** (or **Issue #N**). That opens
the channel's GitHub tab on **Pull requests** (or **Issues**) with the row
selected, where the author's organization, pull request counts and diff size
are. The view's search is cleared, and when the current filter hides the row
the filter changes to **Linked**, which lists every resource with a Lantor
thread.

## Channels

A thread in a repository bound to a channel names that channel (`channel_id`;
with several, the one that reviews as the inbox's account, then the oldest).
The channel chip opens the channel's GitHub tab at the thread.

Once the inbox is on for the account a channel reviews as
(`github_unread_from_inbox`), the inbox is that channel's GitHub unread state:

- The GitHub tab's badge counts the unread pull request and issue threads of
  the bound repository (`github_unread_count` in `channels.rs`). Opening the
  tab no longer clears it; reading a thread on either side does, on GitHub
  too. Until then, and for a channel that reviews as another login, the badge
  counts review requests not seen yet and clears when the tab opens.
- The tab's **Notifications**, **Pull requests**, and **Issues** views all share
  the unified table component (`GithubResourceTable`), full qualifier search
  (including `review:`, `checks:`, `label:`, `assignee:`, `is:draft|stale|linked`),
  title match highlighting, cross-filter match discovery, and desktop keyboard
  navigation (`/` search, `j`/`k`/`↑`/`↓` move, `Enter` open, `e` Done when a
  notification is active).
- **Notifications** also includes `All / PRs / Issues` type filters, **Open only**
  and **Unread only** toggles, **Mark all read** (`mark_github_inbox_repository_read`),
  and inline CI/task/re-review signals for cached channel pull requests.
- **Pull requests** and **Issues** share the same responsive table columns
  (`Thread | Diff | Author | Review | Activity | Updated` for PRs; `Issue | Labels |
  Author | Activity | Updated` for issues), show unread notification reasons with
  hover **Done** archiving, and mark unread threads read when opened.

A sync reports the repositories whose pull request or issue threads are new or
updated. Each channel bound to one refreshes that queue in the background
(pull requests, issues, or both), at most every five minutes per queue: a full
pull request refresh of a busy repository costs about a hundred GraphQL points.
Each refresh publishes `github_channel_queue_refreshed`, and an open tab
reloads when the channel's `github_review_synced_at` or
`github_issue_synced_at` changes.

## Data path

`github_inbox` is a bootstrap collection and a `load_ui_state` scope. The
`github_inbox_updated` refresh reloads it and `channels`, whose GitHub badges
count it; `github_repository_bound` does the same, and a new review or issue
task also reloads the inbox for its thread link. The panel's actions return the
stored inbox, so the panel updates without waiting for the event.

Rich PR and issue details (PR additions/deletions/changed files, author avatar,
organization, and repo PR count, review decision and approvers, reactions, and
recent comment/activity) are cached locally in SQLite (`github_inbox_detail_cache`
and `github_author_repo_pr_cache`):

- Author organization is resolved in priority order from the same GraphQL batch
  at zero extra query cost: GitHub profile `company`, corporate commit email
  domain (matching the PR author and excluding personal/noreply domains),
  corporate profile email domain, non-repository organization fork owner, and
  public GitHub organizations. The resolved badge appears beside `@login` on
  both the GitHub inbox and channel GitHub tabs (with source and public orgs in
  its tooltip) and is searchable in the channel PR/issue search boxes. Existing
  SQLite rows with an older `detail_schema_version` render immediately via SWR
  and backfill once in the background.

- Code lines: the same GraphQL batch lists each pull request's first 100
  changed files with their line counts, and `github/changed_files.rs` sorts
  them by path into tests (test directories such as `tests/` and `testdata/`,
  and test file names such as `test_*.py`, `*_test.go`, `*.test.ts`, `*.slt`),
  lockfiles and generated sources (`Cargo.lock`, `go.sum`, `*.min.js`,
  protobuf output), and code. The cache keeps the test and generated sums
  (`diff_breakdown_json`); the Diff column shows code as the pull request's
  totals minus them, marked `≈` when GitHub listed fewer files than changed,
  and its tooltip gives the split. Tests written inside a source file, such as
  a Rust `#[cfg(test)]` module, count as code.

- `load_github_inbox` and `load_github_review_queue` inline already-cached
  details straight from SQLite (no network calls) so opening notifications or a
  channel's GitHub tab paints rich metadata immediately.
- Background inbox syncs and channel queue refreshes asynchronously pre-warm
  the top 20 items and publish `github_inbox_details_updated` when cache rows
  change.
- Missing or stale visible rows request `lookup_github_inbox_details` with
  `staleWhileRevalidate: true` in viewport-prioritized, concurrency-bounded
  batches: cached entries return at once while stale/missing keys refresh in
  the background (with per-key in-flight deduplication and failure cooldown).
- Pressing a channel's **GitHub** tab prefetches `load_github_review_queue` on
  pointer-down (deduplicated with tab mount), and phone Home Screen apps persist
  cached details and recent channel overviews inside `lantor-resume-cache`.

`npm run test:github-inbox` checks the panel, and a bound channel's GitHub
tab, in Chromium, WebKit and an iPhone viewport against a synthetic API;
`cargo test github::inbox` covers sync, marks, channel counts, background
refresh planning, failures and account changes with a fake `gh`.
