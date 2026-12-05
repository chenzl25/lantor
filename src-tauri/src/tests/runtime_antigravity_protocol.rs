use serde_json::json;

use super::{
    acp_cancel_notification, acp_config_option_state, acp_initialize_request, acp_is_auth_error,
    acp_is_network_error, acp_message_text_delta, acp_prompt_request, acp_prompt_result,
    acp_response_id, acp_session_id, acp_session_new_request, acp_session_resume_request,
    acp_set_config_option_request, acp_thought_delta, acp_tool_call_failed, acp_tool_call_started,
    acp_unattended_server_request_response, acp_usage_update_context_tokens, agy_command_text,
    agy_model_and_effort, AcpPromptResult, AcpToolActivity, ACP_AUTH_REQUIRED_CODE,
};
use crate::usage::RunUsage;

const SESSION: &str = "7faa23ee-10ed-4ea4-bacd-b8f22c7d4069";

#[test]
fn acp_request_builders_encode_expected_jsonrpc_envelopes() {
    let init = acp_initialize_request(1);
    assert_eq!(init["jsonrpc"], "2.0");
    assert_eq!(init["id"], 1);
    assert_eq!(init["method"], "initialize");
    assert_eq!(init["params"]["protocolVersion"], 1);

    let created = acp_session_new_request(2, "/tmp/agent", "You are @Neon.");
    assert_eq!(created["method"], "session/new");
    assert_eq!(created["params"]["cwd"], "/tmp/agent");
    assert_eq!(
        created["params"]["_meta"]["antigravity"]["systemPrompt"]["append"],
        "You are @Neon."
    );

    let resumed = acp_session_resume_request(3, SESSION, "/tmp/agent", "You are @Neon.");
    assert_eq!(resumed["method"], "session/resume");
    assert_eq!(resumed["params"]["sessionId"], SESSION);
    assert_eq!(
        resumed["params"]["_meta"]["antigravity"]["systemPrompt"]["append"],
        "You are @Neon."
    );

    let config = acp_set_config_option_request(4, SESSION, "model", "gemini-4-neon");
    assert_eq!(
        config,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "session/set_config_option",
            "params": {
                "sessionId": SESSION,
                "configId": "model",
                "value": "gemini-4-neon"
            }
        })
    );

    let prompt = acp_prompt_request(5, SESSION, "hello");
    assert_eq!(
        prompt,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "session/prompt",
            "params": {
                "sessionId": SESSION,
                "prompt": [{ "type": "text", "text": "hello" }]
            }
        })
    );

    assert_eq!(
        acp_cancel_notification(SESSION),
        json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": SESSION }
        })
    );
}

#[test]
fn model_and_effort_split_legacy_suffixes_and_format_command_text() {
    assert_eq!(
        agy_model_and_effort("gemini-4-neon", "xhigh"),
        ("gemini-4-neon".to_owned(), "xhigh".to_owned())
    );
    assert_eq!(
        agy_model_and_effort("gemini-4-neon-xhigh", ""),
        ("gemini-4-neon".to_owned(), "xhigh".to_owned())
    );
    assert_eq!(
        agy_model_and_effort("gemini-4-neon-xhigh", "low"),
        ("gemini-4-neon".to_owned(), "low".to_owned())
    );
    assert_eq!(
        agy_model_and_effort("gemini-pro-orchestrator", ""),
        ("gemini-pro-orchestrator".to_owned(), String::new())
    );
    assert_eq!(
        agy_command_text("gemini-4-neon", "xhigh"),
        "agy acp --stdio --dangerously-skip-permissions [model=gemini-4-neon] [thought_level=xhigh]"
    );
    assert_eq!(
        agy_command_text("gemini-pro-orchestrator", ""),
        "agy acp --stdio --dangerously-skip-permissions [model=gemini-pro-orchestrator]"
    );
}

#[test]
fn session_id_and_config_options_parse_from_acp_responses() {
    let response = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "result": {
            "sessionId": SESSION,
            "configOptions": [
                { "id": "model", "currentValue": "gemini-4-carbon" },
                { "id": "thought_level", "currentValue": "medium" }
            ]
        }
    });
    assert_eq!(acp_response_id(&response), Some(2));
    assert_eq!(acp_session_id(&response), Some(SESSION));
    assert_eq!(
        acp_config_option_state(&response, "model"),
        Some(Some("gemini-4-carbon"))
    );
    assert_eq!(
        acp_config_option_state(&response, "thought_level"),
        Some(Some("medium"))
    );
    assert_eq!(acp_config_option_state(&response, "missing"), None);

    // Server-to-client requests carry both `id` and `method` and are not responses.
    let server_request =
        json!({ "jsonrpc": "2.0", "id": 9, "method": "session/request_permission" });
    assert_eq!(acp_response_id(&server_request), None);
}

#[test]
fn message_and_thought_chunks_extract_incremental_text() {
    let message = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "The logs are clean." }
            }
        }
    });
    assert_eq!(
        acp_message_text_delta(&message),
        Some("The logs are clean.")
    );
    assert_eq!(acp_thought_delta(&message), None);

    let thought = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "Checking diff" }
            }
        }
    });
    assert_eq!(acp_thought_delta(&thought), Some("Checking diff"));
    assert_eq!(acp_message_text_delta(&thought), None);
}

