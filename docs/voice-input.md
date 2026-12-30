# Voice input

Dictate a message instead of typing it. The microphone next to **Attach
files**, in channels, DMs, and threads, records until you press it again. The
text then appears at the cursor for you to edit. It is never sent for you.

## Turn it on

1. Create an API key on the [OpenAI platform](https://platform.openai.com/api-keys).
   API use is billed separately from a ChatGPT or Codex subscription, and the
   free tier doesn't include the transcription model.
2. Paste it into **Settings → Voice input** and save. The microphone appears on
   every device.
3. Allow microphone access when the device asks for it.

Browsers only offer the microphone over HTTPS or on localhost, so use the
[phone setup](web-access.md#set-up-your-phone) rather than a plain LAN address.

[`gpt-transcribe`](https://developers.openai.com/api/docs/models/gpt-transcribe)
costs $0.0045 per minute of audio (December 2026).

## While you record

- **X** discards the recording. Nothing is sent to OpenAI.
- A recording stops and is transcribed after five minutes.
- Opening another channel or thread also stops it. The text goes into the
  draft of the conversation you recorded it in.
- If the request fails, the recording is kept until you leave: press the
  microphone's **Try again** button.

## The key

Lantor has no login of its own, so the backend never gives the key back to a
client: Settings shows its last four characters. Anyone who can open your
Lantor can still dictate at your expense, and replace or remove the key.

The key is stored unencrypted in the SQLite database. Any process that runs as
you can read it there, including your agents. Use a key from its own OpenAI
project, with a
[hard spend limit](https://developers.openai.com/api/docs/guides/spend-limits).

## How it works

```text
composer ── recording ──▶ POST /api/transcribe_audio
                              │ + stored key
                              │ + keywords
                              ▼
                      OpenAI gpt-transcribe
                              │ text
composer draft ◀──────────────┘
```

- `src/hooks/useVoiceInput.ts` records with `MediaRecorder` (WebM/Opus, or MP4
  where the browser lacks it) and posts the recording as the request body.
  `src/voice-input.ts` places the text.
- `application/voice_input.rs` sends it on through `curl`. The key goes in
  through standard input because command arguments are visible to other
  processes. The recording is a private temporary file, deleted when the
  request ends.
- The keywords are `Lantor`, agent handles, and channel names, so that they are
  spelled the way they are here. OpenAI receives those names with each
  recording. It
  [keeps neither](https://developers.openai.com/api/docs/guides/your-data)
  after answering.
- `voice_input_key_hint` in the owner profile tells every device whether the
  microphone is on.
- The desktop window can only record because `src-tauri/Info.plist` has a
  microphone usage description. Without one, WebKit removes
  `navigator.mediaDevices` from the page.

`npm run test:voice-input` runs the built UI with a synthetic microphone and
canned transcripts. No test calls OpenAI.
