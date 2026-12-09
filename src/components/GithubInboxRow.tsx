import {
  Bell,
  Bot,
  CircleDot,
  GitCommitHorizontal,
  GitPullRequest,
  Hash,
  LoaderCircle,
  MessageSquare,
  MessagesSquare,
  RefreshCw,
  ShieldAlert,
  Tag,
} from "lucide-react";

import { useRef } from "react";
import { githubInboxItemState, githubInboxReasonLabel } from "../github-inbox";
import {
  githubDiffStats,
  githubInboxReviewStaleness,
  githubReviewBadge,
  useGithubInboxDetailState,
} from "../github-inbox-details";
import { type GithubReferenceIndex, githubReferenceStatus } from "../github-references";
import type { GithubInboxItem, GithubPullRequest } from "../types";
import { formatRelativeTime, formatTime } from "../ui-utils";
import {
  GithubActivityMeta,
  GithubAuthorMeta,
  GithubDiffMeta,
  GithubReviewMeta,
} from "./GithubItemDetailStrip";
import { GithubReferenceLink, GithubStatusIcon, useGithubReferenceItem } from "./GithubReferenceLink";
import {
  GithubPullChecksChip,
  GithubResourceRow,
  GithubTableHeader,
} from "./GithubResourceTable";

function statusLabel(value: string | null) {
  return value ? value.replace(/_/g, " ") : "";
}

function SubjectIcon({ type }: { type: string }) {
  const props = { size: 16, "aria-hidden": true } as const;
  if (type === "PullRequest") return <GitPullRequest {...props} />;
  if (type === "Issue") return <CircleDot {...props} />;
  if (type === "Release") return <Tag {...props} />;
  if (type === "Discussion") return <MessagesSquare {...props} />;
  if (type === "Commit") return <GitCommitHorizontal {...props} />;
  if (type === "RepositoryAdvisory" || type === "RepositoryVulnerabilityAlert") return <ShieldAlert {...props} />;
  return <Bell {...props} />;
}

type GithubInboxRowProps = {
  item: GithubInboxItem;
  references: GithubReferenceIndex;
  highlighted?: boolean;
  /** Keyboard-focused row in the inbox list. */
  selected?: boolean;
  /** Search terms to softly highlight inside the title. */
  highlightTerms?: readonly string[];
  /** The bound channel's name, shown as a link to its GitHub tab. */
  channelName?: string | null;
  /** Optional channel PR metadata to enrich PR notifications with CI/task/stale signals. */
  pullContext?: GithubPullRequest | null;
  rereviewing?: boolean;
  rereviewBusy?: boolean;
  /** Opens the thread's GitHub page and marks it read. */
  onOpen: (item: GithubInboxItem) => void;
  onDone: (item: GithubInboxItem) => void;
  onOpenThread: (item: GithubInboxItem, threadRootId: string) => void;
  onOpenChannel?: (item: GithubInboxItem) => void;
  /** Hands the pull request to an agent; absent when it cannot be reviewed here. */
  onReview?: (item: GithubInboxItem, authorLogin?: string | null, authorOrg?: string | null) => void;
  /** Re-reviews new commits in the existing linked Lantor review thread. */
  onRereview?: (item: GithubInboxItem, channelId: string | null) => void;
};

/** Column header bar aligned with `GithubInboxRow` on desktop table widths. */
export function GithubInboxTableHeader() {
  return <GithubTableHeader layout="default" />;
}

