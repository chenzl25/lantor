// Unified GitHub search parser and qualifier matchers for channel Pull Request
// and Issue tables, matching the GitHub inbox modal's query syntax and adding
// queue-specific qualifiers (`label:`, `checks:`, `assignee:`, `is:stale`, etc.).
import { githubInboxReasonLabel } from "./github-inbox";
import { githubAuthorOrgSearchTerms, githubReviewBadge } from "./github-inbox-details";
import type { GithubInboxDetail, GithubInboxItem, GithubIssue, GithubPullRequest } from "./types";

export type GithubResourceSearchToken =
  | { kind: "qualifier"; key: string; value: string; negated: boolean }
  | { kind: "mention"; value: string; negated: boolean }
  | { kind: "reference"; prefix: string; number: string; negated: boolean }
  | { kind: "text"; value: string; negated: boolean };

const RESOURCE_QUALIFIERS = new Set([
  "is",
  "state",
  "type",
  "repo",
  "author",
  "org",
  "reason",
  "review",
  "channel",
  "label",
  "checks",
  "assignee",
]);
const REFERENCE_TOKEN = /^([A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)?)?#([0-9]+)$/;

function tokenize(query: string): { raw: string; quoted: boolean }[] {
  const tokens: { raw: string; quoted: boolean }[] = [];
  let index = 0;
  const length = query.length;
  while (index < length) {
    while (index < length && /\s/.test(query[index])) index += 1;
    if (index >= length) break;
    let raw = "";
    let quoted = false;
    if (query[index] === '"') {
      quoted = true;
      index += 1;
      while (index < length && query[index] !== '"') {
        raw += query[index];
        index += 1;
      }
      if (index < length && query[index] === '"') index += 1;
    } else {
      while (index < length && !/\s/.test(query[index])) {
        if (query[index] === '"') {
          index += 1;
          while (index < length && query[index] !== '"') {
            raw += query[index];
            index += 1;
          }
          if (index < length && query[index] === '"') index += 1;
        } else {
          raw += query[index];
          index += 1;
        }
      }
    }
    const trimmed = raw.trim();
    if (trimmed) tokens.push({ raw: trimmed, quoted });
  }
  return tokens;
}

export function parseGithubResourceSearchQuery(query: string): GithubResourceSearchToken[] {
  const result: GithubResourceSearchToken[] = [];
  for (const { raw, quoted } of tokenize(query)) {
    let body = raw;
    let negated = false;
    if (!quoted && body.startsWith("-") && body.length > 1) {
      negated = true;
      body = body.slice(1);
    }
    const lower = body.toLocaleLowerCase();
    if (!quoted) {
      const colonIndex = body.indexOf(":");
      if (colonIndex > 0) {
        const key = body.slice(0, colonIndex).toLocaleLowerCase();
        const value = body.slice(colonIndex + 1).trim().toLocaleLowerCase();
        if (RESOURCE_QUALIFIERS.has(key) && value) {
          result.push({ kind: "qualifier", key, value, negated });
          continue;
        }
      }
      if (body.startsWith("@") && body.length > 1) {
        result.push({ kind: "mention", value: lower.slice(1), negated });
        continue;
      }
      const refMatch = body.match(REFERENCE_TOKEN);
      if (refMatch) {
        result.push({
          kind: "reference",
          prefix: (refMatch[1] ?? "").toLocaleLowerCase(),
          number: refMatch[2],
          negated,
        });
        continue;
      }
    }
    if (lower) result.push({ kind: "text", value: lower, negated });
  }
  return result;
}

/** Positive plain-text terms to highlight in PR or issue titles. */
export function githubResourceSearchHighlightTerms(query: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const token of parseGithubResourceSearchQuery(query)) {
    if (token.kind !== "text" || token.negated) continue;
    if (!seen.has(token.value)) {
      seen.add(token.value);
      terms.push(token.value);
    }
  }
  return terms;
}

function detailLogins(authorLogin: string, detail: GithubInboxDetail | null | undefined, extra: readonly string[] = []): string[] {
  const logins: string[] = [];
  if (authorLogin) logins.push(authorLogin);
  if (detail) {
    if (detail.author_login) logins.push(detail.author_login);
    for (const actor of detail.approvers) if (actor.login) logins.push(actor.login);
    for (const actor of detail.changes_requested_by) if (actor.login) logins.push(actor.login);
    if (detail.last_comment_author) logins.push(detail.last_comment_author);
    if (detail.last_activity_author) logins.push(detail.last_activity_author);
  }
  for (const login of extra) if (login) logins.push(login);
  return logins;
}

function matchesReviewQualifier(reviewTone: string | null, value: string): boolean {
  if (!reviewTone) return false;
  if (value === "approved") return reviewTone === "approved";
  if (value === "changes" || value === "changes_requested" || value === "requested") return reviewTone === "changes";
  if (value === "pending" || value === "needs_review" || value === "review_required" || value === "needed") {
    return reviewTone === "pending";
  }
  return reviewTone.includes(value);
}

