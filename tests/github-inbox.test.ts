import assert from "node:assert/strict";
import test from "node:test";

import {
  githubExternalSearchUrl,
  githubInboxCounts,
  githubInboxHasRepositoryFilter,
  githubInboxItemState,
  githubInboxItemsWithPending,
  githubInboxManagedRepositories,
  githubInboxReasonLabel,
  githubInboxRepositories,
  githubInboxRepositoryPreferences,
  githubInboxSearchHighlightTerms,
  githubInboxUnreadCount,
  githubInboxVisibleItems,
  githubInboxWorkItems,
  githubNotificationKey,
  githubNotificationsByResource,
  isGithubInboxItemClosed,
  isGithubInboxRepositoryVisible,
  isValidGithubRepositoryName,
  matchesGithubInboxFilter,
  matchesGithubInboxSearch,
  matchesGithubInboxTypeFilter,
  matchesGithubSearchTokens,
  resetGithubInboxRepositoryPreferences,
  setGithubInboxRepositoryFilterMode,
  toggleGithubInboxRepositoryVisibility,
  watchBoundGithubRepositories,
} from "../src/github-inbox";
import {
  clearGithubInboxDetails,
  getGithubInboxDetail,
  githubAuthorOrgBadge,
  githubAuthorOrgSearchTerms,
  githubAuthorPrBadge,
  githubDiffStats,
  githubDiscussionSummary,
  githubInboxDetailKey,
  githubInboxReviewStaleness,
  githubReactionEmoji,
  githubReviewBadge,
  isAcademicOrganization,
  resetGithubInboxDetailsForTest,
  resolveGithubAuthorOrgIcon,
  seedGithubInboxDetails,
  snapshotGithubInboxDetails,
  updateGithubInboxDetailHeadSha,
} from "../src/github-inbox-details";
import { scopesForRefresh } from "../src/ui-state-sync";
import type { GithubInbox, GithubInboxDetail, GithubInboxItem } from "../src/types";

function item(thread_id: string, reason: string, unread: boolean, repository = "org/repo"): GithubInboxItem {
  return {
    thread_id,
    repository,
    subject_type: "PullRequest",
    title: `Change ${thread_id}`,
    number: Number(thread_id),
    url: `https://github.com/${repository}/pull/${thread_id}`,
    reason,
    unread,
    updated_at: "2026-11-09T02:00:00Z",
    thread_root_id: null,
    channel_id: null,
  };
}

const items = [
  item("1", "review_requested", true),
  item("2", "review_requested", false),
  item("3", "mention", true, "org/docs"),
  item("4", "assign", true),
  item("5", "author", true),
  item("6", "comment", false, "org/docs"),
];

test("filter counts are unread threads per reason, as on GitHub", () => {
  assert.deepEqual(githubInboxCounts(items), {
    participating: 4,
    review_requested: 1,
    assign: 1,
    mention: 1,
    team_mention: 0,
  });
  assert.deepEqual(
    items.filter((entry) => matchesGithubInboxFilter(entry, "review_requested")).map((entry) => entry.thread_id),
    ["1", "2"],
  );
  assert.equal(items.filter((entry) => matchesGithubInboxFilter(entry, "participating")).length, items.length);
});

test("pending marks apply before the backend answers", () => {
  const pending = githubInboxItemsWithPending(items, { read: new Set(["1"]), done: new Set(["4"]) });
  assert.deepEqual(pending.map((entry) => entry.thread_id), ["1", "2", "3", "5", "6"]);
  assert.equal(pending[0].unread, false);
  assert.equal(githubInboxCounts(pending).participating, 2);
  const none = { read: new Set<string>(), done: new Set<string>() };
  assert.equal(githubInboxItemsWithPending(items, none), items);
});

test("repositories list the most unread first", () => {
  assert.deepEqual(githubInboxRepositories(items), [
    { repository: "org/repo", unread: 3, total: 4 },
    { repository: "org/docs", unread: 1, total: 2 },
  ]);
});

test("the sidebar counts unread threads only once the inbox is on", () => {
  const inbox: GithubInbox = { enabled: true, account_login: "octo", synced_at: null, error: null, items };
  assert.equal(githubInboxUnreadCount(inbox), 4);
  assert.equal(githubInboxUnreadCount({ ...inbox, enabled: false }), 0);
  assert.equal(githubInboxUnreadCount(undefined), 0);
});

