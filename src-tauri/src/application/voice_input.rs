//! Voice input: turns a recording made in a composer into text with OpenAI's
//! transcription API and the owner's API key (see docs/voice-input.md).
//!
//! The stored key never leaves the backend. Clients learn only its last four
//! characters, through the owner profile.

use std::{path::PathBuf, process::Stdio, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::SqlitePool;
use tokio::{fs::OpenOptions, io::AsyncWriteExt, process::Command};
use uuid::Uuid;

use crate::{
    app::{to_string, CommandResult},
    ui_notifications::{enqueue_ui_event_in_tx, UiEvent},
};

const TRANSCRIPTIONS_URL: &str = "https://api.openai.com/v1/audio/transcriptions";
const MODEL: &str = "gpt-transcribe";
/// Shorter than the 100 seconds a Cloudflare Tunnel waits for a response.
const TRANSCRIBE_TIMEOUT_SECS: u64 = 90;
/// Composers stop recording after five minutes, about 2.4 MB at the bitrate
/// they ask for. OpenAI accepts files up to 25 MB.
pub(crate) const RECORDING_SIZE_LIMIT: usize = 16 * 1024 * 1024;
const MAX_KEYWORDS: i64 = 100;
/// Long enough that the four characters shown in Settings give nothing away.
const API_KEY_LENGTH: std::ops::RangeInclusive<usize> = 20..=512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceInputKeyRequest {
    /// `None` removes the stored key and turns voice input off.
    api_key: Option<String>,
}

/// Merged into the client's owner profile.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct VoiceInputKey {
    pub(crate) voice_input_key_hint: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Transcript {
    pub(crate) text: String,
}

pub(crate) async fn update_key(
    pool: &SqlitePool,
    request: VoiceInputKeyRequest,
) -> CommandResult<VoiceInputKey> {
    let api_key = request.api_key.as_deref().map(str::trim);
    if let Some(api_key) = api_key {
        let plausible = API_KEY_LENGTH.contains(&api_key.len())
            && api_key.bytes().all(|byte| byte.is_ascii_graphic());
        if !plausible {
            return Err("this is not an OpenAI API key".to_owned());
        }
    }
    let mut transaction = pool.begin().await.map_err(to_string)?;
    sqlx::query("delete from voice_input_key")
        .execute(&mut *transaction)
        .await
        .map_err(to_string)?;
    let voice_input_key_hint = match api_key {
        Some(api_key) => Some(
            sqlx::query_scalar(
                "insert into voice_input_key (id, api_key) values (1, $1) returning substr(api_key, -4)",
            )
            .bind(api_key)
            .fetch_one(&mut *transaction)
            .await
            .map_err(to_string)?,
        ),
        None => None,
    };
    enqueue_ui_event_in_tx(
        &mut transaction,
        &UiEvent::Refresh {
            reason: "owner_profile_updated",
        },
    )
    .await?;
    transaction.commit().await.map_err(to_string)?;
    Ok(VoiceInputKey {
        voice_input_key_hint,
    })
}

pub(crate) async fn transcribe(
    pool: &SqlitePool,
    content_type: &str,
    audio: &[u8],
) -> CommandResult<Transcript> {
    transcribe_with(pool, TRANSCRIPTIONS_URL, content_type, audio).await
}

async fn transcribe_with(
    pool: &SqlitePool,
    url: &str,
    content_type: &str,
    audio: &[u8],
) -> CommandResult<Transcript> {
    let extension = recording_extension(content_type)
        .ok_or_else(|| format!("recordings of type {content_type:?} are not supported"))?;
    if audio.is_empty() {
        return Err("the recording is empty".to_owned());
    }
    let api_key: String = sqlx::query_scalar("select api_key from voice_input_key where id = 1")
        .fetch_optional(pool)
        .await
        .map_err(to_string)?
        .ok_or_else(|| "add an OpenAI API key in Settings first".to_owned())?;
    let keywords = load_keywords(pool).await?;
    let recording = RecordingFile::create(audio, extension).await?;
    let (status, body) = post_recording(url, &api_key, &recording, &keywords).await?;
    parse_response(status, &body).map(|text| Transcript { text })
}

/// OpenAI recognizes the format by the file name. These are the types browsers
/// record.
fn recording_extension(content_type: &str) -> Option<&'static str> {
    let essence = content_type.split(';').next()?.trim().to_ascii_lowercase();
    match essence.as_str() {
        "audio/webm" => Some("webm"),
        "audio/mp4" => Some("mp4"),
        "audio/ogg" => Some("ogg"),
        _ => None,
    }
}