/** One GitHub notification thread, in the GitHub inbox and in a channel's GitHub tab. */
export function GithubInboxRow({
  item,
  references,
  highlighted = false,
  selected = false,
  highlightTerms,
  channelName,
  pullContext = null,
  rereviewing = false,
  rereviewBusy = false,
  onOpen,
  onDone,
  onOpenThread,
  onOpenChannel,
  onReview,
  onRereview,
}: GithubInboxRowProps) {
  const rowRef = useRef<HTMLElement | null>(null);
  const link = item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue")
    ? { nameWithOwner: item.repository, number: item.number }
    : null;
  // Like GitHub, the type icon shows the PR or issue state once it is known.
  const reference = useGithubReferenceItem(link, references);
  const { detail, loading: detailLoading } = useGithubInboxDetailState(link ? item : null, rowRef);
  const resolvedState = githubInboxItemState(item, { detail, reference });
  const status = reference ? githubReferenceStatus(reference) : resolvedState;
  const iconKind = reference?.kind ?? (item.subject_type === "PullRequest" ? "pull" : item.subject_type === "Issue" ? "issue" : null);
  const canReview = Boolean(onReview && resolvedState !== "merged" && resolvedState !== "closed");
  const threadRootId = item.thread_root_id;
  const showChannel = Boolean(channelName && onOpenChannel);
  const linkedTaskNumber = pullContext?.linked_task_number ?? item.linked_task_number ?? null;
  const linkedTaskStatus = pullContext?.linked_task_status ?? item.linked_task_status ?? null;
  const linkedAssigneeName = pullContext?.linked_assignee_name ?? item.linked_assignee_name ?? null;
  const staleness = githubInboxReviewStaleness(item, { detail, resolvedState, pullContext });
  const showRereview = Boolean(
    staleness.isStale && threadRootId && item.number !== null && onRereview && (staleness.channelId || pullContext),
  );
  const reason = githubInboxReasonLabel(item.reason);
  const hasDiffStats = Boolean(detail && githubDiffStats(detail));
  const hasReviewOrReactions = Boolean(detail && (githubReviewBadge(detail) || detail.reactions.length > 0));
  const updated = (
    <time dateTime={item.updated_at} title={formatTime(item.updated_at)}>
      {formatRelativeTime(item.updated_at)}
    </time>
  );

  return (
    <GithubResourceRow
      layout="default"
      rowRef={rowRef}
      dataThreadId={item.thread_id}
      dataState={resolvedState ?? undefined}
      unread={item.unread}
      highlighted={highlighted}
      selected={selected}
      typeStatus={status ?? undefined}
      typeIcon={
        iconKind && status
          ? <GithubStatusIcon kind={iconKind} status={status} size={16} className="github-inbox-type-icon" />
          : <SubjectIcon type={item.subject_type} />
      }
      title={item.title}
      titleHighlightTerms={highlightTerms}
      openAriaLabel={`${item.unread ? "Unread: " : ""}Open ${item.title} on GitHub`}
      onOpen={() => onOpen(item)}
      sublineMeta={
        <>
          {link ? (
            <GithubReferenceLink
              href={item.url}
              link={link}
              references={references}
              compactLabel
              hideStatusIcon
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpen(item);
              }}
            />
          ) : (
            <span className="github-inbox-row-repository">{item.repository}</span>
          )}
          {pullContext && <GithubPullChecksChip pullRequest={pullContext} />}
          {threadRootId && linkedTaskNumber && (
            <mark
              className="github-row-pill linked"
              title={linkedAssigneeName ?? undefined}
            >
              Task #{linkedTaskNumber}
              {linkedTaskStatus ? ` · ${statusLabel(linkedTaskStatus)}` : ""}
            </mark>
          )}
          {staleness.isStale && (
            <mark className="github-row-pill stale" title={staleness.title}>
              {staleness.label}
            </mark>
          )}
        </>
      }
      inlineEndMeta={
        <>
          <em>{reason}</em>
          {updated}
        </>
      }
      sublineLinks={
        (threadRootId || showChannel || canReview) ? (
          <>
            {showChannel && (
              <button
                type="button"
                className="github-inbox-channel"
                title={`Open the GitHub tab of #${channelName}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenChannel!(item);
                }}
              >
                <Hash size={12} aria-hidden="true" />
                {channelName}
              </button>
            )}
            {showRereview && (
              <button
                type="button"
                className="github-inbox-rereview"
                disabled={rereviewBusy}
                title="Re-review new commits in the existing review thread"
                onClick={(event) => {
                  event.stopPropagation();
                  onRereview!(item, staleness.channelId);
                }}
              >
                {rereviewing ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />}
                {rereviewing ? "Starting…" : "Re-review"}
              </button>
            )}
            {threadRootId ? (
              <button
                type="button"
                className="github-inbox-thread"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenThread(item, threadRootId);
                }}
              >
                <MessageSquare size={13} />
                Open Lantor thread
              </button>
            ) : canReview ? (
              <button
                type="button"
                className="github-inbox-review"
                onClick={(event) => {
                  event.stopPropagation();
                  onReview!(item, detail?.author_login ?? null, detail?.author_org || null);
                }}
              >
                <Bot size={13} />
                Review with agent
              </button>
            ) : null}
          </>
        ) : undefined
      }
      diffCell={
        detail ? (
          hasDiffStats ? (
            <GithubDiffMeta detail={detail} stacked />
          ) : (
            <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
          )
        ) : detailLoading && item.subject_type === "PullRequest" ? (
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
        ) : detailLoading ? (
          <div className="github-inbox-cell-skeleton" aria-hidden="true">
            <span className="github-inbox-placeholder-avatar" />
            <span className="github-inbox-placeholder-pill medium" />
          </div>
        ) : (
          <span className="github-inbox-cell-empty" aria-hidden="true">—</span>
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
      updatedTime={updated}
      updatedSecondary={reason}
      onDone={() => onDone(item)}
    />
  );
}
