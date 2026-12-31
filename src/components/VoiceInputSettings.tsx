import { useState, type FormEvent } from "react";
import { canRecordVoice } from "../voice-input";

type VoiceInputSettingsProps = {
  /** Last characters of the stored key; missing while voice input is off. */
  keyHint: string | null | undefined;
  /** Stores a key, or removes it when null. Rejects with the reason. */
  onSaveKey: (apiKey: string | null) => Promise<void>;
};

export function VoiceInputSettings({ keyHint, onSaveKey }: VoiceInputSettingsProps) {
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(next: string | null) {
    setSaving(true);
    setError(null);
    try {
      await onSaveKey(next);
      setApiKey("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (apiKey.trim() && !saving) void save(apiKey.trim());
  }

  return (
    <fieldset className="settings-fieldset">
      <legend>Voice input</legend>
      <div className="settings-status settings-access-card">
        <div className="settings-access-copy">
          <strong>{keyHint ? `On, with the OpenAI key ending in ${keyHint}` : "Dictate messages with OpenAI"}</strong>
          <p>
            {keyHint
              ? "Use the microphone in the message box. OpenAI bills each recording to this key."
              : "Adds a microphone to the message box. Recordings go to OpenAI and are billed to your API key."}
          </p>
          {!canRecordVoice() && <p>This page can’t use a microphone. In a browser, open Lantor over HTTPS.</p>}
          {error && <p className="settings-voice-error" role="alert">Couldn’t save: {error}</p>}
        </div>
        {keyHint ? (
          <div className="settings-access-actions">
            <button type="button" className="danger" disabled={saving} onClick={() => void save(null)}>Remove key</button>
          </div>
        ) : (
          <form className="settings-access-actions settings-voice-form" onSubmit={submit}>
            <input
              type="password"
              aria-label="OpenAI API key"
              placeholder="OpenAI API key"
              autoComplete="off"
              spellCheck={false}
              value={apiKey}
              onChange={(event) => setApiKey(event.currentTarget.value)}
            />
            <button type="submit" disabled={saving || !apiKey.trim()}>Save</button>
          </form>
        )}
      </div>
    </fieldset>
  );
}