test("reasons read as GitHub writes them", () => {
  assert.equal(githubInboxReasonLabel("review_requested"), "review requested");
  assert.equal(githubInboxReasonLabel("assign"), "assigned");
  assert.equal(githubInboxReasonLabel("member_feature_requested"), "member feature requested");
});

test("an inbox update reloads the inbox and the channels that count it", () => {
  assert.deepEqual(scopesForRefresh("github_inbox_updated"), ["github_inbox", "channels"]);
  // A new binding changes which channel an inbox thread names.
  assert.deepEqual(scopesForRefresh("github_repository_bound"), ["github_inbox", "channels"]);
  // A new review task links its pull request in the inbox.
  assert.ok(scopesForRefresh("github_review_task_created")?.includes("github_inbox"));
  // Background detail prewarm / SWR refreshes only the inbox scope.
  assert.deepEqual(scopesForRefresh("github_inbox_details_updated"), ["github_inbox"]);
  // Other GitHub refreshes still reload the channels' queue badges.
  assert.deepEqual(scopesForRefresh("github_review_attention_read"), ["channels"]);
  assert.deepEqual(scopesForRefresh("github_channel_queue_refreshed"), ["channels"]);
});

test("a bound channel shows the pull request and issue threads of its repository", () => {
  const issue = { ...item("7", "mention", true, "Org/Repo"), subject_type: "Issue", url: "https://github.com/Org/Repo/issues/7" };
  const release = { ...item("8", "subscribed", true), subject_type: "Release", number: null };
  const threads = [...items, issue, release];
  assert.deepEqual(
    githubInboxWorkItems(threads, "ORG/repo").map((entry) => entry.thread_id),
    ["1", "2", "4", "5", "7"],
  );

  const byResource = githubNotificationsByResource(githubInboxWorkItems(threads, "org/repo"));
  assert.equal(byResource.get(githubNotificationKey("PullRequest", 1))?.thread_id, "1");
  assert.equal(byResource.get(githubNotificationKey("Issue", 7))?.thread_id, "7");
  // Pull request 7 and issue 7 are different resources.
  assert.equal(byResource.get(githubNotificationKey("PullRequest", 7)), undefined);
});

function detailFixture(extra: Partial<GithubInboxDetail> = {}): GithubInboxDetail {
  return {
    name_with_owner: "org/repo",
    number: 101,
    kind: "pull",
    state: "open",
    is_draft: false,
    author_login: "alice",
    author_avatar_url: "https://avatars.githubusercontent.com/u/1?s=64",
    author_association: "CONTRIBUTOR",
    author_pr_count: 14,
    author_merged_pr_count: 11,
    review_decision: "",
    approvers: [],
    changes_requested_by: [],
    reactions: [],
    comments_count: 0,
    reviews_count: 0,
    last_comment_at: "",
    last_comment_author: "",
    last_activity_kind: "",
    last_activity_at: "",
    last_activity_author: "",
    updated_at: "2026-12-04T10:00:00Z",
    ...extra,
  };
}

test("author PR badge highlights first-time PRs and summarizes repo history", () => {
  const repeat = githubAuthorPrBadge(detailFixture());
  assert.deepEqual(repeat, {
    label: "14 PRs",
    title: "@alice · 14 PRs in org/repo · 11 merged · Contributor",
    highlight: false,
  });

  const first = githubAuthorPrBadge(detailFixture({
    author_pr_count: 1,
    author_merged_pr_count: 0,
    author_association: "FIRST_TIME_CONTRIBUTOR",
  }));
  assert.deepEqual(first, {
    label: "1st PR",
    title: "@alice · 1 PR in org/repo · 0 merged · First-time contributor",
    highlight: true,
  });

  assert.equal(githubAuthorPrBadge(detailFixture({ author_pr_count: null })), null);
});

