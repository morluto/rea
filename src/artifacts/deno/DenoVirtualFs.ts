import { copyOwnRecord } from "../../kernel/isRecord.js";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  malformedArtifactFor,
  artifactFixedLimitFailure,
  artifactReaderLimitFailure,
  normalizeArtifactPath,
  abortIfNeeded,
} from "../../resources/index.js";
import {
  DEFAULT_DENO_READER_LIMITS,
  type DenoReaderLimits,
} from "../../domain/artifactReaderLimits.js";

/**
 * UTF-16 code units retained for one virtual name. Longer names are indexed
 * and the original spelling is not copied into members.
 */
const MAX_DENO_VFS_NAME_UNITS = 4_096;
/**
 * Nested `walkEntries` calls. This is the recursion budget that keeps a
 * deeply nested VFS from exhausting the call stack, separate from the
 * logical-path part fallback. `artifact_limits.deno.vfs_name_units` bounds the
 * UTF-16 code units of the source path built for each entry, directories
 * included, plus retained symlink parts; each path is rebuilt and normalized
 * once, so that control also bounds the synchronous walk.
 */
const MAX_DENO_VFS_DEPTH = 512;
/** POSIX NAME_MAX. A longer component makes extraction fail with ENAMETOOLONG. */
const MAX_DENO_PATH_COMPONENT_BYTES = 255;
/**
 * Natural logical path bytes. Half of the 1,024-byte Darwin PATH_MAX, leaving
 * the rest for the output root, so a long path does not abort extraction.
 */
const MAX_DENO_LOGICAL_PATH_BYTES = 512;
/** Logical path suffixes of the regions stored beside an original file. */
export const DENO_CHILD_SUFFIXES = {
  transpiled: ".deno-transpiled",
  cjsExportAnalysis: ".deno-cjs-analysis",
  sourceMap: ".deno-sourcemap",
} as const;

/** The indexed-fallback limitation for a name deeper than the selected path parts. */
export const denoPathPartsLimitation = (maximumParts: number): string =>
  `The virtual name exceeds artifact_limits.deno.path_parts (${String(maximumParts)} parts); an indexed path is used and the original name is retained.`;
const NAME_LIMITATION = `The virtual name exceeds the fixed ${String(MAX_DENO_VFS_NAME_UNITS)}-unit name allowance; an indexed path is used and the original name is not retained.`;
export const DENO_PATH_LENGTH_LIMITATION = `The virtual name exceeds the fixed ${String(MAX_DENO_PATH_COMPONENT_BYTES)}-byte path component or ${String(MAX_DENO_LOGICAL_PATH_BYTES)}-byte logical path allowance; an indexed path is used and the original name is retained.`;
export const DENO_UNSAFE_PATH_LIMITATION =
  "The virtual name is not a safe relative path; an indexed path is used and the original name is retained.";
const MTIME_LIMITATION = "The file mtime is not a safe integer; it is omitted.";
const SYMLINK_PART_LIMITATION = `A symlink target part exceeds the fixed ${String(MAX_DENO_VFS_NAME_UNITS)}-unit name allowance; the target parts are not retained.`;

export type DenoVfsRole =
  | "vfs-file"
  | "vfs-transpiled"
  | "vfs-cjs-export-analysis"
  | "vfs-source-map"
  | "vfs-symlink";

/** One stored virtual filesystem region. Offsets are relative to vfs file data. */
export interface DenoVfsMember {
  readonly role: DenoVfsRole;
  readonly index: number;
  readonly path: string;
  readonly sourcePath: string | null;
  readonly limitations: readonly string[];
  readonly offset: number | null;
  readonly length: number | null;
  readonly executable: boolean;
  readonly isValidUtf8: boolean | null;
  readonly symlinkDestParts: readonly string[] | null;
}

export interface DenoVfsWalk {
  readonly listing: "listed" | "unsupported";
  readonly members: readonly DenoVfsMember[];
}

/**
 * The stored member extents a section byte account can use. Member offsets
 * are relative to the file-data region, so each is rebased onto the section
 * offset the caller passes; symlinks own no bytes and empty regions cover
 * nothing.
 */
export const denoVfsMemberExtents = (
  sectionOffset: number,
  members: readonly DenoVfsMember[],
): { readonly offset: number; readonly size: number }[] =>
  members.flatMap((member) =>
    member.offset === null || member.length === null
      ? []
      : [{ offset: sectionOffset + member.offset, size: member.length }],
  );

class UnsupportedVfsShape {
  readonly kind = "unsupported-vfs-shape" as const;
}

