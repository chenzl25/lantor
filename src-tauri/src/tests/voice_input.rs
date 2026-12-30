use std::sync::{Arc, Mutex};

use axum::{
    extract::{Multipart, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use tokio::{net::TcpListener, process::Command};

use super::{
    parse_response, transcribe_with, update_key, VoiceInputKeyRequest, RECORDING_SIZE_LIMIT,
};
use crate::{
    agent_profile::load_owner_profile,
    desktop_api::forward,
    test_support::{drop_test_schema, insert_test_agent, insert_test_channel, test_pool},
    web::desktop_api_router,
};

const KEY: &str = "sk-synthetic-0123456789-wxyz";

fn key(value: Option<&str>) -> VoiceInputKeyRequest {
    VoiceInputKeyRequest {
        api_key: value.map(str::to_owned),
    }
}

#[derive(Default)]
struct Received {
    authorization: String,
    file_name: String,
    audio: Vec<u8>,
    fields: Vec<(String, String)>,
    processes: String,
}

/// Stands in for OpenAI and records the one request it gets.
async fn fake_openai() -> (String, Arc<Mutex<Received>>) {
    async fn answer(
        State(received): State<Arc<Mutex<Received>>>,
        headers: HeaderMap,
        mut form: Multipart,
    ) -> (StatusCode, Json<Value>) {
        let mut request = Received {
            authorization: headers["authorization"].to_str().unwrap().to_owned(),
            ..Received::default()
        };
        while let Some(field) = form.next_field().await.unwrap() {
            let name = field.name().unwrap().to_owned();
            if name == "file" {
                request.file_name = field.file_name().unwrap().to_owned();
                request.audio = field.bytes().await.unwrap().to_vec();
            } else {
                request.fields.push((name, field.text().await.unwrap()));
            }
        }
        let processes = Command::new("ps")
            .args(["-axww", "-o", "args"])
            .output()
            .await
            .unwrap();
        request.processes = String::from_utf8_lossy(&processes.stdout).into_owned();
        *received.lock().unwrap() = request;
        (StatusCode::OK, Json(json!({ "text": " Hello Lantor. " })))
    }

    let received = Arc::new(Mutex::new(Received::default()));
    let app = Router::new()
        .route("/transcriptions", post(answer))
        .with_state(received.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/transcriptions", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, received)
}

async fn refreshes(pool: &SqlitePool) -> i64 {
    sqlx::query_scalar(
        "select count(*) from ui_events where event_json like '%owner_profile_updated%'",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn clients_only_ever_see_the_end_of_the_key() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let hint = || async {
        let profile = serde_json::to_value(load_owner_profile(&pool).await.unwrap()).unwrap();
        assert!(!profile.to_string().contains(KEY));
        profile["voice_input_key_hint"].clone()
    };
    assert_eq!(hint().await, Value::Null, "voice input starts off");

    let saved = update_key(&pool, key(Some(&format!("  {KEY}\n")))).await;
    let saved = serde_json::to_value(saved.unwrap()).unwrap();
    assert_eq!(saved, json!({ "voice_input_key_hint": "wxyz" }));
    assert_eq!(hint().await, "wxyz");

    for invalid in [
        "",
        "sk-short",
        "sk-with a space-0123456789",
        "sk-ключ-0123456789",
    ] {
        assert!(update_key(&pool, key(Some(invalid))).await.is_err());
    }
    assert_eq!(hint().await, "wxyz", "a rejected key keeps the old one");

    let replaced = update_key(&pool, key(Some("sk-synthetic-9876543210-abcd"))).await;
    assert_eq!(
        replaced.unwrap().voice_input_key_hint.as_deref(),
        Some("abcd")
    );
    let removed = update_key(&pool, key(None)).await;
    assert_eq!(removed.unwrap().voice_input_key_hint, None);
    assert_eq!(hint().await, Value::Null);
    assert_eq!(
        refreshes(&pool).await,
        3,
        "every change reaches all devices"
    );
    drop_test_schema(pool, schema).await;
}

#[tokio::test]
async fn a_recording_is_sent_with_the_names_used_in_lantor() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    insert_test_agent(&pool, "Robin").await.unwrap();
    // `curl --form` would send a file for `@…` and end the value at `;`.
    for name in ["@/etc/hosts", "release;type=x", "say \"hi\" \\ 发布", "a<b"] {
        insert_test_channel(&pool, name).await.unwrap();
    }
    update_key(&pool, key(Some(KEY))).await.unwrap();
    let (url, received) = fake_openai().await;

    let audio = b"\x1aE\xdf\xa3 synthetic \0\r\n recording";
    let transcript = transcribe_with(&pool, &url, "audio/webm;codecs=opus", audio)
        .await
        .unwrap();

    assert_eq!(transcript.text, "Hello Lantor.");
    let request = std::mem::take(&mut *received.lock().unwrap());
    assert_eq!(request.authorization, format!("Bearer {KEY}"));
    assert_eq!(request.audio, audio);
    assert!(request.file_name.ends_with(".webm"));
    assert!(
        !std::env::temp_dir().join(&request.file_name).exists(),
        "the recording is deleted afterwards"
    );
    let field = |wanted: &str| -> Vec<&str> {
        request
            .fields
            .iter()
            .filter(|(name, _)| name == wanted)
            .map(|(_, value)| value.as_str())
            .collect()
    };
    assert_eq!(field("model"), ["gpt-transcribe"]);
    let keywords = field("keywords[]");
    assert_eq!(keywords[..2], ["Lantor", "Robin"]);
    for name in ["@/etc/hosts", "release;type=x", "say \"hi\" \\ 发布"] {
        assert!(keywords.contains(&name), "{name:?} is sent as it is");
    }
    assert!(
        !keywords.contains(&"a<b"),
        "OpenAI rejects a request with it"
    );
    assert!(request.processes.contains("curl"));
    assert!(
        !request.processes.contains(KEY),
        "other processes cannot read the key from curl's arguments"
    );
    drop_test_schema(pool, schema).await;
}

#[test]
fn openai_errors_say_what_to_do() {
    let error = |status, body: Value| parse_response(status, &body.to_string()).unwrap_err();
    let rejected = error(401, json!({ "error": { "message": "Incorrect API key" } }));
    assert_eq!(
        rejected,
        "OpenAI rejected the API key in Settings (Incorrect API key)"
    );
    let quota = error(429, json!({ "error": { "message": "No credits left" } }));
    assert_eq!(quota, "OpenAI refused the recording (No credits left)");
    assert_eq!(
        parse_response(502, "<html>bad gateway</html>").unwrap_err(),
        "OpenAI refused the recording (HTTP 502)"
    );
    assert_eq!(
        parse_response(200, "{}").unwrap_err(),
        "OpenAI returned no transcript"
    );
    assert_eq!(parse_response(200, r#"{"text":""}"#).unwrap(), "");
}

#[tokio::test]
async fn the_route_refuses_what_it_cannot_transcribe() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let api = desktop_api_router(pool.clone(), String::new());
    let send = |content_type: &'static str, body: Vec<u8>| {
        let api = &api;
        async move {
            forward(
                api,
                "POST",
                "/api/transcribe_audio",
                Some(content_type),
                body,
            )
            .await
            .unwrap_err()
        }
    };
    assert_eq!(
        send("audio/webm", vec![1]).await,
        "add an OpenAI API key in Settings first"
    );
    update_key(&pool, key(Some(KEY))).await.unwrap();
    assert_eq!(send("audio/webm", vec![]).await, "the recording is empty");
    assert!(send("text/plain", vec![1]).await.contains("not supported"));
    let oversized = send("audio/webm", vec![0; RECORDING_SIZE_LIMIT + 1]).await;
    assert!(oversized.contains("length limit exceeded"), "{oversized}");

    // A port nothing listens on.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    drop(listener);
    let unreachable = transcribe_with(&pool, &url, "audio/mp4", &[1])
        .await
        .unwrap_err();
    assert!(
        unreachable.starts_with("couldn't reach OpenAI: "),
        "{unreachable}"
    );
    drop_test_schema(pool, schema).await;
}