test("author organization badge formats source tooltip, public orgs, and search terms", () => {
  assert.equal(githubAuthorOrgBadge(detailFixture()), null);
  assert.deepEqual(githubAuthorOrgSearchTerms(detailFixture()), []);

  const fromCompany = githubAuthorOrgBadge(detailFixture({
    author_org: "Acme Corp",
    author_org_source: "company",
    author_orgs: ["org", "acme-hq"],
  }));
  assert.deepEqual(fromCompany, {
    label: "Acme Corp",
    title: "Acme Corp · GitHub profile company · GitHub orgs: org, acme-hq",
    logoUrl: null,
    kind: "company",
  });

  const fromCommitEmail = githubAuthorOrgBadge(detailFixture({
    author_org: "cloud-labs.io",
    author_org_source: "commit_email",
    author_orgs: [],
  }));
  assert.deepEqual(fromCommitEmail, {
    label: "cloud-labs.io",
    title: "cloud-labs.io · PR commit email domain",
    logoUrl: null,
    kind: "company",
  });

  // GraphQL-verified org avatar takes highest priority.
  const fromGraphqlAvatar = githubAuthorOrgBadge(detailFixture({
    author_org: "Inferact",
    author_org_source: "company",
    author_org_avatar_url: "https://avatars.githubusercontent.com/u/999?s=32",
    author_orgs: ["Inferact"],
  }));
  assert.equal(fromGraphqlAvatar?.logoUrl, "https://avatars.githubusercontent.com/u/999?s=32");
  assert.equal(fromGraphqlAvatar?.kind, "company");

  // Curated companies & role-prefixed / domain variants resolve to verified GitHub org avatars.
  assert.deepEqual(resolveGithubAuthorOrgIcon("Red Hat"), {
    logoUrl: "https://github.com/RedHatOfficial.png?size=32",
    kind: "company",
  });
  assert.deepEqual(resolveGithubAuthorOrgIcon("Google"), {
    logoUrl: "https://github.com/google.png?size=32",
    kind: "company",
  });
  assert.deepEqual(resolveGithubAuthorOrgIcon("SWE @ NVIDIA"), {
    logoUrl: "https://github.com/NVIDIA.png?size=32",
    kind: "company",
  });
  assert.deepEqual(resolveGithubAuthorOrgIcon("RisingWave Labs, Inc."), {
    logoUrl: "https://github.com/risingwavelabs.png?size=32",
    kind: "company",
  });
  assert.deepEqual(resolveGithubAuthorOrgIcon("bytedance.com"), {
    logoUrl: "https://github.com/bytedance.png?size=32",
    kind: "company",
  });

  // Universities and research institutes classify as academic for GraduationCap icon fallback.
  assert.equal(isAcademicOrganization("Beijing Institute of Technology"), true);
  assert.equal(isAcademicOrganization("univ.edu.cn"), true);
  assert.equal(isAcademicOrganization("Stanford University"), true);
  assert.equal(isAcademicOrganization("清华大学"), true);
  assert.equal(isAcademicOrganization("Red Hat"), false);
  assert.equal(isAcademicOrganization("Commit Corp"), false);
  assert.deepEqual(resolveGithubAuthorOrgIcon("Beijing Institute of Technology"), {
    logoUrl: null,
    kind: "academic",
  });

  assert.deepEqual(
    githubAuthorOrgSearchTerms(detailFixture({
      author_org: "Acme Corp",
      author_orgs: ["acme-hq"],
    })),
    ["Acme Corp", "acme-hq"],
  );
});

test("diff stats format PR additions, deletions, and changed files while omitting issues", () => {
  const normal = githubDiffStats(detailFixture({ additions: 412, deletions: 38, changed_files: 9 }));
  assert.equal(normal?.additionsLabel, "+412");
  assert.equal(normal?.deletionsLabel, "-38");
  assert.equal(normal?.filesLabel, "9 files");
  assert.equal(normal?.compactFilesLabel, "9f");
  assert.equal(normal?.title, "+412 / -38 lines across 9 files");

  const large = githubDiffStats(detailFixture({ additions: 12480, deletions: 1500, changed_files: 1 }));
  assert.equal(large?.additionsLabel, "+12.5k");
  assert.equal(large?.deletionsLabel, "-1,500");
  assert.equal(large?.filesLabel, "1 file");
  assert.equal(large?.title, "+12,480 / -1,500 lines across 1 file");

  const zeroDiff = githubDiffStats(detailFixture({ additions: 0, deletions: 0, changed_files: 0 }));
  assert.equal(zeroDiff?.additionsLabel, "+0");
  assert.equal(zeroDiff?.deletionsLabel, "-0");

  assert.equal(githubDiffStats(detailFixture({ additions: null, deletions: null })), null);
  assert.equal(githubDiffStats(detailFixture({ kind: "issue", additions: 10, deletions: 2 })), null);
});