function matchesChecksQualifier(status: string, value: string): boolean {
  const normalized = status.toLocaleLowerCase();
  if (value === "pass" || value === "passed" || value === "green" || value === "success") {
    return normalized === "success";
  }
  if (value === "fail" || value === "failed" || value === "failing" || value === "red" || value === "failure") {
    return normalized === "failure";
  }
  if (value === "pending" || value === "running" || value === "yellow") {
    return normalized === "pending";
  }
  if (value === "none") return normalized === "none";
  return normalized.includes(value);
}

export type GithubPullSearchContext = {
  repository: string;
  repositoryAlias?: string | null;
  detail?: GithubInboxDetail | null;
  notification?: GithubInboxItem | null;
};

/**
 * Matches a channel pull request against the unified GitHub search syntax
 * (`author:`, `org:`, `review:`, `checks:`, `reason:`, `is:draft|linked|stale|unread|read|authored|review_requested`,
 * `@login`, `#number`, quoted phrases, and `-` negation).
 */
export function matchesGithubPullRequestSearch(
  pullRequest: GithubPullRequest,
  query: string,
  context: GithubPullSearchContext,
): boolean {
  const tokens = parseGithubResourceSearchQuery(query);
  if (tokens.length === 0) return true;

  const detail = context.detail ?? null;
  const notification = context.notification ?? null;
  const unread = Boolean(notification?.unread);
  const linked = Boolean(pullRequest.linked_thread_root_id);
  const review = detail ? githubReviewBadge(detail) : null;
  const orgTerms = githubAuthorOrgSearchTerms(detail);
  const logins = detailLogins(pullRequest.author_login, detail);
  const repoLower = context.repository.toLocaleLowerCase();
  const aliasLower = (context.repositoryAlias ?? "").toLocaleLowerCase();
  const numberText = String(pullRequest.number);

  let haystack: string | null = null;
  const getHaystack = () => {
    if (haystack !== null) return haystack;
    const parts: string[] = [
      pullRequest.title,
      context.repository,
      numberText,
      `#${numberText}`,
      `${context.repository}#${numberText}`,
      pullRequest.state,
      pullRequest.is_draft ? "draft" : "open",
      pullRequest.checks.status,
      ...pullRequest.checks.failing_checks,
      ...orgTerms,
    ];
    if (aliasLower) parts.push(aliasLower, `${aliasLower}#${numberText}`);
    if (review) parts.push(review.label, review.tone);
    if (notification) parts.push(notification.reason, githubInboxReasonLabel(notification.reason));
    if (pullRequest.linked_task_number) parts.push(`task #${pullRequest.linked_task_number}`, `#${pullRequest.linked_task_number}`);
    if (pullRequest.linked_task_status) parts.push(pullRequest.linked_task_status);
    if (pullRequest.linked_assignee_name) parts.push(pullRequest.linked_assignee_name);
    for (const login of logins) parts.push(login, `@${login}`);
    haystack = parts.join(" ").toLocaleLowerCase();
    return haystack;
  };

  for (const token of tokens) {
    let matched = false;
    if (token.kind === "qualifier") {
      const { key, value } = token;
      if (key === "is" || key === "state" || key === "type") {
        switch (value) {
          case "pr":
          case "pull":
          case "pullrequest":
          case "pull_request": matched = true; break;
          case "issue": matched = false; break;
          case "open": matched = pullRequest.state.toLocaleLowerCase() === "open"; break;
          case "draft": matched = pullRequest.is_draft; break;
          case "ready": matched = !pullRequest.is_draft; break;
          case "linked":
          case "thread": matched = linked; break;
          case "stale": matched = pullRequest.review_is_stale; break;
          case "unread": matched = unread; break;
          case "read": matched = !unread; break;
          case "authored": matched = pullRequest.is_authored; break;
          case "review_requested":
          case "review": matched = pullRequest.is_review_requested; break;
          default: matched = false;
        }
      } else if (key === "repo") {
        matched = repoLower.includes(value) || (Boolean(aliasLower) && aliasLower.includes(value));
      } else if (key === "author") {
        const needle = value.replace(/^@/, "");
        const author = (detail?.author_login || pullRequest.author_login).toLocaleLowerCase();
        matched = author.includes(needle);
      } else if (key === "org") {
        matched = orgTerms.some((term) => term.toLocaleLowerCase().includes(value));
      } else if (key === "review") {
        matched = matchesReviewQualifier(review?.tone ?? null, value);
      } else if (key === "checks") {
        matched = matchesChecksQualifier(pullRequest.checks.status, value);
      } else if (key === "reason") {
        matched = Boolean(
          notification && (
            notification.reason.toLocaleLowerCase().includes(value)
            || githubInboxReasonLabel(notification.reason).toLocaleLowerCase().includes(value)
          ),
        );
      }
    } else if (token.kind === "mention") {
      matched = logins.some((login) => login.toLocaleLowerCase().includes(token.value));
    } else if (token.kind === "reference") {
      if (numberText.startsWith(token.number)) {
        matched = !token.prefix
          || repoLower.includes(token.prefix)
          || (Boolean(aliasLower) && aliasLower.includes(token.prefix));
      }
    } else {
      matched = getHaystack().includes(token.value);
    }
    if (token.negated ? matched : !matched) return false;
  }
  return true;
}

