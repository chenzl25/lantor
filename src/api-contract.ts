import type {
  ActiveTopic,
  Agent,
  AgentTools,
  AgentActivity,
  AgentSpend,
  AgentWorkItem,
  AgentWorkspaceFile,
  AgentWorkspaceListing,
  AntigravityCapabilities,
  Artifact,
  Bootstrap,
  ChannelMessagePage,
  ThreadFindHit,
  ThreadMessagePage,
  ThreadTopicState,
  ChannelWikiOverview,
  ChannelWikiSearchHit,
  CliVersionStatus,
  Decision,
  GithubChannelOverview,
  GithubInbox,
  GithubInboxDetailLookup,
  GithubInboxRepositoryPreferences,
  GithubReferenceLookup,
  GithubReferences,
  GithubReviewComparisons,
  GithubIssueDetail,
  GithubIssueTaskResult,
  GithubRepositoryBinding,
  GithubRereviewTaskResult,
  GithubResourceLookupResult,
  GithubReviewTaskResult,
  LaunchAgentStatus,
  Message,
  PublishChannelWikiResult,
  RuntimeCheck,
} from "./types";

export type AttachmentUpload = {
  originalName: string;
  mimeType: string;
  bytes: number[];
};

export type InboxItemTimestamp = {
  itemId: string;
  dismissedUntil: string;
};

import type { UiStatePatch, UiStateScope } from "./ui-state-sync";

type MutationResult = void | { ok: true };

type AgentDraftRequest = {
  handle: string;
  displayName: string;
  role?: string | null;
  runtime: string;
  model: string;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  executionMode?: string | null;
  avatar?: string | null;
  launchCommand: string;
  environmentVariables?: string | null;
  workingDirectory: string;
  dailyBudgetMicros?: number | null;
  contextLimitTokens?: number | null;
};