test("diff stats split out test, lockfile and generated lines as code counts", () => {
  const breakdown = {
    files: 9,
    test_files: 2,
    test_additions: 90,
    test_deletions: 2,
    generated_files: 1,
    generated_additions: 22,
    generated_deletions: 6,
  };
  const split = githubDiffStats(detailFixture({
    additions: 412, deletions: 38, changed_files: 9, diff_breakdown: breakdown,
  }));
  assert.deepEqual(split?.code, {
    additions: 300,
    deletions: 30,
    additionsLabel: "+300",
    deletionsLabel: "-30",
    approximate: false,
  });
  assert.equal(split?.additionsLabel, "+412");
  assert.equal(
    split?.title,
    "+412 / -38 lines across 9 files\n"
      + "Code (without tests, lockfiles and generated files): +300 / -30\n"
      + "Tests: +90 / -2 in 2 files\n"
      + "Lockfiles and generated: +22 / -6 in 1 file",
  );

  const partial = githubDiffStats(detailFixture({
    additions: 412, deletions: 38, changed_files: 240, diff_breakdown: { ...breakdown, files: 100 },
  }));
  assert.equal(partial?.code?.approximate, true);
  assert.match(partial?.title ?? "", /Split from the first 100 of 240 files; the rest count as code$/);

  const codeOnly = githubDiffStats(detailFixture({
    additions: 50,
    deletions: 4,
    changed_files: 2,
    diff_breakdown: { ...breakdown, files: 2, test_files: 0, test_additions: 0, test_deletions: 0, generated_files: 0, generated_additions: 0, generated_deletions: 0 },
  }));
  assert.equal(codeOnly?.code, null);
  assert.equal(codeOnly?.title, "+50 / -4 lines across 2 files");
});

test("review badge distinguishes changes requested, approvals, and open PRs awaiting review", () => {
  const approved = githubReviewBadge(detailFixture({
    review_decision: "APPROVED",
    approvers: [
      { login: "bob", avatar_url: "" },
      { login: "carol", avatar_url: "" },
    ],
  }));
  assert.equal(approved?.tone, "approved");
  assert.equal(approved?.label, "2 approved");
  assert.equal(approved?.title, "Approved by @bob, @carol");

  const changes = githubReviewBadge(detailFixture({
    review_decision: "CHANGES_REQUESTED",
    approvers: [{ login: "carol", avatar_url: "" }],
    changes_requested_by: [{ login: "bob", avatar_url: "" }],
  }));
  assert.equal(changes?.tone, "changes");
  assert.equal(changes?.label, "Changes requested");

  const pending = githubReviewBadge(detailFixture());
  assert.equal(pending?.tone, "pending");
  assert.equal(pending?.label, "Needs review");

  assert.equal(githubReviewBadge(detailFixture({ is_draft: true })), null);
  assert.equal(githubReviewBadge(detailFixture({ kind: "issue" })), null);
});

test("discussion summary tracks latest comment and newer non-comment activity", () => {
  const withPush = githubDiscussionSummary(detailFixture({
    comments_count: 3,
    reviews_count: 2,
    last_comment_at: "2026-12-04T09:00:00Z",
    last_comment_author: "bob",
    last_activity_kind: "pushed",
    last_activity_at: "2026-12-04T09:30:00Z",
    last_activity_author: "alice",
  }));
  assert.equal(withPush.totalDiscussions, 5);
  assert.equal(withPush.lastCommentAuthor, "bob");
  assert.equal(withPush.latestNonCommentActivity?.verb, "pushed");
  assert.equal(withPush.latestNonCommentActivity?.author, "alice");

  const commentOnly = githubDiscussionSummary(detailFixture({
    comments_count: 1,
    last_comment_at: "2026-12-04T09:00:00Z",
    last_comment_author: "bob",
    last_activity_kind: "commented",
    last_activity_at: "2026-12-04T09:00:00Z",
    last_activity_author: "bob",
  }));
  assert.equal(commentOnly.latestNonCommentActivity, null);

  assert.equal(githubReactionEmoji("THUMBS_UP"), "👍");
  assert.equal(githubReactionEmoji("ROCKET"), "🚀");
});

