import assert from "node:assert/strict";
import test from "node:test";

import {
  githubResourceSearchHighlightTerms,
  matchesGithubIssueSearch,
  matchesGithubPullRequestSearch,
} from "../src/github-resource-search";
import type { GithubInboxDetail, GithubInboxItem, GithubIssue, GithubPullRequest } from "../src/types";

function pullFixture(overrides: Partial<GithubPullRequest> = {}): GithubPullRequest {
  return {
    number: 105,
    title: "Add prefix cache reset Control RPC",
    url: "https://github.com/acme/engine/pull/105",
    author_login: "frank",
    is_draft: false,
    state: "OPEN",
    updated_at: "2026-12-09T09:00:00Z",
    head_sha: "abc1234",
    checks: { status: "failure", total: 3, pending: 0, failed: 1, failing_checks: ["rust-tests"] },
    is_review_requested: true,
    is_authored: false,
    linked_thread_root_id: "thread-1",
    linked_task_id: "task-1",
    linked_task_number: 12,
    linked_task_status: "in_review",
    linked_assignee_id: "agent-1",
    linked_assignee_name: "Neon",
    review_anchor_sha: "old1111",
    review_is_stale: true,
    review_commits_ahead: 3,
    ...overrides,
  };
}

function issueFixture(overrides: Partial<GithubIssue> = {}): GithubIssue {
  return {
    number: 204,
    title: "Spill files leak on aborted external merge sort",
    url: "https://github.com/acme/engine/issues/204",
    author_login: "grace",
    assignee_logins: ["octo", "alice"],
    labels: [
      { name: "bug", color: "d73a4a" },
      { name: "rust-frontend", color: "0e8a16" },
    ],
    state: "OPEN",
    created_at: "2026-12-01T09:00:00Z",
    updated_at: "2026-12-09T08:00:00Z",
    comments_count: 4,
    is_related: true,
    linked_thread_root_id: null,
    linked_task_id: null,
    linked_task_number: null,
    linked_task_status: null,
    linked_assignee_id: null,
    linked_assignee_name: null,
    ...overrides,
  };
}

function detailFixture(overrides: Partial<GithubInboxDetail> = {}): GithubInboxDetail {
  return {
    name_with_owner: "acme/engine",
    number: 105,
    kind: "pull",
    state: "open",
    is_draft: false,
    author_login: "frank",
    author_avatar_url: "",
    author_association: "CONTRIBUTOR",
    author_org: "cloud-labs.io",
    author_org_source: "commit_email",
    author_orgs: ["cloud-labs"],
    author_pr_count: 3,
    author_merged_pr_count: 2,
    additions: 412,
    deletions: 38,
    changed_files: 9,
    review_decision: "CHANGES_REQUESTED",
    approvers: [],
    changes_requested_by: [{ login: "bob", avatar_url: "" }],
    reactions: [],
    comments_count: 2,
    reviews_count: 1,
    last_comment_at: "2026-12-09T08:30:00Z",
    last_comment_author: "bob",
    last_activity_kind: "pushed",
    last_activity_at: "2026-12-09T08:50:00Z",
    last_activity_author: "frank",
    updated_at: "2026-12-09T09:00:00Z",
    ...overrides,
  };
}

function notificationFixture(overrides: Partial<GithubInboxItem> = {}): GithubInboxItem {
  return {
    thread_id: "105",
    repository: "acme/engine",
    subject_type: "PullRequest",
    title: "Add prefix cache reset Control RPC",
    number: 105,
    url: "https://github.com/acme/engine/pull/105",
    reason: "review_requested",
    unread: true,
    updated_at: "2026-12-09T09:00:00Z",
    thread_root_id: "thread-1",
    channel_id: "chan-1",
    ...overrides,
  };
}

test("PR resource search supports unified qualifiers, checks, stale state, orgs, and negation", () => {
  const pr = pullFixture();
  const context = {
    repository: "acme/engine",
    repositoryAlias: "eng",
    detail: detailFixture(),
    notification: notificationFixture(),
  };

  assert.equal(matchesGithubPullRequestSearch(pr, "prefix author:frank org:cloud-labs", context), true);
  assert.equal(matchesGithubPullRequestSearch(pr, "review:changes checks:fail is:stale is:linked is:unread", context), true);
  assert.equal(matchesGithubPullRequestSearch(pr, "eng#105 @bob", context), true);
  assert.equal(matchesGithubPullRequestSearch(pr, "-is:draft -checks:pass", context), true);
  assert.equal(matchesGithubPullRequestSearch(pr, "is:draft", context), false);
  assert.equal(matchesGithubPullRequestSearch(pr, "review:approved", context), false);
  assert.equal(matchesGithubPullRequestSearch(pr, "-author:frank", context), false);
});

test("Issue resource search supports labels, assignees, orgs, relations, and negation", () => {
  const issue = issueFixture();
  const context = {
    repository: "acme/engine",
    repositoryAlias: "eng",
    reviewLogin: "octo",
    detail: detailFixture({ kind: "issue", number: 204, author_login: "grace", author_org: "Core Team" }),
    notification: notificationFixture({ subject_type: "Issue", number: 204, reason: "assign", unread: true }),
  };

  assert.equal(matchesGithubIssueSearch(issue, "spill label:bug assignee:octo is:assigned is:unread", context), true);
  assert.equal(matchesGithubIssueSearch(issue, 'org:"Core Team" -is:linked eng#204', context), true);
  assert.equal(matchesGithubIssueSearch(issue, "label:docs", context), false);
  assert.equal(matchesGithubIssueSearch(issue, "is:linked", context), false);
});

test("resource highlight terms include only positive plain-text words", () => {
  assert.deepEqual(
    githubResourceSearchHighlightTerms('prefix "cache reset" author:frank label:bug -draft @bob #105'),
    ["prefix", "cache reset"],
  );
});
