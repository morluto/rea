import {
  asarHeaderLimitations,
  malformedArtifact,
  parseAsarHeaderJson,
  parseAsarHeaderPrefix,
  ArtifactReaderFailure,
  type AsarHeaderExtents,
} from "../resources/index.js";
import {
  readAsarListing,
  type AsarListedEntry,
} from "../artifacts/AsarListing.js";
import { DEFAULT_ASAR_LISTING_ADMISSION } from "../config/asarListingAdmission.js";
import { DEFAULT_ASAR_MAX_HEADER_BYTES } from "../domain/analysisResourceLimits.js";
import {
  classifyAsarInventory,
  reachableAsarPaths,
  type AsarInventoryEntry,
  type AsarReachability,
} from "../domain/canonicalize/asarInventory.js";
import type {
  NormalizedArtifactFacts,
  NormalizerBudget,
} from "../domain/canonicalize/normalizer.js";

const JSON_START = 16;

const isJsonWhitespace = (value: number): boolean =>
  value === 0x20 || value === 0x09 || value === 0x0a || value === 0x0d;

export const looksLikeAsar = (bytes: Buffer): boolean => {
  if (bytes.length < JSON_START) return false;
  const extents = parseAsarHeaderPrefix(
    bytes.subarray(0, JSON_START),
    bytes.length,
  );
  if (!extents.ok) return false;
  const end = Math.min(JSON_START + extents.value.jsonBytes, bytes.length);
  for (let index = JSON_START; index < end; index += 1) {
    const byte = bytes[index]!;
    if (isJsonWhitespace(byte)) continue;
    return byte === 0x7b;
  }
  return false;
};

const parseHeader = (
  bytes: Buffer,
  extents: AsarHeaderExtents,
): { readonly header: unknown; readonly limitations: readonly string[] } => {
  let parsed: ReturnType<typeof parseAsarHeaderJson>;
  try {
    parsed = parseAsarHeaderJson(bytes.subarray(JSON_START), extents);
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) throw cause;
    throw malformedArtifact("asar", "ASAR JSON header is not valid JSON", {
      cause,
      offset: JSON_START,
      field: "header",
    });
  }
  return {
    header: parsed.header,
    limitations: asarHeaderLimitations(extents, parsed.firstNonzeroPadding),
  };
};

const UNREADABLE_MANIFEST_LIMITATION =
  "The archive's package.json could not be read in-archive (absent, unpacked or out of range); reachability beyond package.json is unverified.";

const resolveReachable = (
  bytes: Buffer,
  contentBase: number,
  entries: readonly AsarListedEntry[],
): AsarReachability => {
  const manifest = entries.find(
    (entry) => entry.kind === "file" && entry.path === "package.json",
  );
  if (manifest === undefined) return { reachable: new Set() };
  const unreadable: AsarReachability = {
    reachable: new Set(["package.json"]),
    limitation: UNREADABLE_MANIFEST_LIMITATION,
  };
  if (
    manifest.kind !== "file" ||
    manifest.unpacked ||
    manifest.packedOffset === undefined ||
    manifest.size === null
  )
    return unreadable;
  const start = contentBase + manifest.packedOffset;
  const end = start + manifest.size;
  if (!Number.isSafeInteger(start) || start < 0 || end > bytes.length)
    return unreadable;
  const loadable = new Set<string>();
  for (const entry of entries)
    if (entry.kind === "file" || entry.kind === "symlink")
      loadable.add(entry.path);
  return reachableAsarPaths(bytes.subarray(start, end), loadable);
};

export const canonicalizeAsarBytes = async (
  bytes: Buffer,
  budget: NormalizerBudget,
  signal?: AbortSignal,
): Promise<NormalizedArtifactFacts> => {
  const extents = parseAsarHeaderPrefix(
    bytes.subarray(0, JSON_START),
    bytes.length,
  );
  if (!extents.ok) throw extents.error;
  if (extents.value.headerBytes > DEFAULT_ASAR_MAX_HEADER_BYTES)
    return classifyAsarInventory([], budget, {
      reachable: new Set(),
      inventoryTruncated: true,
      extraLimitations: [
        `ASAR header is ${String(extents.value.headerBytes)} bytes, beyond this pass's fixed ${String(DEFAULT_ASAR_MAX_HEADER_BYTES)}-byte header budget; the pass does not parse a larger header, so the header structure is unverified.`,
      ],
    });
  const { header, limitations: headerLimitations } = parseHeader(
    bytes,
    extents.value,
  );
  let entries: readonly AsarListedEntry[];
  try {
    entries = await readAsarListing(
      header,
      signal,
      DEFAULT_ASAR_LISTING_ADMISSION,
    );
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure && cause.reason === "limit")
      return classifyAsarInventory([], budget, {
        reachable: new Set(),
        inventoryTruncated: true,
        extraLimitations: [cause.message, ...headerLimitations],
      });
    throw cause;
  }
  const reachability = resolveReachable(
    bytes,
    8 + extents.value.headerBytes,
    entries,
  );
  const inventory: AsarInventoryEntry[] = entries.map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    size: entry.size,
    unpacked: entry.unpacked,
    executable: entry.executable,
    declaredIntegrity: entry.declaredIntegrity,
    limitations: entry.limitations,
  }));
  return classifyAsarInventory(inventory, budget, {
    reachable: reachability.reachable,
    inventoryTruncated: false,
    extraLimitations: [
      ...(reachability.limitation === undefined
        ? []
        : [reachability.limitation]),
      ...headerLimitations,
    ],
  });
};
