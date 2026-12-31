import { useEffect, useMemo, useState } from "react";
import { AtSign, Crosshair, Hand, Hash, Image, LogOut, MessageSquare, Monitor, Moon, RotateCcw, Sun, Type } from "lucide-react";
import { setAgentReplyMode, useAgentReplyMode } from "../hooks/useAgentReplyMode";
import { savePinpointLiveDefaults, usePinpointLiveDefaults } from "../pinpoint";
import { supervisorStatusLines } from "../supervisor-status";
import {
  setAdaptiveTouchMode,
  touchBridgeStatusSummary,
  useAdaptiveTouchMode,
  useTouchBridgeState,
} from "../touch-bridge";
import type { Agent, Channel, SupervisorStatus, WebAccessSession } from "../types";
import { AgentAvatar } from "./AgentAvatar";
import { Modal } from "./Modal";
import { PushNotificationsRow } from "./PushNotificationsRow";
import { VoiceInputSettings } from "./VoiceInputSettings";

export type ThemePreference = "auto" | "light" | "dark";
export type ChatTextSize = "compact" | "default" | "large" | "xlarge";
export type FontPreset = "space-grotesk" | "allo" | "system";

type SettingsModalProps = {
  open: boolean;
  themePreference: ThemePreference;
  chatTextSize: ChatTextSize;
  fontPreset: FontPreset;
  showImageThumbnails: boolean;
  channels?: Channel[];
  agents?: Agent[];
  supervisor?: SupervisorStatus;
  webAccess?: WebAccessSession | null;
  voiceInputKeyHint: string | null | undefined;
  onSaveVoiceInputKey: (apiKey: string | null) => Promise<void>;
  onSignOutWebAccess?: () => Promise<void>;
  onThemePreferenceChange: (value: ThemePreference) => void;
  onChatTextSizeChange: (value: ChatTextSize) => void;
  onFontPresetChange: (value: FontPreset) => void;
  onShowImageThumbnailsChange: (value: boolean) => void;
  onClose: () => void;
};

