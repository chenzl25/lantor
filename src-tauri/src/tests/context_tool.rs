use super::{
    agent_context_agent_inspect, agent_context_attachment_info, agent_context_github_sync,
    agent_context_history_read, agent_context_inbox_archive, agent_context_inbox_list,
    agent_context_inbox_read, agent_context_memory_read, agent_context_message_read,
    agent_context_message_search, agent_context_run_read, agent_context_wiki_log,
    agent_context_wiki_read, agent_context_wiki_write, agent_context_workspace_info,
    agent_context_workspace_list, decision_list_for_agent, decision_request_for_agent,
    decision_withdraw_for_agent, github_rereview_for_agent_with_loader,
    github_review_task_for_agent_with_loader, reminder_cancel_for_agent, reminder_create_for_agent,
    reminder_list_for_agent, render_agent_context_github_sync, short_id,
};
use crate::channels::{add_agent_to_channel, open_dm_with_agent_in_pool};
use crate::events::activity::record_agent_activity;
use crate::github::{GithubPullRequestDetail, GithubReviewAttentionRefreshResult};
use crate::message_store::send_owner_message_in_pool;
use crate::models::AttachmentUpload;
use crate::task_store::load_tasks;
use crate::test_support::{drop_test_schema, insert_test_agent, insert_test_channel, test_pool};
use crate::text::read_compact_memory_file;
use sqlx::SqlitePool;
use uuid::Uuid;

#[test]
fn github_sync_result_is_machine_readable() {
    let channel_id = Uuid::new_v4();
    let output = render_agent_context_github_sync(
        "#github-tools",
        &GithubReviewAttentionRefreshResult {
            channel_id,
            repository: "acme/stream".to_owned(),
            review_login: "octocat".to_owned(),
            review_request_count: 3,
            new_unread_count: 2,
            unread_count: 2,
            baseline_established: false,
        },
    )
    .expect("render GitHub sync result");
    let value: serde_json::Value = serde_json::from_str(&output).expect("parse GitHub sync JSON");
    assert_eq!(value["channel"], "#github-tools");
    assert_eq!(value["channel_id"], channel_id.to_string());
    assert_eq!(value["repository"], "acme/stream");
    assert_eq!(value["review_requests"], 3);
    assert_eq!(value["new_unread"], 2);
    assert_eq!(value["unread"], 2);
    assert_eq!(value["baseline_established"], false);
}

#[tokio::test]
async fn github_sync_requires_a_bound_channel() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        insert_test_channel(&pool, "github-tools-unbound").await?;
        let error = agent_context_github_sync(
            &pool,
            &[
                "github-sync".to_owned(),
                "--channel".to_owned(),
                "#github-tools-unbound".to_owned(),
            ],
        )
        .await
        .expect_err("unbound channel should fail before invoking GitHub");
        assert_eq!(error, "channel has no GitHub repository binding");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[test]
fn compact_memory_read_preserves_bounded_head_and_tail() {
    let path = std::env::temp_dir().join(format!("lantor-memory-edge-{}.md", Uuid::new_v4()));
    let body = format!("HEAD-{}\nTAIL", "middle🙂".repeat(20_000));
    std::fs::write(&path, &body).unwrap();
    let file_size = std::fs::metadata(&path).unwrap().len();

    let compacted = read_compact_memory_file(&path, file_size, 120).unwrap();
    let _ = std::fs::remove_file(path);

    assert!(compacted.starts_with("HEAD-"));
    assert!(compacted.contains("omitted the middle"));
    assert!(compacted.ends_with("TAIL"));
    assert!(compacted.chars().count() < 300);
}