test("seeded details hydrate synchronously, snapshot cleanly, and resist stale resume downgrades", () => {
  resetGithubInboxDetailsForTest();
  const key = githubInboxDetailKey("org/repo", 101);
  const live = detailFixture({ author_login: "alice", review_decision: "APPROVED" });
  const olderResume = detailFixture({ author_login: "alice", review_decision: "" });

  seedGithubInboxDetails([olderResume], { fromResumeCopy: true, now: 1_000 });
  assert.equal(getGithubInboxDetail(key)?.review_decision, "");

  seedGithubInboxDetails([live], { fromResumeCopy: false, now: 2_000 });
  assert.equal(getGithubInboxDetail(key)?.review_decision, "APPROVED");

  // A late resume-copy hydration must never overwrite newer live server data.
  seedGithubInboxDetails([olderResume], { fromResumeCopy: true, now: 3_000 });
  assert.equal(getGithubInboxDetail(key)?.review_decision, "APPROVED");

  // Updating author organization or PR diff stats during revalidation updates the cached detail object.
  const withOrg = detailFixture({
    author_login: "alice",
    review_decision: "APPROVED",
    author_org: "Acme Corp",
    author_org_source: "company",
    author_orgs: ["acme-hq"],
    additions: 128,
    deletions: 19,
    changed_files: 4,
    head_sha: "abc1111",
  });
  seedGithubInboxDetails([withOrg], { fromResumeCopy: false, now: 4_000 });
  assert.equal(getGithubInboxDetail(key)?.author_org, "Acme Corp");
  assert.deepEqual(getGithubInboxDetail(key)?.author_orgs, ["acme-hq"]);
  assert.equal(getGithubInboxDetail(key)?.additions, 128);
  assert.equal(getGithubInboxDetail(key)?.deletions, 19);
  assert.equal(getGithubInboxDetail(key)?.changed_files, 4);
  assert.equal(getGithubInboxDetail(key)?.head_sha, "abc1111");

  updateGithubInboxDetailHeadSha("org/repo", 101, "def2222");
  assert.equal(getGithubInboxDetail(key)?.head_sha, "def2222");

  const snap = snapshotGithubInboxDetails();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].number, 101);
  assert.equal(snap[0].stale, undefined);

  clearGithubInboxDetails();
  assert.equal(getGithubInboxDetail(key), null);
  assert.deepEqual(snapshotGithubInboxDetails(), []);
  resetGithubInboxDetailsForTest();
});

test("inbox item state resolves from detail or reference and identifies closed threads", () => {
  const openPr = item("10", "review_requested", true);
  const draftDetail = detailFixture({ number: 10, state: "open", is_draft: true });
  const mergedDetail = detailFixture({ number: 10, state: "merged", is_draft: false });
  const closedDetail = detailFixture({ number: 10, state: "closed", is_draft: false });
  const advisory = { ...item("11", "comment", true), subject_type: "RepositoryAdvisory", number: null };

  assert.equal(githubInboxItemState(openPr, { detail: detailFixture({ number: 10 }) }), "open");
  assert.equal(githubInboxItemState(openPr, { detail: draftDetail }), "draft");
  assert.equal(githubInboxItemState(openPr, { detail: mergedDetail }), "merged");
  assert.equal(githubInboxItemState(openPr, { detail: closedDetail }), "closed");
  assert.equal(githubInboxItemState(openPr, {}), null);
  assert.equal(githubInboxItemState(advisory, {}), null);

  assert.equal(isGithubInboxItemClosed(openPr, { detail: draftDetail }), false);
  assert.equal(isGithubInboxItemClosed(openPr, { detail: mergedDetail }), true);
  assert.equal(isGithubInboxItemClosed(openPr, { detail: closedDetail }), true);
  assert.equal(isGithubInboxItemClosed(openPr, {}), false);

  const issueItem = { ...item("12", "mention", true), subject_type: "Issue" };
  assert.equal(matchesGithubInboxTypeFilter(openPr, "all"), true);
  assert.equal(matchesGithubInboxTypeFilter(openPr, "pull"), true);
  assert.equal(matchesGithubInboxTypeFilter(openPr, "issue"), false);
  assert.equal(matchesGithubInboxTypeFilter(issueItem, "issue"), true);
  assert.equal(matchesGithubInboxTypeFilter(advisory, "pull"), false);
  assert.equal(matchesGithubInboxTypeFilter(advisory, "issue"), false);
});

