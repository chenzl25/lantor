import {
  Bell,
  Bot,
  Check,
  CircleDot,
  GitCommitHorizontal,
  GitPullRequest,
  Hash,
  MessageSquare,
  MessagesSquare,
  ShieldAlert,
  Tag,
} from "lucide-react";

import { useRef } from "react";
import { githubInboxItemState, githubInboxReasonLabel } from "../github-inbox";
import { useGithubInboxDetailState } from "../github-inbox-details";
import { type GithubReferenceIndex, githubReferenceStatus } from "../github-references";
import type { GithubInboxItem } from "../types";
import { formatRelativeTime, formatTime } from "../ui-utils";
import { GithubItemDetailPlaceholder, GithubItemDetailStrip } from "./GithubItemDetailStrip";
import { GithubReferenceLink, GithubStatusIcon, useGithubReferenceItem } from "./GithubReferenceLink";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function HighlightedTitle({ text, terms }: { text: string; terms?: readonly string[] }) {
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
  /** Opens the thread's GitHub page and marks it read. */
  onOpen: (item: GithubInboxItem) => void;
  onDone: (item: GithubInboxItem) => void;
  onOpenThread: (item: GithubInboxItem, threadRootId: string) => void;
  onOpenChannel?: (item: GithubInboxItem) => void;
  /** Hands the pull request to an agent; absent when it cannot be reviewed here. */
  onReview?: (item: GithubInboxItem, authorLogin?: string | null, authorOrg?: string | null) => void;
};

/** One GitHub notification thread, in the GitHub inbox and in a channel's GitHub tab. */
export function GithubInboxRow({
  item,
  references,
  highlighted = false,
  selected = false,
  highlightTerms,
  channelName,
  onOpen,
  onDone,
  onOpenThread,
  onOpenChannel,
  onReview,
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
  const reason = githubInboxReasonLabel(item.reason);
  const updated = (
    <time dateTime={item.updated_at} title={formatTime(item.updated_at)}>
      {formatRelativeTime(item.updated_at)}
    </time>
  );
  return (
    <article
      ref={rowRef}
      className={[
        "github-inbox-row",
        item.unread ? "unread" : "",
        highlighted ? "highlighted" : "",
        selected ? "selected" : "",
      ].filter(Boolean).join(" ")}
      data-thread-id={item.thread_id}
      data-state={resolvedState ?? undefined}
      onClick={() => onOpen(item)}
    >
      <span className="github-inbox-type" data-status={status ?? undefined} aria-hidden="true">
        {item.unread && <span className="github-inbox-unread-dot" />}
        {iconKind && status
          ? <GithubStatusIcon kind={iconKind} status={status} size={16} className="github-inbox-type-icon" />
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
          <HighlightedTitle text={item.title} terms={highlightTerms} />
        </h3>
        {detail
          ? <GithubItemDetailStrip detail={detail} />
          : detailLoading
            ? <GithubItemDetailPlaceholder />
            : null}
        {(threadRootId || showChannel || canReview) && (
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
            ) : canReview ? (
              <button
                type="button"
                className="github-inbox-review"
                onClick={(event) => {
                  event.stopPropagation();
                  onReview!(item, detail?.author_login ?? null, detail?.author_org || null);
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
