import { knownCoverage } from "../../coverageAccumulator.js";
import { ellipsisExcerpt } from "../../excerpt.js";
import { decodeStrictUtf8 } from "../../strictUtf8.js";
import { sha256Hex } from "../../../kernel/sha256Hex.js";

import type {
  CanonicalizeFact,
  CanonicalizeReduction,
} from "../canonicalizeArtifact.js";
import {
  canonicalizeDigest,
  canonicalizeSample,
  type ArtifactNormalizer,
  type NormalizedArtifactFacts,
  type NormalizerBudget,
} from "../normalizer.js";
import { findDuplicateJsonMemberBounded } from "../../jsonDuplicateMember.js";

const NODE_BUDGET_FACTOR = 256;
const MIN_NODE_BUDGET = 1024;
export const MAX_JSON_STRUCTURE_BYTES = 32 * 1024 * 1024;
const MAX_SEGMENT_UNITS = 128;
const MAX_PATH_UNITS = 1024;

type Container = Record<string, unknown> | unknown[];

const isContainer = (value: unknown): value is Container =>
  typeof value === "object" && value !== null;

const firstNonWhitespace = (bytes: Buffer): number => {
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)
      return byte;
  }
  return -1;
};

const hasUtf8Bom = (bytes: Buffer): boolean =>
  bytes.length >= 3 &&
  bytes[0] === 0xef &&
  bytes[1] === 0xbb &&
  bytes[2] === 0xbf;

const recognizes = (bytes: Buffer): boolean => {
  const byte = firstNonWhitespace(
    hasUtf8Bom(bytes) ? bytes.subarray(3) : bytes,
  );
  return byte === 0x7b || byte === 0x5b;
};

const SHORT_HASH_UNITS = 12;

const boundedKey = (name: string): string =>
  name.length <= MAX_SEGMENT_UNITS
    ? JSON.stringify(name)
    : `${JSON.stringify(ellipsisExcerpt(name, MAX_SEGMENT_UNITS))} (${String(name.length)} units; sha256 ${sha256Hex(name)})`;

const hasUnsafeIntegerLiteral = (text: string): boolean => {
  const { length } = text;
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      index += 1;
      while (index < length) {
        const inner = text.charCodeAt(index);
        index += 1;
        if (inner === 0x5c) index += 1;
        else if (inner === 0x22) break;
      }
      continue;
    }
    if (code !== 0x2d && (code < 0x30 || code > 0x39)) {
      index += 1;
      continue;
    }
    const start = index;
    if (code === 0x2d) index += 1;
    let integerDigits = 0;
    while (index < length) {
      const digit = text.charCodeAt(index);
      if (digit < 0x30 || digit > 0x39) break;
      integerDigits += 1;
      index += 1;
    }
    let plainInteger = true;
    if (index < length && text.charCodeAt(index) === 0x2e) {
      plainInteger = false;
      index += 1;
      while (index < length) {
        const digit = text.charCodeAt(index);
        if (digit < 0x30 || digit > 0x39) break;
        index += 1;
      }
    }
    if (index < length) {
      const exponent = text.charCodeAt(index);
      if (exponent === 0x65 || exponent === 0x45) {
        plainInteger = false;
        index += 1;
        const sign = index < length ? text.charCodeAt(index) : -1;
        if (sign === 0x2b || sign === 0x2d) index += 1;
        while (index < length) {
          const digit = text.charCodeAt(index);
          if (digit < 0x30 || digit > 0x39) break;
          index += 1;
        }
      }
    }
    if (
      plainInteger &&
      integerDigits >= 16 &&
      !Number.isSafeInteger(Number(text.slice(start, index)))
    )
      return true;
  }
  return false;
};

