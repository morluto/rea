import { createHash } from "node:crypto";

import type {
  CanonicalizeFact,
  CanonicalizeReduction,
} from "./canonicalizeArtifact.js";
import {
  canonicalizeDigest,
  canonicalizeSample,
  type NormalizedArtifactFacts,
  type NormalizerBudget,
} from "./normalizer.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { ellipsisExcerpt } from "../excerpt.js";
import {
  packageExportMembers,
  resolveNodeFileEntry,
} from "../nodePackageEntry.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const MAX_PLAUSIBLE_ENTRY_PATH_UNITS = 512;

export type AsarEntryKind = "file" | "directory" | "symlink";

export interface AsarInventoryEntry {
  readonly path: string;
  readonly kind: AsarEntryKind;
  readonly size: number | null;
  readonly unpacked: boolean;
  readonly executable: boolean | null;
  readonly declaredIntegrity: {
    readonly algorithm: string;
    readonly digest: string;
  } | null;
  readonly limitations: readonly string[];
}

export interface AsarClassificationContext {
  readonly reachable: ReadonlySet<string>;
  readonly inventoryTruncated: boolean;
  readonly extraLimitations?: readonly string[];
}

const MAX_ENTRY_LIMITATIONS = 64;
const MAX_LIMITATION_UNITS = 512;

const boundLimitation = (text: string): string =>
  text.length <= MAX_LIMITATION_UNITS
    ? text
    : `${ellipsisExcerpt(text, MAX_LIMITATION_UNITS)} (${String(text.length)} units; sha256 ${sha256Hex(text)})`;

const sizeSuffix = (entry: AsarInventoryEntry): string =>
  entry.size === null
    ? " Declared size is unknown; this is not a zero-byte member."
    : "";

const sourceFactsSuffix = (entry: AsarInventoryEntry): string => {
  const notes: string[] = [];
  if (entry.unpacked)
    notes.push(
      "Member is unpacked; its bytes live in the companion .unpacked directory, outside this archive, so the declared size does not bound in-archive content.",
    );
  if (entry.executable === true) notes.push("Declares the executable bit.");
  else if (entry.executable === null)
    notes.push("Its executable permission is unknown to the reader.");
  if (entry.declaredIntegrity !== null)
    notes.push(
      `Declares a ${entry.declaredIntegrity.algorithm} integrity digest this pass did not validate.`,
    );
  return notes.length === 0 ? "" : ` ${notes.join(" ")}`;
};

export const MAX_ASAR_MANIFEST_BYTES = 8 * 1024 * 1024;
export const MAX_REACHABLE_PATHS = 4096;
const MAX_EXPORTS_DEPTH = 8;

export interface AsarReachability {
  readonly reachable: ReadonlySet<string>;
  readonly limitation?: string;
}

const EMPTY_LOADABLE_SET: ReadonlySet<string> = new Set();

export const resolveMainEntry = (
  specifier: string,
  files: ReadonlySet<string>,
): string => {
  const base = specifier.replace(/^\.?\//u, "").replace(/\/+$/u, "");
  return files.size === 0 ? base : resolveNodeFileEntry(base, files).path;
};

export const reachableAsarPaths = (
  manifest: Buffer,
  files: ReadonlySet<string> = EMPTY_LOADABLE_SET,
): AsarReachability => {
  const reachable = new Set<string>(["package.json"]);
  if (manifest.length > MAX_ASAR_MANIFEST_BYTES)
    return {
      reachable,
      limitation: `The archive's package.json is ${String(manifest.length)} bytes, beyond this pass's fixed ${String(MAX_ASAR_MANIFEST_BYTES)}-byte manifest budget; reachability beyond package.json is unverified.`,
    };
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeStrictUtf8(manifest, "strip-signature"));
  } catch {
    return {
      reachable,
      limitation:
        "The archive's package.json is not decodable UTF-8 or not valid JSON; entrypoints it declares are unverified.",
    };
  }
  if (parsed === null || typeof parsed !== "object") return { reachable };
  const record = parsed as Record<string, unknown>;
  const main = record["main"];
  if (typeof main === "string") reachable.add(resolveMainEntry(main, files));
  const exported = packageExportMembers(record["exports"], {
    maxMembers: MAX_REACHABLE_PATHS - reachable.size,
    maxDepth: MAX_EXPORTS_DEPTH,
  });
  for (const member of exported.members) reachable.add(member);
  const limitations: string[] = [];
  if (exported.invalidConfiguration)
    limitations.push(
      "The package.json exports mix subpath and condition keys, or use a numeric condition key, which Node refuses; entrypoints declared there are unverified.",
    );
  if (exported.memberLimitReached)
    limitations.push(
      `Reachable module paths beyond ${String(MAX_REACHABLE_PATHS)} were not retained; reachability is partial and the remaining entries are reported unverified rather than reachable.`,
    );
  if (exported.depthLimitReached)
    limitations.push(
      `The package.json exports nest beyond this pass's fixed ${String(MAX_EXPORTS_DEPTH)}-level walk; entrypoints declared deeper are unverified rather than unreachable.`,
    );
  if (exported.unresolvedPattern)
    limitations.push(
      `The package.json exports declare one or more wildcard ("*") subpath patterns whose concrete targets are unresolved here; they are reported unverified rather than reachable.`,
    );
  return limitations.length === 0
    ? { reachable }
    : { reachable, limitation: limitations.join(" ") };
};