interface WalkState {
  readonly limits: DenoReaderLimits;
  count: number;
  retainedUnits: number;
  readonly indexed: Set<number>;
  readonly naturalPaths: Set<string>;
}

interface Range {
  readonly offset: number;
  readonly length: number;
}

interface FileRegions {
  readonly original: Range;
  readonly children: readonly {
    readonly role: DenoVfsRole;
    readonly range: Range;
    readonly suffix: string;
  }[];
  readonly utf8: boolean;
  readonly executable: boolean;
}

interface Parent {
  readonly path: string | null;
  readonly parts: number;
  readonly source: string | null;
  readonly limitation: string | null;
}

interface Destination {
  readonly path: string;
  readonly parts: number;
  readonly source: string | null;
  readonly forceChildren: boolean;
  readonly limitations: readonly string[];
}

const ROOT_PARENT: Parent = {
  path: null,
  parts: 0,
  source: null,
  limitation: null,
};

/**
 * Walk Deno's externally tagged `VirtualDirectoryEntries` JSON.
 * Unsafe or deep names use `deno-vfs/<index>`. Symlink targets are recorded
 * and not followed. A shape that is not the tagged form returns an
 * unsupported listing instead of guessing members.
 */
export const walkDenoVirtualFs = (
  value: unknown,
  fileDataLength: number,
  signal?: AbortSignal,
  limits: DenoReaderLimits = DEFAULT_DENO_READER_LIMITS,
): DenoVfsWalk => {
  abortIfNeeded(signal);
  if (!Array.isArray(value)) return { listing: "unsupported", members: [] };
  const members: DenoVfsMember[] = [];
  const state: WalkState = {
    limits,
    count: 0,
    retainedUnits: 0,
    indexed: new Set(),
    naturalPaths: new Set(),
  };
  try {
    walkEntries(value, ROOT_PARENT, 1, state, fileDataLength, members);
  } catch (cause) {
    if (cause instanceof UnsupportedVfsShape)
      return { listing: "unsupported", members: [] };
    throw cause;
  }
  const conflictingChildren = new Set(
    members.filter(
      (member) =>
        member.role !== "vfs-file" &&
        member.role !== "vfs-symlink" &&
        !state.indexed.has(member.index) &&
        state.naturalPaths.has(member.path),
    ),
  );
  if (state.indexed.size === 0 && conflictingChildren.size === 0)
    return { listing: "listed", members };
  // Reserve natural destinations first, including regions and later entries.
  // An unused top-level namespace keeps every indexed region collision-free.
  const occupied = new Set<string>();
  for (const path of state.naturalPaths)
    occupied.add(path.split("/", 1)[0] ?? path);
  for (const member of members)
    if (!state.indexed.has(member.index))
      occupied.add(member.path.split("/", 1)[0] ?? member.path);
  let namespace = "deno-vfs";
  for (let salt = 1; occupied.has(namespace); salt += 1)
    namespace = `deno-vfs-${String(salt)}`;
  return {
    listing: "listed",
    members: members.map((member) =>
      conflictingChildren.has(member)
        ? {
            ...member,
            path: `${namespace}/${String(member.index)}.${member.role}`,
            limitations: [
              ...member.limitations,
              "The generated region path conflicts with a natural VFS destination; an indexed path is used and the original name is retained.",
            ],
          }
        : state.indexed.has(member.index)
          ? {
              ...member,
              path: `${namespace}${member.path.slice("deno-vfs".length)}`,
            }
          : member,
    ),
  };
};

