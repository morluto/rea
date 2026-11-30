import { counted } from "../../domain/desktop/appExportUnowned.js";
import {
  gzipInside,
  MAX_GUNZIPPED_BYTES,
  redactSecrets,
  secretsIn,
  type KnownSecret,
} from "../../domain/desktop/buildSecrets.js";
import { scanZipDirectory } from "../../domain/desktop/zipDirectory.js";
import { isGzip, UNREADABLE_GZIP } from "../../domain/desktop/gzipDocument.js";
import { zstandardFrameKind } from "../../domain/compression/zstandardFrameWire.js";
import { ZIP_EOCD_BYTES } from "../../domain/zipEndOfCentralDirectory.js";
import {
  hasZipLocalHeader,
  hasZipSignature,
} from "../../domain/zipPackageFormat.js";
import { readZipMemberBytes, type ZipMemberBytes } from "./DesktopZipView.js";

/** Why a seed file was not published: its gzip is too large, or a container was not read. */
export type UncheckedSeed =
  | { readonly kind: "gzip-too-large" }
  | { readonly kind: "closed"; readonly reason: string };

/** Secrets found in one seed file, and a container the scan could not read. */
export interface SeedScan {
  readonly handles: readonly string[];
  readonly unchecked?: UncheckedSeed;
}

/**
 * Containers the desktop state reader does not open. bzip2's magic is the
 * three bytes `BZh`, so a seed file that starts with those bytes is refused
 * while a declared secret is in scope.
 */
const CLOSED_CONTAINERS = [
  { name: "an xz file", magic: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] },
  { name: "a bzip2 file", magic: [0x42, 0x5a, 0x68] },
  { name: "a 7z file", magic: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
] as const;

const GZIP_LIMIT_MIB = MAX_GUNZIPPED_BYTES / 1024 / 1024;

const withHandles = (
  groups: readonly (readonly string[])[],
  unchecked?: UncheckedSeed,
): SeedScan => ({
  handles: [...new Set(groups.flat())],
  ...(unchecked === undefined ? {} : { unchecked }),
});

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  magic.every((byte, index) => bytes[index] === byte);

const closedContainer = (bytes: Uint8Array): string | undefined => {
  // The frame reader owns the whole skippable range, not only its first magic.
  if (zstandardFrameKind(bytes, 0) !== undefined)
    return "a zstd file, which the secret scan does not open";
  for (const container of CLOSED_CONTAINERS)
    if (startsWith(bytes, container.magic))
      return `${container.name}, which the secret scan does not open`;
  return undefined;
};

/**
 * A zip the state view would open at the first byte, or one whose central
 * directory is still readable after a prepended stub.
 */
const isZipDocument = (bytes: Uint8Array): boolean =>
  hasZipLocalHeader(bytes) ||
  (bytes.length >= ZIP_EOCD_BYTES && hasZipSignature(bytes)) ||
  scanZipDirectory(bytes, 1) !== undefined;

const blockedContent = (
  name: string,
  bytes: Uint8Array,
): string | undefined => {
  const closed = closedContainer(bytes);
  if (closed !== undefined) return `${name} is ${closed}`;
  // The inflated bytes of a nested archive still hold its members compressed.
  // The state view does not open that archive, so an unread one is not "no secret".
  if (isZipDocument(bytes))
    return `${name} is a zip archive, and an archive inside an archive is not read`;
  return undefined;
};

const memberScan = (
  member: ZipMemberBytes,
  secrets: readonly KnownSecret[],
): SeedScan => {
  const inner = gzipInside(member.bytes);
  const handles = [
    ...secretsIn(Buffer.from(member.name), secrets),
    ...secretsIn(member.bytes, secrets, inner),
  ];
  if (inner?.ok === false && inner.error === "too_large")
    return withHandles([handles], {
      kind: "closed",
      reason: `${member.name} is a gzip file that expands past ${String(GZIP_LIMIT_MIB)} MiB`,
    });
  if (inner?.ok === false)
    return withHandles([handles], {
      kind: "closed",
      reason: `${member.name} is ${UNREADABLE_GZIP}`,
    });
  const opened = inner?.ok === true ? inner.value : member.bytes;
  const blocked = blockedContent(member.name, opened);
  if (blocked !== undefined)
    return withHandles([handles], { kind: "closed", reason: blocked });
  return withHandles([handles]);
};

