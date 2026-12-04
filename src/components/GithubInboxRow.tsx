import {
  AlertCircle,
  Bell,
  Bot,
  Check,
  CircleDot,
  GitCommitHorizontal,
  GitPullRequest,
  Hash,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  ShieldAlert,
  Tag,
} from "lucide-react";
import { useEffect, useState } from "react";

import { githubInboxReasonLabel } from "../github-inbox";
import {
  githubAuthorPrBadge,
  githubDiscussionSummary,
  githubReactionEmoji,
  githubReviewBadge,
  useGithubInboxDetail,
} from "../github-inbox-details";
import { type GithubReferenceIndex, githubReferenceStatus } from "../github-references";
import type { GithubInboxItem } from "../types";
import { formatRelativeTime, formatTime } from "../ui-utils";
import { GithubReferenceLink, GithubStatusIcon, useGithubReferenceItem } from "./GithubReferenceLink";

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

function GithubAvatar({ login, url, size }: { login: string; url: string; size: number }) {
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

type GithubInboxRowProps = {
  item: GithubInboxItem;
  references: GithubReferenceIndex;
  highlighted?: boolean;
  /** The bound channel's name, shown as a link to its GitHub tab. */
  channelName?: string | null;
  /** Opens the thread's GitHub page and marks it read. */
  onOpen: (item: GithubInboxItem) => void;
  onDone: (item: GithubInboxItem) => void;
  onOpenThread: (item: GithubInboxItem, threadRootId: string) => void;
  onOpenChannel?: (item: GithubInboxItem) => void;
  /** Hands the pull request to an agent; absent when it cannot be reviewed here. */
  onReview?: (item: GithubInboxItem, authorLogin?: string | null) => void;
};

/** One GitHub notification thread, in the GitHub inbox and in a channel's GitHub tab. */
export function GithubInboxRow({
  item,
  references,
  highlighted = false,
  channelName,
  onOpen,
  onDone,
  onOpenThread,
  onOpenChannel,
  onReview,
}: GithubInboxRowProps) {
  const link = item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue")
    ? { nameWithOwner: item.repository, number: item.number }
    : null;
  // Like GitHub, the type icon shows the PR or issue state once it is known.
  const reference = useGithubReferenceItem(link, references);
  const detail = useGithubInboxDetail(link ? item : null);
  const status = reference ? githubReferenceStatus(reference) : null;
  const threadRootId = item.thread_root_id;
  const showChannel = Boolean(channelName && onOpenChannel);
  const reason = githubInboxReasonLabel(item.reason);
  const authorPrBadge = detail ? githubAuthorPrBadge(detail) : null;
  const reviewBadge = detail ? githubReviewBadge(detail) : null;
  const discussion = detail ? githubDiscussionSummary(detail) : null;
  const reactionsTitle = detail && detail.reactions.length > 0
    ? detail.reactions.map((reaction) => `${githubReactionEmoji(reaction.content)} ${reaction.count}`).join(" · ")
    : undefined;
  const updated = (
    <time dateTime={item.updated_at} title={formatTime(item.updated_at)}>
      {formatRelativeTime(item.updated_at)}
    </time>
  );
  return (
    <article
      className={["github-inbox-row", item.unread ? "unread" : "", highlighted ? "highlighted" : ""]
        .filter(Boolean).join(" ")}
      data-thread-id={item.thread_id}
      onClick={() => onOpen(item)}
    >
      <span className="github-inbox-type" data-status={status ?? undefined} aria-hidden="true">
        {item.unread && <span className="github-inbox-unread-dot" />}
        {reference && status
          ? <GithubStatusIcon kind={reference.kind} status={status} size={16} className="github-inbox-type-icon" />
          : <SubjectIcon type={item.subject_type} />}
      </span>
      <div
        className="github-inbox-row-main"
        role="button"
        tabIndex={0}
        aria-label={`${item.unread ? "Unread: " : ""}Open ${item.title} on GitHub`}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          onOpen(item);
        }}
      >
        <div className="github-inbox-row-meta">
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
          {/* Phones have no reason and time columns; they follow the reference. */}
          <span className="github-inbox-row-inline">
            <em>{reason}</em>
            {updated}
          </span>
        </div>
        <h3>
          <span>{item.title}</span>
        </h3>
        {detail && discussion && (
          <div className="github-inbox-detail" aria-label="GitHub thread details">
            <span
              className="github-inbox-author"
              title={authorPrBadge?.title ?? `@${detail.author_login}`}
            >
              <GithubAvatar login={detail.author_login} url={detail.author_avatar_url} size={18} />
              <span className="github-inbox-author-login">@{detail.author_login}</span>
              {authorPrBadge && (
                <span
                  className={`github-inbox-pr-count${authorPrBadge.highlight ? " first-time" : ""}`}
                >
                  {authorPrBadge.label}
                </span>
              )}
            </span>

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

            {detail.reactions.length > 0 && (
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
                <span>{discussion.totalDiscussions}</span>
                <span className="github-inbox-activity-sep" aria-hidden="true">·</span>
                <span>
                  {discussion.lastCommentAuthor ? `@${discussion.lastCommentAuthor} ` : ""}
                  {formatRelativeTime(discussion.lastCommentAt)}
                </span>
              </span>
            ) : !discussion.latestNonCommentActivity ? (
              <span className="github-inbox-activity muted">
                <MessageCircle size={12} aria-hidden="true" />
                <span>No comments</span>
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
          </div>
        )}
        {(threadRootId || showChannel || onReview) && (
          <div className="github-inbox-links">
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
                <Hash size={13} aria-hidden="true" />
                {channelName}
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
                <MessageSquare size={14} />
                Open Lantor thread
              </button>
            ) : onReview ? (
              <button
                type="button"
                className="github-inbox-review"
                onClick={(event) => {
                  event.stopPropagation();
                  onReview(item, detail?.author_login ?? null);
                }}
              >
                <Bot size={14} />
                Review with agent
              </button>
            ) : null}
          </div>
        )}
      </div>
      <span className="github-inbox-row-reason">{reason}</span>
      {/* As on GitHub, the row's action takes the time's place under the pointer. */}
      <div className="github-inbox-row-end">
        {updated}
        <button
          type="button"
          className="github-inbox-done"
          title="Done"
          aria-label="Done"
          onClick={(event) => {
            event.stopPropagation();
            onDone(item);
          }}
        >
          <Check size={16} />
        </button>
      </div>
    </article>
  );
}
