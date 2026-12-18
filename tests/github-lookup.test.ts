import assert from "node:assert/strict";
import test from "node:test";
import {
  githubLookupCacheKey,
  githubResourceDirectUrl,
  parseGithubLookupInput,
} from "../src/github-lookup";
import { buildGithubReferenceIndex } from "../src/github-references";

const references = buildGithubReferenceIndex({
  repositories: [
    {
      channel_id: "ch-vllm",
      name_with_owner: "vllm-project/vllm",
      reference_alias: "vllm",
    },
    {
      channel_id: "ch-lantor",
      name_with_owner: "chenzl25/lantor",
      reference_alias: "lantor",
    },
    {
      channel_id: "ch-rw",
      name_with_owner: "risingwavelabs/risingwave",
      reference_alias: "rw",
    },
  ],
  items: [],
});

test("parseGithubLookupInput handles full PR/issue URLs, owner/repo#N, aliases, and bare numbers", () => {
  assert.deepEqual(
    parseGithubLookupInput("https://github.com/vllm-project/vllm/pull/71360", {
      references,
    }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: "pull",
      explicitRepository: true,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("<https://github.com/vllm-project/vllm/pull/71360/files#diff-1>", {
      references,
    }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: "pull",
      explicitRepository: true,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("https://github.com/chenzl25/lantor/issues/382?foo=bar", {
      references,
    }),
    {
      repository: "chenzl25/lantor",
      number: 382,
      kindHint: "issue",
      explicitRepository: true,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("vllm-project/vllm#71360", { references }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: null,
      explicitRepository: true,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("vllm#71360", { references }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: null,
      explicitRepository: true,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("rw #1234", { references }),
    {
      repository: "risingwavelabs/risingwave",
      number: 1234,
      kindHint: null,
      explicitRepository: true,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("#71360", {
      references,
      defaultRepository: "vllm-project/vllm",
      preferredKind: "pull",
    }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: "pull",
      explicitRepository: false,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("71360", {
      references,
      defaultRepository: "vllm-project/vllm",
      preferredKind: "pull",
    }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: "pull",
      explicitRepository: false,
    },
  );

  assert.deepEqual(
    parseGithubLookupInput("pr #71360", {
      references,
      defaultRepository: "vllm-project/vllm",
    }),
    {
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: "pull",
      explicitRepository: false,
    },
  );

  // Bare number without a default repository stays null (e.g. Global Inbox "All repos").
  assert.equal(parseGithubLookupInput("#71360", { references }), null);
  assert.equal(parseGithubLookupInput("71360", { references }), null);

  // Ordinary search terms return null.
  assert.equal(
    parseGithubLookupInput("video sampling", {
      references,
      defaultRepository: "vllm-project/vllm",
    }),
    null,
  );
  assert.equal(
    parseGithubLookupInput("is:draft @krishung5", {
      references,
      defaultRepository: "vllm-project/vllm",
    }),
    null,
  );
  assert.equal(
    parseGithubLookupInput("71360 video", {
      references,
      defaultRepository: "vllm-project/vllm",
    }),
    null,
  );

  assert.equal(
    githubLookupCacheKey({ repository: "VLLM-Project/vllm", number: 71360 }),
    "vllm-project/vllm#71360",
  );
  assert.equal(
    githubResourceDirectUrl({
      repository: "vllm-project/vllm",
      number: 71360,
      kindHint: "pull",
    }),
    "https://github.com/vllm-project/vllm/pull/71360",
  );
});
