import { AlertCircle, Building2, Check, GraduationCap, MessageCircle } from "lucide-react";
import { useEffect, useState } from "react";

import {
  githubAuthorOrgBadge,
  githubAuthorPrBadge,
  githubDiffStats,
  githubDiscussionSummary,
  githubReactionEmoji,
  githubReviewBadge,
  type GithubAuthorOrgKind,
} from "../github-inbox-details";
import type { GithubInboxDetail } from "../types";
import { formatRelativeTime, formatTime } from "../ui-utils";

export function GithubAvatar({ login, url, size }: { login: string; url: string; size: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [url]);

  const initial = (login.trim()[0] ?? "?").toUpperCase();
  if (!url || failed) {
    return (
      <span
        className="github-inbox-avatar fallback"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        {initial}
      </span>
    );
  }
  return (
    <img
      className="github-inbox-avatar"
      src={url}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

function GithubOrgBadgeIcon({ logoUrl, kind }: { logoUrl: string | null; kind: GithubAuthorOrgKind }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [logoUrl]);

  if (logoUrl && !failed) {
    return (
      <img
        className="github-inbox-author-org-logo"
        src={logoUrl}
        alt=""
        width={13}
        height={13}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
    );
  }
  if (kind === "academic") {
    return <GraduationCap size={12} aria-hidden="true" data-org-icon="academic" />;
  }
  return <Building2 size={11} aria-hidden="true" data-org-icon="company" />;
}

type GithubItemDetailStripProps = {
  detail: GithubInboxDetail;
  /** Optional card-level updated timestamp when the surrounding layout has no separate time column. */
  trailingUpdatedAt?: string;
  className?: string;
};

/** Static low-contrast placeholder shown only while a cold detail lookup is in flight. */
export function GithubItemDetailPlaceholder({ className }: { className?: string }) {
  return (
    <div
      className={["github-inbox-detail", "github-inbox-detail-placeholder", className].filter(Boolean).join(" ")}
      aria-hidden="true"
    >
      <span className="github-inbox-placeholder-avatar" />
      <span className="github-inbox-placeholder-pill short" />
      <span className="github-inbox-placeholder-pill medium" />
      <span className="github-inbox-placeholder-pill long" />
    </div>
  );
}

/** Author avatar, login, repo PR count, and optional organization badge. */
export function GithubAuthorMeta({
  detail,
  stacked = false,
}: {
  detail: GithubInboxDetail;
  stacked?: boolean;
}) {
  const authorOrgBadge = githubAuthorOrgBadge(detail);
  const authorPrBadge = githubAuthorPrBadge(detail);

  if (stacked) {
    return (
      <div
        className="github-inbox-author github-inbox-author-stacked"
        title={authorPrBadge?.title ?? `@${detail.author_login}`}
      >
        <div className="github-inbox-author-primary">
          <GithubAvatar login={detail.author_login} url={detail.author_avatar_url} size={18} />
          <span className="github-inbox-author-login">@{detail.author_login}</span>
        </div>
        {(authorOrgBadge || authorPrBadge) && (
          <div className="github-inbox-author-secondary">
            {authorOrgBadge && (
              <span
                className="github-inbox-author-org"
                data-org-kind={authorOrgBadge.kind}
                title={authorOrgBadge.title}
              >
                <GithubOrgBadgeIcon logoUrl={authorOrgBadge.logoUrl} kind={authorOrgBadge.kind} />
                <span className="github-inbox-author-org-label">{authorOrgBadge.label}</span>
              </span>
            )}
            {authorPrBadge && (
              <span
                className={`github-inbox-pr-count${authorPrBadge.highlight ? " first-time" : ""}`}
              >
                {authorPrBadge.label}
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <span
      className="github-inbox-author"
      title={authorPrBadge?.title ?? `@${detail.author_login}`}
    >
      <GithubAvatar login={detail.author_login} url={detail.author_avatar_url} size={18} />
      <span className="github-inbox-author-login">@{detail.author_login}</span>
      {authorOrgBadge && (
        <span
          className="github-inbox-author-org"
          data-org-kind={authorOrgBadge.kind}
          title={authorOrgBadge.title}
        >
          <GithubOrgBadgeIcon logoUrl={authorOrgBadge.logoUrl} kind={authorOrgBadge.kind} />
          <span className="github-inbox-author-org-label">{authorOrgBadge.label}</span>
        </span>
      )}
      {authorPrBadge && (
        <span
          className={`github-inbox-pr-count${authorPrBadge.highlight ? " first-time" : ""}`}
        >
          {authorPrBadge.label}
        </span>
      )}
    </span>
  );
}

/** Pull request line additions, deletions, and changed file count. */
export function GithubDiffMeta({
  detail,
  stacked = false,
}: {
  detail: GithubInboxDetail;
  stacked?: boolean;
}) {
  const diff = githubDiffStats(detail);
  if (!diff) return null;

  return (
    <span
      className={`github-inbox-diff${stacked ? " github-inbox-diff-stacked" : ""}`}
      title={diff.title}
    >
      <span className="github-inbox-diff-counts">
        <span className="github-inbox-diff-add">{diff.additionsLabel}</span>
        <span className="github-inbox-diff-del">{diff.deletionsLabel}</span>
      </span>
      {diff.code && (
        <span className="github-inbox-diff-code">
          <span className="github-inbox-diff-code-label">
            {diff.code.approximate ? "code ≈" : "code"}
          </span>
          <span className="github-inbox-diff-add">{diff.code.additionsLabel}</span>
          <span className="github-inbox-diff-del">{diff.code.deletionsLabel}</span>
        </span>
      )}
      {diff.filesLabel && (
        <span className="github-inbox-diff-files">
          {stacked ? diff.filesLabel : diff.compactFilesLabel}
        </span>
      )}
    </span>
  );
}

/** Review decision badge (approved / changes requested / needs review) and optional reactions. */
export function GithubReviewMeta({
  detail,
  includeReactions = false,
}: {
  detail: GithubInboxDetail;
  includeReactions?: boolean;
}) {
  const reviewBadge = githubReviewBadge(detail);
  const reactionsTitle = detail.reactions.length > 0
    ? detail.reactions.map((reaction) => `${githubReactionEmoji(reaction.content)} ${reaction.count}`).join(" · ")
    : undefined;

  return (
    <>
      {reviewBadge && (
        <span
          className={`github-inbox-review-badge ${reviewBadge.tone}`}
          title={reviewBadge.title}
        >
          {reviewBadge.tone === "approved" && <Check size={12} aria-hidden="true" />}
          {reviewBadge.tone === "changes" && <AlertCircle size={12} aria-hidden="true" />}
          <span>{reviewBadge.label}</span>
          {reviewBadge.actors.length > 0 && (
            <span className="github-inbox-avatar-stack" aria-hidden="true">
              {reviewBadge.actors.slice(0, 3).map((actor) => (
                <GithubAvatar key={actor.login} login={actor.login} url={actor.avatar_url} size={15} />
              ))}
            </span>
          )}
        </span>
      )}

      {includeReactions && detail.reactions.length > 0 && (
        <span className="github-inbox-reactions" title={reactionsTitle}>
          {detail.reactions.slice(0, 3).map((reaction) => (
            <span className="github-inbox-reaction" key={reaction.content}>
              <span aria-hidden="true">{githubReactionEmoji(reaction.content)}</span>
              <span>{reaction.count}</span>
            </span>
          ))}
          {detail.reactions.length > 3 && (
            <span className="github-inbox-reaction overflow">+{detail.reactions.length - 3}</span>
          )}
        </span>
      )}
    </>
  );
}

/** Latest comment/discussion summary and recent push/merge/close activity. */
export function GithubActivityMeta({
  detail,
  trailingUpdatedAt,
}: {
  detail: GithubInboxDetail;
  trailingUpdatedAt?: string;
}) {
  const discussion = githubDiscussionSummary(detail);

  return (
    <>
      {discussion.lastCommentAt ? (
        <span
          className="github-inbox-activity"
          title={
            `${discussion.lastCommentAuthor ? `@${discussion.lastCommentAuthor} ` : ""}commented ${formatTime(discussion.lastCommentAt)} · `
            + `${detail.comments_count} ${detail.comments_count === 1 ? "comment" : "comments"}`
            + (detail.kind === "pull" ? `, ${detail.reviews_count} ${detail.reviews_count === 1 ? "review" : "reviews"}` : "")
          }
        >
          <MessageCircle size={12} aria-hidden="true" />
          <span className="github-inbox-activity-text">
            {discussion.totalDiscussions}
            <span className="github-inbox-activity-sep" aria-hidden="true"> · </span>
            {discussion.lastCommentAuthor ? `@${discussion.lastCommentAuthor} ` : ""}
            {formatRelativeTime(discussion.lastCommentAt)}
          </span>
        </span>
      ) : !discussion.latestNonCommentActivity ? (
        <span className="github-inbox-activity muted">
          <MessageCircle size={12} aria-hidden="true" />
          <span className="github-inbox-activity-text">No comments</span>
        </span>
      ) : null}

      {discussion.latestNonCommentActivity && (
        <span
          className="github-inbox-activity-event"
          title={
            `${discussion.latestNonCommentActivity.author ? `@${discussion.latestNonCommentActivity.author} ` : ""}`
            + `${discussion.latestNonCommentActivity.verb} ${formatTime(discussion.latestNonCommentActivity.at)}`
          }
        >
          {discussion.latestNonCommentActivity.author ? `@${discussion.latestNonCommentActivity.author} ` : ""}
          {discussion.latestNonCommentActivity.verb} {formatRelativeTime(discussion.latestNonCommentActivity.at)}
        </span>
      )}

      {trailingUpdatedAt && (
        <span className="github-inbox-activity-updated" title={formatTime(trailingUpdatedAt)}>
          Updated {formatRelativeTime(trailingUpdatedAt)}
        </span>
      )}
    </>
  );
}

/** Inline author, repo PR count, review decision, reactions, and recent comment/activity strip. */
export function GithubItemDetailStrip({
  detail,
  trailingUpdatedAt,
  className,
}: GithubItemDetailStripProps) {
  return (
    <div
      className={["github-inbox-detail", className].filter(Boolean).join(" ")}
      aria-label="GitHub thread details"
    >
      <GithubAuthorMeta detail={detail} />
      <GithubDiffMeta detail={detail} />
      <GithubReviewMeta detail={detail} includeReactions />
      <GithubActivityMeta detail={detail} trailingUpdatedAt={trailingUpdatedAt} />
    </div>
  );
}
