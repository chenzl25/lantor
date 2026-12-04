#[tokio::test]
async fn run_log_archive_survives_database_tail_truncation() {
    use crate::test_support::{drop_test_schema, insert_test_agent, test_pool};
    let (pool, database) = test_pool().await.expect("SQLite fixture must initialize");
    let agent = insert_test_agent(&pool, "run-log-test").await.unwrap();
    let run: uuid::Uuid = sqlx::query_scalar("insert into agent_runs (agent_id, command, status) values ($1, 'claude', 'running') returning id")
        .bind(agent).fetch_one(&pool).await.unwrap();
    let first = format!("[claude] first delta\n{}\n", "正文🦀".repeat(12000));
    let last = "[claude] complete result\n";
    super::append_run_log(&pool, run, first.clone())
        .await
        .unwrap();
    super::append_run_log(&pool, run, last.to_owned())
        .await
        .unwrap();
    let tail: String = sqlx::query_scalar("select log from agent_runs where id=$1")
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(tail.chars().count(), 20000);
    assert!(!tail.contains("first delta"));
    assert!(tail.ends_with(last));
    let directory = std::path::Path::new(&database).with_extension("run-logs");
    let archive = std::fs::read_to_string(directory.join(format!("{run}.log"))).unwrap();
    assert_eq!(archive, format!("{first}{last}"));
    // Unavailable archival storage must not prevent event processing.
    std::fs::remove_dir_all(&directory).unwrap();
    std::fs::write(&directory, "not a directory").unwrap();
    super::append_run_log(&pool, run, "still delivered".to_owned())
        .await
        .unwrap();
    let tail: String = sqlx::query_scalar("select log from agent_runs where id=$1")
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(tail.contains("still delivered"));
    assert!(tail.contains("run log archive unavailable"));
    std::fs::remove_file(directory).unwrap();
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn buffered_run_logs_coalesce_and_flush_in_order() {
    use crate::test_support::{drop_test_schema, insert_test_agent, test_pool};
    let (pool, database) = test_pool().await.expect("SQLite fixture must initialize");
    let agent = insert_test_agent(&pool, "run-log-buf").await.unwrap();
    let run: uuid::Uuid = sqlx::query_scalar(
        "insert into agent_runs (agent_id, command, status) values ($1, 'claude', 'running') returning id",
    )
    .bind(agent)
    .fetch_one(&pool)
    .await
    .unwrap();

    super::append_run_log_buffered(&pool, run, "[claude] line-1\n".to_owned())
        .await
        .unwrap();
    super::append_run_log_buffered(&pool, run, "[claude] line-2\n".to_owned())
        .await
        .unwrap();
    super::append_run_log_buffered(&pool, run, "[claude] line-3\n".to_owned())
        .await
        .unwrap();

    // Immediately before flushing, the buffered lines have not yet been written
    // one-by-one to SQLite.
    let before: String = sqlx::query_scalar("select log from agent_runs where id = $1")
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(before.is_empty());

    // Calling flush persists the coalesced batch in strict FIFO order.
    super::flush_run_log(&pool, run).await.unwrap();
    let after: String = sqlx::query_scalar("select log from agent_runs where id = $1")
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
    let expected = "[claude] line-1\n[claude] line-2\n[claude] line-3\n";
    assert_eq!(after, expected);

    let directory = std::path::Path::new(&database).with_extension("run-logs");
    let archive = std::fs::read_to_string(directory.join(format!("{run}.log"))).unwrap();
    assert_eq!(archive, expected);

    // An immediate append after buffered lines preserves ordering too.
    super::append_run_log_buffered(&pool, run, "[claude] line-4\n".to_owned())
        .await
        .unwrap();
    super::append_run_log(&pool, run, "[claude] line-5\n".to_owned())
        .await
        .unwrap();
    let final_tail: String = sqlx::query_scalar("select log from agent_runs where id = $1")
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        final_tail,
        format!("{expected}[claude] line-4\n[claude] line-5\n")
    );

    let _ = std::fs::remove_dir_all(&directory);
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn prune_old_run_logs_preserves_active_runs_and_enforces_count_cap() {
    use crate::test_support::{drop_test_schema, insert_test_agent, test_pool};
    use std::time::Duration;
    let (pool, database) = test_pool().await.expect("SQLite fixture must initialize");
    let agent = insert_test_agent(&pool, "run-log-prune").await.unwrap();
    let active_run: uuid::Uuid = sqlx::query_scalar(
        "insert into agent_runs (agent_id, command, status) values ($1, 'claude', 'running') returning id",
    )
    .bind(agent)
    .fetch_one(&pool)
    .await
    .unwrap();
    let stopped_a = uuid::Uuid::new_v4();
    let stopped_b = uuid::Uuid::new_v4();
    let stopped_c = uuid::Uuid::new_v4();
    for id in [stopped_a, stopped_b, stopped_c] {
        sqlx::query(
            "insert into agent_runs (id, agent_id, command, status, stopped_at) values ($1, $2, 'claude', 'completed', strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))",
        )
        .bind(id)
        .bind(agent)
        .execute(&pool)
        .await
        .unwrap();
    }

    let directory = std::path::Path::new(&database).with_extension("run-logs");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join(format!("{active_run}.log")), "active").unwrap();
    std::fs::write(directory.join("notes.txt"), "keep non-uuid").unwrap();
    for (idx, id) in [stopped_a, stopped_b, stopped_c].into_iter().enumerate() {
        std::fs::write(directory.join(format!("{id}.log")), format!("run-{idx}")).unwrap();
        // Ensure distinct mtimes across stopped logs.
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let deleted = super::prune_old_run_logs_with_limits(&pool, Duration::from_secs(3600), 1)
        .await
        .unwrap();
    assert_eq!(deleted, 2);
    assert!(directory.join(format!("{active_run}.log")).exists());
    assert!(directory.join("notes.txt").exists());
    assert!(!directory.join(format!("{stopped_a}.log")).exists());
    assert!(!directory.join(format!("{stopped_b}.log")).exists());
    assert!(directory.join(format!("{stopped_c}.log")).exists());

    let _ = std::fs::remove_dir_all(&directory);
    drop_test_schema(pool, database).await;
}

#[tokio::test]
async fn prune_old_agent_activities_deletes_only_expired_rows() {
    use crate::test_support::{drop_test_schema, insert_test_agent, test_pool};
    let (pool, database) = test_pool().await.expect("SQLite fixture must initialize");
    let agent = insert_test_agent(&pool, "activity-prune").await.unwrap();
    let old_id = uuid::Uuid::new_v4();
    let fresh_id = uuid::Uuid::new_v4();
    sqlx::query(
        r#"
        insert into agent_activities (id, agent_id, agent_handle, kind, title, created_at)
        values ($1, $2, 'activity-prune', 'run', 'old', strftime('%Y-%m-%dT%H:%M:%f+00:00','now', '-45 days'))
        "#,
    )
    .bind(old_id)
    .bind(agent)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"
        insert into agent_activities (id, agent_id, agent_handle, kind, title, created_at)
        values ($1, $2, 'activity-prune', 'run', 'fresh', strftime('%Y-%m-%dT%H:%M:%f+00:00','now', '-2 days'))
        "#,
    )
    .bind(fresh_id)
    .bind(agent)
    .execute(&pool)
    .await
    .unwrap();

    let deleted = super::prune_old_agent_activities_older_than_days(&pool, 30)
        .await
        .unwrap();
    assert_eq!(deleted, 1);

    let remaining: Vec<uuid::Uuid> =
        sqlx::query_scalar("select id from agent_activities where agent_id = $1")
            .bind(agent)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(remaining, vec![fresh_id]);

    drop_test_schema(pool, database).await;
}
