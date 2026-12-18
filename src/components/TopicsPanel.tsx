import {
  Archive,
  ArchiveRestore,
  Bookmark,
  Check,
  ChevronDown,
  Github,
  Hand,
  Hash,
  Layers,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Search,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { githubResourceFromUrl, type GithubResourceTarget } from "../github-references";
import { isImeComposing } from "../input-utils";
import { markdownPreviewText } from "../markdown-preview";
import {
  countTopicsByFilter,
  filterActiveTopics,
  filterSavedMessages,
  githubStateLabel,
  shortGithubRef,
  type EnrichedTopic,
  type TopicsFilter,
} from "../topics";
import {
  TASK_STATUSES,
  type Agent,
  type Channel,
  type OwnerProfile,
  type SavedMessage,
  type Task,
} from "../types";
import { firstLines, formatChannelNameLabel, formatTime, ownerAsAvatarAgent } from "../ui-utils";
import { AgentAvatar } from "./AgentAvatar";
import { TaskAssigneePicker } from "./TaskAssigneePicker";

type TopicsPanelProps = {
  mode: "channel" | "global";
  topics: EnrichedTopic[];
  channels: Channel[];
  agents: Agent[];
  assigneeOptions?: Agent[];
  channelId?: string | null;
  loading?: boolean;
  onOpenTopic: (topic: EnrichedTopic) => void;
  onOpenGithubResource?: (channelId: string, resource: GithubResourceTarget) => void;
  onTogglePin: (topic: EnrichedTopic) => void;
  onToggleArchive: (topic: EnrichedTopic) => void;
  onRenameTopic: (topic: EnrichedTopic, title: string) => void;
  onRequestArchiveLoaded?: () => void;
  onUpdateTaskStatus?: (task: Task, status: string) => void;
  onAssignTask?: (task: Task, agentId: string) => void;
  savedMessages?: SavedMessage[];
  ownerProfile?: OwnerProfile;
  onOpenSavedMessage?: (item: SavedMessage) => void;
  onUnsaveMessage?: (item: SavedMessage) => void;
};

const FILTER_OPTIONS: Array<{ value: TopicsFilter; label: string }> = [
  { value: "active", label: "Active" },
  { value: "working", label: "Live" },
  { value: "prs", label: "Open PRs" },
  { value: "pinned", label: "Pinned" },
  { value: "saved", label: "Saved" },
  { value: "archive", label: "Archive" },
];

const statusLabel = (status: string) =>
  ({ todo: "To do", in_progress: "In progress", in_review: "In review", done: "Done" })[status]
  ?? status.replace(/_/g, " ");

export function TopicsPanel({
  mode,
  topics,
  channels,
  agents,
  assigneeOptions = [],
  channelId = null,
  loading = false,
  onOpenTopic,
  onOpenGithubResource,
  onTogglePin,
  onToggleArchive,
  onRenameTopic,
  onRequestArchiveLoaded,
  onUpdateTaskStatus,
  onAssignTask,
  savedMessages = [],
  ownerProfile,
  onOpenSavedMessage,
  onUnsaveMessage,
}: TopicsPanelProps) {
  const [filter, setFilter] = useState<TopicsFilter>("active");
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [editingRootId, setEditingRootId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");

  const effectiveChannelId = mode === "channel" ? channelId : selectedChannelId;
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const topicCounts = useMemo(
    () => countTopicsByFilter(topics, effectiveChannelId),
    [topics, effectiveChannelId],
  );
  const savedCountInScope = useMemo(
    () => filterSavedMessages(savedMessages, { channelId: effectiveChannelId }).length,
    [savedMessages, effectiveChannelId],
  );
  const counts: Record<TopicsFilter, number> = {
    ...topicCounts,
    saved: savedCountInScope,
  };

  const visibleTopics = useMemo(
    () =>
      filter === "saved"
        ? []
        : filterActiveTopics(topics, {
            filter,
            channelId: effectiveChannelId,
            query,
          }),
    [topics, filter, effectiveChannelId, query],
  );

  const visibleSavedMessages = useMemo(
    () =>
      filter === "saved"
        ? filterSavedMessages(savedMessages, {
            channelId: effectiveChannelId,
            query,
          })
        : [],
    [filter, savedMessages, effectiveChannelId, query],
  );

  const channelPills = useMemo(() => {
    if (mode !== "global") return [];
    const byChannel = new Map<string, number>();
    if (filter === "saved") {
      for (const item of savedMessages) {
        byChannel.set(item.channel_id, (byChannel.get(item.channel_id) ?? 0) + 1);
      }
    } else {
      for (const topic of topics) {
        if (topic.is_archived) continue;
        byChannel.set(topic.channel_id, (byChannel.get(topic.channel_id) ?? 0) + 1);
      }
    }
    return channels
      .filter((channel) => channel.kind !== "dm" && byChannel.has(channel.id))
      .map((channel) => ({
        id: channel.id,
        name: channel.name,
        count: byChannel.get(channel.id) ?? 0,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [channels, filter, mode, savedMessages, topics]);

  function selectFilter(next: TopicsFilter) {
    setFilter(next);
    if (next === "archive") onRequestArchiveLoaded?.();
  }

  function startRename(topic: EnrichedTopic) {
    setEditingRootId(topic.thread_root_id);
    setTitleDraft(topic.title);
  }

  function commitRename(topic: EnrichedTopic) {
    const trimmed = titleDraft.trim();
    setEditingRootId(null);
    if (trimmed !== topic.title) {
      onRenameTopic(topic, trimmed);
    }
  }

  return (
    <div className={`topics-panel topics-panel-${mode}`}>
      <div className="topics-toolbar">
        <div className="topics-search-wrap">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            className="topics-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={
              filter === "saved"
                ? "Filter saved messages…"
                : mode === "global"
                  ? "Filter active topics, PRs, channels, agents…"
                  : "Filter topics, PRs, agents…"
            }
            aria-label="Filter topics"
          />
          {query && (
            <button
              type="button"
              className="topics-search-clear"
              aria-label="Clear topic filter"
              onClick={() => setQuery("")}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="topics-filter-row" role="tablist" aria-label="Topic filters">
          {FILTER_OPTIONS.map((option) => {
            const count = counts[option.value];
            const active = filter === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="tab"
                aria-selected={active}
                className={`topics-filter-pill ${active ? "active" : ""}`}
                onClick={() => selectFilter(option.value)}
              >
                <span>{option.label}</span>
                {count > 0 && <span className="topics-filter-count">{count}</span>}
              </button>
            );
          })}
        </div>

        {mode === "global" && channelPills.length > 1 && (
          <div className="topics-channel-row" aria-label="Filter by channel">
            <button
              type="button"
              className={`topics-channel-pill ${selectedChannelId === null ? "active" : ""}`}
              onClick={() => setSelectedChannelId(null)}
            >
              All channels
            </button>
            {channelPills.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className={`topics-channel-pill ${selectedChannelId === ch.id ? "active" : ""}`}
                onClick={() => setSelectedChannelId(selectedChannelId === ch.id ? null : ch.id)}
              >
                <Hash size={12} aria-hidden="true" />
                <span>{ch.name}</span>
                <span className="topics-filter-count">{ch.count}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="topics-list" aria-busy={loading || undefined}>
        {filter === "saved" ? (
          visibleSavedMessages.length === 0 ? (
            <div className="empty-state">
              <Bookmark size={34} />
              <h2>{query ? "No matching saved messages" : "Nothing saved"}</h2>
              <p>
                {query
                  ? "Try a different keyword or channel filter."
                  : "Tap the bookmark on a message to keep it here."}
              </p>
            </div>
          ) : (
            visibleSavedMessages.map((item) => {
              const senderAgent = item.sender_role === "owner" && ownerProfile
                ? ownerAsAvatarAgent(ownerProfile)
                : agents.find(
                    (agent) =>
                      agent.display_name === item.sender_name ||
                      agent.handle === item.sender_name.replace(/^@/, ""),
                  ) ?? null;
              return (
                <article
                  key={item.id}
                  className="activity-feed-row saved-row"
                  onClick={() => onOpenSavedMessage?.(item)}
                >
                  <span className="activity-feed-row-avatar" aria-hidden="true">
                    {senderAgent ? (
                      <AgentAvatar agent={senderAgent} size="sm" showStatus={false} />
                    ) : (
                      <span className="search-result-fallback-avatar">{item.sender_name.slice(0, 1) || "S"}</span>
                    )}
                  </span>
                  <div
                    className="activity-feed-row-main"
                    role="button"
                    tabIndex={0}
                    aria-label={`Open saved message from ${item.sender_name}`}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                      event.preventDefault();
                      onOpenSavedMessage?.(item);
                    }}
                  >
                    <div className="activity-feed-row-meta saved-row-meta">
                      <strong>{item.sender_name || "Saved message"}</strong>
                      <span className="saved-row-source">
                        {item.thread_root_id && <MessageSquare size={11} aria-hidden="true" />}
                        {formatChannelNameLabel(item.channel_name)}
                      </span>
                      <time>{formatTime(item.message_created_at)}</time>
                      {item.thread_root_id && <em>thread</em>}
                    </div>
                    <p>{firstLines(markdownPreviewText(item.body), 3) || "Empty message"}</p>
                  </div>
                  {onUnsaveMessage && (
                    <button
                      type="button"
                      className="saved-unsave"
                      title="Remove"
                      aria-label="Remove saved message"
                      onClick={(event) => {
                        event.stopPropagation();
                        onUnsaveMessage(item);
                      }}
                    >
                      <X size={15} />
                    </button>
                  )}
                </article>
              );
            })
          )
        ) : visibleTopics.length === 0 ? (
          <div className="empty-state">
            <Layers size={34} />
            <h2>{loading ? "Loading topics…" : query ? "No matching topics" : filter === "archive" ? "No archived topics" : "No active topics"}</h2>
            <p>
              {query
                ? "Try a different keyword or filter."
                : filter === "pinned"
                  ? "Pin any thread from its header to keep it on your desk."
                  : filter === "prs"
                    ? "Open pull request and issue threads will appear here automatically."
                    : filter === "working"
                      ? "Threads with running agents or open decisions will appear here."
                      : "Ongoing threads, open PR reviews, and pinned topics surface here automatically and fade out once finished."}
            </p>
          </div>
        ) : (
          visibleTopics.map((topic) => {
            const isEditing = editingRootId === topic.thread_root_id;
            const ghResource = topic.github_url ? githubResourceFromUrl(topic.github_url) : null;
            const ghRef = shortGithubRef(topic);
            const participantAgents = topic.participants
              .map((p) => (p.sender_agent_id ? agentsById.get(p.sender_agent_id) ?? null : null))
              .filter((agent): agent is Agent => Boolean(agent))
              .slice(0, 4);
            const previewText = topic.latest_preview || topic.root_preview;
            const legacyTask = topic.legacyTask;

            return (
              <article
                key={topic.task_id ? `${topic.thread_root_id}:${topic.task_id}` : topic.thread_root_id}
                className={`topic-row ${topic.pinned ? "is-pinned" : ""} ${topic.liveUnreadCount > 0 ? "has-unread" : ""} ${topic.is_archived ? "is-archived" : ""}`}
                data-thread-root-id={topic.thread_root_id}
                onClick={() => {
                  if (!isEditing) onOpenTopic(topic);
                }}
              >
                <div className="topic-row-body">
                  <div className="topic-row-signals">
                    {topic.pinned && (
                      <span className="topic-chip topic-chip-pinned" title="Pinned topic">
                        <Pin size={11} aria-hidden="true" />
                        Pinned
                      </span>
                    )}
                    {mode === "global" && (
                      <span className="topic-chip topic-chip-channel">
                        {topic.channel_kind === "dm" ? "DM" : `#${topic.channel_name}`}
                      </span>
                    )}
                    {topic.workingAgents.length > 0 && (
                      <span className="topic-chip topic-chip-working">
                        <span className="topic-live-dot" aria-hidden="true" />
                        Working · {topic.workingAgents.map((a) => `@${a.handle}`).join(", ")}
                      </span>
                    )}
                    {topic.openDecisions.length > 0 && (
                      <span className="topic-chip topic-chip-decision">
                        <Hand size={11} aria-hidden="true" />
                        {topic.openDecisions.length === 1 ? "Needs decision" : `${topic.openDecisions.length} decisions`}
                      </span>
                    )}
                    {topic.liveUnreadCount > 0 && (
                      <span className="topic-chip topic-chip-unread">
                        {topic.liveUnreadCount} new
                      </span>
                    )}
                    {ghRef && (
                      <button
                        type="button"
                        className={`topic-chip topic-chip-github state-${(topic.github_state ?? "open").toLowerCase()}`}
                        title={ghResource ? `Open ${ghRef} in GitHub tab` : ghRef}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (ghResource && onOpenGithubResource) {
                            onOpenGithubResource(topic.channel_id, ghResource);
                          } else {
                            onOpenTopic(topic);
                          }
                        }}
                      >
                        <Github size={11} aria-hidden="true" />
                        <span>{ghRef}</span>
                        {topic.github_state && (
                          <span className="topic-github-state">{githubStateLabel(topic.github_state)}</span>
                        )}
                      </button>
                    )}
                    {legacyTask && (
                      <span className="topic-chip topic-chip-legacy">
                        #{legacyTask.number} · {statusLabel(legacyTask.status)}
                      </span>
                    )}
                  </div>

                  <div className="topic-row-title-line">
                    {isEditing ? (
                      <div
                        className="topic-title-editor"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <input
                          type="text"
                          value={titleDraft}
                          autoFocus
                          aria-label="Topic title"
                          onChange={(event) => setTitleDraft(event.target.value)}
                          onBlur={() => commitRename(topic)}
                          onKeyDown={(event) => {
                            if (isImeComposing(event)) return;
                            if (event.key === "Enter") {
                              event.preventDefault();
                              commitRename(topic);
                            } else if (event.key === "Escape") {
                              event.preventDefault();
                              setEditingRootId(null);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="topic-icon-btn"
                          aria-label="Save topic title"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => commitRename(topic)}
                        >
                          <Check size={14} />
                        </button>
                      </div>
                    ) : (
                      <h3 className="topic-row-title">{topic.title}</h3>
                    )}
                  </div>

                  {previewText && (
                    <p className="topic-row-preview">
                      {topic.latest_preview && topic.latest_sender_name ? (
                        <><strong>{topic.latest_sender_name}</strong>: {previewText}</>
                      ) : (
                        previewText
                      )}
                    </p>
                  )}

                  <div className="topic-row-meta">
                    {participantAgents.length > 0 && (
                      <span className="topic-avatar-stack" aria-hidden="true">
                        {participantAgents.map((agent) => (
                          <AgentAvatar key={agent.id} agent={agent} size="sm" showStatus={false} />
                        ))}
                      </span>
                    )}
                    <span className="topic-meta-replies">
                      <MessageSquare size={12} aria-hidden="true" />
                      {topic.liveReplyCount} {topic.liveReplyCount === 1 ? "reply" : "replies"}
                    </span>
                    <time className="topic-meta-time">{formatTime(topic.liveLatestAt)}</time>

                    {legacyTask && onUpdateTaskStatus && onAssignTask && (
                      <div
                        className="topic-legacy-controls"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <label className="task-status-pill" data-state={legacyTask.status}>
                          <select
                            aria-label={`Task #${legacyTask.number} status`}
                            value={legacyTask.status}
                            onChange={(event) => onUpdateTaskStatus(legacyTask, event.target.value)}
                          >
                            {TASK_STATUSES.map((value) => (
                              <option key={value} value={value}>{statusLabel(value)}</option>
                            ))}
                          </select>
                          <ChevronDown size={13} aria-hidden="true" />
                        </label>
                        <TaskAssigneePicker
                          agents={assigneeOptions}
                          assignee={agentsById.get(legacyTask.assignee_id ?? "") ?? null}
                          disabled={legacyTask.status === "done"}
                          done={legacyTask.status === "done"}
                          compact
                          onChange={(agentId) => onAssignTask(legacyTask, agentId)}
                          taskNumber={legacyTask.number}
                        />
                      </div>
                    )}
                  </div>
                </div>

                <div className="topic-row-actions" onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    className="topic-icon-btn"
                    title="Rename topic"
                    aria-label={`Rename topic ${topic.title}`}
                    onClick={() => startRename(topic)}
                  >
                    <Pencil size={15} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={`topic-icon-btn ${topic.pinned ? "active" : ""}`}
                    title={topic.pinned ? "Unpin topic" : "Pin topic"}
                    aria-label={topic.pinned ? `Unpin ${topic.title}` : `Pin ${topic.title}`}
                    aria-pressed={topic.pinned}
                    onClick={() => onTogglePin(topic)}
                  >
                    {topic.pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    className="topic-icon-btn"
                    title={topic.is_archived ? "Restore to active" : "Archive topic"}
                    aria-label={topic.is_archived ? `Restore ${topic.title}` : `Archive ${topic.title}`}
                    onClick={() => onToggleArchive(topic)}
                  >
                    {topic.is_archived ? <ArchiveRestore size={15} aria-hidden="true" /> : <Archive size={15} aria-hidden="true" />}
                  </button>
                </div>
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
