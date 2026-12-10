import {
  Bot,
  Check,
  CircleCheck,
  CircleDot,
  CircleX,
  Clock3,
  ExternalLink,
  GitPullRequest,
  LoaderCircle,
  MessageCircle,
  MessageSquare,
  RefreshCw,
} from "lucide-react";
import { type CSSProperties, type ReactNode, type RefObject, useRef } from "react";

import { githubInboxReasonLabel } from "../github-inbox";
import {
  githubDiffStats,
  githubReviewBadge,
  useGithubInboxDetailState,
} from "../github-inbox-details";
import type { GithubInboxItem, GithubIssue, GithubLabel, GithubPullRequest } from "../types";
import { formatRelativeTime, formatTime } from "../ui-utils";
import {
  GithubActivityMeta,
  GithubAuthorMeta,
  GithubAvatar,
  GithubDiffMeta,
  GithubReviewMeta,
} from "./GithubItemDetailStrip";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function HighlightedTitle({ text, terms }: { text: string; terms?: readonly string[] }) {
  if (!terms || terms.length === 0) return <span>{text}</span>;
  const cleaned = terms.filter((term) => term.length > 0).sort((a, b) => b.length - a.length);
  if (cleaned.length === 0) return <span>{text}</span>;
  const pattern = new RegExp(`(${cleaned.map(escapeRegExp).join("|")})`, "ig");
  const lowerSet = new Set(cleaned.map((term) => term.toLocaleLowerCase()));
  return (
    <span>
      {text.split(pattern).map((part, index) =>
        lowerSet.has(part.toLocaleLowerCase())
          ? <mark className="github-inbox-match" key={`${index}-${part}`}>{part}</mark>
          : part,
      )}
    </span>
  );
}

export type GithubTableLayout = "default" | "issues";

/** Sticky column header bar shared across GitHub notifications, PRs, and issues tables. */
export function GithubTableHeader({ layout = "default" }: { layout?: GithubTableLayout }) {
  if (layout === "issues") {
    return (
      <div className="github-inbox-table-head" aria-hidden="true">
        <span className="github-inbox-th-type" />
        <span className="github-inbox-th-main">Issue</span>
        <span className="github-inbox-th-labels">Labels</span>
        <span className="github-inbox-th-author">Author</span>
        <span className="github-inbox-th-activity">Activity</span>
        <span className="github-inbox-th-lantor">Lantor</span>
        <span className="github-inbox-th-updated">Updated</span>
      </div>
    );
  }
  return (
    <div className="github-inbox-table-head" aria-hidden="true">
      <span className="github-inbox-th-type" />
      <span className="github-inbox-th-main">Thread</span>
      <span className="github-inbox-th-diff">Diff</span>
      <span className="github-inbox-th-author">Author</span>
      <span className="github-inbox-th-review">Review</span>
      <span className="github-inbox-th-activity">Activity</span>
      <span className="github-inbox-th-lantor">Lantor</span>
      <span className="github-inbox-th-updated">Updated</span>
    </div>
  );
}

export type GithubResourceRowProps = {
  layout?: GithubTableLayout;
  rowRef?: RefObject<HTMLElement | null>;
  className?: string;
  dataThreadId?: string;
  dataNumber?: number;
  dataState?: string;
  unread?: boolean;
  highlighted?: boolean;
  selected?: boolean;
  typeStatus?: string;
  typeIcon: ReactNode;
  title: string;
  titleHighlightTerms?: readonly string[];
  titleClassName?: string;
  openAriaLabel: string;
  onOpen: () => void;
  sublineMeta: ReactNode;
  sublineLinks?: ReactNode;
  inlineEndMeta?: ReactNode;
  diffCell?: ReactNode;
  labelsCell?: ReactNode;
  authorCell: ReactNode;
  reviewCell?: ReactNode;
  activityCell: ReactNode;
  lantorCell?: ReactNode;
  updatedTime: ReactNode;
  updatedSecondary?: ReactNode;
  onDone?: () => void;
};