const sizeBytes = (entry: AsarInventoryEntry): number => entry.size ?? 0;

const SAFE_BYTES_CEILING = Number.MAX_SAFE_INTEGER;

const addSaturating = (
  total: number,
  size: number,
): { readonly total: number; readonly capped: boolean } => {
  const sum = total + size;
  return sum > SAFE_BYTES_CEILING
    ? { total: SAFE_BYTES_CEILING, capped: true }
    : { total: sum, capped: false };
};

const MAX_ENTRY_NAME_UNITS = 256;

const boundedEntryName = (
  path: string,
  budget: NormalizerBudget,
): { readonly name: string; readonly sha256: string | null } =>
  path.length <= MAX_ENTRY_NAME_UNITS
    ? { name: path, sha256: null }
    : {
        name: canonicalizeSample(Buffer.from(path, "utf8"), budget.sampleUnits),
        sha256: canonicalizeDigest(Buffer.from(path, "utf8")),
      };

const foldedNameDetail = (path: string, sha256: string | null): string =>
  sha256 === null
    ? ""
    : ` Path name is ${String(path.length)} units; folded to a bounded sample, exact path retained by sha256.`;

const reachableFact = (
  entry: AsarInventoryEntry,
  budget: NormalizerBudget,
): CanonicalizeFact => {
  const bounded = boundedEntryName(entry.path, budget);
  return {
    collection: "asar-entry",
    name: bounded.name,
    classification: "behavior-relevant",
    bytes: sizeBytes(entry),
    location: null,
    sha256: bounded.sha256,
    sample: null,
    detail: `Reachable from package.json main/exports.${sizeSuffix(entry)}${sourceFactsSuffix(entry)}${foldedNameDetail(entry.path, bounded.sha256)}`,
  };
};

const unverifiedFact = (
  entry: AsarInventoryEntry,
  budget: NormalizerBudget,
): CanonicalizeFact => {
  const bounded = boundedEntryName(entry.path, budget);
  return {
    collection: "asar-entry",
    name: bounded.name,
    classification: "unverified",
    bytes: sizeBytes(entry),
    location: null,
    sha256: bounded.sha256,
    sample: null,
    detail:
      (entry.kind === "file"
        ? "Packaged entry; reachability from entrypoints unverified."
        : `${entry.kind} entry; reachability from entrypoints unverified.`) +
      sizeSuffix(entry) +
      sourceFactsSuffix(entry) +
      foldedNameDetail(entry.path, bounded.sha256),
  };
};

const decoyFact = (
  entry: AsarInventoryEntry,
  budget: NormalizerBudget,
): CanonicalizeFact => ({
  collection: "asar-entry",
  name: canonicalizeSample(Buffer.from(entry.path, "utf8"), budget.sampleUnits),
  classification: "decoy-unreachable",
  bytes: sizeBytes(entry),
  location: null,
  sha256: canonicalizeDigest(Buffer.from(entry.path, "utf8")),
  sample: null,
  detail: `Inventory entry with a ${String(entry.path.length)}-character path; unreferenced path inflation.${sizeSuffix(entry)}${sourceFactsSuffix(entry)}`,
});

interface InventoryState {
  readonly core: CanonicalizeFact[];
  readonly collapsed: CanonicalizeFact[];
  coreRetained: number;
  overflow: number;
  overflowBytes: number;
  overflowBytesCapped: boolean;
  readonly overflowDigest: ReturnType<typeof createHash>;
  decoyExamined: number;
  decoyRetained: number;
  decoyOverflow: number;
  decoyBytes: number;
  decoyBytesCapped: boolean;
  readonly decoyDigest: ReturnType<typeof createHash>;
}

const retainOrOverflow = (
  state: InventoryState,
  budget: NormalizerBudget,
  entry: AsarInventoryEntry,
  fact: CanonicalizeFact,
): void => {
  if (state.coreRetained < budget.maxFacts) {
    state.coreRetained += 1;
    state.core.push(fact);
    return;
  }
  state.overflow += 1;
  const added = addSaturating(state.overflowBytes, sizeBytes(entry));
  state.overflowBytes = added.total;
  if (added.capped) state.overflowBytesCapped = true;
  state.overflowDigest.update(
    canonicalizeDigest(Buffer.from(entry.path, "utf8")),
  );
};