const walkEntries = (
  entries: readonly unknown[],
  parent: Parent,
  depth: number,
  state: WalkState,
  fileDataLength: number,
  members: DenoVfsMember[],
): void => {
  if (depth > MAX_DENO_VFS_DEPTH) throw denoVfsDepthLimit(depth);
  for (const entry of entries) {
    const tagged = taggedEntry(entry);
    if (tagged === undefined) throw new UnsupportedVfsShape();
    const index = state.count;
    if (index >= state.limits.vfs_entries)
      throw denoVfsEntryLimit(state.limits);
    state.count += 1;
    const name = tagged.body.n;
    if (typeof name !== "string") throw new UnsupportedVfsShape();
    const source = retainText(state, childSource(parent, name));
    const regions =
      tagged.kind === "File"
        ? fileRegions(tagged.body, fileDataLength)
        : undefined;
    const destination = logicalDestination(
      name,
      parent,
      source,
      index,
      Math.max(0, ...(regions?.children ?? []).map((c) => c.suffix.length)),
      state.limits.path_parts,
    );
    const childParent: Parent = {
      path: destination.forceChildren ? null : destination.path,
      parts: destination.parts,
      source: destination.source,
      limitation: destination.forceChildren
        ? (destination.limitations[0] ?? null)
        : null,
    };
    if (!destination.forceChildren) state.naturalPaths.add(destination.path);
    if (tagged.kind === "Dir") {
      if (!Array.isArray(tagged.body.e)) throw new UnsupportedVfsShape();
      walkEntries(
        tagged.body.e,
        childParent,
        depth + 1,
        state,
        fileDataLength,
        members,
      );
      continue;
    }
    if (destination.forceChildren) state.indexed.add(index);
    if (tagged.kind === "Symlink") {
      const parts = symlinkParts(tagged.body.p);
      if (parts === undefined) throw new UnsupportedVfsShape();
      if ("d" in tagged.body && typeof tagged.body.d !== "boolean")
        throw new UnsupportedVfsShape();
      const bounded = boundedSymlinkParts(parts);
      if (bounded !== null) retainText(state, bounded.join("/"));
      const limitations =
        bounded === null
          ? [...destination.limitations, SYMLINK_PART_LIMITATION]
          : destination.limitations;
      members.push({
        role: "vfs-symlink",
        index,
        path: destination.path,
        sourcePath: destination.source,
        limitations,
        offset: null,
        length: null,
        executable: false,
        isValidUtf8: null,
        symlinkDestParts: bounded,
      });
      continue;
    }
    if (regions === undefined) throw new UnsupportedVfsShape();
    const limitations = [...destination.limitations];
    if ("t" in tagged.body && !isSafeInteger(tagged.body.t))
      limitations.push(MTIME_LIMITATION);
    const pushFile = (
      role: DenoVfsRole,
      range: Range,
      suffix: string,
      fileExecutable: boolean,
    ): void => {
      members.push({
        role,
        index,
        path: `${destination.path}${suffix}`,
        sourcePath: destination.source,
        limitations,
        offset: range.offset,
        length: range.length,
        executable: fileExecutable,
        isValidUtf8: regions.utf8,
        symlinkDestParts: null,
      });
    };
    pushFile("vfs-file", regions.original, "", regions.executable);
    for (const child of regions.children)
      pushFile(child.role, child.range, child.suffix, false);
  }
};

const VFS_CHILD_FIELDS = [
  ["m", "vfs-transpiled", "transpiled"],
  ["c", "vfs-cjs-export-analysis", "cjsExportAnalysis"],
  ["s", "vfs-source-map", "sourceMap"],
] as const;

const fileRegions = (
  body: Record<string, unknown>,
  fileDataLength: number,
): FileRegions => {
  const original = readRange(body.o, fileDataLength, "original");
  if (original === undefined) throw new UnsupportedVfsShape();
  const ranges = VFS_CHILD_FIELDS.map(([field]) =>
    optionalRange(body, field, fileDataLength),
  );
  if (!ranges.every((range) => range !== "unsupported"))
    throw new UnsupportedVfsShape();
  const utf8 = booleanField(body, "u");
  const executable = booleanField(body, "x");
  if (utf8 === "unsupported" || executable === "unsupported")
    throw new UnsupportedVfsShape();
  const children: FileRegions["children"][number][] = [];
  for (const [index, [, role, suffix]] of VFS_CHILD_FIELDS.entries()) {
    const range = ranges[index];
    if (range !== undefined)
      children.push({ role, range, suffix: DENO_CHILD_SUFFIXES[suffix] });
  }
  return { original, children, utf8, executable };
};

const childSource = (parent: Parent, name: string): string | null => {
  if (name.length > MAX_DENO_VFS_NAME_UNITS) return null;
  // Root has no source yet. Any other missing source is an ancestor that
  // was not retained, so this name alone is not the original path.
  if (parent.source === null) return parent.limitation === null ? name : null;
  return `${parent.source}/${name}`;
};

const taggedEntry = (
  value: unknown,
):
  | {
      readonly kind: "Dir" | "File" | "Symlink";
      readonly body: Record<string, unknown>;
    }
  | undefined => {
  const record = copyOwnRecord(value);
  if (record === undefined) return undefined;
  const keys = Object.keys(record);
  const key = keys[0];
  if (keys.length !== 1 || key === undefined) return undefined;
  if (key !== "Dir" && key !== "File" && key !== "Symlink") return undefined;
  const body = copyOwnRecord(record[key]);
  if (body === undefined) return undefined;
  return { kind: key, body };
};

