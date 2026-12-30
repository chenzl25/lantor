export type AgentWorkspaceEntry = {
  name: string;
  path: string;
  relative_path: string;
  kind: "dir" | "file" | "other" | string;
  size_bytes: number | null;
};

export type AgentWorkspaceListing = {
  path: string;
  entries: AgentWorkspaceEntry[];
};

export type AgentWorkspaceFile = {
  name: string;
  path: string;
  relative_path: string;
  size_bytes: number;
  language: string;
  content: string;
  truncated: boolean;
};

export type AgentSubscriptionWindow = {
  id: string;
  label: string;
  used_percent: number;
  resets_at: number | null;
};

/** Credits on an account that bills them instead of usage windows. */
export type AgentCredits = {
  unlimited: boolean;
  /** In the provider's own units; null when unlimited. */
  balance: string | null;
};

export type AgentSubscriptionStatus = {
  provider: string;
  plan: string | null;
  status: string;
  windows: AgentSubscriptionWindow[];
  observed_at: string;
  /** `windows`, `credits`, `metered`, or `unmetered`; empty for snapshots from before Lantor told them apart. */
  billing: string;
  credits: AgentCredits | null;
  /** The provider account, so agents sharing one can be added up. */
  account_id: string | null;
};

/** Estimated spend, at list price, over rolling windows ending now. */
export type SpendTotals = {
  last_day_micros: number;
  last_week_micros: number;
  last_month_micros: number;
  runs_last_month: number;
};

/** Exact run, command, and file-edit counts over a rolling window. */
export type ActivityWindowTotals = {
  runs: number;
  commands: number;
  file_edits: number;
};

export type AgentActivitySummary = {
  last_day: ActivityWindowTotals;
  last_week: ActivityWindowTotals;
};

export type AgentSpend = {
  agent: SpendTotals;
  /** Every agent whose provider account is this agent's; null when the account is unknown. */
  account: { agent_count: number; totals: SpendTotals } | null;
  /** Rolling 24h and 7d activity for this agent across all runtimes. */
  activity?: AgentActivitySummary;
};

export type AgentToolSummary = { name: string; description: string };
export type AgentToolInventory<T> = {
  state: "ready" | "unavailable" | "unconfirmed" | "not_run" | "unsupported";
  message: string;
  observed_at: string | null;
  items: T[];
};
export type AgentApp = {
  name: string;
  status: "connected" | "login_required" | "failed" | "pending" | "disabled" | "needs_setup" | "unknown";
  source: "chatgpt_app" | "claude_connector" | "mcp_server";
  tool_count: number;
  plugin: string | null;
  detail: string | null;
};
export type AgentTools = {
  agent_id: string;
  runtime: string;
  checked_at: string;
  apps: AgentToolInventory<AgentApp>;
  mcp: AgentToolInventory<{
    name: string;
    status: string;
    auth_status: string | null;
    tools_error: string | null;
    tools: AgentToolSummary[];
  }>;
  plugins: AgentToolInventory<AgentToolSummary & { builtin: boolean; enabled: boolean; apps: string[] }>;
  skills: AgentToolInventory<AgentToolSummary>;
};

export type Agent = {
  id: string;
  handle: string;
  display_name: string;
  role: string;
  status: string;
  runtime: string;
  model: string;
  reasoning_effort: string;
  service_tier: string;
  execution_mode?: string;
  avatar: string;
  description: string;
  launch_command: string;
  environment_variables: string;
  working_directory: string;
  workspace_exists: boolean;
  workspace_memory_path: string;
  workspace_memory_exists: boolean;
  workspace_entries: AgentWorkspaceEntry[];
  details_loaded?: boolean;
  daily_budget_micros: number;
  /** Optional context token cap (0 = disabled). */
  context_limit_tokens?: number;
  subscription_status: AgentSubscriptionStatus | null;
  /** Context size of the agent's latest request that reported one; 0 when none has. */
  context_tokens?: number;
  /** When the owner last cleared this agent's provider session context. */
  session_reset_at?: string | null;
};

export type OwnerProfile = {
  display_name: string;
  avatar: string;
  description: string;
  /** Apps the agent Tools section always lists; missing from older payloads. */
  watched_apps?: string[];
  /** Display preferences shared by every device; null until first chosen. */
  font_preset?: string | null;
  channel_sort?: string | null;
  /** Last characters of the stored OpenAI key; null while voice input is off. */
  voice_input_key_hint?: string | null;
};