const scanZip = async (
  bytes: Uint8Array,
  secrets: readonly KnownSecret[],
  signal: AbortSignal | undefined,
): Promise<SeedScan> => {
  const raw = secretsIn(bytes, secrets);
  const read = await readZipMemberBytes(
    bytes,
    signal === undefined ? undefined : { signal },
  );
  if (!read.ok)
    return withHandles([raw], { kind: "closed", reason: read.error });
  const found: (readonly string[])[] = [raw];
  for (const member of read.value) {
    const scan = memberScan(member, secrets);
    found.push(scan.handles);
    if (scan.handles.length > 0 || scan.unchecked !== undefined)
      return withHandles(found, scan.unchecked);
  }
  return withHandles(found);
};

const scanInflated = (
  bytes: Uint8Array,
  secrets: readonly KnownSecret[],
  signal: AbortSignal | undefined,
): Promise<SeedScan> => {
  const closed = closedContainer(bytes);
  if (closed !== undefined)
    return Promise.resolve(
      withHandles([secretsIn(bytes, secrets)], {
        kind: "closed",
        reason: `the gzip contents are ${closed}`,
      }),
    );
  if (isZipDocument(bytes)) return scanZip(bytes, secrets, signal);
  // The gzip scan already searched these bytes.
  return Promise.resolve({ handles: [] });
};

const scanGzip = async (
  bytes: Uint8Array,
  secrets: readonly KnownSecret[],
  signal: AbortSignal | undefined,
): Promise<SeedScan> => {
  const inner = gzipInside(bytes);
  const handles = secretsIn(bytes, secrets, inner);
  if (inner?.ok === false && inner.error === "too_large")
    return withHandles([handles], { kind: "gzip-too-large" });
  if (inner?.ok !== true)
    return withHandles([handles], {
      kind: "closed",
      reason: `the file is ${UNREADABLE_GZIP}`,
    });
  const inflated = await scanInflated(inner.value, secrets, signal);
  return withHandles([handles, inflated.handles], inflated.unchecked);
};

const scanSeedBytes = (
  bytes: Uint8Array,
  secrets: readonly KnownSecret[],
  signal: AbortSignal | undefined,
): Promise<SeedScan> => {
  if (isGzip(bytes)) return scanGzip(bytes, secrets, signal);
  const closed = closedContainer(bytes);
  if (closed !== undefined)
    return Promise.resolve(
      withHandles([secretsIn(bytes, secrets)], {
        kind: "closed",
        reason: `the file is ${closed}`,
      }),
    );
  if (isZipDocument(bytes)) return scanZip(bytes, secrets, signal);
  return Promise.resolve(withHandles([secretsIn(bytes, secrets)]));
};

/**
 * Handles of declared secrets in one seed file, and why a container was not
 * fully read. No declared secrets skips the read.
 */
export const scanSeedFile = (
  file: { readonly path: string; readonly bytes: Uint8Array },
  secrets: readonly KnownSecret[],
  signal?: AbortSignal,
): Promise<SeedScan> => {
  if (secrets.length === 0) return Promise.resolve({ handles: [] });
  return scanSeedBytes(file.bytes, secrets, signal).then((body) =>
    withHandles(
      [secretsIn(Buffer.from(file.path), secrets), body.handles],
      body.unchecked,
    ),
  );
};

/** The export refusal for files the secret scan could not read. */
export const uncheckedSeedText = (
  holding: readonly {
    readonly path: string;
    readonly unchecked: UncheckedSeed;
  }[],
  directory: string,
  secrets: readonly KnownSecret[],
): string => {
  const gzipPaths = holding.flatMap((held) =>
    held.unchecked.kind === "gzip-too-large" ? [held.path] : [],
  );
  const closed = holding.flatMap((held) =>
    held.unchecked.kind === "closed"
      ? [`${held.path} (${held.unchecked.reason})`]
      : [],
  );
  const sentences = [
    gzipPaths.length === 0
      ? undefined
      : `REA could not check inside ${counted(gzipPaths)}: each is a gzip file that expands past ${String(GZIP_LIMIT_MIB)} MiB, the most REA decompresses to look for known secrets, so REA wrote none of the bundle to ${directory}.`,
    closed.length === 0
      ? undefined
      : `REA could not check inside ${counted(closed)}. REA wrote none of the bundle to ${directory}.`,
  ].filter((sentence): sentence is string => sentence !== undefined);
  return redactSecrets(sentences.join(" "), secrets);
};