export type ApiContract = {
  load_agent_tools: {
    args: { agentId: string; refresh?: boolean };
    result: AgentTools;
  };
  update_watched_apps: {
    args: { apps: string[] };
    result: { apps: string[] };
  };
  load_agent_detail: {
    args: { agentId: string };
    result: { agent: Agent; agent_activities: AgentActivity[]; agent_work_items: AgentWorkItem[] };
  };
  load_thread_messages: {
    args: { threadRootId: string };
    result: Message[];
  };
  load_thread_page: {
    args: { threadRootId: string; beforeSeq?: number; sinceSeq?: number; limit?: number };
    result: ThreadMessagePage;
  };
  load_ui_state: {
    args: { scopes: UiStateScope[]; threadActivitiesChannelId?: string };
    result: UiStatePatch;
  };
  replay_ui_events: {
    args: { cursor: number };
    result: { cursor: number; replayGap: boolean; events: { cursor: number; event: string }[] };
  };
  bootstrap: {
    args: {
      channelId?: string;
      currentChannelOnly?: boolean;
    };
    result: Bootstrap;
  };
  check_runtime: {
    args: { runtime: string };
    result: RuntimeCheck;
  };
  load_cli_version: {
    args: { runtime: string };
    result: CliVersionStatus;
  };
  load_antigravity_capabilities: {
    args: { refresh?: boolean };
    result: AntigravityCapabilities;
  };
  load_agent_spend: {
    args: { agentId: string };
    result: AgentSpend;
  };
  report_client_crash: {
    args: {
      message: string;
      stack?: string | null;
      componentStack?: string | null;
      source: "render" | "window";
      runtime: "web" | "desktop";
      url: string;
      userAgent: string;
      shellVersion?: string | null;
      viewport: string;
    };
    result: MutationResult;
  };
  send_message: {
    args: {
      messageId?: string | null;
      channelId: string;
      threadRootId?: string | null;
      body: string;
      asTask: boolean;
      attachments?: AttachmentUpload[] | null;
    };
    result: Message;
  };
  load_older_channel_messages: {
    args: {
      channelId: string;
      beforeSeq: number;
      limit: number;
      rootsOnly?: boolean;
    };
    result: ChannelMessagePage;
  };
  load_channel_messages: {
    args: { channelId: string; limit?: number; rootsOnly?: boolean };
    result: ChannelMessagePage;
  };
  load_channel_previews: {
    args: undefined;
    result: Message[];
  };
  load_activity_messages: {
    args: { mentionHandles: string[] };
    result: Message[];
  };
  load_active_topics: {
    args: {
      channelId?: string | null;
      includeArchived?: boolean;
    };
    result: ActiveTopic[];
  };
  update_thread_topic: {
    args: {
      threadRootId: string;
      title?: string | null;
      pinned?: boolean | null;
      archived?: boolean | null;
    };
    result: ThreadTopicState;
  };
  search_messages: {
    args: {
      query: string;
      after?: string | null;
      limit: number;
    };
    result: Message[];
  };
  find_in_thread: {
    args: {
      threadRootId: string;
      query: string;
      beforeSeq?: number | null;
    };
    result: ThreadFindHit[];
  };
  load_message: {
    args: { messageId: string };
    result: Message;
  };
  create_channel: {
    args: {
      name: string;
      description?: string | null;
      agentIds?: string[] | null;
    };
    result: { channelId: string; ok?: true };
  };
  update_channel: {
    args: {
      channelId: string;
      name: string;
      description: string;
    };
    result: MutationResult;
  };
  delete_channel: {
    args: { channelId: string };
    result: MutationResult;
  };
  load_channel_wiki: {
    args: { channelId: string };
    result: ChannelWikiOverview;
  };
  search_channel_wikis: {
    args: {
      query: string;
      limit?: number | null;
    };
    result: ChannelWikiSearchHit[];
  };
  publish_channel_wiki: {
    args: {
      channelId: string;
      parentId?: string | null;
      content: string;
      note: string;
    };
    result: PublishChannelWikiResult;
  };
  load_github_review_comparisons: {
    args: { channelId: string };
    result: GithubReviewComparisons;
  };
  load_github_review_queue: {
    args: { channelId: string };
    result: GithubChannelOverview;
  };
  load_github_inbox: {
    args: undefined;
    result: GithubInbox;
  };
  refresh_github_inbox: {
    args: undefined;
    result: GithubInbox;
  };
  mark_github_inbox_read: {
    args: { threadId: string };
    result: GithubInbox;
  };
  mark_github_inbox_done: {
    args: { threadId: string };
    result: GithubInbox;
  };
  mark_github_inbox_repository_read: {
    args: { repository: string };
    result: GithubInbox;
  };
  update_github_inbox_preferences: {
    args: GithubInboxRepositoryPreferences;
    result: GithubInbox;
  };
  load_github_references: {
    args: undefined;
    result: GithubReferences;
  };
  lookup_github_references: {
    args: { references: { nameWithOwner: string; number: number }[] };
    result: GithubReferenceLookup;
  };
  lookup_github_inbox_details: {
    args: {
      items: { nameWithOwner: string; number: number; updatedAt?: string }[];
      staleWhileRevalidate?: boolean;
    };
    result: GithubInboxDetailLookup;
  };
  set_github_reference_alias: {
    args: { channelId: string; alias: string };
    result: GithubReferences;
  };
  refresh_github_review_queue: {
    args: { channelId: string };
    result: GithubChannelOverview;
  };
  refresh_github_issue_queue: {
    args: { channelId: string };
    result: GithubChannelOverview;
  };
  mark_github_review_attention_read: {
    args: { channelId: string };
    result: MutationResult;
  };
  load_github_issue_detail: {
    args: {
      channelId: string;
      issueNumber: number;
    };
    result: GithubIssueDetail;
  };
  lookup_github_resource: {
    args: {
      channelId?: string | null;
      repository?: string | null;
      number: number;
    };
    result: GithubResourceLookupResult;
  };
  bind_github_repository: {
    args: {
      channelId: string;
      repository: string;
      localPath?: string | null;
      reviewLogin?: string | null;
    };
    result: GithubRepositoryBinding;
  };
  create_github_review_task: {
    args: {
      channelId: string;
      pullNumber: number;
      agentId: string;
      focus?: string | null;
    };
    result: GithubReviewTaskResult;
  };
  rereview_github_pull_request: {
    args: {
      channelId: string;
      pullNumber: number;
    };
    result: GithubRereviewTaskResult;
  };
  create_github_issue_task: {
    args: {
      channelId: string;
      issueNumber: number;
      agentId: string;
    };
    result: GithubIssueTaskResult;
  };
  create_agent: {
    args: AgentDraftRequest & {
      description?: string | null;
    };
    result: string;
  };
  update_agent: {
    args: AgentDraftRequest & {
      agentId: string;
      description: string;
    };
    result: MutationResult;
  };
  delete_agent: {
    args: { agentId: string };
    result: MutationResult;
  };
  start_agent: {
    args: { agentId: string };
    result: MutationResult;
  };
  reset_agent_session: {
    args: { agentId: string };
    result: MutationResult;
  };
  set_channel_agent_membership: {
    args: {
      channelId: string;
      agentId: string;
      member: boolean;
    };
    result: MutationResult;
  };
  set_message_saved: {
    args: {
      messageId: string;
      saved: boolean;
    };
    result: MutationResult;
  };
  update_owner_profile: {
    args: {
      displayName: string;
      avatar: string;
      description: string;
    };
    result: MutationResult;
  };
  update_ui_preferences: {
    args: { fontPreset?: string; channelSort?: string };
    result: { font_preset: string | null; channel_sort: string | null };
  };
  /** A null key turns voice input off. */
  update_voice_input_key: {
    args: { apiKey: string | null };
    result: { voice_input_key_hint: string | null };
  };
  /** Takes the recording as its body: call `transcribeAudio()`. */
  transcribe_audio: {
    args: undefined;
    result: { text: string };
  };
  dismiss_inbox_items: {
    args: { items: InboxItemTimestamp[] };
    result: MutationResult;
  };
  mark_inbox_items_read: {
    args: { items: InboxItemTimestamp[] };
    result: MutationResult;
  };
  mark_all_inbox_read: {
    args: undefined;
    result: MutationResult;
  };
  mark_channel_read: {
    args: { channelId: string; throughSeq?: number };
    result: MutationResult;
  };
  complete_reminder: {
    args: { reminderId: string };
    result: MutationResult;
  };
  cancel_reminder: {
    args: { reminderId: string };
    result: MutationResult;
  };
  update_task_status: {
    args: {
      taskId: string;
      status: string;
    };
    result: MutationResult;
  };
  answer_decision: {
    args: {
      decisionId: string;
      optionId?: string | null;
      note?: string | null;
    };
    result: Decision;
  };
  dismiss_decision: {
    args: { decisionId: string };
    result: MutationResult;
  };
  update_task_title: {
    args: {
      taskId: string;
      title: string;
    };
    result: MutationResult;
  };
  claim_task: {
    args: {
      taskId: string;
      agentId?: string | null;
      expectedVersion?: number | null;
    };
    result: MutationResult;
  };
  cancel_agent_work: {
    args: { workItemId: string };
    result: MutationResult;
  };
  retry_agent_work: {
    args: { workItemId: string };
    result: string | { workItemId: string };
  };
  install_supervisor_service: {
    args: undefined;
    result: LaunchAgentStatus;
  };
  uninstall_supervisor_service: {
    args: undefined;
    result: LaunchAgentStatus;
  };
  artifact_read: {
    args: { artifactId: string };
    result: Artifact;
  };
  open_dm_with_agent: {
    args: { agentId: string };
    result: string;
  };
  agent_workspace_list: {
    args: {
      agentId: string;
      path: string;
    };
    result: AgentWorkspaceListing;
  };
  agent_workspace_read_file: {
    args: {
      agentId: string;
      path: string;
    };
    result: AgentWorkspaceFile;
  };
};

