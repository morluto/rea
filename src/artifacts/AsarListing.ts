import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";

import {
  asarNodeSchema,
  isAsarDeclaredSize,
  RoundedAsarSize,
} from "../domain/asarNode.js";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  type ArtifactEntry,
} from "../resources/index.js";
import { assertAsarReadActive } from "./AsarFailure.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { quotedExcerpt } from "../domain/excerpt.js";
import {
  DEFAULT_ASAR_LISTING_ADMISSION,
  type AsarListingAdmission,
} from "../config/asarListingAdmission.js";
export const BLOCK_INTEGRITY_LIMITATION =
  "ASAR block integrity declarations were not validated. Whole-file digest comparison does not establish block integrity or Electron runtime acceptance.";
const MAX_QUOTED_SOURCE_UNITS = 256;
const quoteSource = (value: string): string =>
  quotedExcerpt(value, MAX_QUOTED_SOURCE_UNITS);
const asarListingNodeSchema = asarNodeSchema.extend({
  size: z.unknown().optional(),
});

const malformedMetadata = (subject: string, error: z.ZodError) => {
  const fields = [
    ...new Set(
      error.issues.map((issue) =>
        issue.path.length === 0 ? "entry" : issue.path.join("."),
      ),
    ),
  ].join(", ");
  return malformedArtifact(
    "asar",
    `${subject} metadata is malformed (${fields})`,
    {
      cause: error,
      field: fields,
    },
  );
};

const readDeclaredSize = (
  value: unknown,
): { readonly size: number | null; readonly limitation?: string } => {
  if (typeof value === "number" && isAsarDeclaredSize(value))
    return { size: value };
  if (value === undefined) return { size: null };
  if (value instanceof RoundedAsarSize)
    return {
      size: null,
      limitation: `ASAR entry declares numeric size ${value.excerpt}, which does not exactly represent a non-negative safe integer.`,
    };
  if (
    typeof value === "number" &&
    !(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)
  )
    return {
      size: null,
      limitation:
        "ASAR entry declares a numeric size outside the safe-integer range; its exact source value was not retained.",
    };
  const declared =
    typeof value === "number"
      ? `size ${String(value)}`
      : typeof value === "string"
        ? `size ${quoteSource(value)}`
        : value === null
          ? "a null size"
          : Array.isArray(value)
            ? "an array size"
            : typeof value === "object"
              ? "an object size"
              : `a ${typeof value} size`;
  return {
    size: null,
    limitation: `ASAR entry declares ${declared}, which is not a non-negative safe integer.`,
  };
};

type AsarListedFacts = Pick<
  ArtifactEntry,
  "declaredIntegrity" | "executable" | "unpacked"
> & { readonly path: string; readonly limitations: readonly string[] };
export type AsarListedEntry = AsarListedFacts &
  (
    | { readonly kind: "directory" | "symlink"; readonly size: number | null }
    | {
        readonly kind: "file";
        readonly size: number | null;
        readonly packedOffset: number | undefined;
      }
  );

const parseArchiveOffset = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^(?:0|[1-9][0-9]*)$/u.test(value))
    return undefined;
  const offset = Number(value);
  return Number.isSafeInteger(offset) ? offset : undefined;
};

function* ownChildren(files: Record<string, unknown>) {
  for (const name in files)
    if (Object.hasOwn(files, name)) yield [name, files[name]] as const;
}

export type AsarArchiveBounds = {
  readonly headerBytes: number;
  readonly archiveBytes: number;
};

export type AsarPackedRange =
  | { readonly ok: true; readonly offset: number; readonly size: number }
  | {
      readonly ok: false;
      readonly reason:
        | "missing-offset"
        | "invalid-offset"
        | "unreadable-size"
        | "out-of-bounds";
    };

export const resolvePackedRange = (
  entry: {
    readonly packedOffset: number | undefined;
    readonly size: number | null;
  },
  bounds: AsarArchiveBounds,
  hasDeclaredOffset = entry.packedOffset !== undefined,
): AsarPackedRange => {
  if (entry.packedOffset === undefined)
    return {
      ok: false,
      reason: hasDeclaredOffset ? "invalid-offset" : "missing-offset",
    };
  const offset = 8 + bounds.headerBytes + entry.packedOffset;
  if (!Number.isSafeInteger(offset))
    return { ok: false, reason: "invalid-offset" };
  if (entry.size === null) return { ok: false, reason: "unreadable-size" };
  if (offset > bounds.archiveBytes || entry.size > bounds.archiveBytes - offset)
    return { ok: false, reason: "out-of-bounds" };
  return { ok: true, offset, size: entry.size };
};

