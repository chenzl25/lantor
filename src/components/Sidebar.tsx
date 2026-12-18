import {
  ArrowDownAZ,
  ChevronDown,
  Circle,
  Clock3,
  Crosshair,
  Github,
  Hash,
  Inbox,
  Layers,
  Bookmark,
  Hand,
  Plus,
  Search,
  Settings,
  UserRound,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  Agent,
  Bootstrap,
  Channel,
} from "../types";
import { APP_DISPLAY_NAME } from "../branding";
import { ownerAsAvatarAgent } from "../ui-utils";
import { AgentAvatar } from "./AgentAvatar";
import { UnreadBadge } from "./UnreadBadge";

const SIDEBAR_CHANNEL_SORT_STORAGE_KEY = "lantor.sidebarChannelSort";
const CHANNEL_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type ChannelSortMode = "name" | "recent";

type SidebarProps = {
  data: Bootstrap;
  channel: Channel | null;
  activityFeedUnreadCount: number;
  activeTopicsCount: number;
  savedUnreadCount: number;
  githubUnreadCount: number;
  openSearch: () => void;
  openActivityFeed: () => void;
  openTopics: () => void;
  openSaved: () => void;
  openGithub: () => void;
  openNeedsYou: () => void;
  openPinpoint: () => void;
  needsYouCount: number;
  mobileFocus: "home" | "dms";
  openCreateChannelModal: () => void;
  selectChannel: (channelId: string) => void;
  openCreateAgentModal: () => void;
  openDmWithAgent: (agent: Agent) => void;
  openAgentDetail: (agent: Agent) => void;
  openOwnerProfileModal: () => void;
  openSettingsModal: () => void;
  onResizeStart: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  mobileHeaderSlot?: ReactNode;
};

function loadSidebarChannelSortMode(): ChannelSortMode {
  return window.localStorage.getItem(SIDEBAR_CHANNEL_SORT_STORAGE_KEY) === "recent" ? "recent" : "name";
}