test("inbox search matches multi-term text, references, mentions, qualifiers, and negation", () => {
  const prItem: GithubInboxItem = {
    ...item("4210", "review_requested", true, "acme/engine"),
    title: "Optimize KV cache offload batching",
    thread_root_id: "00000000-0000-4000-8000-000000000001",
  };
  const prDetail = detailFixture({
    name_with_owner: "acme/engine",
    number: 4210,
    state: "open",
    author_login: "alice",
    author_org: "NVIDIA",
    author_orgs: ["nvidia-ai"],
    review_decision: "APPROVED",
    approvers: [{ login: "bob", avatar_url: "" }],
    last_comment_author: "carol",
  });
  const ctx = { detail: prDetail, channelName: "engine-dev", repositoryAlias: "eng" };

  // Multi-word AND + quoted phrase
  assert.equal(matchesGithubInboxSearch(prItem, "kv batching", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, '"kv cache" nvidia', ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, '"cache kv"', ctx), false);

  // References (#number and alias#number)
  assert.equal(matchesGithubInboxSearch(prItem, "#4210", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "#421", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "eng#4210", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "acme/engine#4210", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "other#4210", ctx), false);

  // @mentions match author, approvers, and recent commenters
  assert.equal(matchesGithubInboxSearch(prItem, "@alice", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "@bob", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "@carol", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "@dave", ctx), false);

  // Structured qualifiers
  assert.equal(matchesGithubInboxSearch(prItem, "author:alice org:nvidia repo:eng", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "org:nvidia-ai channel:engine-dev", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "is:unread is:open is:pr is:linked", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "review:approved reason:review", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "is:merged", ctx), false);
  assert.equal(matchesGithubInboxSearch(prItem, "is:issue", ctx), false);

  // Negation
  assert.equal(matchesGithubInboxSearch(prItem, "kv -is:merged -author:bob", ctx), true);
  assert.equal(matchesGithubInboxSearch(prItem, "kv -author:alice", ctx), false);
  assert.equal(matchesGithubInboxSearch(prItem, "-is:unread", ctx), false);

  // Highlight terms include only positive plain-text terms
  assert.deepEqual(
    githubInboxSearchHighlightTerms('kv "offload batching" @alice is:open -closed #4210 kv'),
    ["kv", "offload batching"],
  );
});

test("multi-token search and external GitHub search URL work cleanly", () => {
  const fields = ["4210", "#4210", "Optimize KV cache", "alice", "@alice", "NVIDIA"];
  assert.equal(matchesGithubSearchTokens(fields, "nvidia kv"), true);
  assert.equal(matchesGithubSearchTokens(fields, "@alice #4210"), true);
  assert.equal(matchesGithubSearchTokens(fields, "kv -amd"), true);
  assert.equal(matchesGithubSearchTokens(fields, "kv -nvidia"), false);

  assert.equal(
    githubExternalSearchUrl("kv cache is:unread channel:vllm-dev", "vllm-project/vllm"),
    "https://github.com/search?q=repo%3Avllm-project%2Fvllm%20kv%20cache&type=issues",
  );
  assert.equal(
    githubExternalSearchUrl("repo:org/other fp8", "vllm-project/vllm"),
    "https://github.com/search?q=repo%3Aorg%2Fother%20fp8&type=issues",
  );
});