export type Channel = {
  id: string;
  name: string;
  description: string;
  kind: "channel" | "dm";
  dm_agent_id: string | null;
  unread_count: number;
  agent_unread_count?: number;
  /** Seq of the first unread top-level message; thread replies do not count. */
  first_unread_root_seq?: number | null;
  /**
   * Unread pull request and issue notifications of the bound repository when
   * `github_unread_from_inbox`, else review requests not seen yet.
   */
  github_unread_count: number;
  /** The GitHub inbox is on for the account the channel reviews as. */
  github_unread_from_inbox: boolean;
  github_review_synced_at: string | null;
  github_issue_synced_at: string | null;
  latest_message_at?: string | null;
};

export type ThreadActivity = {
  reply_count?: number;
  thread_root_id: string;
  channel_id: string;
  unread_count: number;
  agent_unread_count?: number;
  first_unread_agent_message_id?: string | null;
  latest_message_id: string;
  latest_activity_at: string;
  /** The first few distinct senders of the replies, in reply order. */
  participants?: ThreadParticipant[];
};

/** One sender of a thread's replies. */
export type ThreadParticipant = Pick<Message, "sender_role" | "sender_name" | "sender_agent_id">;

export type ThreadTopicState = {
  thread_root_id: string;
  title: string;
  title_source?: "owner" | "ai" | "" | string;
  pinned: boolean;
  archived_at: string | null;
  updated_at: string;
};

export type ActiveTopic = {
  thread_root_id: string;
  channel_id: string;
  channel_name: string;
  channel_kind: "channel" | "dm" | string;
  title: string;
  custom_title: boolean;
  title_source?: "owner" | "ai" | "" | string;
  root_preview: string;
  latest_preview: string;
  latest_sender_name: string;
  latest_sender_role: string;
  reply_count: number;
  agent_unread_count: number;
  open_decision_count: number;
  has_active_work: boolean;
  created_at: string;
  latest_activity_at: string;
  pinned: boolean;
  archived_at: string | null;
  is_archived: boolean;
  participants: ThreadParticipant[];
  github_url: string | null;
  github_kind: "pull_request" | "issue" | string | null;
  github_number: number | null;
  github_repository: string | null;
  github_state: "open" | "draft" | "merged" | "closed" | string | null;
  github_review_decision: string | null;
  github_checks_status: string | null;
  task_id: string | null;
  task_number: number | null;
  task_status: string | null;
  task_assignee_id: string | null;
};

export type ChannelMember = {
  channel_id: string;
  agent_id: string;
  agent_handle: string;
  agent_display_name: string;
  created_at: string;
};

export type Message = {
  id: string;
  seq: number;
  channel_id: string;
  thread_root_id: string | null;
  sender_agent_id: string | null;
  sender_name: string;
  sender_role: string;
  body: string;
  is_task: boolean;
  thread_followed: boolean;
  delivery_state: "complete" | "streaming" | "error" | string;
  stream_key: string;
  task_number: number | null;
  task_status: string | null;
  attachments: MessageAttachment[];
  artifacts: Artifact[];
  created_at: string;
  updated_at: string;
};

export type ChannelMessageHistory = {
  channel_id: string;
  before_seq: number | null;
  has_more: boolean;
};

export type ThreadMessagePage = {
  messages: Message[];
  next_before_seq: number | null;
  has_more: boolean;
};

/** A reply that is not loaded yet and matches the thread find query. */
export type ThreadFindHit = {
  message_id: string;
  seq: number;
  matches: number;
};

export type ChannelMessagePage = {
  thread_activities?: ThreadActivity[];
  messages: Message[];
  next_before_seq: number | null;
  has_more: boolean;
};

export type ThreadReplySummary = {
  count: number;
  latest: Message | null;
  latestAt?: string;
  participants: ThreadParticipant[];
};

export type SavedMessage = {
  id: string;
  message_id: string;
  channel_id: string;
  channel_name: string;
  thread_root_id: string | null;
  sender_name: string;
  sender_role: string;
  body: string;
  message_created_at: string;
  created_at: string;
};

export type MessageAttachment = {
  id: string;
  message_id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  /** Local path an agent linked; such links resolve to this attachment. */
  source_path?: string | null;
  local_url?: string;
  created_at: string;
};

export type DraftAttachment = {
  id: string;
  file: File;
  original_name: string;
  mime_type: string;
  size_bytes: number;
};