function timestampValue(value: string | null | undefined) {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function compareChannelsByName(left: Channel, right: Channel) {
  return CHANNEL_NAME_COLLATOR.compare(left.name, right.name)
    || CHANNEL_NAME_COLLATOR.compare(left.id, right.id);
}

export function Sidebar({
  data,
  channel,
  activityFeedUnreadCount,
  activeTopicsCount,
  savedUnreadCount,
  githubUnreadCount,
  openSearch,
  openActivityFeed,
  openTopics,
  openSaved,
  openGithub,
  openNeedsYou,
  openPinpoint,
  needsYouCount,
  mobileFocus,
  openCreateChannelModal,
  selectChannel,
  openCreateAgentModal,
  openDmWithAgent,
  openAgentDetail,
  openOwnerProfileModal,
  openSettingsModal,
  onResizeStart,
  mobileHeaderSlot,
}: SidebarProps) {
  const [collapsedSections, setCollapsedSections] = useState({ channels: false, dms: false });
  const [channelSortMode, setChannelSortMode] = useState<ChannelSortMode>(() => loadSidebarChannelSortMode());
  const [showMobileOwnerMenu, setShowMobileOwnerMenu] = useState(false);
  const dmListRef = useRef<HTMLElement | null>(null);
  const mobileOwnerMenuRef = useRef<HTMLDivElement | null>(null);
  const mobileOwnerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const recentMessages = channelSortMode === "recent" ? data.messages : null;
  const recentThreadActivities = channelSortMode === "recent" ? data.thread_activities : null;
  const normalChannels = useMemo(() => {
    const channels = data.channels.filter((item) => item.kind !== "dm");
    if (channelSortMode !== "recent") {
      return channels.sort(compareChannelsByName);
    }
    const latestActivityByChannel = new Map<string, number>();
    for (const item of channels) {
      latestActivityByChannel.set(item.id, timestampValue(item.latest_message_at));
    }
    for (const message of recentMessages ?? []) {
      const current = latestActivityByChannel.get(message.channel_id) ?? 0;
      latestActivityByChannel.set(message.channel_id, Math.max(current, timestampValue(message.created_at)));
    }
    for (const activity of recentThreadActivities ?? []) {
      const current = latestActivityByChannel.get(activity.channel_id) ?? 0;
      latestActivityByChannel.set(activity.channel_id, Math.max(current, timestampValue(activity.latest_activity_at)));
    }

    return channels.sort((left, right) => {
      const latestDelta = (latestActivityByChannel.get(right.id) ?? 0) - (latestActivityByChannel.get(left.id) ?? 0);
      if (latestDelta !== 0) return latestDelta;
      return compareChannelsByName(left, right);
    });
  }, [channelSortMode, data.channels, recentMessages, recentThreadActivities]);
  const dmChannels = data.channels.filter((item) => item.kind === "dm");
  const showDmConversations = mobileFocus === "dms" && window.matchMedia("(max-width: 760px)").matches;
  const dmRows = showDmConversations
    ? dmChannels
      .map((item) => {
        const agent = item.dm_agent_id ? data.agents.find((candidate) => candidate.id === item.dm_agent_id) ?? null : null;
        return agent ? { agent, item } : null;
      })
      .filter((row): row is { agent: Agent; item: Channel } => Boolean(row))
    : data.agents.map((agent) => ({
      agent,
      item: dmChannels.find((candidate) => candidate.dm_agent_id === agent.id) ?? null,
    }));
  const toggleSection = (section: "channels" | "dms") => {
    setCollapsedSections((current) => ({ ...current, [section]: !current[section] }));
  };
  const openAgentDmTarget = (agent: Agent, dmChannel: Channel | null) => {
    if (dmChannel) selectChannel(dmChannel.id);
    else openDmWithAgent(agent);
  };
  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_CHANNEL_SORT_STORAGE_KEY, channelSortMode);
  }, [channelSortMode]);

  useEffect(() => {
    if (mobileFocus !== "dms") return;
    setCollapsedSections((current) => current.dms ? { ...current, dms: false } : current);
    window.requestAnimationFrame(() => {
      dmListRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }, [mobileFocus]);

  useEffect(() => {
    if (!showMobileOwnerMenu) return;
    function handlePointerDown(event: PointerEvent) {
      const root = mobileOwnerMenuRef.current;
      if (!root) return;
      const target = event.target as Node | null;
      if (target && root.contains(target)) return;
      setShowMobileOwnerMenu(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setShowMobileOwnerMenu(false);
      window.requestAnimationFrame(() => mobileOwnerTriggerRef.current?.focus());
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showMobileOwnerMenu]);

  function handleMobileOwnerMenuBlur(event: FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setShowMobileOwnerMenu(false);
  }

  return (
    <aside className="sidebar">
      <button
        className="sidebar-resize-handle"
        aria-label="Resize sidebar"
        onPointerDown={onResizeStart}
      />
      <section className="workspace">
        <div className="workspace-switch" aria-label={APP_DISPLAY_NAME}>
          <img className="workspace-switch-logo" src="/lantor-icon-192-v2.png" alt="" aria-hidden="true" />
          <strong>{APP_DISPLAY_NAME}</strong>
        </div>
        {mobileHeaderSlot}
        <div
          className="mobile-owner"
          ref={mobileOwnerMenuRef}
          onBlur={handleMobileOwnerMenuBlur}
        >
          <button
            type="button"
            className="mobile-owner-trigger"
            ref={mobileOwnerTriggerRef}
            aria-label="Your menu"
            aria-haspopup="menu"
            aria-expanded={showMobileOwnerMenu}
            title={data.owner_profile.display_name}
            onClick={() => setShowMobileOwnerMenu((current) => !current)}
          >
            <AgentAvatar agent={ownerAsAvatarAgent(data.owner_profile)} size="md" showStatus={false} />
          </button>
          {showMobileOwnerMenu && (
            <div className="mobile-owner-menu" role="menu" aria-label="Your menu">
              <div className="mobile-owner-summary" role="presentation">
                <AgentAvatar agent={ownerAsAvatarAgent(data.owner_profile)} size="md" showStatus={false} />
                <span>
                  <strong>{data.owner_profile.display_name}</strong>
                  <small>{data.owner_profile.description || "You"}</small>
                </span>
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMobileOwnerMenu(false);
                  openSaved();
                }}
              >
                <Bookmark size={18} />
                <span>
                  <strong>Saved{savedUnreadCount > 0 ? ` (${savedUnreadCount} new)` : ""}</strong>
                  <small>Messages you saved</small>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMobileOwnerMenu(false);
                  openPinpoint();
                }}
              >
                <Crosshair size={18} />
                <span>
                  <strong>Pinpoint UI</strong>
                  <small>Circle &amp; send this screen</small>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMobileOwnerMenu(false);
                  openOwnerProfileModal();
                }}
              >
                <UserRound size={18} />
                <span>
                  <strong>Edit profile</strong>
                  <small>Your name, avatar and bio</small>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMobileOwnerMenu(false);
                  openSettingsModal();
                }}
              >
                <Settings size={18} />
                <span>
                  <strong>Settings</strong>
                  <small>Theme, text size and more</small>
                </span>
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="quick-actions">
        <button type="button" className="channel quick-action-row" onClick={openSearch}>
          <Search size={17} />
          <span className="channel-name">Search</span>
        </button>
        <button
          type="button"
          className={`channel quick-action-row ${needsYouCount ? "has-unread" : ""}`}
          title="Needs you (⌘J)"
          onClick={openNeedsYou}
        >
          <Hand size={17} />
          <span className="channel-name">Needs you</span>
          {needsYouCount > 0 && <UnreadBadge value={needsYouCount} />}
        </button>
        <button
          type="button"
          className={`channel quick-action-row ${activityFeedUnreadCount ? "has-unread" : ""}`}
          onClick={openActivityFeed}
        >
          <Inbox size={17} />
          <span className="channel-name">Activity</span>
          {activityFeedUnreadCount > 0 && <UnreadBadge value={activityFeedUnreadCount} />}
        </button>
        <button
          type="button"
          className="channel quick-action-row"
          onClick={openTopics}
        >
          <Layers size={17} />
          <span className="channel-name">Topics</span>
          {activeTopicsCount > 0 && <span className="sidebar-count-muted">{activeTopicsCount > 99 ? "99+" : activeTopicsCount}</span>}
        </button>
        <button
          type="button"
          className={`channel quick-action-row ${savedUnreadCount ? "has-unread" : ""}`}
          onClick={openSaved}
        >
          <Bookmark size={17} />
          <span className="channel-name">Saved</span>
          {savedUnreadCount > 0 && <UnreadBadge value={savedUnreadCount} />}
        </button>
        <button
          type="button"
          className={`channel quick-action-row ${githubUnreadCount ? "has-unread" : ""}`}
          onClick={openGithub}
        >
          <Github size={17} />
          <span className="channel-name">GitHub</span>
          {githubUnreadCount > 0 && <UnreadBadge value={githubUnreadCount} />}
        </button>
      </section>

      <div className={`sidebar-sections ${collapsedSections.channels ? "channels-collapsed" : ""} ${collapsedSections.dms ? "dms-collapsed" : ""}`}>
        <div className="mobile-topics-entry">
          <button
            type="button"
            className="channel quick-action-row mobile-topics-row"
            onClick={openTopics}
          >
            <Layers size={17} />
            <span className="channel-name">Topics</span>
            {activeTopicsCount > 0 && <span className="sidebar-count-muted">{activeTopicsCount > 99 ? "99+" : activeTopicsCount}</span>}
          </button>
        </div>
        <section className={`channel-block ${collapsedSections.channels ? "collapsed" : ""}`}>
          <div className="section-title">
            <div className="section-label">
              <button
                className={`section-collapse ${collapsedSections.channels ? "collapsed" : ""}`}
                onClick={() => toggleSection("channels")}
                aria-expanded={!collapsedSections.channels}
                title={collapsedSections.channels ? "Show channels" : "Hide channels"}
              >
                <ChevronDown size={14} />
              </button>
              <span>Channels</span>
            </div>
            <div className="section-actions channel-section-actions">
              <div className="channel-sort-control" role="group" aria-label="Sort channels">
                <button
                  type="button"
                  className={channelSortMode === "name" ? "active" : ""}
                  title="A–Z"
                  aria-label="A–Z"
                  aria-pressed={channelSortMode === "name"}
                  onClick={() => setChannelSortMode("name")}
                >
                  <ArrowDownAZ size={15} />
                </button>
                <button
                  type="button"
                  className={channelSortMode === "recent" ? "active" : ""}
                  title="Latest first"
                  aria-label="Latest first"
                  aria-pressed={channelSortMode === "recent"}
                  onClick={() => setChannelSortMode("recent")}
                >
                  <Clock3 size={15} />
                </button>
              </div>
              <button onClick={openCreateChannelModal} title="New channel"><Plus size={18} /></button>
            </div>
          </div>
          <div className="sidebar-section-scroll">
            {!collapsedSections.channels && normalChannels.map((item) => {
              const badge = item.unread_count > 0 ? String(item.unread_count) : "";
              return (
                <button
                  key={item.id}
                  className={`channel ${item.id === channel?.id ? "selected" : ""} ${badge ? "has-unread" : ""}`}
                  onClick={() => selectChannel(item.id)}
                >
                  <Hash size={17} />
                  <span className="channel-name">{item.name}</span>
                  {badge && <UnreadBadge value={badge} />}
                </button>
              );
            })}
            {!collapsedSections.channels && normalChannels.length === 0 && (
              <div className="sidebar-empty-cta">
                <p>No channels yet.</p>
                <button type="button" onClick={openCreateChannelModal}>
                  <Plus size={16} />
                  <span>New channel</span>
                </button>
              </div>
            )}
          </div>
        </section>

        <section ref={dmListRef} className={`dm-list ${collapsedSections.dms ? "collapsed" : ""}`}>
          <div className="section-title">
            <div className="section-label">
              <button
                className={`section-collapse ${collapsedSections.dms ? "collapsed" : ""}`}
                onClick={() => toggleSection("dms")}
                aria-expanded={!collapsedSections.dms}
                title={collapsedSections.dms ? (showDmConversations ? "Show direct messages" : "Show agents") : (showDmConversations ? "Hide direct messages" : "Hide agents")}
              >
                <ChevronDown size={14} />
              </button>
              <span>{showDmConversations ? "Direct messages" : "Agents"}</span>
            </div>
            {!showDmConversations && <button onClick={openCreateAgentModal} title="New agent"><Plus size={18} /></button>}
          </div>
          <div className="sidebar-section-scroll">
            {!collapsedSections.dms && dmRows.map(({ agent, item }) => {
              const badge = item && item.unread_count > 0 ? String(item.unread_count) : "";
              return (
                <div
                  key={agent.id}
                  className={`dm-row ${item?.id === channel?.id ? "selected" : ""} ${badge ? "has-unread" : ""}`}
                >
                  <button
                    type="button"
                    className="dm-avatar-shell"
                    aria-label={`Message @${agent.handle}`}
                    onClick={() => openAgentDmTarget(agent, item)}
                  >
                    <AgentAvatar agent={agent} size="sm" />
                  </button>
                  <button
                    type="button"
                    className="dm"
                    onClick={() => openAgentDmTarget(agent, item)}
                  >
                    <div>
                      <strong>{agent.display_name}</strong>
                      <span>@{agent.handle}</span>
                    </div>
                    {badge && <UnreadBadge value={badge} />}
                  </button>
                  <div className="dm-row-actions">
                    <Circle className={`dot ${agent.status}`} size={10} />
                    <button
                      type="button"
                      className="dm-detail-trigger"
                      title={`@${agent.handle}’s profile`}
                      aria-label={`@${agent.handle}’s profile`}
                      onClick={() => openAgentDetail(agent)}
                    >
                      <UserRound size={15} />
                    </button>
                  </div>
                </div>
              );
            })}
            {!collapsedSections.dms && dmRows.length === 0 && (
              showDmConversations ? (
                <div className="empty-mini">No direct messages yet.</div>
              ) : (
                <div className="sidebar-empty-cta">
                  <p>No agents yet.</p>
                  <button type="button" onClick={openCreateAgentModal}>
                    <UserRound size={16} />
                    <span>New agent</span>
                  </button>
                </div>
              )
            )}
          </div>
        </section>
      </div>

      <div className="profile">
        <button type="button" className="profile-main" onClick={openOwnerProfileModal}>
          <AgentAvatar agent={ownerAsAvatarAgent(data.owner_profile)} size="md" showStatus={false} />
          <div>
            <strong>{data.owner_profile.display_name}</strong>
            <span>{data.owner_profile.description || "You"}</span>
          </div>
        </button>
        <button
          type="button"
          className="profile-settings"
          aria-label="Open settings"
          title="Settings"
          onClick={openSettingsModal}
        >
          <Settings size={17} />
        </button>
      </div>
    </aside>
  );
}