/** Shared responsive table row shell for notifications, channel PRs, and channel issues. */
export function GithubResourceRow({
  layout = "default",
  rowRef,
  className,
  dataThreadId,
  dataNumber,
  dataState,
  unread = false,
  highlighted = false,
  selected = false,
  typeStatus,
  typeIcon,
  title,
  titleHighlightTerms,
  titleClassName,
  openAriaLabel,
  onOpen,
  sublineMeta,
  sublineLinks,
  inlineEndMeta,
  diffCell,
  labelsCell,
  authorCell,
  reviewCell,
  activityCell,
  lantorCell,
  updatedTime,
  updatedSecondary,
  onDone,
}: GithubResourceRowProps) {
  return (
    <article
      ref={rowRef}
      className={[
        "github-inbox-row",
        unread ? "unread" : "",
        highlighted ? "highlighted" : "",
        selected ? "selected" : "",
        onDone ? "has-done" : "",
        className ?? "",
      ].filter(Boolean).join(" ")}
      data-thread-id={dataThreadId}
      data-number={dataNumber}
      data-state={dataState}
      onClick={onOpen}
    >
      <span className="github-inbox-type" data-status={typeStatus} aria-hidden="true">
        {unread && <span className="github-inbox-unread-dot" />}
        {typeIcon}
      </span>

      <div
        className="github-inbox-row-main"
        role="button"
        tabIndex={0}
        aria-label={openAriaLabel}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          onOpen();
        }}
      >
        <h3 className={titleClassName}>
          <HighlightedTitle text={title} terms={titleHighlightTerms} />
        </h3>
        <div className="github-inbox-row-sub">
          <div className="github-inbox-row-meta">
            {sublineMeta}
            {inlineEndMeta && (
              <span className="github-inbox-row-inline">
                {inlineEndMeta}
              </span>
            )}
          </div>
          {sublineLinks && (
            <div className="github-inbox-links">
              {sublineLinks}
            </div>
          )}
        </div>
      </div>

      {layout === "issues" ? (
        <div className="github-inbox-cell github-inbox-cell-labels" aria-label="Labels">
          {labelsCell ?? <span className="github-inbox-cell-empty" aria-hidden="true">—</span>}
        </div>
      ) : (
        <div className="github-inbox-cell github-inbox-cell-diff" aria-label="Diff stats">
          {diffCell ?? <span className="github-inbox-cell-empty" aria-hidden="true">—</span>}
        </div>
      )}

      <div className="github-inbox-cell github-inbox-cell-author" aria-label="Author">
        {authorCell}
      </div>

      {layout === "default" && (
        <div className="github-inbox-cell github-inbox-cell-review" aria-label="Review status">
          {reviewCell ?? <span className="github-inbox-cell-empty" aria-hidden="true">—</span>}
        </div>
      )}

      <div className="github-inbox-cell github-inbox-cell-activity" aria-label="Recent activity">
        {activityCell}
      </div>

      <div
        className="github-inbox-cell github-inbox-cell-lantor"
        aria-label="Lantor actions"
        onClick={(event) => event.stopPropagation()}
      >
        {lantorCell ?? <span className="github-inbox-cell-empty" aria-hidden="true">—</span>}
      </div>

      <div className="github-inbox-cell github-inbox-cell-updated">
        <div className="github-inbox-row-end">
          {updatedTime}
          {onDone && (
            <button
              type="button"
              className="github-inbox-done"
              title="Done"
              aria-label="Done"
              onClick={(event) => {
                event.stopPropagation();
                onDone();
              }}
            >
              <Check size={16} />
            </button>
          )}
        </div>
        {updatedSecondary && <span className="github-inbox-row-reason">{updatedSecondary}</span>}
      </div>
    </article>
  );
}

export function pullCheckSummaryLabel(pullRequest: GithubPullRequest) {
  const { checks } = pullRequest;
  if (checks.status === "failure") {
    const failing = checks.failing_checks.slice(0, 2).join(", ");
    return failing ? `${checks.failed} failed: ${failing}` : `${checks.failed} failed`;
  }
  if (checks.status === "pending") {
    return `${checks.pending} pending`;
  }
  if (checks.status === "success") {
    return `${checks.total} passed`;
  }
  return "";
}

export function pullStaleReviewLabel(pullRequest: GithubPullRequest) {
  const commits = pullRequest.review_commits_ahead;
  if (commits && commits > 0) {
    return `+${commits} ${commits === 1 ? "commit" : "commits"}`;
  }
  return "New commits";
}

