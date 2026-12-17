//! Splits a pull request's changed lines into code, tests, and lockfiles or
//! generated files, so a reviewer sees how much of a diff is real code.
//!
//! The split goes by path only. Tests written inline in a source file (a Rust
//! `#[cfg(test)]` module, for example) count as code.

use serde::{Deserialize, Serialize};

/// Line counts of the files GitHub listed for a pull request. Code is what
/// remains of the pull request's totals after the test and generated lines.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct GithubDiffBreakdown {
    /// Files these counts cover; fewer than the pull request's changed files
    /// when GitHub listed only the first page of them.
    pub(crate) files: i64,
    pub(crate) test_files: i64,
    pub(crate) test_additions: i64,
    pub(crate) test_deletions: i64,
    /// Lockfiles and generated sources.
    pub(crate) generated_files: i64,
    pub(crate) generated_additions: i64,
    pub(crate) generated_deletions: i64,
}

/// What a changed file holds, judged from its path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChangedFileKind {
    Code,
    Test,
    Generated,
}

/// Directories whose files are tests or test data.
const TEST_DIRECTORIES: &[&str] = &[
    "test",
    "tests",
    "__tests__",
    "__test__",
    "testdata",
    "test_data",
    "test-data",
    "fixtures",
    "__fixtures__",
    "__snapshots__",
    "__mocks__",
    "spec",
    "specs",
    "e2e",
    "e2e_test",
    "e2e_tests",
    "e2e-tests",
    "integration_tests",
    "integration-tests",
];

/// File name suffixes of tests, lowercased.
const TEST_SUFFIXES: &[&str] = &[
    "_test.py",
    "_tests.py",
    "_test.go",
    "_test.rs",
    "_tests.rs",
    "_test.cc",
    "_test.cpp",
    "_unittest.cc",
    "test.java",
    "tests.java",
    "test.kt",
    "tests.kt",
    "_spec.rb",
    ".snap",
    ".slt",
    ".slt.part",
];

/// Lockfiles, by exact file name.
const LOCKFILES: &[&str] = &[
    "cargo.lock",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "poetry.lock",
    "uv.lock",
    "pipfile.lock",
    "go.sum",
    "gemfile.lock",
    "composer.lock",
    "flake.lock",
];

/// File name suffixes of generated sources, lowercased.
const GENERATED_SUFFIXES: &[&str] = &[
    ".lock",
    ".min.js",
    ".min.css",
    ".pb.go",
    "_pb2.py",
    "_pb2_grpc.py",
    "_pb2.pyi",
];

/// Classify a changed file by its repository-relative path.
pub(crate) fn changed_file_kind(path: &str) -> ChangedFileKind {
    let lower = path.to_ascii_lowercase();
    let mut segments = lower.split('/').collect::<Vec<_>>();
    let name = segments.pop().unwrap_or_default();
    if LOCKFILES.contains(&name) || GENERATED_SUFFIXES.iter().any(|s| name.ends_with(s)) {
        return ChangedFileKind::Generated;
    }
    if segments
        .iter()
        .any(|segment| TEST_DIRECTORIES.contains(segment))
        || is_test_file_name(name)
    {
        return ChangedFileKind::Test;
    }
    ChangedFileKind::Code
}

fn is_test_file_name(name: &str) -> bool {
    if matches!(name, "tests.rs" | "test.rs" | "conftest.py") {
        return true;
    }
    if name.starts_with("test_") && name.ends_with(".py") {
        return true;
    }
    if TEST_SUFFIXES.iter().any(|suffix| name.ends_with(suffix)) {
        return true;
    }
    // `foo.test.ts`, `foo.spec.tsx`, `suite.e2e.mjs`, and the like.
    let mut parts = name.split('.').skip(1).collect::<Vec<_>>();
    let extension = parts.pop();
    extension.is_some_and(|ext| {
        matches!(
            ext,
            "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts"
        )
    }) && parts
        .iter()
        .any(|part| matches!(*part, "test" | "spec" | "e2e"))
}

/// Sum the listed files' lines by kind.
pub(crate) fn diff_breakdown<'a>(
    files: impl IntoIterator<Item = (&'a str, i64, i64)>,
) -> GithubDiffBreakdown {
    let mut breakdown = GithubDiffBreakdown::default();
    for (path, additions, deletions) in files {
        breakdown.files += 1;
        match changed_file_kind(path) {
            ChangedFileKind::Code => {}
            ChangedFileKind::Test => {
                breakdown.test_files += 1;
                breakdown.test_additions += additions;
                breakdown.test_deletions += deletions;
            }
            ChangedFileKind::Generated => {
                breakdown.generated_files += 1;
                breakdown.generated_additions += additions;
                breakdown.generated_deletions += deletions;
            }
        }
    }
    breakdown
}

#[cfg(test)]
mod tests;