export type Artifact = {
  id: string;
  message_id: string;
  channel_id: string;
  thread_root_id: string | null;
  creator_agent_id: string | null;
  creator_agent_handle: string | null;
  kind: string;
  title: string;
  summary: string;
  content: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type Task = {
  id: string;
  number: number;
  message_id: string;
  channel_id: string;
  title: string;
  status: string;
  version: number;
  channel_name: string;
  assignee_id: string | null;
  assignee_name: string | null;
  /** The GitHub pull request or issue whose review or investigation thread this task starts. */
  github_url?: string | null;
  created_at: string;
  updated_at: string;
};

export type DecisionOption = {
  id: string;
  label: string;
  detail: string;
  recommended: boolean;
};

export type DecisionStatus = "open" | "answered" | "dismissed" | "withdrawn";

export type Decision = {
  id: string;
  message_id: string;
  channel_id: string;
  channel_name: string;
  thread_root_id: string | null;
  requester_agent_id: string | null;
  requester_handle: string | null;
  task_id: string | null;
  task_number: number | null;
  title: string;
  context: string;
  options: DecisionOption[];
  status: DecisionStatus | string;
  answer_option_id: string | null;
  answer_note: string;
  answer_message_id: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
};

export type GithubAccount = {
  login: string;
  host: string;
};

export type GithubRepositoryBinding = {
  channel_id: string;
  repository_id: string;
  name_with_owner: string;
  url: string;
  local_path: string;
  account_login: string;
  review_login: string;
  review_queue_synced_at: string | null;
  issue_queue_synced_at: string | null;
  created_at: string;
  updated_at: string;
};

export type GithubPullRequest = {
  number: number;
  title: string;
  url: string;
  author_login: string;
  is_draft: boolean;
  state: string;
  updated_at: string;
  head_sha: string;
  checks: GithubCheckSummary;
  is_review_requested: boolean;
  is_authored: boolean;
  linked_thread_root_id: string | null;
  linked_task_id: string | null;
  linked_task_number: number | null;
  linked_task_status: string | null;
  linked_assignee_id: string | null;
  linked_assignee_name: string | null;
  review_anchor_sha: string | null;
  review_is_stale: boolean;
  review_commits_ahead: number | null;
};

export type GithubCheckSummary = {
  status: "none" | "success" | "pending" | "failure" | string;
  total: number;
  pending: number;
  failed: number;
  failing_checks: string[];
};

export type GithubLabel = {
  name: string;
  color: string;
};

export type GithubIssue = {
  number: number;
  title: string;
  url: string;
  author_login: string;
  assignee_logins: string[];
  labels: GithubLabel[];
  state: string;
  created_at: string;
  updated_at: string;
  comments_count: number;
  is_related: boolean;
  linked_thread_root_id: string | null;
  linked_task_id: string | null;
  linked_task_number: number | null;
  linked_task_status: string | null;
  linked_assignee_id: string | null;
  linked_assignee_name: string | null;
};

export type GithubResourceLookupResult = {
  kind: "pull" | "issue";
  repository: string;
  channel_id: string | null;
  channel_name: string | null;
  pull_request: GithubPullRequest | null;
  issue: GithubIssue | null;
};

export type GithubIssueDetail = {
  number: number;
  title: string;
  url: string;
  author_login: string;
  assignee_logins: string[];
  labels: GithubLabel[];
  state: string;
  state_reason: string | null;
  body: string;
  milestone: string | null;
  created_at: string;
  updated_at: string;
};

export type GithubReferenceRepository = {
  channel_id: string;
  name_with_owner: string;
  url: string;
  reference_alias: string;
};

export type GithubReferenceItem = {
  name_with_owner: string;
  number: number;
  kind: "pull" | "issue";
  title: string;
  url: string;
  /** `open`, `closed` or `merged`. */
  state: string;
  /** Closed issues: `completed`, `not_planned` or `duplicate`; empty otherwise. */
  state_reason: string;
  is_draft: boolean;
  checks_status: string;
  updated_at: string;
};

export type GithubReferenceLookup = {
  items: GithubReferenceItem[];
  error: string | null;
};

export type GithubInboxItem = {
  thread_id: string;
  /** `owner/repo`. */
  repository: string;
  /** GitHub's subject type: `PullRequest`, `Issue`, `Release`, `Discussion`, ... */
  subject_type: string;
  title: string;
  number: number | null;
  /** Web page of the subject, at its latest comment when GitHub names one. */
  url: string;
  /** Why the owner gets it: `review_requested`, `mention`, `assign`, `author`, ... */
  reason: string;
  unread: boolean;
  updated_at: string;
  /** The Lantor thread of a review or issue task for this PR or issue. */
  thread_root_id: string | null;
  /** The channel bound to the repository. */
  channel_id: string | null;
  /** Bound channel owning the linked PR review task when it can be re-reviewed. */
  review_channel_id?: string | null;
  /** Commit SHA anchored by the linked PR review task when it has a live assignee. */
  review_anchor_sha?: string | null;
  /** Number of the linked Lantor task for this PR or issue. */
  linked_task_number?: number | null;
  /** Current status of the linked Lantor task. */
  linked_task_status?: string | null;
  /** Display name of the agent assigned to the linked Lantor task. */
  linked_assignee_name?: string | null;
};

export type GithubInboxRepositoryFilterMode = "all" | "watched";

export type GithubInboxRepositoryPreferences = {
  repositoryFilterMode: GithubInboxRepositoryFilterMode;
  hiddenRepositories: string[];
  watchedRepositories: string[];
};

export type GithubInbox = {
  /** Off until the owner first opens the inbox; only then does Lantor poll GitHub. */
  enabled: boolean;
  account_login: string;
  synced_at: string | null;
  error: string | null;
  items: GithubInboxItem[];
  /** Cached rich details already in local SQLite for visible inbox items. */
  details?: GithubInboxDetail[];
  /** Whether all repos except `hidden_repositories` show (`all`), or only `watched_repositories` (`watched`). */
  repository_filter_mode?: GithubInboxRepositoryFilterMode;
  /** Repositories hidden while `repository_filter_mode` is `all`. */
  hidden_repositories?: string[];
  /** Repositories shown while `repository_filter_mode` is `watched`. */
  watched_repositories?: string[];
  /** Distinct repositories bound to channels, for one-click scoping. */
  bound_repositories?: string[];
};

export type GithubActorSummary = {
  login: string;
  avatar_url: string;
};

export type GithubReactionCount = {
  content: string;
  count: number;
};

export type GithubInboxDetail = {
  name_with_owner: string;
  number: number;
  kind: "pull" | "issue";
  state: string;
  is_draft: boolean;
  author_login: string;
  author_avatar_url: string;
  author_association: string;
  author_org?: string;
  /** `company`, `commit_email`, `profile_email`, `fork_org`, `public_org`, or empty. */
  author_org_source?: string;
  /** Verified GitHub organization avatar URL resolved from GraphQL when available. */
  author_org_avatar_url?: string;
  author_orgs?: string[];
  author_pr_count: number | null;
  author_merged_pr_count: number | null;
  additions?: number | null;
  deletions?: number | null;
  changed_files?: number | null;
  /** Test and generated lines among the files GitHub listed; absent for issues and older cache rows. */
  diff_breakdown?: GithubDiffBreakdown | null;
  /** Latest head commit OID for pull requests (`headRefOid`); empty for issues or older cache rows. */
  head_sha?: string;
  review_decision: string;
  approvers: GithubActorSummary[];
  changes_requested_by: GithubActorSummary[];
  reactions: GithubReactionCount[];
  comments_count: number;
  reviews_count: number;
  last_comment_at: string;
  last_comment_author: string;
  last_activity_kind: string;
  last_activity_at: string;
  last_activity_author: string;
  updated_at: string;
  /** True when served from local SQLite cache past TTL or behind newer activity. */
  stale?: boolean;
};

export type GithubDiffBreakdown = {
  /** Files these counts cover; fewer than `changed_files` when GitHub listed only the first page. */
  files: number;
  test_files: number;
  test_additions: number;
  test_deletions: number;
  /** Lockfiles and generated sources. */
  generated_files: number;
  generated_additions: number;
  generated_deletions: number;
};

export type GithubInboxDetailLookup = {
  items: GithubInboxDetail[];
  error: string | null;
  /** True when cached items were returned immediately while refreshing in background. */
  revalidating?: boolean;
};

export type GithubReferences = {
  repositories: GithubReferenceRepository[];
  items: GithubReferenceItem[];
};

export type GithubReviewComparisons = {
  repository_id: string;
  comparisons: {
    pull_number: number;
    review_anchor_sha: string;
    head_sha: string;
    commits_ahead: number;
  }[];
};

export type GithubChannelOverview = {
  account: GithubAccount;
  binding: GithubRepositoryBinding | null;
  review_requests: GithubPullRequest[];
  issues: GithubIssue[];
  /** Cached rich details already in local SQLite for this channel's PRs and issues. */
  details?: GithubInboxDetail[];
};

export type ChannelWikiRevision = {
  id: string;
  short_id: string;
  parent_short_id: string | null;
  content: string;
  author: string;
  note: string;
  created_at: string;
};

export type ChannelWikiOverview = {
  head: ChannelWikiRevision | null;
  revisions: ChannelWikiRevision[];
  max_bytes: number;
};

export type PublishChannelWikiResult = {
  outcome: "published" | "conflict";
  overview: ChannelWikiOverview;
};

export type ChannelWikiSearchHit = {
  channel_id: string;
  channel_name: string;
  channel_kind: string;
  rev_short_id: string;
  author: string;
  updated_at: string;
  snippet: string;
};

export type GithubReviewTaskResult = {
  thread_root_id: string;
  task_id: string;
  task_number: number;
  head_sha: string;
  created: boolean;
};

export type GithubRereviewTaskResult = {
  thread_root_id: string;
  task_id: string;
  task_number: number;
  previous_head_sha: string;
  head_sha: string;
  commits_ahead: number | null;
};

export type GithubIssueTaskResult = {
  thread_root_id: string;
  task_id: string;
  task_number: number;
  anchor_updated_at: string;
  created: boolean;
};

export type Reminder = {
  id: string;
  channel_id: string | null;
  channel_name: string | null;
  creator_agent_id: string | null;
  creator_agent_handle: string | null;
  thread_root_id: string | null;
  message_id: string | null;
  title: string;
  note: string;
  status: string;
  recurrence: "none" | "daily" | "weekly" | "interval" | string;
  interval_seconds: number | null;
  check_command: string;
  check_action: "" | "post" | "wake" | string;
  last_checked_at: string | null;
  last_check_status: "" | "quiet" | "posted" | "woke" | "failed" | string;
  last_check_detail: string;
  check_failures: number;
  due_at: string;
  fired_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type AgentRun = {
  id: string;
  agent_id: string;
  agent_handle: string;
  work_item_id: string | null;
  command: string;
  working_directory: string;
  status: string;
  pid: number | null;
  exit_code: number | null;
  log: string;
  input_tokens: number;
  /** Input of the run's latest request, which is the context size. */
  current_input_tokens?: number;
  output_tokens: number;
  cost_micros: number;
  started_at: string;
  stopped_at: string | null;
};

export type AgentWorkItem = {
  id: string;
  agent_id: string;
  agent_handle: string;
  channel_id: string | null;
  channel_name: string | null;
  thread_root_id: string | null;
  source_message_id: string | null;
  inbox_item_id?: string | null;
  task_id: string | null;
  task_number: number | null;
  source_kind: string;
  title: string;
  context: string;
  status: string;
  run_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type AgentActivity = {
  id: string;
  agent_id: string | null;
  agent_handle: string;
  run_id: string | null;
  kind: string;
  phase: string;
  status: string;
  title: string;
  summary: string;
  detail: string;
  metadata: Record<string, unknown>;
  created_at: string;
};

export type SupervisorStatus = {
  pid: number | null;
  status: string;
  updated_at: string | null;
  started_at?: string | null;
  /** Modification time of the executable the supervisor runs. */
  build_modified_at?: string | null;
  /** A newer build, waiting until no agent is working. */
  update_build_modified_at?: string | null;
  update_waiting_since?: string | null;
  /** Why the last newer build could not start. */
  update_error?: string;
};

export type LaunchAgentStatus = {
  label: string;
  plist_path: string;
  installed: boolean;
  loaded: boolean;
};

export type RuntimeCheck = {
  runtime: string;
  command: string;
  available: boolean;
  detail: string;
};

/** One install of a CLI serves every agent on that runtime. */
export type CliVersionStatus = {
  runtime: string;
  command: string;
  installed: string | null;
  latest: string | null;
  update_available: boolean;
  problem: string | null;
  checked_at: string;
};

export type WebAccessSession = {
  provider: "cloudflare_access" | string;
  email: string | null;
  logout_url: string;
};

export type Bootstrap = {
  db_url: string;
  web_base_url: string | null;
  web_access?: WebAccessSession | null;
  owner_profile: OwnerProfile;
  channels: Channel[];
  thread_activities: ThreadActivity[];
  channel_members: ChannelMember[];
  agents: Agent[];
  messages: Message[];
  channel_message_history: ChannelMessageHistory[];
  saved_messages: SavedMessage[];
  /** The owner's GitHub notifications. Absent in older fixtures. */
  github_inbox?: GithubInbox;
  dismissed_inbox_items: Record<string, string>;
  read_inbox_items: Record<string, string>;
  artifacts: Artifact[];
  tasks: Task[];
  /** Open decisions plus recently resolved ones. Absent in older fixtures. */
  decisions?: Decision[];
  reminders: Reminder[];
  agent_runs: AgentRun[];
  agent_work_items: AgentWorkItem[];
  agent_activities: AgentActivity[];
  supervisor: SupervisorStatus;
  launch_agent: LaunchAgentStatus;
  ui_event_cursor: number;
  __perf?: BootstrapPerf;
};

export type BootstrapPerf = {
  options: {
    runtime: string;
    message_load: string;
    include_run_logs: boolean;
    compact_agent_activities: boolean;
    include_artifact_content: boolean;
  };
  total_ms: number;
  serialize_ms: number | null;
  payload_bytes: number | null;
  phases: Array<{
    name: string;
    duration_ms: number;
    rows: number | null;
  }>;
  counts: {
    channels: number;
    thread_activities: number;
    channel_members: number;
    agents: number;
    messages: number;
    saved_messages: number;
    dismissed_inbox_items: number;
    read_inbox_items: number;
    artifacts: number;
    tasks: number;
    reminders: number;
    agent_runs: number;
    agent_work_items: number;
    agent_activities: number;
  };
};

export type SearchScope = "all" | "messages" | "channels" | "tasks" | "agents" | "activity" | "artifacts" | "wiki";

export type SearchTimeRange = "any" | "today" | "7d" | "30d";

export type SearchResult = {
  id: string;
  kind: string;
  title: string;
  detail: string;
  excerpt: string;
  createdAt: string | null;
  channelId: string | null;
  threadId: string | null;
  agentId: string | null;
  senderRole?: string | null;
};

export type ActivityFeedKind = "mention" | "dm" | "thread" | "channel";

export type ActivityFeedItem = {
  id: string;
  dismissId: string;
  kind: ActivityFeedKind;
  title: string;
  excerpt: string;
  surface: string;
  actor: string;
  timestamp: string;
  unread: boolean;
  actorAgentId?: string | null;
  actorRole?: string | null;
  channelId: string | null;
  threadId: string | null;
  messageId: string | null;
  replyCount: number;
  newCount: number;
};

export type AntigravityModelOption = {
  id: string;
  label: string;
  efforts: string[];
};

export type AntigravityModeOption = {
  id: string;
  label: string;
  description: string;
};

export type AntigravitySlashCommand = {
  name: string;
  description: string;
};

export type AntigravityCapabilities = {
  models: AntigravityModelOption[];
  modes: AntigravityModeOption[];
  commands: AntigravitySlashCommand[];
};

export type AgentForm = {
  handle: string;
  displayName: string;
  role: string;
  avatar: string;
  runtime: string;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
  executionMode: string;
  description: string;
  launchCommand: string;
  environmentVariables: string;
  workingDirectory: string;
  dailyBudgetUsd: string;
  contextLimitTokens: string;
};

export const EMPTY_AGENT_FORM: AgentForm = {
  handle: "",
  displayName: "",
  role: "agent",
  avatar: "",
  runtime: "codex",
  model: "gpt-6-sol",
  reasoningEffort: "medium",
  serviceTier: "",
  executionMode: "",
  description: "",
  launchCommand: "",
  environmentVariables: "",
  workingDirectory: "",
  dailyBudgetUsd: "",
  contextLimitTokens: "",
};

export const TASK_STATUSES = ["todo", "in_progress", "in_review", "done"] as const;

export const ACTIVE_RUN_STATUSES = new Set(["starting", "running", "stopping"]);

export const RUNTIME_PRESETS: Record<string, { label: string; defaultModel: string; commandName: string; models: string[] }> = {
  codex: {
    label: "Codex",
    defaultModel: "gpt-6-sol",
    commandName: "codex",
    models: [
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-luna",
    ],
  },
  claude: {
    label: "Claude",
    defaultModel: "sonnet",
    commandName: "claude",
    models: ["fable", "opus", "sonnet", "haiku"],
  },
  antigravity: {
    label: "Antigravity",
    defaultModel: "gemini-4-carbon",
    commandName: "agy",
    models: [
      "gemini-4-carbon",
      "gemini-4-neon",
      "gemini-4-hydrogen",
      "gemini-4-argon",
      "gemini-3.8-flash",
      "gemini-3.1-pro",
      "gemini-pro-orchestrator",
    ],
  },
};

const MODEL_LABELS: Record<string, string> = {
  fable: "Claude Fable (latest)",
  "claude-fable-5-2": "Claude Fable 5.2",
  "claude-fable-5-1": "Claude Fable 5.1",
  opus: "Claude Opus (latest)",
  sonnet: "Claude Sonnet (latest)",
  haiku: "Claude Haiku (latest)",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6-luna": "GPT-6 Luna",
  "gemini-pro-orchestrator": "Orchestrator",
};

export const CODEX_REASONING_EFFORTS = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra" },
] as const;

function maxCodexReasoningEffort(model: string) {
  const normalizedModel = model.trim().toLowerCase();
  if (
    normalizedModel === "gpt-6.3-astra" ||
    normalizedModel === "gpt-6.2-astra" ||
    normalizedModel === "gpt-6.2-sol" ||
    normalizedModel === "gpt-6-astra" ||
    normalizedModel === "gpt-6.1-sol" ||
    normalizedModel === "gpt-6.1-terra" ||
    normalizedModel === "gpt-6-sol"
  ) {
    return "ultra";
  }
  if (normalizedModel === "gpt-6-luna") {
    return "max";
  }
  return "xhigh";
}

export function codexReasoningEffortsForModel(model: string) {
  const maximum = maxCodexReasoningEffort(model);
  const maximumIndex = CODEX_REASONING_EFFORTS.findIndex((effort) => effort.value === maximum);
  return CODEX_REASONING_EFFORTS.slice(0, maximumIndex + 1);
}

export function normalizeCodexReasoningEffortForModel(model: string, reasoningEffort: string) {
  const normalizedEffort = reasoningEffort.trim().toLowerCase();
  const requestedIndex = CODEX_REASONING_EFFORTS.findIndex(
    (effort) => effort.value === normalizedEffort,
  );
  if (requestedIndex < 0) return "medium";
  const supportedEfforts = codexReasoningEffortsForModel(model);
  return supportedEfforts[Math.min(requestedIndex, supportedEfforts.length - 1)].value;
}

export const CODEX_SERVICE_TIERS = [
  { value: "", label: "Standard" },
  { value: "fast", label: "Fast" },
] as const;

export const CLAUDE_REASONING_EFFORTS = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "max", label: "Max" },
] as const;