export const readAsarListing = async (
  header: unknown,
  signal?: AbortSignal,
  admission: AsarListingAdmission = DEFAULT_ASAR_LISTING_ADMISSION,
  archiveBounds?: AsarArchiveBounds,
): Promise<AsarListedEntry[]> => {
  const parsedRoot = asarListingNodeSchema.safeParse(header);
  if (!parsedRoot.success)
    throw malformedMetadata("ASAR root", parsedRoot.error);
  const root = parsedRoot.data;
  if (root.files === undefined)
    throw malformedArtifact("asar", "ASAR root has no files table", {
      field: "files",
    });
  const entries: AsarListedEntry[] = [];
  const pending = [{ parent: "", children: ownChildren(root.files) }];
  let retainedBytes = 0;
  const admitRetainedBytes = (bytes: number): void => {
    retainedBytes += bytes;
    if (retainedBytes > admission.maximumBytes)
      throw new ArtifactReaderFailure(
        "limit",
        `ASAR expanded listing exceeds its ${String(admission.maximumBytes)} byte representation budget (source ${admission.source}). On MCP, set asar.max_listing_bytes with update_analysis_settings, then retry the same archive; the change applies to the next operation without restarting REA. For CLI, set REA_ASAR_MAX_LISTING_BYTES in the invocation environment. The budget must be a positive safe integer in bytes. Header admission and worker heaps do not raise this independent retention budget.`,
        {
          admission: {
            kind: "asar-listing",
            ...admission,
            requiredBytes: retainedBytes,
          },
        },
      );
  };
  let examined = 0;
  while (pending.length > 0) {
    if (examined++ % 128 === 0) {
      await setImmediate();
      assertAsarReadActive(signal);
    }
    const frame = pending.at(-1);
    if (frame === undefined) break;
    const next = frame.children.next();
    if (next.done) {
      pending.pop();
      continue;
    }
    const [name, raw] = next.value;
    if (
      name.length === 0 ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\0") ||
      (HOST_PLATFORM.platform === "win32" && name.includes("\\"))
    )
      throw new ArtifactReaderFailure(
        "path",
        `ASAR header has an unsafe path component under ${frame.parent.length === 0 ? "the archive root" : quoteSource(frame.parent)}: ${quoteSource(name)}`,
      );
    const units =
      frame.parent.length + name.length + (frame.parent.length === 0 ? 0 : 1);
    admitRetainedBytes(units * 2 + 256);
    const path = frame.parent.length === 0 ? name : `${frame.parent}/${name}`;
    const parsed = asarListingNodeSchema.safeParse(raw);
    if (!parsed.success)
      throw malformedMetadata(`ASAR entry ${quoteSource(path)}`, parsed.error);
    const metadata = parsed.data;
    if (
      metadata.files === undefined &&
      metadata.link === undefined &&
      metadata.size === undefined
    )
      throw malformedArtifact(
        "asar",
        `ASAR entry ${quoteSource(path)} has no directory, link or file metadata`,
      );
    const declaration = metadata.integrity;
    const supportedIntegrity =
      declaration?.algorithm === "SHA256" &&
      /^[a-f0-9]{64}$/u.test(declaration.hash);
    const limitations: string[] = [];
    const { size, limitation: sizeLimitation } = readDeclaredSize(
      metadata.size,
    );
    if (sizeLimitation !== undefined) {
      admitRetainedBytes(sizeLimitation.length * 2 + 64);
      limitations.push(sizeLimitation);
    }
    if (
      declaration !== undefined &&
      (Object.hasOwn(declaration, "blockSize") ||
        Object.hasOwn(declaration, "blocks"))
    ) {
      admitRetainedBytes(BLOCK_INTEGRITY_LIMITATION.length * 2 + 64);
      limitations.push(BLOCK_INTEGRITY_LIMITATION);
    }
    if (declaration !== undefined && !supportedIntegrity) {
      admitRetainedBytes(
        (declaration.algorithm.length + declaration.hash.length) * 12 + 512,
      );
      const reason =
        declaration.algorithm === "SHA256"
          ? "has an invalid digest representation"
          : "uses an unsupported algorithm";
      limitations.push(
        `ASAR integrity declaration ${reason}; no declaration comparison was performed: ${JSON.stringify({ algorithm: declaration.algorithm, hash: declaration.hash })}.`,
      );
    }
    const isPackedFile =
      metadata.files === undefined &&
      metadata.link === undefined &&
      metadata.size !== undefined &&
      metadata.unpacked !== true;
    const packedOffset = isPackedFile
      ? parseArchiveOffset(metadata.offset)
      : undefined;
    if (isPackedFile) {
      let offsetLimitation: string | undefined;
      if (packedOffset === undefined) {
        offsetLimitation =
          metadata.offset === undefined
            ? "ASAR packed entry does not declare an offset; its contents cannot be read."
            : `ASAR packed entry declares an invalid offset ${quoteSource(metadata.offset)}; its contents cannot be read.`;
      } else if (archiveBounds !== undefined) {
        const range = resolvePackedRange(
          { packedOffset, size },
          archiveBounds,
          true,
        );
        if (!range.ok && range.reason === "invalid-offset")
          offsetLimitation = `ASAR packed entry declares an invalid offset ${quoteSource(String(metadata.offset))}; its contents cannot be read.`;
        else if (!range.ok && range.reason === "out-of-bounds")
          offsetLimitation = `ASAR packed entry declares an offset outside the archive bounds (offset ${String(packedOffset)}); its contents cannot be read.`;
      }
      if (offsetLimitation !== undefined) {
        admitRetainedBytes(offsetLimitation.length * 2 + 64);
        limitations.push(offsetLimitation);
      }
    }
    const facts: AsarListedFacts = {
      path,
      executable: metadata.executable === true,
      unpacked: metadata.unpacked === true,
      declaredIntegrity: supportedIntegrity
        ? { algorithm: "sha256", digest: declaration.hash }
        : null,
      limitations,
    };
    if (metadata.files !== undefined || metadata.link !== undefined)
      entries.push({
        ...facts,
        kind: metadata.files !== undefined ? "directory" : "symlink",
        size,
      });
    else if (metadata.size !== undefined)
      entries.push({
        ...facts,
        kind: "file",
        size,
        packedOffset,
      });
    if (metadata.files !== undefined)
      pending.push({
        parent: path,
        children: ownChildren(metadata.files),
      });
  }
  return entries.sort((left, right) =>
    compareUnicodeCodePoints(left.path, right.path),
  );
};