test("notification stale-review detection tracks anchor vs head SHA and supports is:stale", () => {
  const linkedPr: GithubInboxItem = {
    ...item("101", "review_requested", true),
    thread_root_id: "00000000-0000-4000-8000-000000000001",
    channel_id: "00000000-0000-4000-8000-000000001000",
    review_channel_id: "00000000-0000-4000-8000-000000001000",
    review_anchor_sha: "aaa11112222",
    linked_task_number: 7,
    linked_task_status: "in_review",
  };
  const newerHead = detailFixture({ number: 101, state: "open", head_sha: "bbb22223333" });
  const sameHead = detailFixture({ number: 101, state: "open", head_sha: "aaa11112222" });

  // Open PR whose current head SHA differs from review_anchor_sha is stale.
  const stale = githubInboxReviewStaleness(linkedPr, { detail: newerHead, resolvedState: "open" });
  assert.equal(stale.isStale, true);
  assert.equal(stale.label, "New commits");
  assert.equal(stale.channelId, linkedPr.review_channel_id);
  assert.equal(stale.title, "Reviewed aaa1111; current head bbb2222");
  assert.equal(matchesGithubInboxSearch(linkedPr, "is:stale", { detail: newerHead }), true);
  assert.equal(matchesGithubInboxSearch(linkedPr, "is:rereview", { detail: newerHead }), true);

  // Matching head SHA clears staleness.
  assert.equal(githubInboxReviewStaleness(linkedPr, { detail: sameHead, resolvedState: "open" }).isStale, false);
  assert.equal(matchesGithubInboxSearch(linkedPr, "is:stale", { detail: sameHead }), false);

  // Merged or closed PRs are never stale even when SHAs differ.
  assert.equal(githubInboxReviewStaleness(linkedPr, { detail: newerHead, resolvedState: "merged" }).isStale, false);
  assert.equal(githubInboxReviewStaleness(linkedPr, { detail: newerHead, resolvedState: "closed" }).isStale, false);

  // Without review_channel_id (e.g. unassigned task), re-review stays hidden.
  assert.equal(
    githubInboxReviewStaleness(
      { ...linkedPr, review_channel_id: null },
      { detail: newerHead, resolvedState: "open" },
    ).isStale,
    false,
  );

  // Channel pullContext upgrades the label to exact commit count when available.
  const withCount = githubInboxReviewStaleness(linkedPr, {
    detail: newerHead,
    resolvedState: "open",
    pullContext: {
      review_is_stale: true,
      review_anchor_sha: "aaa11112222",
      head_sha: "bbb22223333",
      review_commits_ahead: 3,
    },
  });
  assert.equal(withCount.isStale, true);
  assert.equal(withCount.label, "+3 commits");
});

test("repository watch/hide preferences filter visible items and sidebar unread badge", () => {
  const inbox: GithubInbox = {
    enabled: true,
    account_login: "octo",
    synced_at: null,
    error: null,
    items,
    repository_filter_mode: "all",
    hidden_repositories: ["ORG/DOCS"],
    watched_repositories: [],
    bound_repositories: ["org/repo"],
  };
  const hiddenPrefs = githubInboxRepositoryPreferences(inbox);
  assert.equal(githubInboxHasRepositoryFilter(hiddenPrefs), true);
  assert.equal(isGithubInboxRepositoryVisible("org/repo", hiddenPrefs), true);
  assert.equal(isGithubInboxRepositoryVisible("org/docs", hiddenPrefs), false);
  assert.deepEqual(
    githubInboxVisibleItems(items, hiddenPrefs).map((entry) => entry.thread_id),
    ["1", "2", "4", "5"],
  );
  // Thread 3 in org/docs is excluded from the global GitHub unread badge.
  assert.equal(githubInboxUnreadCount(inbox), 3);

  const watchedInbox: GithubInbox = {
    ...inbox,
    repository_filter_mode: "watched",
    hidden_repositories: [],
    watched_repositories: ["org/docs"],
  };
  const watchedPrefs = githubInboxRepositoryPreferences(watchedInbox);
  assert.deepEqual(
    githubInboxVisibleItems(items, watchedPrefs).map((entry) => entry.thread_id),
    ["3", "6"],
  );
  assert.equal(githubInboxUnreadCount(watchedInbox), 1);

  const emptyWatchedInbox: GithubInbox = {
    ...watchedInbox,
    watched_repositories: [],
  };
  assert.equal(githubInboxUnreadCount(emptyWatchedInbox), 0);
});