const API_COMMAND_NAMES = {
  bootstrap: true,
  load_ui_state: true,
  load_agent_detail: true,
  load_thread_messages: true,
  load_thread_page: true,
  replay_ui_events: true,
  check_runtime: true,
  load_cli_version: true,
  load_antigravity_capabilities: true,
  load_agent_spend: true,
  report_client_crash: true,
  send_message: true,
  load_older_channel_messages: true,
  load_channel_messages: true,
  load_channel_previews: true,
  load_activity_messages: true,
  load_active_topics: true,
  update_thread_topic: true,
  search_messages: true,
  find_in_thread: true,
  load_message: true,
  create_channel: true,
  update_channel: true,
  delete_channel: true,
  load_channel_wiki: true,
  publish_channel_wiki: true,
  search_channel_wikis: true,
  load_github_review_comparisons: true,
  load_github_review_queue: true,
  load_github_inbox: true,
  refresh_github_inbox: true,
  mark_github_inbox_read: true,
  mark_github_inbox_done: true,
  mark_github_inbox_repository_read: true,
  update_github_inbox_preferences: true,
  load_github_references: true,
  lookup_github_references: true,
  lookup_github_inbox_details: true,
  set_github_reference_alias: true,
  refresh_github_review_queue: true,
  refresh_github_issue_queue: true,
  mark_github_review_attention_read: true,
  load_github_issue_detail: true,
  lookup_github_resource: true,
  bind_github_repository: true,
  create_github_review_task: true,
  rereview_github_pull_request: true,
  create_github_issue_task: true,
  create_agent: true,
  update_agent: true,
  delete_agent: true,
  start_agent: true,
  reset_agent_session: true,
  set_channel_agent_membership: true,
  set_message_saved: true,
  update_owner_profile: true,
  update_ui_preferences: true,
  update_voice_input_key: true,
  transcribe_audio: true,
  dismiss_inbox_items: true,
  mark_inbox_items_read: true,
  mark_all_inbox_read: true,
  mark_channel_read: true,
  complete_reminder: true,
  cancel_reminder: true,
  update_task_status: true,
  answer_decision: true,
  dismiss_decision: true,
  update_task_title: true,
  claim_task: true,
  cancel_agent_work: true,
  retry_agent_work: true,
  install_supervisor_service: true,
  uninstall_supervisor_service: true,
  artifact_read: true,
  open_dm_with_agent: true,
  agent_workspace_list: true,
  load_agent_tools: true,
  update_watched_apps: true,
  agent_workspace_read_file: true,
} as const satisfies Record<keyof ApiContract, true>;

export type ApiCommand = keyof ApiContract;
export type ApiArgs<C extends ApiCommand> = ApiContract[C]["args"];
export type ApiResult<C extends ApiCommand> = ApiContract[C]["result"];
export type ApiArgsTuple<C extends ApiCommand> = ApiArgs<C> extends undefined
  ? [args?: undefined]
  : [args: ApiArgs<C>];

export const API_COMMANDS = Object.freeze(
  Object.keys(API_COMMAND_NAMES) as ApiCommand[],
);
