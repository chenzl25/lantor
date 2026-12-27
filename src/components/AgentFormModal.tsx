import { ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";
import { Modal } from "./Modal";
import {
  AgentForm,
  AntigravityCapabilities,
  CLAUDE_REASONING_EFFORTS,
  CODEX_SERVICE_TIERS,
  RuntimeCheck,
  antigravityModeOptions,
  antigravityModelOptions,
  antigravityReasoningEffortsForModel,
  codexReasoningEffortsForModel,
  isRetiredCodexModel,
  modelLabel,
  modelOptionsForRuntime,
  normalizeAntigravityReasoningEffortForModel,
  normalizeCodexReasoningEffortForModel,
} from "../types";
import { APP_DISPLAY_NAME } from "../branding";
import { MIN_CONTEXT_LIMIT_TOKENS, parseContextLimitTokens } from "../agent-context";
import { AgentAvatar } from "./AgentAvatar";
import { AvatarPicker } from "./AvatarPicker";

type AgentFormModalProps = {
  open: boolean;
  title: string;
  form: AgentForm;
  runtimeChecks: Record<string, RuntimeCheck>;
  antigravityCapabilities?: AntigravityCapabilities | null;
  submitLabel: string;
  createMode?: boolean;
  showNotes?: boolean;
  onChange: (form: AgentForm) => void;
  onRuntimeChange: (runtime: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
};

function RuntimePreflight({ check }: { check: RuntimeCheck | undefined }) {
  if (!check) {
    return <div className="runtime-preflight pending">Checking…</div>;
  }
  return (
    <div className={`runtime-preflight ${check.available ? "ok" : "missing"}`}>
      <strong>{check.available ? "Ready" : "Not found on this Mac"}</strong>
      <span>{check.command || check.runtime}: {check.detail}</span>
    </div>
  );
}

function seedForAgentForm(form: AgentForm) {
  const seed = [form.handle, form.displayName]
    .map((value) => value.trim())
    .filter(Boolean)
    .join(":");
  return seed || "agent";
}

function shouldAutoFocusTextInput() {
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

export function AgentFormModal({
  open,
  title,
  form,
  runtimeChecks,
  antigravityCapabilities,
  submitLabel,
  createMode = false,
  showNotes = false,
  onChange,
  onRuntimeChange,
  onCancel,
  onSubmit,
}: AgentFormModalProps) {
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const isCodex = form.runtime === "codex";
  const isClaude = form.runtime === "claude";
  const isAntigravity = form.runtime === "antigravity";
  const antigravityEfforts = isAntigravity
    ? antigravityReasoningEffortsForModel(form.model, antigravityCapabilities)
    : [];
  const antigravityModels = isAntigravity
    ? antigravityModelOptions(form.model, antigravityCapabilities)
    : [];
  const antigravityModes = isAntigravity ? antigravityModeOptions(antigravityCapabilities) : [];
  const previewHandle = (form.handle || form.displayName || "agent").trim().replace(/^@/, "") || "agent";
  const previewName = form.displayName.trim() || form.handle.trim().replace(/^@/, "") || "New agent";
  const previewAgent = {
    id: "agent-form-preview",
    handle: previewHandle,
    display_name: previewName,
    status: "idle",
    runtime: form.runtime,
    model: form.model,
    role: form.role,
    avatar: form.avatar,
  };
  const retiredModel = isCodex && isRetiredCodexModel(form.model);
  const parsedContextLimit = parseContextLimitTokens(form.contextLimitTokens);
  const invalidContextLimit =
    parsedContextLimit === null ||
    (parsedContextLimit > 0 && parsedContextLimit < MIN_CONTEXT_LIMIT_TOKENS);
  const canSubmit =
    !retiredModel &&
    !invalidContextLimit &&
    Boolean(form.displayName.trim() || form.handle.trim());
  const runtimeSelect = (
    <label className="agent-select-field">
      <span>Runs on</span>
      <div className="agent-select-control">
        <select value={form.runtime} onChange={(event) => onRuntimeChange(event.target.value)}>
          <option value="codex">Codex</option>
          <option value="claude">Claude</option>
          <option value="antigravity">Antigravity</option>
        </select>
        <ChevronDown size={16} aria-hidden="true" />
      </div>
    </label>
  );
  const modelSelect = (
    <label className="agent-select-field">
      <span>Model</span>
      <div className="agent-select-control">
        <select
          value={form.model}
          onChange={(event) => {
            const model = event.target.value;
            onChange({
              ...form,
              model,
              reasoningEffort: isCodex
                ? normalizeCodexReasoningEffortForModel(model, form.reasoningEffort)
                : isAntigravity
                  ? normalizeAntigravityReasoningEffortForModel(
                      model,
                      form.reasoningEffort,
                      antigravityCapabilities,
                    )
                  : form.reasoningEffort,
            });
          }}
        >
          {isAntigravity
            ? antigravityModels.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))
            : modelOptionsForRuntime(form.runtime, form.model).map((model) => {
                const retired = isCodex && isRetiredCodexModel(model);
                return (
                  <option key={model} value={model} disabled={retired}>
                    {modelLabel(model)}{retired ? " (retired)" : ""}
                  </option>
                );
              })}
        </select>
        <ChevronDown size={16} aria-hidden="true" />
      </div>
      {retiredModel && <small>Choose a GPT-6 or newer model to save this agent.</small>}
    </label>
  );
  const codexControls = isCodex && (
    <>
      <label className="agent-select-field">
        <span>Thinking</span>
        <div className="agent-select-control">
          <select
            value={form.reasoningEffort}
            onChange={(event) => onChange({ ...form, reasoningEffort: event.target.value })}
          >
            {codexReasoningEffortsForModel(form.model).map((effort) => (
              <option key={effort.value} value={effort.value}>{effort.label}</option>
            ))}
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </div>
      </label>
      <label className="agent-select-field">
        <span>Speed</span>
        <div className="agent-select-control">
          <select
            value={form.serviceTier}
            onChange={(event) => onChange({ ...form, serviceTier: event.target.value })}
          >
            {CODEX_SERVICE_TIERS.map((tier) => (
              <option key={tier.value || "default"} value={tier.value}>{tier.label}</option>
            ))}
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </div>
      </label>
    </>
  );
  const claudeControls = isClaude && (
    <label className="agent-select-field">
      <span>Thinking</span>
      <div className="agent-select-control">
        <select
          value={form.reasoningEffort}
          onChange={(event) => onChange({ ...form, reasoningEffort: event.target.value })}
        >
          {CLAUDE_REASONING_EFFORTS.map((effort) => (
            <option key={effort.value || "default"} value={effort.value}>{effort.label}</option>
          ))}
        </select>
        <ChevronDown size={16} aria-hidden="true" />
      </div>
    </label>
  );
  const antigravityControls = isAntigravity && (
    <>
      {antigravityEfforts.length > 0 && (
        <label className="agent-select-field">
          <span>Thinking</span>
          <div className="agent-select-control">
            <select
              value={form.reasoningEffort}
              onChange={(event) => onChange({ ...form, reasoningEffort: event.target.value })}
            >
              {antigravityEfforts.map((effort) => (
                <option key={effort.value} value={effort.value}>{effort.label}</option>
              ))}
            </select>
            <ChevronDown size={16} aria-hidden="true" />
          </div>
        </label>
      )}
      <label className="agent-select-field">
        <span>Mode</span>
        <div className="agent-select-control">
          <select
            value={form.executionMode}
            onChange={(event) => onChange({ ...form, executionMode: event.target.value })}
          >
            {antigravityModes.map((mode) => (
              <option key={mode.value || "default"} value={mode.value}>{mode.label}</option>
            ))}
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </div>
      </label>
    </>
  );
  const agentPreview = (
    <div className="agent-form-preview">
      <AvatarPicker
        agentAvatar={form.avatar}
        seedHint={seedForAgentForm(form)}
        onChange={(avatar) => onChange({ ...form, avatar })}
      >
        <AgentAvatar agent={previewAgent} size="lg" showStatus={false} />
      </AvatarPicker>
      <div className="avatar-preview-copy">
        <strong>{previewName}</strong>
        <span>{modelLabel(form.model)}</span>
      </div>
    </div>
  );
  const contextLimitField = (
    <label>
      <span>Context limit (tokens)</span>
      <input
        value={form.contextLimitTokens}
        onChange={(event) => onChange({ ...form, contextLimitTokens: event.target.value })}
        placeholder="Optional, e.g. 300k"
        spellCheck={false}
      />
      <small>
        {invalidContextLimit
          ? `Enter at least ${MIN_CONTEXT_LIMIT_TOKENS.toLocaleString()} tokens (e.g. 300k), or leave blank to disable.`
          : "Soft/hard token cap: sets Claude auto-compact window and starts a fresh session after a turn exceeds the limit."}
      </small>
    </label>
  );
  const environmentField = (
    <label>
      <span>Environment variables</span>
      <textarea
        className="agent-env-textarea"
        value={form.environmentVariables}
        onChange={(event) => onChange({ ...form, environmentVariables: event.target.value })}
        placeholder={"HTTP_PROXY=http://127.0.0.1:7897\nNO_PROXY=localhost,127.0.0.1"}
        spellCheck={false}
      />
    </label>
  );

  useEffect(() => {
    if (!open || !shouldAutoFocusTextInput()) return;
    nameInputRef.current?.focus();
  }, [open]);

  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      width={700}
    >
      <div className="modal-form agent-modal-form">
        {createMode ? (
          <>
            {agentPreview}
            <div className="two-col">
              <label>
                <span>Name</span>
                <input
                  ref={nameInputRef}
                  value={form.displayName}
                  onChange={(event) => onChange({ ...form, displayName: event.target.value })}
                  placeholder="e.g. Reviewer"
                />
              </label>
              {runtimeSelect}
            </div>
            <div className={isCodex || (isAntigravity && antigravityEfforts.length > 0) ? "three-col" : "two-col"}>
              {modelSelect}
              {codexControls}
              {claudeControls}
              {antigravityControls}
            </div>
            <RuntimePreflight check={runtimeChecks[form.runtime]} />
            <details className="agent-advanced-settings">
              <summary>
                <span>Advanced</span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <label>
                <span>Work folder</span>
                <input
                  value={form.workingDirectory}
                  onChange={(event) => onChange({ ...form, workingDirectory: event.target.value })}
                  placeholder="~/Library/Application Support/Lantor/agents/<handle>"
                />
              </label>
              {contextLimitField}
              {environmentField}
            </details>
          </>
        ) : (
          <>
            {agentPreview}
            <label>
              <span>Name</span>
              <input
                ref={nameInputRef}
                value={form.displayName}
                onChange={(event) => onChange({ ...form, displayName: event.target.value })}
                placeholder="e.g. Reviewer"
              />
            </label>
            <div className="two-col">
              {runtimeSelect}
              {modelSelect}
            </div>
            {isCodex && <div className="two-col">{codexControls}</div>}
            {isClaude && <div className="two-col">{claudeControls}</div>}
            {isAntigravity && (
              <div className="two-col">{antigravityControls}</div>
            )}
            <RuntimePreflight check={runtimeChecks[form.runtime]} />
            {showNotes && (
              <label>
                <span>Notes</span>
                <textarea
                  value={form.description}
                  onChange={(event) => onChange({ ...form, description: event.target.value })}
                  placeholder="Agent notes"
                />
              </label>
            )}
            <label>
              <span>Work folder</span>
              <input
                value={form.workingDirectory}
                onChange={(event) => onChange({ ...form, workingDirectory: event.target.value })}
                placeholder="~/Library/Application Support/Lantor/agents/<handle>"
              />
              <small>{APP_DISPLAY_NAME} loads MEMORY.md from this directory as persistent context when the agent runs.</small>
            </label>
            {contextLimitField}
            {environmentField}
          </>
        )}
        <div className="modal-actions">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" disabled={!canSubmit} onClick={onSubmit}>{submitLabel}</button>
        </div>
      </div>
    </Modal>
  );
}