const logicalDestination = (
  name: string,
  parent: Parent,
  source: string | null,
  index: number,
  reservedBytes: number,
  maximumParts: number,
): Destination => {
  const indexed = (
    limitation: string,
    retained: string | null,
  ): Destination => ({
    path: `deno-vfs/${String(index)}`,
    parts: parent.parts,
    source: retained,
    forceChildren: true,
    limitations: [limitation],
  });
  if (parent.limitation !== null) return indexed(parent.limitation, source);
  if (name.length > MAX_DENO_VFS_NAME_UNITS)
    return indexed(NAME_LIMITATION, null);
  if (unsafeName(name)) return indexed(DENO_UNSAFE_PATH_LIMITATION, source);
  const parts = parent.parts + 1;
  if (parts > maximumParts)
    return indexed(denoPathPartsLimitation(maximumParts), source);
  const joined = parent.path === null ? name : `${parent.path}/${name}`;
  try {
    const path = normalizeArtifactPath(joined);
    if (!denoLogicalPathFits(path, reservedBytes))
      return indexed(DENO_PATH_LENGTH_LIMITATION, source);
    return {
      path,
      parts,
      source,
      forceChildren: false,
      limitations: [],
    };
  } catch (cause) {
    if (cause instanceof ArtifactReaderFailure && cause.reason === "path")
      return indexed(DENO_UNSAFE_PATH_LIMITATION, source);
    throw cause;
  }
};

/** Whether `path`, plus a suffix of `reservedBytes`, can be materialized. */
export const denoLogicalPathFits = (path: string, reservedBytes = 0): boolean =>
  Buffer.byteLength(path, "utf8") + reservedBytes <=
    MAX_DENO_LOGICAL_PATH_BYTES &&
  path
    .split("/")
    .every(
      (part, index, parts) =>
        Buffer.byteLength(part, "utf8") +
          (index === parts.length - 1 ? reservedBytes : 0) <=
        MAX_DENO_PATH_COMPONENT_BYTES,
    );

const unsafeName = (name: string): boolean =>
  name.length === 0 ||
  name === "." ||
  name === ".." ||
  name.includes("/") ||
  name.includes("\0");

const symlinkParts = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value) || value.some((part) => typeof part !== "string"))
    return undefined;
  return value;
};

const boundedSymlinkParts = (
  parts: readonly string[],
): readonly string[] | null =>
  parts.some((part) => part.length > MAX_DENO_VFS_NAME_UNITS) ? null : parts;

const retainText = (state: WalkState, text: string | null): string | null => {
  if (text === null || text.length === 0) return text;
  const next = state.retainedUnits + text.length;
  if (next > state.limits.vfs_name_units)
    throw artifactReaderLimitFailure(
      "artifact_limits.deno.vfs_name_units",
      state.limits.vfs_name_units,
      "count",
      // The walk stops here, so the units counted so far are only a lower bound.
      undefined,
      "memory",
    );
  state.retainedUnits = next;
  return text;
};

const optionalRange = (
  body: Record<string, unknown>,
  key: string,
  fileDataLength: number,
): Range | undefined | "unsupported" => {
  if (!Object.hasOwn(body, key) || body[key] === null) return undefined;
  const range = readRange(body[key], fileDataLength, key);
  return range === undefined ? "unsupported" : range;
};

const readRange = (
  value: unknown,
  fileDataLength: number,
  label: string,
): Range | undefined => {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [offset, length] = value;
  if (
    !isSafeInteger(offset) ||
    !isSafeInteger(length) ||
    offset < 0 ||
    length < 0
  )
    return undefined;
  if (BigInt(offset) + BigInt(length) > BigInt(fileDataLength))
    throw malformedArtifactFor("deno-standalone", "Deno compile section")(
      `vfs ${label} region overruns vfs file data`,
      { field: `vfs.${label}` },
    );
  return { offset, length };
};

const booleanField = (
  body: Record<string, unknown>,
  key: string,
): boolean | "unsupported" => {
  if (!Object.hasOwn(body, key)) return false;
  return typeof body[key] === "boolean" ? body[key] : "unsupported";
};

const isSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

/** The walk stops at the first entry past the allowance; the total is unknown. */
const denoVfsEntryLimit = (limits: DenoReaderLimits): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    "artifact_limits.deno.vfs_entries",
    limits.vfs_entries,
    "count",
  );

const denoVfsDepthLimit = (depth: number): ArtifactReaderFailure =>
  artifactFixedLimitFailure(
    {
      name: "The Deno compile virtual filesystem depth allowance",
      kind: "count",
      limit: MAX_DENO_VFS_DEPTH,
      unit: "levels",
    },
    `Deno compile virtual filesystem nests ${String(depth)} levels, exceeding MAX_DENO_VFS_DEPTH (${String(MAX_DENO_VFS_DEPTH)} levels).`,
  );