export type GithubIssueSearchContext = {
  repository: string;
  repositoryAlias?: string | null;
  reviewLogin: string;
  detail?: GithubInboxDetail | null;
  notification?: GithubInboxItem | null;
};

/**
 * Matches a channel issue against the unified GitHub search syntax
 * (`author:`, `org:`, `label:`, `assignee:`, `reason:`, `is:linked|unread|read|assigned|authored|related`,
 * `@login`, `#number`, quoted phrases, and `-` negation).
 */
export function matchesGithubIssueSearch(
  issue: GithubIssue,
  query: string,
  context: GithubIssueSearchContext,
): boolean {
  const tokens = parseGithubResourceSearchQuery(query);
  if (tokens.length === 0) return true;

  const detail = context.detail ?? null;
  const notification = context.notification ?? null;
  const unread = Boolean(notification?.unread);
  const linked = Boolean(issue.linked_thread_root_id);
  const loginLower = context.reviewLogin.trim().toLocaleLowerCase();
  const isAssigned = Boolean(
    loginLower && issue.assignee_logins.some((assignee) => assignee.toLocaleLowerCase() === loginLower),
  );
  const isAuthored = Boolean(loginLower && issue.author_login.toLocaleLowerCase() === loginLower);
  const orgTerms = githubAuthorOrgSearchTerms(detail);
  const logins = detailLogins(issue.author_login, detail, issue.assignee_logins);
  const repoLower = context.repository.toLocaleLowerCase();
  const aliasLower = (context.repositoryAlias ?? "").toLocaleLowerCase();
  const numberText = String(issue.number);

  let haystack: string | null = null;
  const getHaystack = () => {
    if (haystack !== null) return haystack;
    const parts: string[] = [
      issue.title,
      context.repository,
      numberText,
      `#${numberText}`,
      `${context.repository}#${numberText}`,
      issue.state,
      ...issue.labels.map((label) => label.name),
      ...orgTerms,
    ];
    if (aliasLower) parts.push(aliasLower, `${aliasLower}#${numberText}`);
    if (notification) parts.push(notification.reason, githubInboxReasonLabel(notification.reason));
    if (issue.linked_task_number) parts.push(`task #${issue.linked_task_number}`, `#${issue.linked_task_number}`);
    if (issue.linked_task_status) parts.push(issue.linked_task_status);
    if (issue.linked_assignee_name) parts.push(issue.linked_assignee_name);
    for (const login of logins) parts.push(login, `@${login}`);
    haystack = parts.join(" ").toLocaleLowerCase();
    return haystack;
  };

  for (const token of tokens) {
    let matched = false;
    if (token.kind === "qualifier") {
      const { key, value } = token;
      if (key === "is" || key === "state" || key === "type") {
        switch (value) {
          case "issue": matched = true; break;
          case "pr":
          case "pull": matched = false; break;
          case "open": matched = issue.state.toLocaleLowerCase() === "open"; break;
          case "linked":
          case "thread": matched = linked; break;
          case "unread": matched = unread; break;
          case "read": matched = !unread; break;
          case "assigned": matched = isAssigned; break;
          case "authored": matched = isAuthored; break;
          case "related": matched = issue.is_related; break;
          default: matched = false;
        }
      } else if (key === "repo") {
        matched = repoLower.includes(value) || (Boolean(aliasLower) && aliasLower.includes(value));
      } else if (key === "author") {
        const needle = value.replace(/^@/, "");
        const author = (detail?.author_login || issue.author_login).toLocaleLowerCase();
        matched = author.includes(needle);
      } else if (key === "org") {
        matched = orgTerms.some((term) => term.toLocaleLowerCase().includes(value));
      } else if (key === "label") {
        matched = issue.labels.some((label) => label.name.toLocaleLowerCase().includes(value));
      } else if (key === "assignee") {
        const needle = value.replace(/^@/, "");
        matched = issue.assignee_logins.some((assignee) => assignee.toLocaleLowerCase().includes(needle));
      } else if (key === "reason") {
        matched = Boolean(
          notification && (
            notification.reason.toLocaleLowerCase().includes(value)
            || githubInboxReasonLabel(notification.reason).toLocaleLowerCase().includes(value)
          ),
        );
      }
    } else if (token.kind === "mention") {
      matched = logins.some((login) => login.toLocaleLowerCase().includes(token.value));
    } else if (token.kind === "reference") {
      if (numberText.startsWith(token.number)) {
        matched = !token.prefix
          || repoLower.includes(token.prefix)
          || (Boolean(aliasLower) && aliasLower.includes(token.prefix));
      }
    } else {
      matched = getHaystack().includes(token.value);
    }
    if (token.negated ? matched : !matched) return false;
  }
  return true;
}