#[tokio::test]
async fn agent_context_tool_reads_thread_history_and_searches_messages() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let channel_id = insert_test_channel(&pool, "context-tools").await?;
        let root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'root message with needle', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            r#"
            insert into messages (channel_id, thread_root_id, sender_name, sender_role, body, is_task)
            values ($1, $2, 'agent', 'agent', 'reply inside thread', false),
                   ($1, null, 'Dylan', 'owner', 'separate root message', false)
            "#,
        )
        .bind(channel_id)
        .bind(root_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let history_args = vec![
            "history-read".to_owned(),
            "--target".to_owned(),
            format!("#context-tools:{}", short_id(root_id)),
            "--limit".to_owned(),
            "10".to_owned(),
        ];
        let history = agent_context_history_read(&pool, &history_args).await?;
        assert!(history.contains("root message with needle"));
        assert!(history.contains("reply inside thread"));
        assert!(history.contains("[target=#context-tools:"));
        assert!(history.contains(" type=owner] Dylan: root message with needle"));
        assert!(!history.contains("separate root message"));

        let search_args = vec![
            "message-search".to_owned(),
            "--query".to_owned(),
            "needle".to_owned(),
            "--target".to_owned(),
            "#context-tools".to_owned(),
        ];
        let search = agent_context_message_search(&pool, &search_args).await?;
        assert!(search.contains("root message with needle"));
        assert!(search.contains("[target=#context-tools msg="));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn truncated_message_rows_point_at_message_read_for_the_full_text() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let channel_id = insert_test_channel(&pool, "long-messages").await?;
        let body = format!("opening line\n{}\nthe hidden middle fact\n{}\nclosing line", "a".repeat(3_000), "b".repeat(3_000));
        let root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', $2, false)
            returning id
            "#,
        )
        .bind(channel_id)
        .bind(&body)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            r#"
            insert into messages (channel_id, thread_root_id, sender_name, sender_role, body, is_task)
            values ($1, $2, 'agent', 'agent', 'short reply', false)
            "#,
        )
        .bind(channel_id)
        .bind(root_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let history = agent_context_history_read(
            &pool,
            &["history-read".to_owned(), "--target".to_owned(), "#long-messages".to_owned()],
        )
        .await?;
        assert!(!history.contains("the hidden middle fact"));
        assert!(history.contains(&format!(
            "here; message-read --message-id {} prints the full message",
            short_id(root_id)
        )));

        let read = agent_context_message_read(
            &pool,
            &[
                "message-read".to_owned(),
                "--message-id".to_owned(),
                format!("msg={}", short_id(root_id)),
            ],
        )
        .await?;
        assert!(read.contains(&format!("Lantor message {root_id}")));
        assert!(read.contains("target=#long-messages"));
        assert!(read.contains("sender=Dylan type=owner"));
        assert!(read.contains("thread_replies=1"));
        assert!(read.contains(&format!("body ({} chars):", body.chars().count())));
        assert!(read.contains("opening line\n"));
        assert!(read.contains("the hidden middle fact"));
        assert!(read.contains("closing line"));

        let capped = agent_context_message_read(
            &pool,
            &[
                "message-read".to_owned(),
                "--message-id".to_owned(),
                root_id.to_string(),
                "--max-chars".to_owned(),
                "100".to_owned(),
            ],
        )
        .await?;
        assert!(!capped.contains("the hidden middle fact"));
        assert!(capped.contains("pass a larger --max-chars"));

        let missing = agent_context_message_read(
            &pool,
            &["message-read".to_owned(), "--message-id".to_owned(), "00000000".to_owned()],
        )
        .await;
        assert!(missing.unwrap_err().contains("no message matches"));
        let malformed = agent_context_message_read(
            &pool,
            &["message-read".to_owned(), "--message-id".to_owned(), "abc".to_owned()],
        )
        .await;
        assert!(malformed.unwrap_err().contains("8+ hex prefix"));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn agent_context_tool_reads_workspace_and_memory() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let workspace = std::env::temp_dir().join(format!("lantor-workspace-tool-{}", Uuid::new_v4()));
    let result: Result<(), String> = async {
        std::fs::create_dir_all(workspace.join("notes")).map_err(|err| err.to_string())?;
        std::fs::write(
            workspace.join("MEMORY.md"),
            "# @workspace-agent\n\n## Role\nWorkspace-aware test agent.\n",
        )
        .map_err(|err| err.to_string())?;
        std::fs::write(workspace.join("notes").join("handoff.md"), "handoff note")
            .map_err(|err| err.to_string())?;

        let agent_id = insert_test_agent(&pool, "workspace-agent").await?;
        sqlx::query("update agents set working_directory = $2 where id = $1")
            .bind(agent_id)
            .bind(workspace.to_string_lossy().to_string())
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;

        let target_args = vec![
            "workspace-info".to_owned(),
            "--target".to_owned(),
            "@workspace-agent".to_owned(),
        ];
        let workspace_info = agent_context_workspace_info(&pool, &target_args).await?;
        assert!(workspace_info.contains("Lantor workspace for @workspace-agent"));
        assert!(workspace_info.contains("memory_exists=true"));
        assert!(workspace_info.contains("MEMORY.md"));

        let memory_args = vec![
            "memory-read".to_owned(),
            "--target".to_owned(),
            "@workspace-agent".to_owned(),
        ];
        let memory = agent_context_memory_read(&pool, &memory_args).await?;
        assert!(memory.contains("Workspace-aware test agent"));

        let list_args = vec![
            "workspace-list".to_owned(),
            "--target".to_owned(),
            "@workspace-agent".to_owned(),
            "--max-depth".to_owned(),
            "2".to_owned(),
        ];
        let listing = agent_context_workspace_list(&pool, &list_args).await?;
        assert!(listing.contains("notes/"));
        assert!(listing.contains("notes/handoff.md"));
        Ok(())
    }
    .await;
    let _ = std::fs::remove_dir_all(&workspace);
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn history_context_and_attachment_tool_expose_attachment_paths() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let channel_id = insert_test_channel(&pool, "vision-channel").await?;
        let message_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'Please inspect this screenshot', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let image_path = std::env::temp_dir().join(format!("lantor-vision-{}.png", Uuid::new_v4()));
        std::fs::write(&image_path, b"fake image bytes").map_err(|err| err.to_string())?;
        let attachment_id: Uuid = sqlx::query_scalar(
            r#"
            insert into message_attachments (
                message_id, original_name, mime_type, size_bytes, storage_path
            )
            values ($1, 'screen.png', 'image/png', 16, $2)
            returning id
            "#,
        )
        .bind(message_id)
        .bind(image_path.to_string_lossy().to_string())
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let history = agent_context_history_read(
            &pool,
            &[
                "history-read".to_owned(),
                "--target".to_owned(),
                "#vision-channel".to_owned(),
            ],
        )
        .await?;
        assert!(history.contains(&attachment_id.to_string()));
        assert!(history.contains("local_path="));
        assert!(history.contains("attachment-info"));

        let info = agent_context_attachment_info(
            &pool,
            &[
                "attachment-info".to_owned(),
                "--attachment-id".to_owned(),
                attachment_id.to_string(),
            ],
        )
        .await?;
        assert!(info.contains("mime=image/png"));
        assert!(info.contains("file_exists=true"));
        assert!(info.contains("vision_hint="));
        let _ = std::fs::remove_file(image_path);
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn agent_inspect_tool_summarizes_profile_runs_requests_and_activity() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "inspectable").await?;
        let channel_id = insert_test_channel(&pool, "inspect-channel").await?;
        sqlx::query(
            r#"
            update agents
            set display_name = 'Inspectable Agent',
                role = 'review specialist',
                description = 'Reviews work from other agents.',
                daily_budget_micros = 2500000
            where id = $1
            "#,
        )
        .bind(agent_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (
                agent_id, command, status, input_tokens, output_tokens, cost_micros
            )
            values ($1, 'codex app-server', 'complete', 100, 20, 500)
            returning id
            "#,
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            r#"
            insert into agent_work_items (agent_id, channel_id, title, context, status, source_kind)
            values ($1, $2, 'Review implementation', 'context', 'done', 'collaboration')
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        record_agent_activity(
            &pool,
            Some(agent_id),
            Some(run_id),
            "thinking",
            "Reading recent context",
            "{}".to_owned(),
        )
        .await?;

        let output = agent_context_agent_inspect(
            &pool,
            &[
                "agent-inspect".to_owned(),
                "--target".to_owned(),
                "@inspectable".to_owned(),
            ],
        )
        .await?;
        assert!(output.contains("Agent @inspectable"));
        assert!(output.contains("display_name=Inspectable Agent"));
        assert!(output.contains("role=review specialist"));
        assert!(output.contains("recent_runs:"));
        assert!(output.contains("recent_requests:"));
        assert!(output.contains("recent_activity:"));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn run_read_tool_exposes_previous_run_context_on_demand() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "run-reader").await?;
        let channel_id = insert_test_channel(&pool, "run-read-channel").await?;
        let thread_root_id: Uuid = sqlx::query_scalar(
            r#"
            insert into messages (channel_id, sender_name, sender_role, body, is_task)
            values ($1, 'Dylan', 'owner', 'thread root for run-read', false)
            returning id
            "#,
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let work_item_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_work_items (
                agent_id, channel_id, thread_root_id, title, context, status, source_kind
            )
            values ($1, $2, $3, 'Continue rotated work', 'Previous work item context', 'done', 'inbox_wake')
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(channel_id)
        .bind(thread_root_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id: Uuid = sqlx::query_scalar(
            r#"
            insert into agent_runs (
                agent_id, work_item_id, command, working_directory, status, log,
                input_tokens, output_tokens, cost_micros, stopped_at
            )
            values (
                $1, $2, 'codex app-server', '/tmp/lantor-run-read', 'done',
                '[codex] did useful work\n[thinking] next step is cargo test\n',
                190000, 1200, 12345, strftime('%Y-%m-%dT%H:%M:%f+00:00','now')
            )
            returning id
            "#,
        )
        .bind(agent_id)
        .bind(work_item_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query(
            r#"
            insert into messages (
                channel_id, thread_root_id, sender_agent_id, sender_name, sender_role,
                body, delivery_state, stream_key
            )
            values ($1, $2, $3, 'run-reader', 'agent', 'Visible reply from previous run', 'complete', $4)
            "#,
        )
        .bind(channel_id)
        .bind(thread_root_id)
        .bind(agent_id)
        .bind(format!("{run_id}:item-1"))
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        record_agent_activity(
            &pool,
            Some(agent_id),
            Some(run_id),
            "command",
            "Running verification",
            "cargo test".to_owned(),
        )
        .await?;

        let output = agent_context_run_read(
            &pool,
            &[
                "run-read".to_owned(),
                "--target".to_owned(),
                "@run-reader".to_owned(),
                "--run-id".to_owned(),
                short_id(run_id),
                "--log-limit".to_owned(),
                "2000".to_owned(),
            ],
        )
        .await?;

        assert!(output.contains("Lantor run"));
        assert!(output.contains("run_id="));
        assert!(output.contains("tokens=190000/1200"));
        assert!(output.contains("Continue rotated work"));
        assert!(output.contains("Previous work item context"));
        assert!(output.contains("history-read"));
        assert!(output.contains("Visible reply from previous run"));
        assert!(output.contains("Running verification"));
        assert!(output.contains("next step is cargo test"));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn agent_context_inbox_tools_list_read_and_archive_items() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "inbox-tool").await?;
        let dm_channel_id = Uuid::parse_str(&open_dm_with_agent_in_pool(&pool, agent_id).await?)
            .map_err(|err| err.to_string())?;
        let message = send_owner_message_in_pool(
            &pool,
            None,
            dm_channel_id,
            None,
            "please inspect inbox tools",
            false,
            vec![AttachmentUpload {
                original_name: "inbox.txt".to_owned(),
                mime_type: "text/plain".to_owned(),
                bytes: b"inbox context".to_vec(),
                staged: None,
                source_path: None,
            }],
        )
        .await?;
        let attachment_id = message
            .attachments
            .first()
            .ok_or_else(|| "expected inbox attachment".to_owned())?
            .id;
        let inbox_id: Uuid = sqlx::query_scalar(
            "select id from agent_inbox_items where agent_id = $1 and kind = 'dm'",
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let list = agent_context_inbox_list(
            &pool,
            &[
                "inbox-list".to_owned(),
                "--target".to_owned(),
                "@inbox-tool".to_owned(),
                "--state".to_owned(),
                "active".to_owned(),
            ],
        )
        .await?;
        assert!(list.contains("Lantor inbox for @inbox-tool"));
        assert!(list.contains("kind=dm"));
        assert!(list.contains("please inspect inbox tools"));

        let read = agent_context_inbox_read(
            &pool,
            &[
                "inbox-read".to_owned(),
                "--target".to_owned(),
                "@inbox-tool".to_owned(),
                "--inbox-id".to_owned(),
                short_id(inbox_id),
            ],
        )
        .await?;
        assert!(read.contains("source_message:"));
        assert!(read.contains("please inspect inbox tools"));
        assert!(read.contains(&attachment_id.to_string()));
        assert!(read.contains("inbox.txt"));
        assert!(read.contains("attachment-info"));
        assert!(read.contains(&format!("--target \"{dm_channel_id}")));
        assert!(!read.contains("--target \"dm:"));
        assert!(
            read.contains("archive_note=linked work-item inbox items are archived automatically")
        );
        assert!(!read.contains("archive_when_done="));

        let archived = agent_context_inbox_archive(
            &pool,
            &[
                "inbox-archive".to_owned(),
                "--target".to_owned(),
                "@inbox-tool".to_owned(),
                "--inbox-id".to_owned(),
                short_id(inbox_id),
            ],
        )
        .await?;
        assert!(archived.contains("Archived Lantor inbox item"));
        let state: String = sqlx::query_scalar("select state from agent_inbox_items where id = $1")
            .bind(inbox_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(state, "archived");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn wiki_tools_write_read_log_and_surface_search_matches() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        insert_test_channel(&pool, "wiki-cli").await?;

        let read_empty = agent_context_wiki_read(
            &pool,
            &[
                "wiki-read".to_owned(),
                "--channel".to_owned(),
                "#wiki-cli".to_owned(),
            ],
        )
        .await?;
        assert!(read_empty.contains("has no wiki yet"));

        let write_args = |content: &str, parent: Option<&str>| {
            let mut args = vec![
                "wiki-write".to_owned(),
                "--channel".to_owned(),
                "#wiki-cli".to_owned(),
                "--content".to_owned(),
                content.to_owned(),
                "--note".to_owned(),
                "test edit".to_owned(),
            ];
            if let Some(parent) = parent {
                args.push("--parent".to_owned());
                args.push(parent.to_owned());
            }
            args
        };

        let published =
            agent_context_wiki_write(&pool, &write_args("# Playbook\nzanzibar convention", None))
                .await?;
        assert!(published.contains("Published wiki rev"));

        // Missing --parent while a head exists must fail with the current rev.
        let missing_parent = agent_context_wiki_write(&pool, &write_args("# v2", None)).await;
        let err = missing_parent
            .err()
            .ok_or("second write without --parent must fail")?;
        assert!(err.contains("pass --parent"), "unexpected error: {err}");

        let read = agent_context_wiki_read(
            &pool,
            &[
                "wiki-read".to_owned(),
                "--channel".to_owned(),
                "#wiki-cli".to_owned(),
            ],
        )
        .await?;
        assert!(read.contains("Channel wiki for #wiki-cli"));
        assert!(read.contains("zanzibar convention"));
        assert!(read.contains("note: test edit"));
        let head_rev = read
            .lines()
            .find_map(|line| line.strip_prefix("rev ").map(|rest| rest[..8].to_owned()))
            .ok_or("wiki-read output missing rev line")?;

        let updated =
            agent_context_wiki_write(&pool, &write_args("# Playbook v2", Some(&head_rev))).await?;
        assert!(updated.contains("Published wiki rev"));

        // Reusing the stale parent must report a conflict with merge guidance.
        let conflict =
            agent_context_wiki_write(&pool, &write_args("# stale", Some(&head_rev))).await;
        let err = conflict.err().ok_or("stale parent write must conflict")?;
        assert!(err.contains("wiki head moved"), "unexpected error: {err}");

        let log = agent_context_wiki_log(
            &pool,
            &[
                "wiki-log".to_owned(),
                "--channel".to_owned(),
                "#wiki-cli".to_owned(),
            ],
        )
        .await?;
        assert!(log.contains("2 revisions"));
        assert!(log.contains("[head]"));

        // The head content is searchable; superseded content is not.
        let search = agent_context_message_search(
            &pool,
            &[
                "message-search".to_owned(),
                "--query".to_owned(),
                "Playbook".to_owned(),
                "--target".to_owned(),
                "#wiki-cli".to_owned(),
            ],
        )
        .await?;
        assert!(search.contains("Channel wiki matches (1):"));
        assert!(search.contains("[wiki target=#wiki-cli rev="));
        let stale_search = agent_context_message_search(
            &pool,
            &[
                "message-search".to_owned(),
                "--query".to_owned(),
                "zanzibar".to_owned(),
            ],
        )
        .await?;
        assert!(!stale_search.contains("Channel wiki matches"));
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

fn cli_args(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).to_owned()).collect()
}

async fn insert_running_turn(
    pool: &SqlitePool,
    agent_id: Uuid,
    channel_id: Uuid,
    thread_root_id: Uuid,
) -> Result<Uuid, String> {
    let work_item_id: Uuid = sqlx::query_scalar(
        r#"
        insert into agent_work_items (agent_id, channel_id, thread_root_id, title, status)
        values ($1, $2, $3, 'Owner question', 'running')
        returning id
        "#,
    )
    .bind(agent_id)
    .bind(channel_id)
    .bind(thread_root_id)
    .fetch_one(pool)
    .await
    .map_err(|err| err.to_string())?;
    sqlx::query_scalar(
        "insert into agent_runs (agent_id, command, status, work_item_id) values ($1, 'claude', 'running', $2) returning id",
    )
    .bind(agent_id)
    .bind(work_item_id)
    .fetch_one(pool)
    .await
    .map_err(|err| err.to_string())
}

#[tokio::test]
async fn decision_cli_posts_in_the_current_turn_lists_and_withdraws() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "decider-cli").await?;
        let channel_id = insert_test_channel(&pool, "decision-cli").await?;
        let root_id: Uuid = sqlx::query_scalar(
            "insert into messages (channel_id, sender_name, sender_role, body) values ($1, 'Dylan', 'owner', 'which menu items stay?') returning id",
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id = insert_running_turn(&pool, agent_id, channel_id, root_id).await?;

        let posted = decision_request_for_agent(
            &pool,
            agent_id,
            &cli_args(&[
                "decision-request",
                "--json",
                r#"{"title":"Which menu items stay?","context":"Usage data says most are unused.","options":[{"label":"Keep three","detail":"Drop four"},{"label":"Keep two","recommended":true},{"label":"Change nothing"}]}"#,
            ]),
        )
        .await?;
        let thread_label = format!("#decision-cli:{}", short_id(root_id));
        assert!(posted.starts_with("Posted decision card msg="), "{posted}");
        assert!(posted.contains(&thread_label), "{posted}");
        assert!(posted.contains("[a] Keep three · [b] Keep two (recommended) · [c] Change nothing"), "{posted}");
        assert!(posted.contains("decision-withdraw --message-id"), "{posted}");

        let (thread_root_id, status, message_thread): (Option<Uuid>, String, Option<Uuid>) =
            sqlx::query_as(
                r#"
                select d.thread_root_id, d.status, m.thread_root_id
                from decisions d join messages m on m.id = d.message_id
                where d.requester_agent_id = $1
                "#,
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(thread_root_id, Some(root_id));
        assert_eq!(message_thread, Some(root_id));
        assert_eq!(status, "open");
        let activity_runs: Vec<Option<Uuid>> = sqlx::query_scalar(
            "select run_id from agent_activities where agent_id = $1 and title = 'Decision requested'",
        )
        .bind(agent_id)
        .fetch_all(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(activity_runs, vec![Some(run_id)]);

        let too_few = decision_request_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-request", "--json", r#"{"title":"Only one?","options":[{"label":"Yes"}]}"#]),
        )
        .await
        .expect_err("a single option must be rejected");
        assert!(too_few.contains("at least 2 options"), "{too_few}");
        let bad_json = decision_request_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-request", "--json", "{not json"]),
        )
        .await
        .expect_err("malformed JSON must be rejected");
        assert!(bad_json.contains("invalid decision-request JSON"), "{bad_json}");

        let approval = decision_request_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-request", "--title", "Merge PR #175?", "--context", "CI is green."]),
        )
        .await?;
        assert!(approval.contains("[approve] Approve · [decline] Decline"), "{approval}");

        let first_msg = posted
            .strip_prefix("Posted decision card msg=")
            .map(|rest| rest[..8].to_owned())
            .ok_or("missing card msg id")?;
        let open = decision_list_for_agent(&pool, agent_id, &cli_args(&["decision-list"])).await?;
        assert!(open.contains("state=open, 2 shown"), "{open}");
        assert!(open.contains(&format!("[msg={first_msg} status=open")), "{open}");
        assert!(open.contains(&format!("target={thread_label}]")), "{open}");

        let withdrawn = decision_withdraw_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-withdraw", "--message-id", &first_msg, "--reason", "Settled in chat"]),
        )
        .await?;
        assert_eq!(withdrawn, format!("Withdrew decision card msg={first_msg}: Which menu items stay?"));
        let again = decision_withdraw_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-withdraw", "--message-id", &first_msg]),
        )
        .await
        .expect_err("a withdrawn card is no longer open");
        assert!(again.contains("no open decision"), "{again}");

        let open = decision_list_for_agent(&pool, agent_id, &cli_args(&["decision-list"])).await?;
        assert!(open.contains("state=open, 1 shown") && open.contains("Merge PR #175?"), "{open}");
        let all = decision_list_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-list", "--state", "all"]),
        )
        .await?;
        assert!(all.contains("status=withdrawn") && all.contains("note: Settled in chat"), "{all}");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn decision_cli_needs_a_live_turn_or_explicit_target() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "idle-decider").await?;
        insert_test_channel(&pool, "decision-target").await?;
        let args = |extra: &[&str]| {
            let mut args = cli_args(&[
                "decision-request",
                "--json",
                r#"{"title":"Ship it?","options":[{"label":"Ship"},{"label":"Wait"}]}"#,
            ]);
            args.extend(cli_args(extra));
            args
        };
        let error = decision_request_for_agent(&pool, agent_id, &args(&[]))
            .await
            .expect_err("no running turn and no target");
        assert!(error.contains("pass --target"), "{error}");

        let posted =
            decision_request_for_agent(&pool, agent_id, &args(&["--target", "#decision-target"]))
                .await?;
        assert!(posted.contains("in #decision-target: Ship it?"), "{posted}");
        let thread_root_id: Option<Uuid> = sqlx::query_scalar(
            "select thread_root_id from decisions where requester_agent_id = $1",
        )
        .bind(agent_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(thread_root_id, None);

        let conflicting = decision_request_for_agent(
            &pool,
            agent_id,
            &cli_args(&["decision-request", "--json", "{}", "--stdin"]),
        )
        .await
        .expect_err("two payload sources");
        assert!(conflicting.contains("only one of"), "{conflicting}");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn reminder_cli_returns_the_id_lists_and_cancels_by_prefix() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let agent_id = insert_test_agent(&pool, "reminder-cli").await?;
        let other_agent = insert_test_agent(&pool, "reminder-other").await?;
        let channel_id = insert_test_channel(&pool, "reminder-cli").await?;
        for agent in [agent_id, other_agent] {
            sqlx::query("insert into channel_members (channel_id, agent_id) values ($1, $2)")
                .bind(channel_id)
                .bind(agent)
                .execute(&pool)
                .await
                .map_err(|err| err.to_string())?;
        }
        let root_id: Uuid = sqlx::query_scalar(
            "insert into messages (channel_id, sender_name, sender_role, body) values ($1, 'Dylan', 'owner', 'watch CI') returning id",
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        let run_id = insert_running_turn(&pool, agent_id, channel_id, root_id).await?;

        // A loop in the current turn's thread; the output names its id.
        let created = reminder_create_for_agent(
            &pool,
            agent_id,
            &cli_args(&[
                "reminder-create",
                "--json",
                r#"{"title":"Watch CI","interval_minutes":5,"check_command":"./check.sh","check_action":"wake"}"#,
            ]),
        )
        .await?;
        let (loop_id, thread_root_id, interval): (Uuid, Option<Uuid>, Option<i64>) =
            sqlx::query_as(
                "select id, thread_root_id, interval_seconds from reminders where creator_agent_id = $1",
            )
            .bind(agent_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert!(
            created.starts_with(&format!("Created reminder {loop_id}: Watch CI")),
            "{created}"
        );
        assert!(created.contains("every 5 min"), "{created}");
        assert!(created.contains(&format!("#reminder-cli:{}", short_id(root_id))), "{created}");
        assert!(
            created.contains(&format!("reminder-cancel --reminder-id {}", short_id(loop_id))),
            "{created}"
        );
        assert_eq!(thread_root_id, Some(root_id));
        assert_eq!(interval, Some(300));
        let activity_runs: Vec<Option<Uuid>> = sqlx::query_scalar(
            "select run_id from agent_activities where agent_id = $1 and title = 'Reminder scheduled'",
        )
        .bind(agent_id)
        .fetch_all(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(activity_runs, vec![Some(run_id)]);

        // A one-off reminder elsewhere, and one of another agent.
        reminder_create_for_agent(
            &pool,
            agent_id,
            &cli_args(&[
                "reminder-create",
                "--target",
                "#reminder-cli",
                "--json",
                r#"{"title":"Check the release","when":"2099-01-01T09:00:00Z"}"#,
            ]),
        )
        .await?;
        reminder_create_for_agent(
            &pool,
            other_agent,
            &cli_args(&[
                "reminder-create",
                "--target",
                "#reminder-cli",
                "--json",
                r#"{"title":"Not yours","when":"2099-01-01T09:00:00Z"}"#,
            ]),
        )
        .await?;

        let listed = reminder_list_for_agent(&pool, agent_id, &cli_args(&["reminder-list"])).await?;
        assert_eq!(listed.lines().count(), 2, "{listed}");
        assert!(listed.contains(&format!("{loop_id} [scheduled] Watch CI: every 5 min")), "{listed}");
        assert!(listed.contains("Check the release: once, next 2099-01-01T09:00:00+00:00 in #reminder-cli"), "{listed}");
        assert!(!listed.contains("Not yours"), "{listed}");

        // The printed short id cancels it, with or without dashes.
        let hyphenated = loop_id.to_string();
        let cancelled = reminder_cancel_for_agent(
            &pool,
            agent_id,
            &cli_args(&["reminder-cancel", "--reminder-id", &hyphenated[..13]]),
        )
        .await?;
        assert_eq!(cancelled, format!("Cancelled reminder {loop_id}: Watch CI"));
        let status: String = sqlx::query_scalar("select status from reminders where id = $1")
            .bind(loop_id)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert_eq!(status, "cancelled");
        let again = reminder_cancel_for_agent(
            &pool,
            agent_id,
            &cli_args(&["reminder-cancel", "--reminder-id", &short_id(loop_id)]),
        )
        .await
        .unwrap_err();
        assert!(again.contains("no active reminder of yours matches"), "{again}");

        // Another agent's reminder cannot be named.
        let foreign: Uuid =
            sqlx::query_scalar("select id from reminders where creator_agent_id = $1")
                .bind(other_agent)
                .fetch_one(&pool)
                .await
                .map_err(|err| err.to_string())?;
        let refused = reminder_cancel_for_agent(
            &pool,
            agent_id,
            &cli_args(&["reminder-cancel", "--reminder-id", &foreign.to_string()]),
        )
        .await
        .unwrap_err();
        assert!(refused.contains("no active reminder of yours matches"), "{refused}");

        let all = reminder_list_for_agent(&pool, agent_id, &cli_args(&["reminder-list", "--state", "all"])).await?;
        assert!(all.contains(&format!("{loop_id} [cancelled] Watch CI")), "{all}");

        let missing = reminder_create_for_agent(&pool, agent_id, &cli_args(&["reminder-create"]))
            .await
            .unwrap_err();
        assert!(missing.contains("needs a JSON payload"), "{missing}");
        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}

#[tokio::test]
async fn github_review_task_links_to_github_tab_and_supports_rereview() {
    let Some((pool, schema)) = test_pool().await else {
        return;
    };
    let result: Result<(), String> = async {
        let channel_id = insert_test_channel(&pool, "vllm-review-cli").await?;
        let unbound_channel_id = insert_test_channel(&pool, "vllm-review-unbound").await?;
        let agent_id = insert_test_agent(&pool, "TheoReviewCli").await?;
        let other_agent_id = insert_test_agent(&pool, "OutsiderCli").await?;
        add_agent_to_channel(&pool, channel_id, agent_id).await?;
        add_agent_to_channel(&pool, unbound_channel_id, agent_id).await?;

        sqlx::query(
            r#"
            insert into channel_github_repositories (
                channel_id, repository_id, name_with_owner, url, local_path,
                account_login, review_login
            )
            values ($1, 'repo-vllm-cli', 'vllm-project/vllm', 'https://github.com/vllm-project/vllm', '/tmp/vllm', 'chenzl25', 'chenzl25')
            "#,
        )
        .bind(channel_id)
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;

        let sample_pr = |number: i64, state: &str, sha: &str, title: &str| -> GithubPullRequestDetail {
            serde_json::from_value(serde_json::json!({
                "number": number,
                "title": title,
                "url": format!("https://github.com/vllm-project/vllm/pull/{number}"),
                "state": state,
                "headRefOid": sha,
                "baseRefName": "main",
                "author": { "login": "contributor" },
                "isDraft": false,
                "updatedAt": "2026-12-22T05:00:00Z"
            }))
            .expect("valid PR detail JSON")
        };

        // Non-member agents cannot create review tasks in another channel.
        let non_member_err = github_review_task_for_agent_with_loader(
            &pool,
            Some(other_agent_id),
            &cli_args(&["review-task", "--channel", "#vllm-review-cli", "--pr", "76243"]),
            |_, _| async { unreachable!("must fail membership check before GitHub lookup") },
        )
        .await
        .unwrap_err();
        assert!(non_member_err.contains("is not a member of #vllm-review-cli"), "{non_member_err}");

        // Unbound channel fails before calling GitHub.
        let unbound_err = github_review_task_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["review-task", "--channel", "#vllm-review-unbound", "--pr", "76243"]),
            |_, _| async { unreachable!("must fail binding check before GitHub lookup") },
        )
        .await
        .unwrap_err();
        assert_eq!(unbound_err, "channel has no GitHub repository binding");

        // Invalid PR numbers are rejected.
        let bad_pr_err = github_review_task_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["review-task", "--channel", "#vllm-review-cli", "--pr", "0"]),
            |_, _| async { unreachable!() },
        )
        .await
        .unwrap_err();
        assert_eq!(bad_pr_err, "pull request number must be positive");

        // Default mode creates a native linked review task and dispatches it.
        let pr_76243 = sample_pr(76243, "OPEN", "9ad6871986a40dc73a2cd9bfa7799e0cda28e1ca", "Media retries");
        let output = github_review_task_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["review-task", "--channel", "#vllm-review-cli", "--pr", "#76243"]),
            move |_, _| async move { Ok(pr_76243) },
        )
        .await?;
        let created_json: serde_json::Value =
            serde_json::from_str(&output).map_err(|err| err.to_string())?;
        assert_eq!(created_json["created"], true);
        assert_eq!(created_json["dispatched"], true);
        assert_eq!(created_json["pull_number"], 76243);
        assert_eq!(created_json["repository"], "vllm-project/vllm");
        assert_eq!(created_json["head_sha"], "9ad6871986a40dc73a2cd9bfa7799e0cda28e1ca");
        let task_id_1 = Uuid::parse_str(created_json["task_id"].as_str().unwrap())
            .map_err(|err| err.to_string())?;
        let thread_1 = Uuid::parse_str(created_json["thread_root_id"].as_str().unwrap())
            .map_err(|err| err.to_string())?;

        // Loaded task exposes github_url so the thread card renders "PR #76243 in GitHub tab".
        let tasks = load_tasks(&pool).await?;
        let task_1 = tasks
            .iter()
            .find(|task| task.id == task_id_1)
            .ok_or("created task missing from load_tasks")?;
        assert_eq!(
            task_1.github_url.as_deref(),
            Some("https://github.com/vllm-project/vllm/pull/76243")
        );
        let cached_rows: i64 = sqlx::query_scalar(
            "select count(*) from github_review_request_cache where channel_id = $1 and pull_number = 76243",
        )
        .bind(channel_id)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(cached_rows, 1);
        let dispatched_items: i64 = sqlx::query_scalar(
            "select count(*) from agent_inbox_items where agent_id = $1 and task_id = $2 and kind = 'task_assigned'",
        )
        .bind(agent_id)
        .bind(task_id_1)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(dispatched_items, 1);

        // Second call is idempotent and does not call GitHub or dispatch again.
        let repeat = github_review_task_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["review-task", "--channel", "#vllm-review-cli", "--pr", "76243"]),
            |_, _| async { unreachable!("existing review task must return without fetching PR") },
        )
        .await?;
        let repeat_json: serde_json::Value =
            serde_json::from_str(&repeat).map_err(|err| err.to_string())?;
        assert_eq!(repeat_json["created"], false);
        assert_eq!(repeat_json["dispatched"], false);
        assert_eq!(repeat_json["task_id"], task_id_1.to_string());
        assert_eq!(repeat_json["thread_root_id"], thread_1.to_string());

        // --no-dispatch links the thread and records focus without queuing a work item.
        let pr_76430 = sample_pr(76430, "OPEN", "8e19154e55ddd510131eaee2a2457b46d8a0484a", "Weight versions");
        let inline = github_review_task_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&[
                "review-task",
                "--channel",
                "#vllm-review-cli",
                "--pr",
                "76430",
                "--focus",
                "Check GrpcLlm stop-string truncation",
                "--no-dispatch",
            ]),
            move |_, _| async move { Ok(pr_76430) },
        )
        .await?;
        let inline_json: serde_json::Value =
            serde_json::from_str(&inline).map_err(|err| err.to_string())?;
        assert_eq!(inline_json["created"], true);
        assert_eq!(inline_json["dispatched"], false);
        let task_id_2 = Uuid::parse_str(inline_json["task_id"].as_str().unwrap())
            .map_err(|err| err.to_string())?;
        let thread_2 = Uuid::parse_str(inline_json["thread_root_id"].as_str().unwrap())
            .map_err(|err| err.to_string())?;
        let no_dispatch_items: i64 = sqlx::query_scalar(
            "select count(*) from agent_inbox_items where agent_id = $1 and task_id = $2",
        )
        .bind(agent_id)
        .bind(task_id_2)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(no_dispatch_items, 0);
        let root_body: String = sqlx::query_scalar("select body from messages where id = $1")
            .bind(thread_2)
            .fetch_one(&pool)
            .await
            .map_err(|err| err.to_string())?;
        assert!(root_body.contains("Focus: Check GrpcLlm stop-string truncation"), "{root_body}");

        // Closed PR is rejected before creating a task.
        let closed_pr = sample_pr(99999, "CLOSED", "deadbeef", "Closed PR");
        let closed_err = github_review_task_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["review-task", "--channel", "#vllm-review-cli", "--pr", "99999"]),
            move |_, _| async move { Ok(closed_pr) },
        )
        .await
        .unwrap_err();
        assert_eq!(closed_err, "pull request is no longer open");

        // github rereview re-anchors head_sha and respects --no-dispatch.
        let pr_76430_v2 = sample_pr(76430, "OPEN", "1111222233334444555566667777888899990000", "Weight versions");
        let rereview_no_dispatch = github_rereview_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&[
                "rereview",
                "--channel",
                "#vllm-review-cli",
                "--pr",
                "76430",
                "--no-dispatch",
            ]),
            move |_, _, _| async move { Ok((pr_76430_v2, Some(2))) },
        )
        .await?;
        let rr_json: serde_json::Value =
            serde_json::from_str(&rereview_no_dispatch).map_err(|err| err.to_string())?;
        assert_eq!(rr_json["previous_head_sha"], "8e19154e55ddd510131eaee2a2457b46d8a0484a");
        assert_eq!(rr_json["head_sha"], "1111222233334444555566667777888899990000");
        assert_eq!(rr_json["commits_ahead"], 2);
        assert_eq!(rr_json["dispatched"], false);
        let anchored_sha: String = sqlx::query_scalar(
            "select head_sha from github_resource_threads where task_id = $1",
        )
        .bind(task_id_2)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(anchored_sha, "1111222233334444555566667777888899990000");
        let still_zero_items: i64 = sqlx::query_scalar(
            "select count(*) from agent_inbox_items where agent_id = $1 and task_id = $2",
        )
        .bind(agent_id)
        .bind(task_id_2)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(still_zero_items, 0);

        // Re-reviewing the same head again fails cleanly.
        let pr_76430_same = sample_pr(76430, "OPEN", "1111222233334444555566667777888899990000", "Weight versions");
        let same_head_err = github_rereview_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["rereview", "--channel", "#vllm-review-cli", "--pr", "76430"]),
            move |_, _, _| async move { Ok((pr_76430_same, Some(0))) },
        )
        .await
        .unwrap_err();
        assert_eq!(same_head_err, "review task already anchors the current pull request head");

        // Re-review with default dispatch queues a follow-up inbox item.
        let pr_76243_v2 = sample_pr(76243, "OPEN", "aaaabbbbccccddddeeeeffff0000111122223333", "Media retries");
        let rereview_dispatched = github_rereview_for_agent_with_loader(
            &pool,
            Some(agent_id),
            &cli_args(&["rereview", "--channel", "#vllm-review-cli", "--pr", "76243"]),
            move |_, _, _| async move { Ok((pr_76243_v2, Some(1))) },
        )
        .await?;
        let rr2_json: serde_json::Value =
            serde_json::from_str(&rereview_dispatched).map_err(|err| err.to_string())?;
        assert_eq!(rr2_json["dispatched"], true);
        let total_items_1: i64 = sqlx::query_scalar(
            "select count(*) from agent_inbox_items where agent_id = $1 and task_id = $2",
        )
        .bind(agent_id)
        .bind(task_id_1)
        .fetch_one(&pool)
        .await
        .map_err(|err| err.to_string())?;
        assert_eq!(total_items_1, 2);

        Ok(())
    }
    .await;
    drop_test_schema(pool, schema).await;
    assert!(result.is_ok(), "{:?}", result.err());
}