const CLAUDE_EFFORT_VALUES = new Set(CLAUDE_REASONING_EFFORTS.map((effort) => effort.value));

export function isClaudeReasoningEffort(value: string) {
  return CLAUDE_EFFORT_VALUES.has(value as (typeof CLAUDE_REASONING_EFFORTS)[number]["value"]);
}

export function modelOptionsForRuntime(runtime: string, currentModel = "") {
  const models = RUNTIME_PRESETS[runtime]?.models ?? [];
  if (!currentModel || models.includes(currentModel)) return models;
  return [currentModel, ...models];
}

export function isRetiredCodexModel(model: string) {
  const generation = /^gpt-(\d+)/i.exec(model.trim());
  return generation !== null && Number(generation[1]) < 6;
}

const GEMINI_THINKING_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const ANTIGRAVITY_REASONING_EFFORTS = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "max", label: "Max" },
] as const;

export const ANTIGRAVITY_EXECUTION_MODES = [
  { value: "", label: "Runtime default" },
  { value: "auto", label: "Auto" },
  { value: "accept-edits", label: "Accept edits" },
  { value: "plan", label: "Plan" },
  { value: "default", label: "Default" },
] as const;

export function antigravityModeOptions(capabilities?: AntigravityCapabilities | null) {
  if (!capabilities?.modes?.length) {
    return [...ANTIGRAVITY_EXECUTION_MODES];
  }
  return [
    { value: "", label: "Runtime default" },
    ...capabilities.modes.map((mode) => ({ value: mode.id, label: mode.label || mode.id })),
  ];
}