test("repository preference helpers validate names, keep stable manager order, and transition modes", () => {
  assert.equal(isValidGithubRepositoryName("vllm-project/vllm"), true);
  assert.equal(isValidGithubRepositoryName("risingwavelabs/risingwave.rs"), true);
  assert.equal(isValidGithubRepositoryName("just-a-repo"), false);
  assert.equal(isValidGithubRepositoryName("a/b/c"), false);
  assert.equal(isValidGithubRepositoryName("../evil"), false);
  assert.equal(isValidGithubRepositoryName("owner/repo with space"), false);

  const base = githubInboxRepositoryPreferences(undefined);
  assert.equal(githubInboxHasRepositoryFilter(base), false);

  // Hiding and unhiding in "all" mode is case-insensitive.
  const hidden = toggleGithubInboxRepositoryVisibility(base, "org/docs");
  assert.deepEqual(hidden.hiddenRepositories, ["org/docs"]);
  const unhidden = toggleGithubInboxRepositoryVisibility(hidden, "ORG/DOCS");
  assert.deepEqual(unhidden.hiddenRepositories, []);

  // Switching to "watched" when empty seeds the watched list from visible/bound fallback repos.
  const watched = setGithubInboxRepositoryFilterMode(hidden, "watched", ["org/repo", "ORG/REPO"]);
  assert.equal(watched.repositoryFilterMode, "watched");
  assert.deepEqual(watched.watchedRepositories, ["org/repo"]);

  // Switching back to "all" and returning to "watched" keeps the saved watch list.
  const backToAll = setGithubInboxRepositoryFilterMode(watched, "all", []);
  const backToWatched = setGithubInboxRepositoryFilterMode(backToAll, "watched", ["org/docs"]);
  assert.deepEqual(backToWatched.watchedRepositories, ["org/repo"]);

  // Toggling in "watched" mode adds/removes watched repos.
  const added = toggleGithubInboxRepositoryVisibility(backToWatched, "vllm-project/vllm");
  assert.deepEqual(added.watchedRepositories, ["org/repo", "vllm-project/vllm"]);
  const removed = toggleGithubInboxRepositoryVisibility(added, "ORG/REPO");
  assert.deepEqual(removed.watchedRepositories, ["vllm-project/vllm"]);

  // Preset for bound channels and reset to show all.
  const boundOnly = watchBoundGithubRepositories(base, ["org/repo", "vllm-project/vllm", "ORG/REPO"]);
  assert.equal(boundOnly.repositoryFilterMode, "watched");
  assert.deepEqual(boundOnly.watchedRepositories, ["org/repo", "vllm-project/vllm"]);
  const reset = resetGithubInboxRepositoryPreferences(hidden);
  assert.equal(reset.repositoryFilterMode, "all");
  assert.deepEqual(reset.hiddenRepositories, []);

  // Managed repository list keeps bound repos first, then unread/total/name, and does not jump on toggle.
  const itemsWithChannel = items.map((entry) => (
    entry.repository === "org/repo" ? { ...entry, channel_id: "ch-1" } : entry
  ));
  const channels = new Map([["ch-1", "repo-dev"]]);
  const managedBefore = githubInboxManagedRepositories(
    itemsWithChannel,
    base,
    ["org/repo", "org/quiet-bound"],
    channels,
  );
  assert.deepEqual(
    managedBefore.map((entry) => ({ repo: entry.repository, bound: entry.bound, ch: entry.channelName, visible: entry.visible })),
    [
      { repo: "org/repo", bound: true, ch: "repo-dev", visible: true },
      { repo: "org/quiet-bound", bound: true, ch: null, visible: true },
      { repo: "org/docs", bound: false, ch: null, visible: true },
    ],
  );
  const managedAfterHide = githubInboxManagedRepositories(
    itemsWithChannel,
    hidden,
    ["org/repo", "org/quiet-bound"],
    channels,
  );
  assert.deepEqual(
    managedAfterHide.map((entry) => entry.repository),
    managedBefore.map((entry) => entry.repository),
  );
  assert.equal(managedAfterHide[2].visible, false);
});