const THEME_OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  icon: typeof Monitor;
}> = [
  { value: "auto", label: "Auto", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

const CHAT_TEXT_SIZE_OPTIONS: Array<{
  value: ChatTextSize;
  label: string;
}> = [
  { value: "compact", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
  { value: "xlarge", label: "Largest" },
];

const FONT_PRESET_OPTIONS: Array<{
  value: FontPreset;
  label: string;
}> = [
  { value: "system", label: "System" },
  { value: "space-grotesk", label: "Space Grotesk" },
  { value: "allo", label: "Allo" },
];

export function SettingsModal({
  open,
  themePreference,
  chatTextSize,
  fontPreset,
  showImageThumbnails,
  channels = [],
  agents = [],
  supervisor,
  webAccess,
  voiceInputKeyHint,
  onSaveVoiceInputKey,
  onSignOutWebAccess,
  onThemePreferenceChange,
  onChatTextSizeChange,
  onFontPresetChange,
  onShowImageThumbnailsChange,
  onClose,
}: SettingsModalProps) {
  const agentReplyMode = useAgentReplyMode();
  const touchBridge = useTouchBridgeState();
  const adaptiveTouchMode = useAdaptiveTouchMode();
  const pinpointDefaults = usePinpointLiveDefaults();
  const touchStatus = touchBridgeStatusSummary(touchBridge);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [supervisorState, ...supervisorNotes] = supervisorStatusLines(supervisor);

  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const sortedChannels = useMemo(
    () => channels.filter((ch) => ch.kind === "channel").sort((a, b) => a.name.localeCompare(b.name)),
    [channels],
  );
  const sortedDmChannels = useMemo(
    () => channels
      .filter((ch) => ch.kind === "dm")
      .map((ch) => ({
        channel: ch,
        agent: ch.dm_agent_id ? agentsById.get(ch.dm_agent_id) ?? null : null,
      }))
      .sort((a, b) => (a.agent?.display_name ?? a.channel.name).localeCompare(b.agent?.display_name ?? b.channel.name)),
    [agentsById, channels],
  );
  const sortedAgents = useMemo(
    () => [...agents].filter((agent) => Boolean(agent.handle)).sort((a, b) => a.display_name.localeCompare(b.display_name)),
    [agents],
  );
  const defaultChannel = useMemo(
    () => (pinpointDefaults.channelId ? channels.find((ch) => ch.id === pinpointDefaults.channelId) ?? null : null),
    [channels, pinpointDefaults.channelId],
  );
  const defaultChannelDmAgent = defaultChannel?.kind === "dm" && defaultChannel.dm_agent_id
    ? agentsById.get(defaultChannel.dm_agent_id) ?? null
    : null;
  const defaultMentionAgent = useMemo(() => {
    const saved = pinpointDefaults.mentionHandle?.toLowerCase();
    if (!saved) return null;
    return sortedAgents.find((agent) => agent.handle.toLowerCase() === saved) ?? null;
  }, [pinpointDefaults.mentionHandle, sortedAgents]);
  const defaultChannelIsDm = defaultChannel?.kind === "dm";
  const hasPinpointDefaults = Boolean(defaultChannel || defaultMentionAgent);
  const avatarProjection = (agent: Agent) => ({
    id: agent.id,
    handle: agent.handle,
    display_name: agent.display_name,
    status: agent.status,
    avatar: agent.avatar,
  });

  useEffect(() => {
    if (!open) {
      setConfirmSignOut(false);
      setSigningOut(false);
    }
  }, [open]);

  async function handleConfirmSignOut() {
    if (!onSignOutWebAccess || signingOut) return;
    setSigningOut(true);
    try {
      await onSignOutWebAccess();
    } catch {
      setSigningOut(false);
    }
  }
  return (
    <Modal open={open} title="Settings" onClose={onClose} width={560}>
      <section className="settings-panel">
        <div className="settings-section-head">
          <h4>Appearance</h4>
        </div>
        <fieldset className="settings-fieldset">
          <legend>Theme</legend>
          <div className="theme-choice-grid">
            {THEME_OPTIONS.map((option) => {
              const Icon = option.icon;
              return (
                <button
                  type="button"
                  key={option.value}
                  className={themePreference === option.value ? "selected" : ""}
                  aria-pressed={themePreference === option.value}
                  onClick={() => onThemePreferenceChange(option.value)}
                >
                  <Icon size={18} />
                  <strong>{option.label}</strong>
                </button>
              );
            })}
          </div>
        </fieldset>
        <fieldset className="settings-fieldset">
          <legend>Text size</legend>
          <div className="chat-text-size-grid">
            {CHAT_TEXT_SIZE_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={chatTextSize === option.value ? "selected" : ""}
                aria-pressed={chatTextSize === option.value}
                onClick={() => onChatTextSizeChange(option.value)}
              >
                <Type size={17} />
                <strong>{option.label}</strong>
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset className="settings-fieldset">
          <legend>Font</legend>
          <div className="theme-choice-grid">
            {FONT_PRESET_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={fontPreset === option.value ? "selected" : ""}
                aria-pressed={fontPreset === option.value}
                onClick={() => onFontPresetChange(option.value)}
              >
                <Type size={17} />
                <strong>{option.label}</strong>
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset className="settings-fieldset">
          <legend>Agent replies</legend>
          <div className="theme-choice-grid font-preset-grid">
            {([ ["streaming", "As they type"], ["final", "When done"] ] as const).map(([value, label]) => (
              <button type="button" key={value} className={agentReplyMode === value ? "selected" : ""}
                aria-pressed={agentReplyMode === value} onClick={() => setAgentReplyMode(value)}>
                <MessageSquare size={17} />
                <strong>{label}</strong>
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset className="settings-fieldset settings-attachments-fieldset">
          <legend>Images</legend>
          <label className="settings-toggle-row">
            <span className="settings-toggle-copy">
              <Image size={17} />
              <strong>Show previews</strong>
            </span>
            <input
              type="checkbox"
              checked={showImageThumbnails}
              onChange={(event) => onShowImageThumbnailsChange(event.currentTarget.checked)}
            />
          </label>
        </fieldset>
        <fieldset className="settings-fieldset">
          <legend>Touchscreen layout</legend>
          <div className="theme-choice-grid font-preset-grid">
            {([
              ["auto", "Adaptive"],
              ["compact", "Always compact"],
            ] as const).map(([value, label]) => (
              <button
                type="button"
                key={value}
                className={adaptiveTouchMode === value ? "selected" : ""}
                aria-pressed={adaptiveTouchMode === value}
                onClick={() => setAdaptiveTouchMode(value)}
              >
                <Hand size={17} />
                <strong>{label}</strong>
              </button>
            ))}
          </div>
        </fieldset>
        {(channels.length > 0 || agents.length > 0) && (
          <fieldset className="settings-fieldset">
            <legend>Pinpoint UI</legend>
            <div className="settings-pinpoint-card">
              <label className="settings-pinpoint-row">
                <span className="settings-pinpoint-label">
                  {defaultChannelDmAgent ? (
                    <AgentAvatar
                      agent={avatarProjection(defaultChannelDmAgent)}
                      size="sm"
                      showStatus={false}
                      className="settings-pinpoint-avatar"
                    />
                  ) : defaultChannel ? (
                    <span className="settings-pinpoint-icon" aria-hidden="true">
                      <Hash size={14} />
                    </span>
                  ) : (
                    <span className="settings-pinpoint-icon" aria-hidden="true">
                      <Crosshair size={14} />
                    </span>
                  )}
                  <strong>Default destination</strong>
                </span>
                <select
                  className="settings-pinpoint-select"
                  aria-label="Pinpoint default destination"
                  value={defaultChannel?.id ?? ""}
                  onChange={(event) => {
                    const nextChannelId = event.target.value || null;
                    const nextChannel = nextChannelId ? channels.find((ch) => ch.id === nextChannelId) ?? null : null;
                    savePinpointLiveDefaults({
                      channelId: nextChannelId,
                      mentionHandle: nextChannel?.kind === "dm" ? null : (defaultMentionAgent?.handle ?? null),
                    });
                  }}
                >
                  <option value="">Follow current channel</option>
                  {sortedChannels.length > 0 && (
                    <optgroup label="Channels">
                      {sortedChannels.map((ch) => (
                        <option key={ch.id} value={ch.id}>
                          #{ch.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {sortedDmChannels.length > 0 && (
                    <optgroup label="Direct messages">
                      {sortedDmChannels.map(({ channel, agent }) => (
                        <option key={channel.id} value={channel.id}>
                          {agent ? `DM · ${agent.display_name} (@${agent.handle})` : "Direct message"}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>

              <label className="settings-pinpoint-row">
                <span className="settings-pinpoint-label">
                  {defaultChannelIsDm && defaultChannelDmAgent ? (
                    <AgentAvatar
                      agent={avatarProjection(defaultChannelDmAgent)}
                      size="sm"
                      showStatus={false}
                      className="settings-pinpoint-avatar"
                    />
                  ) : defaultMentionAgent ? (
                    <AgentAvatar
                      agent={avatarProjection(defaultMentionAgent)}
                      size="sm"
                      showStatus={false}
                      className="settings-pinpoint-avatar"
                    />
                  ) : (
                    <span className="settings-pinpoint-icon" aria-hidden="true">
                      <AtSign size={14} />
                    </span>
                  )}
                  <strong>Default @agent</strong>
                </span>
                <select
                  className="settings-pinpoint-select"
                  aria-label="Pinpoint default agent"
                  disabled={defaultChannelIsDm}
                  value={defaultChannelIsDm ? "" : (defaultMentionAgent?.handle ?? "")}
                  onChange={(event) => {
                    savePinpointLiveDefaults({
                      channelId: defaultChannel?.id ?? null,
                      mentionHandle: event.target.value || null,
                    });
                  }}
                >
                  <option value="">
                    {defaultChannelIsDm
                      ? (defaultChannelDmAgent ? `Direct · @${defaultChannelDmAgent.handle}` : "Direct DM")
                      : "No default @agent"}
                  </option>
                  {!defaultChannelIsDm && sortedAgents.map((agent) => (
                    <option key={agent.id} value={agent.handle}>
                      {agent.display_name} (@{agent.handle})
                    </option>
                  ))}
                </select>
              </label>

              <div className="settings-pinpoint-foot">
                <p>Applies to live UI captures (⌘⇧P). Image annotations always reply in the current thread.</p>
                {hasPinpointDefaults && (
                  <button
                    type="button"
                    className="settings-pinpoint-reset"
                    onClick={() => savePinpointLiveDefaults({ channelId: null, mentionHandle: null })}
                  >
                    <RotateCcw size={13} />
                    <span>Reset</span>
                  </button>
                )}
              </div>
            </div>
          </fieldset>
        )}
        <VoiceInputSettings keyHint={voiceInputKeyHint} onSaveKey={onSaveVoiceInputKey} />
        <PushNotificationsRow />
        <div className="settings-section-head">
          <h4>Status</h4>
        </div>
        {touchBridge.nativeAvailable && (
          <fieldset className="settings-fieldset">
            <legend>Mac touch bridge</legend>
            <div className="settings-status">
              <strong>{touchStatus.headline}</strong>
              <p>{touchStatus.detail}</p>
            </div>
          </fieldset>
        )}
        <fieldset className="settings-fieldset">
          <legend>Supervisor</legend>
          <div className="settings-status">
            <strong>{supervisorState}</strong>
            {supervisorNotes.map((note) => <p key={note}>{note}</p>)}
          </div>
        </fieldset>
        {webAccess && onSignOutWebAccess && (
          <fieldset className="settings-fieldset">
            <legend>Cloudflare Access</legend>
            <div className="settings-status settings-access-card">
              <div className="settings-access-copy">
                <strong>{webAccess.email || "Signed in via Cloudflare Access"}</strong>
                <p>
                  Signing out ends this browser&apos;s Cloudflare Access session, turns off push
                  notifications on this device, and clears cached offline messages and unsent drafts.
                </p>
              </div>
              <div className="settings-access-actions">
                {confirmSignOut ? (
                  <>
                    <button
                      type="button"
                      disabled={signingOut}
                      onClick={() => setConfirmSignOut(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={signingOut}
                      onClick={() => void handleConfirmSignOut()}
                    >
                      <LogOut size={15} />
                      {signingOut ? "Signing out…" : "Confirm sign out"}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="danger"
                    onClick={() => setConfirmSignOut(true)}
                  >
                    <LogOut size={15} />
                    Sign out
                  </button>
                )}
              </div>
            </div>
          </fieldset>
        )}
      </section>
    </Modal>
  );
}