export function antigravityModelOptions(
  currentModel = "",
  capabilities?: AntigravityCapabilities | null,
): Array<{ id: string; label: string }> {
  const normalizedCurrent = splitAntigravityLegacyModel(currentModel).model;
  const source: Array<{ id: string; label: string }> =
    capabilities?.models?.length
      ? capabilities.models.map((item) => ({ id: item.id, label: item.label || modelLabel(item.id) }))
      : RUNTIME_PRESETS.antigravity.models.map((id) => ({ id, label: modelLabel(id) }));
  if (!normalizedCurrent || source.some((item) => item.id === normalizedCurrent)) {
    return source;
  }
  return [{ id: normalizedCurrent, label: modelLabel(normalizedCurrent) }, ...source];
}

const ANTIGRAVITY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;

/** Splits legacy suffixed Antigravity ids like `gemini-4-neon-xhigh` into base model and effort. */
export function splitAntigravityLegacyModel(model: string): { model: string; effort: string } {
  const trimmed = model.trim();
  const match = /^(gemini-\d.+)-(low|medium|high|xhigh|max)$/i.exec(trimmed);
  if (!match) return { model: trimmed, effort: "" };
  return { model: match[1], effort: match[2].toLowerCase() };
}

export function antigravityReasoningEffortsForModel(
  model: string,
  capabilities?: AntigravityCapabilities | null,
) {
  const normalizedModel = splitAntigravityLegacyModel(model).model.toLowerCase();
  const dynamicModel = capabilities?.models?.find((item) => item.id.toLowerCase() === normalizedModel);
  if (dynamicModel) {
    return dynamicModel.efforts
      .map((value) => ({
        value: value as (typeof ANTIGRAVITY_EFFORT_ORDER)[number],
        label: GEMINI_THINKING_LABELS[value] ?? value,
      }));
  }
  if (normalizedModel === "gemini-pro-orchestrator") {
    return [];
  }
  if (normalizedModel === "gemini-3.1-pro") {
    return ANTIGRAVITY_REASONING_EFFORTS.filter(
      (effort) => effort.value === "low" || effort.value === "high",
    );
  }
  if (
    normalizedModel === "gemini-4-carbon" ||
    normalizedModel === "gemini-4-hydrogen" ||
    normalizedModel === "gemini-4-argon" ||
    normalizedModel === "gemini-3.8-flash" ||
    normalizedModel === "gemini-3.7-flash" ||
    normalizedModel === "gemini-3.6-flash"
  ) {
    return ANTIGRAVITY_REASONING_EFFORTS.filter(
      (effort) => effort.value === "low" || effort.value === "medium" || effort.value === "high",
    );
  }
  return ANTIGRAVITY_REASONING_EFFORTS.filter((effort) => effort.value !== "max");
}

