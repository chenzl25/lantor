use super::*;

#[test]
fn classifies_tests_by_directory_and_file_name() {
    for path in [
        "tests/v1/test_request.py",
        "src-tauri/src/tests/prompts.rs",
        "src/frontend/planner_test/tests/testdata/input/join.yaml",
        "e2e_test/streaming/basic.slt",
        "rust/src/server/src/grpc/tests.rs",
        "pkg/router/router_test.go",
        "web/src/app.test.tsx",
        "tests/github-inbox.e2e.mjs",
        "lib/foo_spec.rb",
        "python/conftest.py",
        "src/__snapshots__/view.ts.snap",
        "core/src/main/java/io/acme/QueueTest.java",
    ] {
        assert_eq!(changed_file_kind(path), ChangedFileKind::Test, "{path}");
    }
}

#[test]
fn classifies_lockfiles_and_generated_sources() {
    for path in [
        "Cargo.lock",
        "rust/Cargo.lock",
        "package-lock.json",
        "web/pnpm-lock.yaml",
        "go.sum",
        "uv.lock",
        "static/app.min.js",
        "api/v1/service.pb.go",
        "vllm/grpc/inference_pb2.py",
    ] {
        assert_eq!(
            changed_file_kind(path),
            ChangedFileKind::Generated,
            "{path}"
        );
    }
}

#[test]
fn keeps_source_files_that_only_mention_tests_as_code() {
    for path in [
        "src/testing_utils.rs",
        "vllm/v1/core/sched/scheduler.py",
        "src/attestation.ts",
        "docs/testing.md",
        "src/contest/latest.py",
        "src/github/inbox_details.rs",
    ] {
        assert_eq!(changed_file_kind(path), ChangedFileKind::Code, "{path}");
    }
}

#[test]
fn sums_lines_by_kind() {
    let breakdown = diff_breakdown([
        ("src/queue.rs", 120, 30),
        ("src/tests/queue.rs", 80, 5),
        ("Cargo.lock", 40, 12),
        ("tests/queue.test.ts", 10, 0),
    ]);
    assert_eq!(
        breakdown,
        GithubDiffBreakdown {
            files: 4,
            test_files: 2,
            test_additions: 90,
            test_deletions: 5,
            generated_files: 1,
            generated_additions: 40,
            generated_deletions: 12,
        }
    );
}
