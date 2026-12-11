import { DialogHeader } from "./DialogHeader";
import { DialogSurface } from "./DialogSurface";
import { Bookmark, Hash, MessageSquare, X } from "lucide-react";
import type { ReactNode } from "react";
import type { Agent, OwnerProfile, SavedMessage } from "../types";
import { firstLines, formatChannelNameLabel, formatTime, isDmChannelName, ownerAsAvatarAgent } from "../ui-utils";
import { markdownPreviewText } from "../markdown-preview";
import { AgentAvatar } from "./AgentAvatar";

type SavedMessagesModalProps = {
  open: boolean;
  desktopBack?: ReactNode;
  desktopNavigation?: ReactNode;
  mobileNavigation?: ReactNode;
  items: SavedMessage[];
  agents: Agent[];
  ownerProfile: OwnerProfile;
  onOpenItem: (item: SavedMessage) => void;
  onUnsaveItem: (item: SavedMessage) => void;
  onClose: () => void;
};

export function SavedMessagesModal({
  open,
  desktopBack,
  desktopNavigation,
  mobileNavigation,
  items,
  agents,
  ownerProfile,
  onOpenItem,
  onUnsaveItem,
  onClose,
}: SavedMessagesModalProps) {
  if (!open) return null;

  return (
    <DialogSurface label="Saved messages" backdropClassName="workspace-backdrop" className="activity-feed-panel workspace-panel saved-panel" onClose={onClose}>
        <DialogHeader title="Saved" subtitle={`${items.length} saved ${items.length === 1 ? "message" : "messages"}`}
          leading={desktopBack} center={desktopNavigation}
          closeLabel="Close saved messages" onClose={onClose} />

        <div className="activity-feed-body">
          {items.length === 0 && (
            <div className="search-empty">
              <Bookmark size={34} />
              <h3>Nothing saved</h3>
              <p>Tap the bookmark on a message to keep it.</p>
            </div>
          )}

          {items.map((item) => {
            const Icon = item.thread_root_id ? MessageSquare : Hash;
            const senderAgent = item.sender_role === "owner"
              ? ownerAsAvatarAgent(ownerProfile)
              : agents.find((agent) => agent.display_name === item.sender_name || agent.handle === item.sender_name.replace(/^@/, "")) ?? null;
            return (
              <article
                key={item.id}
                className="activity-feed-row saved-row"
                onClick={() => onOpenItem(item)}
              >
                <span className="activity-feed-row-avatar" aria-hidden="true">
                  {senderAgent ? (
                    <AgentAvatar agent={senderAgent} size="md" showStatus={false} />
                  ) : (
                    <span className="search-result-fallback-avatar">{item.sender_name.slice(0, 1) || "S"}</span>
                  )}
                </span>
                <div className="activity-feed-row-main" role="button" tabIndex={0} aria-label={`Open saved message from ${item.sender_name}`}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                      event.preventDefault();
                      onOpenItem(item);
                    }}>
                  <div className="activity-feed-row-meta">
                    <strong>{item.sender_name || "Saved message"}</strong>
                    <span>{formatChannelNameLabel(item.channel_name)}</span>
                    <time>{formatTime(item.message_created_at)}</time>
                    <em>{item.thread_root_id ? "thread" : isDmChannelName(item.channel_name) ? "DM" : "channel"}</em>
                  </div>
                  <h3>
                    <Icon size={18} />
                    {item.sender_name || "Saved message"}
                  </h3>
                  <p>{firstLines(markdownPreviewText(item.body), 3) || "Empty message"}</p>
                  <small>Go to message</small>
                </div>
                <button
                  className="activity-feed-check saved-unsave"
                  title="Remove"
                  onClick={(event) => {
                    event.stopPropagation();
                    onUnsaveItem(item);
                  }}
                >
                  <X size={18} />
                </button>
              </article>
            );
          })}
        </div>
      {mobileNavigation}
    </DialogSurface>
  );
}