const escapeSegment = (segment: string): string =>
  segment.replace(/~/gu, "~0").replace(/\//gu, "~1");

interface ChildName {
  readonly path: string;
  readonly sha256: string | null;
}

const childPath = (parentPath: string, rawSegment: string): ChildName => {
  const escaped = escapeSegment(rawSegment);
  let sha256: string | null = null;
  let segment = escaped;
  if (segment.length > MAX_SEGMENT_UNITS) {
    sha256 = sha256Hex(rawSegment);
    // sample-cap: short hash prefix only disambiguates the display; the fact carries the full key sha256
    segment = `${ellipsisExcerpt(segment, MAX_SEGMENT_UNITS)}#${sha256.slice(0, SHORT_HASH_UNITS)}(${String(escaped.length)})`;
  }
  let path = `${parentPath}/${segment}`;
  if (path.length > MAX_PATH_UNITS) {
    const full = path;
    // sample-cap: short hash prefix only disambiguates the display; the fact carries the full key sha256
    path = `${ellipsisExcerpt(path, MAX_PATH_UNITS)}#${sha256Hex(full).slice(0, SHORT_HASH_UNITS)}`;
    sha256 ??= sha256Hex(full);
  }
  return { path, sha256 };
};

const indexPath = (parentPath: string, index: number): ChildName => ({
  path: `${parentPath}/${String(index)}`,
  sha256: null,
});

const memberCount = (value: Container): number =>
  Array.isArray(value) ? value.length : Object.keys(value).length;

const scalarText = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value === null
      ? "null"
      : typeof value === "bigint"
        ? value.toString()
        : String(value as number | boolean);

const truncatedKeyDetail = (sha256: string | null): string =>
  sha256 === null
    ? ""
    : " Path name was shortened; sha256 identifies the exact key bytes.";

const containerSummaryFact = (
  path: string,
  value: Container,
  sha256: string | null,
): CanonicalizeFact => {
  const count = memberCount(value);
  return {
    collection: "json-node",
    name: path,
    classification: "behavior-relevant",
    bytes: 0,
    location: null,
    sha256,
    sample: null,
    detail: `${Array.isArray(value) ? "array" : "object"} with ${String(count)} ${Array.isArray(value) ? "elements" : "members"}.${truncatedKeyDetail(sha256)}`,
  };
};

const leafFact = (
  path: string,
  value: unknown,
  sampleUnits: number,
  keySha256: string | null,
): CanonicalizeFact => {
  const kind = value === null ? "null" : typeof value;
  const valueBytes = Buffer.from(scalarText(value), "utf8");
  const faithful =
    valueBytes.length <= sampleUnits &&
    valueBytes.every((byte) => byte >= 0x20 && byte <= 0x7e);
  const valueSha256 = faithful ? null : canonicalizeDigest(valueBytes);
  return {
    collection: "json-value",
    name: path,
    classification: "behavior-relevant",
    bytes: valueBytes.length,
    location: null,
    sha256: keySha256,
    value_sha256: valueSha256,
    sample: canonicalizeSample(valueBytes, sampleUnits),
    detail:
      `Behavior-relevant ${kind} value.` +
      truncatedKeyDetail(keySha256) +
      (valueSha256 === null
        ? ""
        : ` Value sample is ASCII-folded and bounded to ${String(sampleUnits)} units; value_sha256 is the exact digest of the ${String(valueBytes.length)}-byte value.`),
  };
};

const unverifiedFact = (path: string, detail: string): CanonicalizeFact => ({
  collection: "json-node",
  name: path,
  classification: "unverified",
  bytes: 0,
  location: null,
  sha256: null,
  sample: null,
  detail,
});

const rootSummary = (root: Container): CanonicalizeFact => {
  const count = memberCount(root);
  return {
    collection: "json-root",
    name: Array.isArray(root) ? "array" : "object",
    classification: "behavior-relevant",
    bytes: 0,
    location: null,
    sha256: null,
    sample: null,
    detail: `${String(count)} top-level ${Array.isArray(root) ? "elements" : "members"}`,
  };
};

interface Frame {
  readonly value: Container;
  readonly depth: number;
  readonly path: string;
}

interface WalkState {
  readonly core: CanonicalizeFact[];
  readonly collapsed: CanonicalizeFact[];
  readonly stack: Frame[];
  retained: number;
  deepCollapsed: number;
  skippedChildren: number;
  maxDepthObserved: number;
  truncated: boolean;
}

const admitChild = (
  state: WalkState,
  budget: NormalizerBudget,
  depth: number,
  name: ChildName,
  child: unknown,
): boolean => {
  if (state.retained >= budget.maxFacts) return false;
  if (isContainer(child)) {
    state.core.push(containerSummaryFact(name.path, child, name.sha256));
    state.retained += 1;
    state.stack.push({ value: child, depth: depth + 1, path: name.path });
    return true;
  }
  state.core.push(leafFact(name.path, child, budget.sampleUnits, name.sha256));
  state.retained += 1;
  return true;
};

const recordSkipped = (
  state: WalkState,
  budget: NormalizerBudget,
  path: string,
  total: number,
  admitted: number,
): void => {
  const skipped = total - admitted;
  if (skipped <= 0) return;
  state.skippedChildren += skipped;
  state.truncated = true;
  if (state.collapsed.length < budget.maxFacts)
    state.collapsed.push(
      unverifiedFact(
        path,
        `${String(skipped)} of ${String(total)} children beyond the fact budget were not visited; their behavior relevance is unverified.`,
      ),
    );
};

const processFrame = (
  frame: Frame,
  budget: NormalizerBudget,
  state: WalkState,
): void => {
  state.maxDepthObserved = Math.max(state.maxDepthObserved, frame.depth);
  if (frame.depth >= budget.maxDepth) {
    state.deepCollapsed += 1;
    state.truncated = true;
    if (state.collapsed.length < budget.maxFacts)
      state.collapsed.push(
        unverifiedFact(
          frame.path,
          `Structure nested beyond max_depth (${String(budget.maxDepth)}); deeper structure is unverified.`,
        ),
      );
    return;
  }
  if (Array.isArray(frame.value)) {
    const total = frame.value.length;
    let admitted = 0;
    for (let index = 0; index < total; index += 1) {
      if (
        !admitChild(
          state,
          budget,
          frame.depth,
          indexPath(frame.path, index),
          frame.value[index],
        )
      )
        break;
      admitted += 1;
    }
    recordSkipped(state, budget, frame.path, total, admitted);
    return;
  }
  let total = 0;
  let admitted = 0;
  for (const key in frame.value) {
    if (!Object.hasOwn(frame.value, key)) continue;
    total += 1;
    if (
      admitChild(
        state,
        budget,
        frame.depth,
        childPath(frame.path, key),
        (frame.value as Record<string, unknown>)[key],
      )
    )
      admitted += 1;
  }
  recordSkipped(state, budget, frame.path, total, admitted);
};

const parseFailure = (message: string): NormalizedArtifactFacts => ({
  detected_format: "json",
  normalizer: "json-structure",
  core: [],
  collapsed: [],
  reductions: [],
  coverage: { status: "partial", examined: 0, total: null, truncated: false },
  limitations: [message],
});

const canonicalize = (
  bytes: Buffer,
  budget: NormalizerBudget,
): NormalizedArtifactFacts => {
  if (bytes.length > MAX_JSON_STRUCTURE_BYTES)
    return {
      detected_format: "json",
      normalizer: "json-structure",
      core: [],
      collapsed: [],
      reductions: [],
      coverage: {
        status: "partial",
        examined: 0,
        total: null,
        truncated: true,
      },
      limitations: [
        `JSON is ${String(bytes.length)} bytes, beyond this pass's fixed ${String(MAX_JSON_STRUCTURE_BYTES)}-byte structural-canonicalization budget; JSON.parse would allocate the whole value before the depth and node caps apply, so the structure is left unverified and the artifact's own sha256 holds the exact bytes.`,
      ],
    };
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "strip-signature");
  } catch {
    return parseFailure(
      "JSON bytes are not valid UTF-8; structure unverified.",
    );
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (cause) {
    return parseFailure(
      `JSON parse failed; structure unverified: ${cause instanceof Error ? cause.message : "unknown error"}`,
    );
  }
  if (!isContainer(root))
    return {
      ...parseFailure(
        "JSON root is a scalar; no structural canonicalization applies.",
      ),
      coverage: { status: "complete", examined: 1, total: 1, truncated: false },
    };

  const limitations: string[] = [];
  let sourceFidelityLost = false;
  const duplicateScan = findDuplicateJsonMemberBounded(text, {
    maxDepth: budget.maxDepth,
    maxRetainedNames: Math.max(
      budget.maxFacts * NODE_BUDGET_FACTOR,
      MIN_NODE_BUDGET,
    ),
  });
  if (duplicateScan.member !== undefined) {
    sourceFidelityLost = true;
    limitations.push(
      `Member ${boundedKey(duplicateScan.member.name)} repeats at offset ${String(duplicateScan.member.offset)}; JSON.parse keeps only the last value, so an earlier declaration is not represented.`,
    );
  } else if (duplicateScan.limitReached) {
    sourceFidelityLost = true;
    limitations.push(
      "Duplicate-member detection stopped at its depth and retained-name allowance; repeated members beyond it are unverified.",
    );
  }
  if (hasUnsafeIntegerLiteral(text)) {
    sourceFidelityLost = true;
    limitations.push(
      "One or more integer literals exceed JS safe-integer precision (2^53) and are represented approximately; the artifact's own sha256 holds the exact bytes.",
    );
  }

  const state: WalkState = {
    core: [rootSummary(root)],
    collapsed: [],
    stack: [{ value: root, depth: 0, path: "$" }],
    retained: 1,
    deepCollapsed: 0,
    skippedChildren: 0,
    maxDepthObserved: 0,
    truncated: false,
  };
  const nodeBudget = Math.max(
    budget.maxFacts * NODE_BUDGET_FACTOR,
    MIN_NODE_BUDGET,
  );
  let nodesWalked = 0;

  while (state.stack.length > 0) {
    if (nodesWalked >= nodeBudget) {
      state.truncated = true;
      limitations.push(
        `Stopped after ${String(nodeBudget)} structural nodes; deeper structure is unverified.`,
      );
      break;
    }
    nodesWalked += 1;
    processFrame(state.stack.pop()!, budget, state);
  }

  const reductions: CanonicalizeReduction[] = [];
  if (state.deepCollapsed > 0)
    reductions.push({
      collection: "json-depth",
      examined: state.deepCollapsed,
      retained: 0,
      collapsed: state.deepCollapsed,
      collapsed_bytes: 0,
      group_sha256: null,
      basis: `Subtrees nested beyond max_depth (${String(budget.maxDepth)}) were collapsed and left unverified; nesting depth is non-semantic, but their contents were not examined.`,
    });
  if (state.skippedChildren > 0)
    reductions.push({
      collection: "json-children",
      examined: state.skippedChildren,
      retained: 0,
      collapsed: state.skippedChildren,
      collapsed_bytes: 0,
      group_sha256: null,
      basis:
        "Children beyond the fact budget were counted, not retained, and left unverified; raise max_facts to retain more exemplars.",
    });
  limitations.push(
    `Maximum observed structural depth: ${String(state.maxDepthObserved)}.`,
  );

  return {
    detected_format: "json",
    normalizer: "json-structure",
    core: state.core,
    collapsed: state.collapsed,
    reductions,
    coverage: {
      status: knownCoverage(
        !state.truncated && !sourceFidelityLost,
        "subtrees omitted or source fidelity lost",
      ),
      examined: nodesWalked,
      total: state.truncated ? null : nodesWalked,
      truncated: state.truncated,
    },
    limitations,
  };
};

export const jsonStructureNormalizer: ArtifactNormalizer = {
  id: "json-structure",
  format: "json",
  recognizes,
  canonicalize,
};