/// Names a transcript should spell the way Lantor does. OpenAI rejects the
/// whole request when a keyword has a line break or an angle bracket.
async fn load_keywords(pool: &SqlitePool) -> CommandResult<Vec<String>> {
    let names: Vec<String> = sqlx::query_scalar(
        r#"
        select name from (
            select handle as name, 0 as position from agents
            union
            select name, 1 from channels where kind = 'channel'
        )
        order by position, name
        limit $1
        "#,
    )
    .bind(MAX_KEYWORDS - 1)
    .fetch_all(pool)
    .await
    .map_err(to_string)?;
    Ok(std::iter::once("Lantor".to_owned())
        .chain(names)
        .filter(|name| {
            !name.trim().is_empty()
                && !name
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '<' | '>'))
        })
        .collect())
}

/// A recording on disk for as long as `curl` needs it, readable only by the
/// owner.
struct RecordingFile(PathBuf);

impl RecordingFile {
    async fn create(audio: &[u8], extension: &str) -> CommandResult<Self> {
        let path = std::env::temp_dir().join(format!(
            "lantor-voice-{}.{extension}",
            Uuid::new_v4().simple()
        ));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&path).await.map_err(to_string)?;
        let recording = Self(path);
        file.write_all(audio).await.map_err(to_string)?;
        file.flush().await.map_err(to_string)?;
        Ok(recording)
    }
}

impl Drop for RecordingFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Everything goes to `curl` as a config on stdin. Its arguments are visible
/// to every process on the machine, so the key must not be one of them.
async fn post_recording(
    url: &str,
    api_key: &str,
    recording: &RecordingFile,
    keywords: &[String],
) -> CommandResult<(u16, String)> {
    let mut config = String::new();
    let mut set = |option: &str, value: &str| {
        config.push_str(&format!("{option} = {}\n", quoted(value)));
    };
    set("url", url);
    set("header", &format!("Authorization: Bearer {api_key}"));
    set(
        "form",
        &format!("file=@{}", quoted(&recording.0.to_string_lossy())),
    );
    // `form` would read a value starting with `@` from a file.
    set("form-string", &format!("model={MODEL}"));
    for keyword in keywords {
        set("form-string", &format!("keywords[]={keyword}"));
    }

    let mut child = Command::new("curl")
        .args(["--silent", "--show-error", "--max-time"])
        .arg(TRANSCRIBE_TIMEOUT_SECS.to_string())
        .args(["--write-out", "\n%{http_code}", "--config", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| format!("couldn't run curl: {err}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(config.as_bytes())
            .await
            .map_err(to_string)?;
    }
    let output = tokio::time::timeout(
        Duration::from_secs(TRANSCRIBE_TIMEOUT_SECS + 5),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| "OpenAI did not answer in time".to_owned())?
    .map_err(to_string)?;
    if !output.status.success() {
        return Err(format!(
            "couldn't reach OpenAI: {}",
            shorten(&String::from_utf8_lossy(&output.stderr))
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let (body, status) = stdout.rsplit_once('\n').unwrap_or(("", &stdout));
    Ok((status.trim().parse().unwrap_or(0), body.to_owned()))
}

/// Quotes a value the way both `curl` config files and `--form` file names
/// read it.
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

fn parse_response(status: u16, body: &str) -> CommandResult<String> {
    let response: Value = serde_json::from_str(body).unwrap_or_default();
    if status == 200 {
        return response["text"]
            .as_str()
            .map(|text| text.trim().to_owned())
            .ok_or_else(|| "OpenAI returned no transcript".to_owned());
    }
    let detail = response["error"]["message"]
        .as_str()
        .map_or_else(|| format!("HTTP {status}"), shorten);
    // Never answer 401 ourselves: clients read that as an expired web session.
    Err(if status == 401 {
        format!("OpenAI rejected the API key in Settings ({detail})")
    } else {
        format!("OpenAI refused the recording ({detail})")
    })
}

fn shorten(text: &str) -> String {
    text.trim().chars().take(300).collect()
}

#[cfg(test)]
#[path = "../tests/voice_input.rs"]
mod tests;