#[test]
fn usage_update_reports_positive_context_tokens_and_ignores_zero() {
    let initial = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": { "sessionUpdate": "usage_update", "used": 0, "size": 1048576 }
        }
    });
    assert_eq!(acp_usage_update_context_tokens(&initial), None);

    let active = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": { "sessionUpdate": "usage_update", "used": 14424, "size": 1048576 }
        }
    });
    assert_eq!(acp_usage_update_context_tokens(&active), Some(14424));
}

#[test]
fn tool_calls_and_failures_map_to_rich_activities() {
    let run_cmd = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_1",
                "name": "run_command",
                "kind": "execute",
                "title": "cargo test",
                "args": { "CommandLine": "cargo test --quiet" }
            }
        }
    });
    assert_eq!(
        acp_tool_call_started(&run_cmd),
        Some(AcpToolActivity {
            tool_call_id: Some("call_1".to_owned()),
            kind: "command",
            title: "Running command",
            detail: "cargo test --quiet".to_owned(),
        })
    );

    let edit = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_2",
                "name": "edit_file",
                "kind": "edit",
                "args": { "Path": "/tmp/agent/a.rs" }
            }
        }
    });
    assert_eq!(
        acp_tool_call_started(&edit),
        Some(AcpToolActivity {
            tool_call_id: Some("call_2".to_owned()),
            kind: "file_edit",
            title: "Editing file",
            detail: "/tmp/agent/a.rs".to_owned(),
        })
    );

    let read = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_3",
                "name": "read_file",
                "kind": "read",
                "args": { "Path": "/tmp/agent/README.md" }
            }
        }
    });
    assert_eq!(
        acp_tool_call_started(&read),
        Some(AcpToolActivity {
            tool_call_id: Some("call_3".to_owned()),
            kind: "tools",
            title: "Reading file",
            detail: "/tmp/agent/README.md".to_owned(),
        })
    );

    let failed = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_3",
                "name": "read_file",
                "title": "read_file",
                "status": "failed",
                "rawOutput": { "error": "file does not exist" }
            }
        }
    });
    assert_eq!(
        acp_tool_call_failed(&failed),
        Some((
            "Tool failed: read_file".to_owned(),
            "file does not exist".to_owned()
        ))
    );
}

#[test]
fn prompt_result_records_exact_per_turn_usage_without_double_counting_thoughts() {
    // Verified live: `outputTokens` already includes `thoughtTokens`
    // (13268 + 140 == 13408 == totalTokens).
    let ok = json!({
        "jsonrpc": "2.0",
        "id": 10,
        "result": {
            "stopReason": "end_turn",
            "usage": {
                "inputTokens": 13268,
                "outputTokens": 140,
                "cachedReadTokens": 11244,
                "cachedWriteTokens": 0,
                "thoughtTokens": 139,
                "totalTokens": 24652
            }
        }
    });
    assert_eq!(
        acp_prompt_result(&ok),
        Some(AcpPromptResult {
            cancelled: false,
            usage: Some(RunUsage {
                input_tokens: 13268,
                cached_input_tokens: 11244,
                cache_write_tokens: 0,
                output_tokens: 140,
            }),
            error: None,
        })
    );

    let cancelled = json!({
        "jsonrpc": "2.0",
        "id": 11,
        "result": {
            "stopReason": "cancelled",
            "usage": { "inputTokens": 2511, "outputTokens": 46, "cachedReadTokens": 11210 }
        }
    });
    assert_eq!(
        acp_prompt_result(&cancelled),
        Some(AcpPromptResult {
            cancelled: true,
            usage: Some(RunUsage {
                input_tokens: 2511,
                cached_input_tokens: 11210,
                cache_write_tokens: 0,
                output_tokens: 46,
            }),
            error: None,
        })
    );

    let auth_err = json!({
        "jsonrpc": "2.0",
        "id": 12,
        "error": { "code": ACP_AUTH_REQUIRED_CODE, "message": "Authentication required" }
    });
    assert_eq!(
        acp_prompt_result(&auth_err),
        Some(AcpPromptResult {
            cancelled: false,
            usage: None,
            error: Some((ACP_AUTH_REQUIRED_CODE, "Authentication required".to_owned())),
        })
    );
}

#[test]
fn auth_and_network_error_classification_separate_transient_and_login_failures() {
    assert!(acp_is_auth_error(ACP_AUTH_REQUIRED_CODE, "anything"));
    assert!(acp_is_auth_error(
        -32603,
        "You are not logged into Antigravity."
    ));
    assert!(!acp_is_auth_error(-32603, "connection reset by peer"));

    assert!(acp_is_network_error("API error: connection reset by peer"));
    assert!(acp_is_network_error("stream disconnected unexpectedly"));
    assert!(!acp_is_network_error("Authentication required"));
    assert!(!acp_is_network_error("invalid model selection"));
}

#[test]
fn unattended_server_requests_receive_clean_jsonrpc_responses() {
    let permission = json!({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "session/request_permission",
        "params": {
            "options": [
                { "optionId": "deny", "kind": "reject_once" },
                { "optionId": "allow", "kind": "allow_once" }
            ]
        }
    });
    assert_eq!(
        acp_unattended_server_request_response(&permission),
        Some(json!({
            "jsonrpc": "2.0",
            "id": 7,
            "result": { "outcome": { "outcome": "selected", "optionId": "allow" } }
        }))
    );

    let unknown = json!({
        "jsonrpc": "2.0",
        "id": "req-1",
        "method": "fs/read_text_file",
        "params": {}
    });
    let reply = acp_unattended_server_request_response(&unknown).expect("error reply");
    assert_eq!(reply["id"], "req-1");
    assert_eq!(reply["error"]["code"], -32601);
}