export function normalizeAntigravityReasoningEffortForModel(
  model: string,
  reasoningEffort: string,
  capabilities?: AntigravityCapabilities | null,
) {
  const supported = antigravityReasoningEffortsForModel(model, capabilities);
  if (supported.length === 0) return "";
  const normalizedEffort = reasoningEffort.trim().toLowerCase();
  if (supported.some((effort) => effort.value === normalizedEffort)) {
    return normalizedEffort;
  }
  const requestedIndex = ANTIGRAVITY_EFFORT_ORDER.indexOf(
    normalizedEffort as (typeof ANTIGRAVITY_EFFORT_ORDER)[number],
  );
  if (requestedIndex < 0) {
    return supported.some((effort) => effort.value === "medium") ? "medium" : supported[0].value;
  }
  let chosen = supported[0].value;
  for (const effort of supported) {
    const effortIndex = ANTIGRAVITY_EFFORT_ORDER.indexOf(effort.value);
    if (effortIndex <= requestedIndex) {
      chosen = effort.value;
    }
  }
  return chosen;
}

/** `gemini-4-carbon` as "Gemini 4 Carbon", and legacy `gemini-4-carbon-medium` as "Gemini 4 Carbon (Medium)". */
function geminiModelLabel(model: string) {
  const legacy = splitAntigravityLegacyModel(model);
  const match = /^gemini-(\d.*)$/.exec(legacy.model);
  if (!match) return null;
  const name = match[1]
    .split("-")
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
  return legacy.effort
    ? `Gemini ${name} (${GEMINI_THINKING_LABELS[legacy.effort]})`
    : `Gemini ${name}`;
}

export function modelLabel(model: string) {
  return MODEL_LABELS[model] ?? geminiModelLabel(model) ?? model;
}