/** Compact inline CI check summary badge shared by channel PRs and enriched notifications. */
export function GithubPullChecksChip({ pullRequest }: { pullRequest: GithubPullRequest }) {
  const label = pullCheckSummaryLabel(pullRequest);
  if (!label) return null;
  const fullTitle = pullRequest.checks.failing_checks.length > 0
    ? `Checks: ${pullRequest.checks.failing_checks.join(", ")}`
    : `Checks: ${label}`;
  return (
    <span className={`github-check-summary ${pullRequest.checks.status}`} title={fullTitle}>
      {pullRequest.checks.status === "failure" ? (
        <CircleX size={13} aria-hidden="true" />
      ) : pullRequest.checks.status === "pending" ? (
        <Clock3 size={13} aria-hidden="true" />
      ) : (
        <CircleCheck size={13} aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  );
}

function statusLabel(value: string | null) {
  return value ? value.replace(/_/g, " ") : "";
}

function compactStaleBadge(label: string) {
  if (label === "New commits") return "New";
  const match = /^(\+\d+)\s+commits?$/i.exec(label.trim());
  return match ? match[1] : label;
}

export type GithubLantorActionsProps = {
  threadRootId?: string | null;
  linkedTaskNumber?: number | null;
  linkedTaskStatus?: string | null;
  linkedAssigneeName?: string | null;
  /** Label shown while the linked task is in progress, e.g. "Reviewing…". */
  runningLabel?: string;
  showRereview?: boolean;
  staleLabel?: string;
  staleTitle?: string;
  rereviewing?: boolean;
  rereviewBusy?: boolean;
  onRereview?: () => void;
  onOpenThread?: () => void;
  primaryActionLabel?: string;
  primaryActionDisabled?: boolean;
  primaryActionTitle?: string;
  onPrimaryAction?: () => void;
};

/**
 * Dedicated Lantor action stack rendered inside the aligned `Lantor` column:
 * solid 28px buttons for Re-review, linked thread jump, and Agent dispatch.
 *
 * The thread button reads "Open thread" whatever the linked task's status: a
 * done task only means the agent's run ended, not that the pull request or
 * issue is settled. Only a task in progress shows that the agent is still
 * working; the task number, status and assignee stay in the tooltip.
 */
export function GithubLantorActions({
  threadRootId = null,
  linkedTaskNumber = null,
  linkedTaskStatus = null,
  linkedAssigneeName = null,
  runningLabel = "Reviewing…",
  showRereview = false,
  staleLabel = "New commits",
  staleTitle,
  rereviewing = false,
  rereviewBusy = false,
  onRereview,
  onOpenThread,
  primaryActionLabel,
  primaryActionDisabled = false,
  primaryActionTitle,
  onPrimaryAction,
}: GithubLantorActionsProps) {
  const hasThread = Boolean(threadRootId && onOpenThread);
  const hasRereview = Boolean(showRereview && hasThread && onRereview);
  const hasPrimary = Boolean(!hasThread && primaryActionLabel && onPrimaryAction);
  if (!hasThread && !hasPrimary) return null;

  const taskText = linkedTaskNumber
    ? `Task #${linkedTaskNumber}${linkedTaskStatus ? ` · ${statusLabel(linkedTaskStatus)}` : ""}`
    : null;
  const running = Boolean(linkedTaskNumber && linkedTaskStatus === "in_progress");
  const threadLabel = running ? runningLabel : "Open thread";
  const threadDetail = [taskText, linkedAssigneeName].filter(Boolean).join(" · ");
  const threadTitle = threadDetail ? `Open Lantor thread · ${threadDetail}` : "Open Lantor thread";
  const rereviewTitle = staleTitle
    ? `Re-review ${staleLabel.toLowerCase()} (${staleTitle})`
    : "Re-review new commits in the existing review thread";

  return (
    <>
      {hasRereview && (
        <button
          type="button"
          className="github-lantor-btn github-inbox-rereview"
          disabled={rereviewBusy}
          title={rereviewTitle}
          onClick={(event) => {
            event.stopPropagation();
            onRereview!();
          }}
        >
          {rereviewing ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />}
          <span className="github-lantor-btn-label">{rereviewing ? "Starting…" : "Re-review"}</span>
          {!rereviewing && (
            <span className="github-lantor-btn-badge">{compactStaleBadge(staleLabel)}</span>
          )}
        </button>
      )}
      {hasThread && (
        <button
          type="button"
          className={running ? "github-lantor-btn github-inbox-thread is-running" : "github-lantor-btn github-inbox-thread"}
          title={threadTitle}
          aria-label={threadDetail ? `${threadLabel} · ${threadDetail}` : threadLabel}
          onClick={(event) => {
            event.stopPropagation();
            onOpenThread!();
          }}
        >
          {running ? (
            <LoaderCircle className="spin" size={13} aria-hidden="true" />
          ) : (
            <MessageSquare size={13} aria-hidden="true" />
          )}
          <span className="github-lantor-btn-label">{threadLabel}</span>
        </button>
      )}
      {hasPrimary && (
        <button
          type="button"
          className="github-lantor-btn github-inbox-review"
          disabled={primaryActionDisabled}
          title={primaryActionTitle}
          onClick={(event) => {
            event.stopPropagation();
            onPrimaryAction!();
          }}
        >
          <Bot size={13} aria-hidden="true" />
          <span className="github-lantor-btn-label">{primaryActionLabel}</span>
        </button>
      )}
    </>
  );
}

function issueLabelStyle(label: GithubLabel): CSSProperties {
  const hex = label.color.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return {};
  return {
    backgroundColor: `#${hex}20`,
    borderColor: `#${hex}66`,
  };
}

type GithubPullTableRowProps = {
  repository: string;
  pullRequest: GithubPullRequest;
  notification?: GithubInboxItem | null;
  selected?: boolean;
  highlightTerms?: readonly string[];
  canReview: boolean;
  rereviewing: boolean;
  rereviewBusy: boolean;
  onOpen: (pullRequest: GithubPullRequest, notification?: GithubInboxItem | null) => void;
  onDone?: (notification: GithubInboxItem) => void;
  onOpenThread: (threadRootId: string) => void;
  onReview: (pullRequest: GithubPullRequest) => void;
  onRereview: (pullRequest: GithubPullRequest) => void;
};

/** One pull request in a bound channel's GitHub tab, rendered with the unified 6-column table. */
export function GithubPullTableRow({
  repository,
  pullRequest,
  notification = null,
  selected = false,
  highlightTerms,
  canReview,
  rereviewing,
  rereviewBusy,
  onOpen,
  onDone,
  onOpenThread,
  onReview,
  onRereview,
}: GithubPullTableRowProps) {
  const rowRef = useRef<HTMLElement | null>(null);
  const unread = Boolean(notification?.unread);
  const linked = Boolean(pullRequest.linked_thread_root_id);
  const { detail, loading: detailLoading } = useGithubInboxDetailState({
    repository,
    number: pullRequest.number,
    subject_type: "PullRequest",
    updated_at: pullRequest.updated_at,
    unread,
  }, rowRef);

  const hasDiffStats = Boolean(detail && githubDiffStats(detail));
  const hasReviewOrReactions = Boolean(detail && (githubReviewBadge(detail) || detail.reactions.length > 0));
  const reasonLabel = notification ? githubInboxReasonLabel(notification.reason) : null;
  const secondaryTag = unread && reasonLabel
    ? reasonLabel
    : pullRequest.is_draft
      ? "draft"
      : pullRequest.is_review_requested
        ? "review requested"
        : pullRequest.is_authored
          ? "authored"
          : reasonLabel;

  const updatedTime = (
    <time dateTime={pullRequest.updated_at} title={formatTime(pullRequest.updated_at)}>
      {formatRelativeTime(pullRequest.updated_at)}
    </time>
  );

  return (
    <GithubResourceRow
      layout="default"
      rowRef={rowRef}
      className={[
        "github-pull-card",
        linked ? "linked" : "",
        pullRequest.review_is_stale ? "stale" : "",
      ].filter(Boolean).join(" ")}
      dataNumber={pullRequest.number}
      dataState={pullRequest.is_draft ? "draft" : pullRequest.state.toLocaleLowerCase()}
      unread={unread}
      selected={selected}
      typeStatus={pullRequest.is_draft ? "draft" : "open"}
      typeIcon={<GitPullRequest size={16} />}
      title={pullRequest.title}
      titleHighlightTerms={highlightTerms}
      titleClassName="github-pull-title"
      openAriaLabel={`${unread ? "Unread: " : ""}Open PR #${pullRequest.number}: ${pullRequest.title} on GitHub`}
      onOpen={() => onOpen(pullRequest, notification)}
      sublineMeta={
        <>
          <span className="github-row-number">#{pullRequest.number}</span>
          <GithubPullChecksChip pullRequest={pullRequest} />
          {unread && reasonLabel && (
            <mark className="github-row-pill notification" title="Unread in your GitHub inbox">
              {reasonLabel}
            </mark>
          )}
          {pullRequest.is_draft && <mark className="github-row-pill draft">Draft</mark>}
        </>
      }
      inlineEndMeta={
        <>
          {secondaryTag && <em>{secondaryTag}</em>}
          {updatedTime}
        </>
      }
      lantorCell={
        <GithubLantorActions
          threadRootId={pullRequest.linked_thread_root_id}
          linkedTaskNumber={pullRequest.linked_task_number}
          linkedTaskStatus={pullRequest.linked_task_status}
          linkedAssigneeName={pullRequest.linked_assignee_name}
          showRereview={pullRequest.review_is_stale}
          staleLabel={pullStaleReviewLabel(pullRequest)}
          staleTitle={
            pullRequest.review_anchor_sha
              ? `Reviewed ${pullRequest.review_anchor_sha.slice(0, 7)}; current head ${pullRequest.head_sha.slice(0, 7)}`
              : undefined
          }
          rereviewing={rereviewing}
          rereviewBusy={rereviewBusy}
          onRereview={() => onRereview(pullRequest)}
          onOpenThread={() => {
            if (pullRequest.linked_thread_root_id) onOpenThread(pullRequest.linked_thread_root_id);
          }}
          primaryActionLabel="Review with agent"
          primaryActionDisabled={!canReview}
          primaryActionTitle={!canReview ? "Add an agent to review this pull request" : undefined}
          onPrimaryAction={() => onReview(pullRequest)}
        />
      }
      diffCell={
        detail ? (
          hasDiffStats ? (
            <GithubDiffMeta detail={detail} stacked />
          ) : (
            <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
          )
        ) : detailLoading ? (
          <div className="github-inbox-cell-skeleton" aria-hidden="true">
            <span className="github-inbox-placeholder-pill short" />
          </div>
        ) : (
          <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
        )
      }
      authorCell={
        detail ? (
          <GithubAuthorMeta detail={detail} stacked />
        ) : (
          <div className="github-inbox-author github-inbox-author-stacked">
            <div className="github-inbox-author-primary">
              <GithubAvatar login={pullRequest.author_login} url="" size={18} />
              <span className="github-inbox-author-login">@{pullRequest.author_login}</span>
            </div>
          </div>
        )
      }
      reviewCell={
        detail ? (
          hasReviewOrReactions ? (
            <GithubReviewMeta detail={detail} includeReactions />
          ) : (
            <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
          )
        ) : detailLoading ? (
          <div className="github-inbox-cell-skeleton" aria-hidden="true">
            <span className="github-inbox-placeholder-pill medium" />
          </div>
        ) : (
          <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
        )
      }
      activityCell={
        detail ? (
          <GithubActivityMeta detail={detail} />
        ) : detailLoading ? (
          <div className="github-inbox-cell-skeleton" aria-hidden="true">
            <span className="github-inbox-placeholder-pill long" />
          </div>
        ) : (
          <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
        )
      }
      updatedTime={updatedTime}
      updatedSecondary={secondaryTag}
      onDone={notification && onDone ? () => onDone(notification) : undefined}
    />
  );
}

type GithubIssueTableRowProps = {
  repository: string;
  issue: GithubIssue;
  relation: { assigned: boolean; authored: boolean; involved: boolean };
  notification?: GithubInboxItem | null;
  selected?: boolean;
  highlightTerms?: readonly string[];
  canInvestigate: boolean;
  onOpenDrawer: (issue: GithubIssue, notification?: GithubInboxItem | null) => void;
  onOpenGithub: (issue: GithubIssue, notification?: GithubInboxItem | null) => void;
  onDone?: (notification: GithubInboxItem) => void;
  onOpenThread: (threadRootId: string) => void;
};

/** One issue in a bound channel's GitHub tab, rendered with the unified 5-column issues table. */
export function GithubIssueTableRow({
  repository,
  issue,
  relation,
  notification = null,
  selected = false,
  highlightTerms,
  canInvestigate,
  onOpenDrawer,
  onOpenGithub,
  onDone,
  onOpenThread,
}: GithubIssueTableRowProps) {
  const rowRef = useRef<HTMLElement | null>(null);
  const unread = Boolean(notification?.unread);
  const linked = Boolean(issue.linked_thread_root_id);
  const { detail } = useGithubInboxDetailState({
    repository,
    number: issue.number,
    subject_type: "Issue",
    updated_at: issue.updated_at,
    unread,
  }, rowRef);

  const reasonLabel = notification ? githubInboxReasonLabel(notification.reason) : null;
  const secondaryTag = unread && reasonLabel
    ? reasonLabel
    : relation.assigned
      ? "assigned"
      : relation.authored
        ? "authored"
        : relation.involved
          ? "involved"
          : reasonLabel;

  const updatedTime = (
    <time dateTime={issue.updated_at} title={formatTime(issue.updated_at)}>
      {formatRelativeTime(issue.updated_at)}
    </time>
  );

  return (
    <GithubResourceRow
      layout="issues"
      rowRef={rowRef}
      className={["github-issue-card", linked ? "linked" : ""].filter(Boolean).join(" ")}
      dataNumber={issue.number}
      dataState={issue.state.toLocaleLowerCase()}
      unread={unread}
      selected={selected}
      typeStatus="open"
      typeIcon={<CircleDot size={16} />}
      title={issue.title}
      titleHighlightTerms={highlightTerms}
      titleClassName="github-issue-title"
      openAriaLabel={`${unread ? "Unread: " : ""}Inspect issue #${issue.number}: ${issue.title}`}
      onOpen={() => onOpenDrawer(issue, notification)}
      sublineMeta={
        <>
          <span className="github-row-number">#{issue.number}</span>
          <button
            type="button"
            className="github-row-external"
            aria-label={`Open issue #${issue.number} on GitHub`}
            title="Open on GitHub"
            onClick={(event) => {
              event.stopPropagation();
              onOpenGithub(issue, notification);
            }}
          >
            <ExternalLink size={12} />
          </button>
          {unread && reasonLabel && (
            <mark className="github-row-pill notification" title="Unread in your GitHub inbox">
              {reasonLabel}
            </mark>
          )}
        </>
      }
      inlineEndMeta={
        <>
          {secondaryTag && <em>{secondaryTag}</em>}
          {updatedTime}
        </>
      }
      lantorCell={
        <GithubLantorActions
          threadRootId={issue.linked_thread_root_id}
          linkedTaskNumber={issue.linked_task_number}
          linkedTaskStatus={issue.linked_task_status}
          linkedAssigneeName={issue.linked_assignee_name}
          runningLabel="Investigating…"
          onOpenThread={() => {
            if (issue.linked_thread_root_id) onOpenThread(issue.linked_thread_root_id);
          }}
          primaryActionLabel="Investigate"
          primaryActionDisabled={!canInvestigate}
          primaryActionTitle={!canInvestigate ? "Add an agent to investigate this issue" : undefined}
          onPrimaryAction={() => onOpenDrawer(issue, notification)}
        />
      }
      labelsCell={
        issue.labels.length > 0 ? (
          <div className="github-issue-labels">
            {issue.labels.slice(0, 3).map((label) => (
              <span style={issueLabelStyle(label)} key={label.name} title={label.name}>
                {label.name}
              </span>
            ))}
            {issue.labels.length > 3 && (
              <span className="overflow">+{issue.labels.length - 3}</span>
            )}
          </div>
        ) : (
          <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
        )
      }
      authorCell={
        detail ? (
          <GithubAuthorMeta detail={detail} stacked />
        ) : (
          <div className="github-inbox-author github-inbox-author-stacked">
            <div className="github-inbox-author-primary">
              <GithubAvatar login={issue.author_login} url="" size={18} />
              <span className="github-inbox-author-login">@{issue.author_login}</span>
            </div>
          </div>
        )
      }
      activityCell={
        detail ? (
          <>
            <GithubActivityMeta detail={detail} />
            {detail.reactions.length > 0 && <GithubReviewMeta detail={detail} includeReactions />}
          </>
        ) : (
          <span className={`github-inbox-activity${issue.comments_count === 0 ? " muted" : ""}`}>
            <MessageCircle size={12} aria-hidden="true" />
            <span className="github-inbox-activity-text">
              {issue.comments_count === 0 ? "No comments" : `${issue.comments_count} ${issue.comments_count === 1 ? "comment" : "comments"}`}
            </span>
          </span>
        )
      }
      updatedTime={updatedTime}
      updatedSecondary={secondaryTag}
      onDone={notification && onDone ? () => onDone(notification) : undefined}
    />
  );
}
