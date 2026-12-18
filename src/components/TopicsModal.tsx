import type { ReactNode } from "react";
import type { GithubResourceTarget } from "../github-references";
import type { EnrichedTopic } from "../topics";
import type { Agent, Channel, Task } from "../types";
import { DialogHeader } from "./DialogHeader";
import { DialogSurface } from "./DialogSurface";
import { TopicsPanel } from "./TopicsPanel";

type TopicsModalProps = {
  open: boolean;
  desktopBack?: ReactNode;
  desktopNavigation?: ReactNode;
  mobileNavigation?: ReactNode;
  topics: EnrichedTopic[];
  channels: Channel[];
  agents: Agent[];
  loading?: boolean;
  onOpenTopic: (topic: EnrichedTopic) => void;
  onOpenGithubResource?: (channelId: string, resource: GithubResourceTarget) => void;
  onTogglePin: (topic: EnrichedTopic) => void;
  onToggleArchive: (topic: EnrichedTopic) => void;
  onRenameTopic: (topic: EnrichedTopic, title: string) => void;
  onRequestArchiveLoaded?: () => void;
  onUpdateTaskStatus?: (task: Task, status: string) => void;
  onAssignTask?: (task: Task, agentId: string) => void;
  onClose: () => void;
};

export function TopicsModal({
  open,
  desktopBack,
  desktopNavigation,
  mobileNavigation,
  topics,
  channels,
  agents,
  loading = false,
  onOpenTopic,
  onOpenGithubResource,
  onTogglePin,
  onToggleArchive,
  onRenameTopic,
  onRequestArchiveLoaded,
  onUpdateTaskStatus,
  onAssignTask,
  onClose,
}: TopicsModalProps) {
  if (!open) return null;
  const activeCount = topics.filter((topic) => !topic.is_archived).length;
  const pinnedCount = topics.filter((topic) => !topic.is_archived && topic.pinned).length;
  const subtitle = pinnedCount > 0
    ? `${activeCount} active · ${pinnedCount} pinned`
    : `${activeCount} active`;

  return (
    <DialogSurface
      label="Topics"
      backdropClassName="workspace-backdrop"
      className="workspace-panel topics-workspace-panel"
      onClose={onClose}
    >
      <DialogHeader
        title="Topics"
        subtitle={subtitle}
        leading={desktopBack}
        center={desktopNavigation}
        closeLabel="Close topics"
        onClose={onClose}
      />
      <TopicsPanel
        mode="global"
        topics={topics}
        channels={channels}
        agents={agents}
        assigneeOptions={agents}
        loading={loading}
        onOpenTopic={onOpenTopic}
        onOpenGithubResource={onOpenGithubResource}
        onTogglePin={onTogglePin}
        onToggleArchive={onToggleArchive}
        onRenameTopic={onRenameTopic}
        onRequestArchiveLoaded={onRequestArchiveLoaded}
        onUpdateTaskStatus={onUpdateTaskStatus}
        onAssignTask={onAssignTask}
      />
      {mobileNavigation}
    </DialogSurface>
  );
}