const collectInventoryLimitations = (
  entries: readonly AsarInventoryEntry[],
  context: AsarClassificationContext,
  state: InventoryState,
): string[] => {
  const limitations: string[] = [...(context.extraLimitations ?? [])];
  const entryLimitations = new Set<string>();
  let entryLimitationsOverflow = false;
  for (const entry of entries)
    for (const limitation of entry.limitations) {
      if (entryLimitations.size >= MAX_ENTRY_LIMITATIONS) {
        entryLimitationsOverflow = true;
        break;
      }
      entryLimitations.add(boundLimitation(limitation));
    }
  limitations.push(...entryLimitations);
  if (entryLimitationsOverflow)
    limitations.push(
      `Additional per-entry limitations beyond ${String(MAX_ENTRY_LIMITATIONS)} distinct notes were omitted.`,
    );
  if (state.overflowBytesCapped)
    limitations.push(
      `The collapsed inventory byte total reached this pass's reportable maximum (${String(SAFE_BYTES_CEILING)}); the true aggregate of collapsed member sizes is at least this value.`,
    );
  if (state.decoyBytesCapped)
    limitations.push(
      `The decoy inventory byte total reached this pass's reportable maximum (${String(SAFE_BYTES_CEILING)}); the true aggregate of decoy member sizes is at least this value.`,
    );
  return limitations;
};

export const classifyAsarInventory = (
  entries: readonly AsarInventoryEntry[],
  budget: NormalizerBudget,
  context: AsarClassificationContext,
): NormalizedArtifactFacts => {
  const state: InventoryState = {
    core: [],
    collapsed: [],
    coreRetained: 0,
    overflow: 0,
    overflowBytes: 0,
    overflowBytesCapped: false,
    overflowDigest: createHash("sha256"),
    decoyExamined: 0,
    decoyRetained: 0,
    decoyOverflow: 0,
    decoyBytes: 0,
    decoyBytesCapped: false,
    decoyDigest: createHash("sha256"),
  };

  for (const entry of entries)
    if (context.reachable.has(entry.path))
      retainOrOverflow(state, budget, entry, reachableFact(entry, budget));

  for (const entry of entries) {
    if (context.reachable.has(entry.path)) continue;
    if (entry.path.length > MAX_PLAUSIBLE_ENTRY_PATH_UNITS) {
      state.decoyExamined += 1;
      const addedDecoy = addSaturating(state.decoyBytes, sizeBytes(entry));
      state.decoyBytes = addedDecoy.total;
      if (addedDecoy.capped) state.decoyBytesCapped = true;
      if (state.decoyRetained < budget.maxFacts) {
        state.decoyRetained += 1;
        state.collapsed.push(decoyFact(entry, budget));
      } else {
        state.decoyOverflow += 1;
        state.decoyDigest.update(
          canonicalizeDigest(Buffer.from(entry.path, "utf8")),
        );
      }
    } else {
      retainOrOverflow(state, budget, entry, unverifiedFact(entry, budget));
    }
  }

  const reductions: CanonicalizeReduction[] = [];
  if (state.overflow > 0)
    reductions.push({
      collection: "asar-entry",
      examined: state.coreRetained + state.overflow,
      retained: state.coreRetained,
      collapsed: state.overflow,
      collapsed_bytes: state.overflowBytes,
      group_sha256: state.overflowDigest.digest("hex"),
      basis:
        "Inventory entries beyond the exemplar budget were counted with a group digest, not retained; raise max_facts to retain more.",
    });
  if (state.decoyExamined > 0)
    reductions.push({
      collection: "asar-decoy",
      examined: state.decoyExamined,
      retained: state.decoyRetained,
      collapsed: state.decoyExamined - state.decoyRetained,
      collapsed_bytes: state.decoyBytes,
      group_sha256:
        state.decoyOverflow > 0 ? state.decoyDigest.digest("hex") : null,
      basis:
        "Entries with abnormally long paths were classified as unreferenced path inflation.",
    });

  const limitations = collectInventoryLimitations(entries, context, state);

  const omitted =
    state.overflow > 0 || state.decoyExamined - state.decoyRetained > 0;
  return {
    detected_format: "asar",
    normalizer: "asar-listing",
    core: state.core,
    collapsed: state.collapsed,
    reductions,
    coverage: {
      status: knownCoverage(
        !context.inventoryTruncated && !omitted,
        "inventory entries omitted",
      ),
      examined: entries.length,
      total: context.inventoryTruncated ? null : entries.length,
      truncated: context.inventoryTruncated,
    },
    limitations,
  };
};
