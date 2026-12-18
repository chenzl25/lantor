import { resolveGithubRepository, type GithubReferenceIndex } from "./github-references";

export type ParsedGithubLookupTarget = {
  /** Canonical or requested `owner/repo`. */
  repository: string;
  number: number;
  kindHint: "pull" | "issue" | null;
  explicitRepository: boolean;
};

const REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const FULL_GITHUB_URL =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/([1-9][0-9]*)(?:[/?#].*)?$/i;
const OWNER_REPO_REF =
  /^([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+)(\s*)#([1-9][0-9]*)$/;
const ALIAS_REF =
  /^([A-Za-z0-9][A-Za-z0-9_.-]*)(\s*)#([1-9][0-9]*)$/;
const PREFIXED_NUMBER =
  /^(pr|pull|issue)\s+#?([1-9][0-9]*)$/i;
const BARE_NUMBER = /^#?([1-9][0-9]*)$/;

function canonicalRepositoryName(
  references: GithubReferenceIndex,
  repoKey: string,
  boundRepositories?: readonly string[],
): string {
  const lower = repoKey.toLowerCase();
  const fromRefs = references.repositories.get(lower)?.nameWithOwner;
  if (fromRefs) return fromRefs;
  const fromBound = boundRepositories?.find((repo) => repo.toLowerCase() === lower);
  return fromBound ?? repoKey;
}

function resolveAliasFromBound(
  alias: string,
  boundRepositories?: readonly string[],
): string | null {
  if (!boundRepositories?.length) return null;
  const needle = alias.toLowerCase();
  const matches = boundRepositories.filter((repo) => {
    const name = repo.split("/")[1]?.toLowerCase();
    return name === needle;
  });
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Parses a GitHub PR/issue URL, `owner/repo#123`, `alias#123`, or bare `#123` / `123`
 * search input into a structured lookup target. Returns `null` for ordinary search
 * queries so normal local filtering never triggers GitHub lookups.
 */
export function parseGithubLookupInput(
  raw: string,
  options: {
    references: GithubReferenceIndex;
    channelId?: string | null;
    defaultRepository?: string | null;
    preferredKind?: "pull" | "issue" | null;
    boundRepositories?: readonly string[];
  },
): ParsedGithubLookupTarget | null {
  const trimmed = raw.trim().replace(/^<+|>+$/g, "").trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(FULL_GITHUB_URL);
  if (urlMatch) {
    const owner = urlMatch[1];
    const repo = urlMatch[2].replace(/\.git$/i, "");
    const segment = urlMatch[3].toLowerCase();
    const number = Number(urlMatch[4]);
    if (!REPO_SEGMENT.test(owner) || !REPO_SEGMENT.test(repo) || !Number.isSafeInteger(number) || number <= 0) {
      return null;
    }
    const rawRepo = `${owner}/${repo}`;
    return {
      repository: canonicalRepositoryName(options.references, rawRepo, options.boundRepositories),
      number,
      kindHint: segment === "pull" ? "pull" : "issue",
      explicitRepository: true,
    };
  }

  const ownerRepoMatch = trimmed.match(OWNER_REPO_REF);
  if (ownerRepoMatch) {
    const rawRepo = ownerRepoMatch[1];
    const number = Number(ownerRepoMatch[3]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return {
      repository: canonicalRepositoryName(options.references, rawRepo, options.boundRepositories),
      number,
      kindHint: null,
      explicitRepository: true,
    };
  }

  const aliasMatch = trimmed.match(ALIAS_REF);
  if (aliasMatch) {
    const prefix = aliasMatch[1];
    const spaced = aliasMatch[2].length > 0;
    const number = Number(aliasMatch[3]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const resolvedKey =
      resolveGithubRepository(
        options.references,
        prefix,
        options.channelId ?? undefined,
        spaced,
      ) ?? resolveAliasFromBound(prefix, options.boundRepositories);
    if (resolvedKey) {
      return {
        repository: canonicalRepositoryName(options.references, resolvedKey, options.boundRepositories),
        number,
        kindHint: null,
        explicitRepository: true,
      };
    }
  }

  const defaultRepo = options.defaultRepository?.trim() || null;
  if (!defaultRepo) return null;

  const prefixedMatch = trimmed.match(PREFIXED_NUMBER);
  if (prefixedMatch) {
    const kind = prefixedMatch[1].toLowerCase() === "issue" ? "issue" : "pull";
    const number = Number(prefixedMatch[2]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return {
      repository: canonicalRepositoryName(options.references, defaultRepo, options.boundRepositories),
      number,
      kindHint: kind,
      explicitRepository: false,
    };
  }

  const bareMatch = trimmed.match(BARE_NUMBER);
  if (bareMatch) {
    const number = Number(bareMatch[1]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return {
      repository: canonicalRepositoryName(options.references, defaultRepo, options.boundRepositories),
      number,
      kindHint: options.preferredKind ?? null,
      explicitRepository: false,
    };
  }

  return null;
}

export function githubLookupCacheKey(target: Pick<ParsedGithubLookupTarget, "repository" | "number">): string {
  return `${target.repository.toLowerCase()}#${target.number}`;
}

export function githubResourceDirectUrl(target: Pick<ParsedGithubLookupTarget, "repository" | "number" | "kindHint">): string {
  const segment = target.kindHint === "pull" ? "pull" : "issues";
  return `https://github.com/${target.repository}/${segment}/${target.number}`;
}
