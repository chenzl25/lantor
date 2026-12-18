import {
  AlertCircle,
  CheckCircle2,
  CircleDot,
  Clock,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  LoaderCircle,
  MessageSquare,
  RotateCcw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiInvoke } from "../apiClient";
import {
  githubLookupCacheKey,
  githubResourceDirectUrl,
  type ParsedGithubLookupTarget,
} from "../github-lookup";
import type {
  GithubIssue,
  GithubPullRequest,
  GithubResourceLookupResult,
} from "../types";
import { formatRelativeTime } from "../ui-utils";

const LOOKUP_DEBOUNCE_MS = 260;
const LOOKUP_CACHE_TTL_MS = 45_000;

type CacheEntry = {
  result: GithubResourceLookupResult;
  at: number;
};

const lookupCache = new Map<string, CacheEntry>();

export function invalidateGithubResourceLookup(repository?: string, number?: number) {
  if (repository && typeof number === "number") {
    lookupCache.delete(`${repository.toLowerCase()}#${number}`);
    return;
  }
  lookupCache.clear();
}

function isValidLookupResult(value: unknown): value is GithubResourceLookupResult {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<GithubResourceLookupResult>;
  return (
    (candidate.kind === "pull" || candidate.kind === "issue") &&
    typeof candidate.repository === "string" &&
    candidate.repository.length > 0
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return "Couldn’t look up this item on GitHub";
}

export type GithubResourceLookupState = {
  target: ParsedGithubLookupTarget | null;
  loading: boolean;
  result: GithubResourceLookupResult | null;
  error: string | null;
  lookupNow: () => void;
};

export function useGithubResourceLookup(
  target: ParsedGithubLookupTarget | null,
  options: {
    channelId?: string | null;
    suppressed?: boolean;
  } = {},
): GithubResourceLookupState {
  const { channelId = null, suppressed = false } = options;
  const targetKey = target && !suppressed ? githubLookupCacheKey(target) : null;
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<GithubResourceLookupResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const targetRef = useRef<ParsedGithubLookupTarget | null>(target);
  targetRef.current = target;

  const runLookup = useCallback(
    async (force: boolean) => {
      const currentTarget = targetRef.current;
      if (!currentTarget || suppressed) return;
      const cacheKey = githubLookupCacheKey(currentTarget);
      if (!force) {
        const cached = lookupCache.get(cacheKey);
        if (cached && Date.now() - cached.at < LOOKUP_CACHE_TTL_MS) {
          setResult(cached.result);
          setError(null);
          setLoading(false);
          return;
        }
      }
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setLoading(true);
      setError(null);
      try {
        const response = await apiInvoke("lookup_github_resource", {
          channelId: channelId ?? null,
          repository: currentTarget.repository,
          number: currentTarget.number,
        });
        if (requestSeqRef.current !== seq) return;
        if (!isValidLookupResult(response)) {
          setResult(null);
          setError(null);
          return;
        }
        lookupCache.set(cacheKey, { result: response, at: Date.now() });
        setResult(response);
        setError(null);
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        setResult(null);
        setError(errorMessage(err));
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [channelId, suppressed],
  );

  useEffect(() => {
    requestSeqRef.current += 1;
    if (!targetKey || !target || suppressed) {
      setLoading(false);
      setResult(null);
      setError(null);
      return;
    }
    const cached = lookupCache.get(targetKey);
    if (cached && Date.now() - cached.at < LOOKUP_CACHE_TTL_MS) {
      setResult(cached.result);
      setError(null);
      setLoading(false);
      return;
    }
    setResult(null);
    setError(null);
    setLoading(true);
    const timer = window.setTimeout(() => {
      void runLookup(false);
    }, LOOKUP_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [targetKey, suppressed, runLookup]);

  const lookupNow = useCallback(() => {
    void runLookup(true);
  }, [runLookup]);

  return {
    target: suppressed ? null : target,
    loading: suppressed ? false : loading,
    result: suppressed ? null : result,
    error: suppressed ? null : error,
    lookupNow,
  };
}

function PullStateChip({ pr }: { pr: GithubPullRequest }) {
  const lower = pr.state.toLowerCase();
  if (lower === "merged") {
    return (
      <span className="github-lookup-state is-merged">
        <GitMerge size={12} aria-hidden="true" />
        Merged
      </span>
    );
  }
  if (lower === "closed") {
    return (
      <span className="github-lookup-state is-closed">
        <GitPullRequestClosed size={12} aria-hidden="true" />
        Closed
      </span>
    );
  }
  if (pr.is_draft) {
    return (
      <span className="github-lookup-state is-draft">
        <GitPullRequestDraft size={12} aria-hidden="true" />
        Draft
      </span>
    );
  }
  return (
    <span className="github-lookup-state is-open">
      <GitPullRequest size={12} aria-hidden="true" />
      Open
    </span>
  );
}

function ChecksChip({ pr }: { pr: GithubPullRequest }) {
  const status = pr.checks.status.toLowerCase();
  if (status === "none" || pr.checks.total === 0) return null;
  if (status === "success" || status === "passed") {
    return (
      <span className="github-lookup-checks is-success" title={`${pr.checks.total} checks passed`}>
        <CheckCircle2 size={12} aria-hidden="true" />
        CI passed
      </span>
    );
  }
  if (status === "failure" || status === "failed") {
    return (
      <span className="github-lookup-checks is-failure" title={`${pr.checks.failed} checks failed`}>
        <XCircle size={12} aria-hidden="true" />
        {pr.checks.failed} failed
      </span>
    );
  }
  return (
    <span className="github-lookup-checks is-pending" title={`${pr.checks.pending} checks pending`}>
      <Clock size={12} aria-hidden="true" />
      CI pending
    </span>
  );
}

type GithubLookupCardProps = {
  state: GithubResourceLookupState;
  canReviewInChannel: (channelId: string) => boolean;
  rereviewing?: boolean;
  onOpenUrl: (url: string) => void;
  onOpenThread: (threadRootId: string) => void;
  onReviewPullRequest: (channelId: string, repository: string, pr: GithubPullRequest) => void;
  onRereviewPullRequest?: (channelId: string, repository: string, pr: GithubPullRequest) => void;
  onInspectIssue?: (channelId: string, issue: GithubIssue) => void;
};

export function GithubLookupCard({
  state,
  canReviewInChannel,
  rereviewing = false,
  onOpenUrl,
  onOpenThread,
  onReviewPullRequest,
  onRereviewPullRequest,
  onInspectIssue,
}: GithubLookupCardProps) {
  const { target, loading, result, error, lookupNow } = state;
  if (!target) return null;

  const directUrl = githubResourceDirectUrl(target);

  if (loading && !result) {
    return (
      <section className="github-lookup-card is-loading" aria-label="GitHub lookup" aria-live="polite">
        <div className="github-lookup-loading">
          <LoaderCircle className="spin" size={16} aria-hidden="true" />
          <span>
            Looking up <strong>{target.repository}#{target.number}</strong> on GitHub…
          </span>
        </div>
      </section>
    );
  }

  if (error && !result) {
    return (
      <section className="github-lookup-card is-error" aria-label="GitHub lookup error" role="alert">
        <div className="github-lookup-main">
          <div className="github-lookup-badges">
            <span className="github-lookup-origin">
              <AlertCircle size={12} aria-hidden="true" />
              GitHub lookup
            </span>
            <span className="github-lookup-ref">{target.repository}#{target.number}</span>
          </div>
          <p className="github-lookup-error-text">{error}</p>
        </div>
        <div className="github-lookup-actions">
          <button type="button" className="github-lookup-secondary" onClick={lookupNow}>
            <RotateCcw size={13} aria-hidden="true" />
            Retry
          </button>
          <button
            type="button"
            className="github-lookup-secondary"
            onClick={() => onOpenUrl(directUrl)}
          >
            <ExternalLink size={13} aria-hidden="true" />
            Open on GitHub
          </button>
        </div>
      </section>
    );
  }

  if (!result) return null;

  if (result.kind === "pull" && result.pull_request) {
    const pr = result.pull_request;
    const isOpen = pr.state.toLowerCase() === "open";
    const canReview = Boolean(
      isOpen && result.channel_id && !pr.linked_thread_root_id && canReviewInChannel(result.channel_id),
    );
    const canRereview = Boolean(
      isOpen &&
        pr.linked_thread_root_id &&
        pr.review_is_stale &&
        result.channel_id &&
        onRereviewPullRequest,
    );

    return (
      <section className="github-lookup-card" aria-label="GitHub lookup result">
        <div className="github-lookup-main">
          <div className="github-lookup-badges">
            <span className="github-lookup-origin">From GitHub</span>
            <PullStateChip pr={pr} />
            <span className="github-lookup-ref">{result.repository}#{pr.number}</span>
            {result.channel_name ? (
              <span className="github-lookup-channel">#{result.channel_name}</span>
            ) : (
              <span className="github-lookup-unbound">No connected channel</span>
            )}
            <ChecksChip pr={pr} />
            {pr.review_is_stale && pr.linked_thread_root_id && (
              <span className="github-lookup-stale">New commits</span>
            )}
          </div>
          <button
            type="button"
            className="github-lookup-title"
            onClick={() => onOpenUrl(pr.url)}
          >
            {pr.title}
          </button>
          <div className="github-lookup-meta">
            <span>by @{pr.author_login}</span>
            {pr.updated_at && <span>Updated {formatRelativeTime(pr.updated_at)}</span>}
            {pr.linked_assignee_name && <span>Reviewed by @{pr.linked_assignee_name}</span>}
            {!result.channel_id && (
              <span>Connect this repository in a channel’s GitHub tab to review with an agent.</span>
            )}
          </div>
        </div>
        <div className="github-lookup-actions">
          {pr.linked_thread_root_id ? (
            <>
              <button
                type="button"
                className="github-lookup-primary"
                onClick={() => onOpenThread(pr.linked_thread_root_id!)}
              >
                <MessageSquare size={14} aria-hidden="true" />
                Open thread
              </button>
              {canRereview && (
                <button
                  type="button"
                  className="github-lookup-secondary"
                  disabled={rereviewing}
                  onClick={() => onRereviewPullRequest!(result.channel_id!, result.repository, pr)}
                >
                  {rereviewing ? (
                    <LoaderCircle className="spin" size={14} aria-hidden="true" />
                  ) : (
                    <RotateCcw size={14} aria-hidden="true" />
                  )}
                  Re-review
                </button>
              )}
            </>
          ) : canReview ? (
            <button
              type="button"
              className="github-lookup-primary"
              onClick={() => onReviewPullRequest(result.channel_id!, result.repository, pr)}
            >
              <Sparkles size={14} aria-hidden="true" />
              Review with agent
            </button>
          ) : null}
          <button
            type="button"
            className="github-lookup-secondary"
            onClick={() => onOpenUrl(pr.url)}
          >
            <ExternalLink size={14} aria-hidden="true" />
            GitHub
          </button>
        </div>
      </section>
    );
  }

  if (result.kind === "issue" && result.issue) {
    const issue = result.issue;
    const isOpen = issue.state.toLowerCase() === "open";
    return (
      <section className="github-lookup-card" aria-label="GitHub lookup result">
        <div className="github-lookup-main">
          <div className="github-lookup-badges">
            <span className="github-lookup-origin">From GitHub</span>
            <span className={`github-lookup-state ${isOpen ? "is-open" : "is-closed"}`}>
              <CircleDot size={12} aria-hidden="true" />
              {isOpen ? "Open" : "Closed"}
            </span>
            <span className="github-lookup-ref">{result.repository}#{issue.number}</span>
            {result.channel_name ? (
              <span className="github-lookup-channel">#{result.channel_name}</span>
            ) : (
              <span className="github-lookup-unbound">No connected channel</span>
            )}
          </div>
          <button
            type="button"
            className="github-lookup-title"
            onClick={() => onOpenUrl(issue.url)}
          >
            {issue.title}
          </button>
          <div className="github-lookup-meta">
            <span>by @{issue.author_login}</span>
            {issue.updated_at && <span>Updated {formatRelativeTime(issue.updated_at)}</span>}
          </div>
        </div>
        <div className="github-lookup-actions">
          {issue.linked_thread_root_id ? (
            <button
              type="button"
              className="github-lookup-primary"
              onClick={() => onOpenThread(issue.linked_thread_root_id!)}
            >
              <MessageSquare size={14} aria-hidden="true" />
              Open thread
            </button>
          ) : isOpen && result.channel_id && onInspectIssue ? (
            <button
              type="button"
              className="github-lookup-primary"
              onClick={() => onInspectIssue(result.channel_id!, issue)}
            >
              <CircleDot size={14} aria-hidden="true" />
              Inspect issue
            </button>
          ) : null}
          <button
            type="button"
            className="github-lookup-secondary"
            onClick={() => onOpenUrl(issue.url)}
          >
            <ExternalLink size={14} aria-hidden="true" />
            GitHub
          </button>
        </div>
      </section>
    );
  }

  return null;
}
