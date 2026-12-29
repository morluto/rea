import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { parseJsonWithDuplicatePolicy } from "../domain/jsonDuplicateMember.js";
import { retainRoundedAsarSize } from "../domain/asarNode.js";

import { assertArtifactReadActive } from "./ArtifactFileOperation.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadLength,
  malformedArtifact,
  truncatedArtifact,
} from "./ArtifactReader.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  ASAR_HEADER_ADMISSION_SETTING,
  DEFAULT_ASAR_HEADER_ADMISSION,
  parseAsarHeaderAdmission,
  type AsarHeaderAdmission,
} from "../config/asarHeaderAdmission.js";
import {
  DEFAULT_ASAR_MAX_HEADER_BYTES,
  MAXIMUM_ASAR_MAX_HEADER_BYTES,
} from "../domain/analysisResourceLimits.js";
import { parseAsarListingAdmission } from "../config/asarListingAdmission.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { BinaryReader } from "../domain/binaryContainer.js";

export const resolveAsarHeaderAdmission = (
  environment: Readonly<Record<string, string | undefined>>,
): AsarHeaderAdmission => {
  const parsed = parseAsarHeaderAdmission(
    environment[ASAR_HEADER_ADMISSION_SETTING],
  );
  if (!parsed.ok) throw parsed.error;
  const listing = parseAsarListingAdmission(
    environment.REA_ASAR_MAX_LISTING_BYTES,
  );
  if (!listing.ok) throw listing.error;
  return { ...parsed.value, listing: listing.value };
};

const MEBIBYTE = 1024 * 1024;

const byteAllowance = (bytes: number): string => {
  const mebibytes = bytes / MEBIBYTE;
  return Number.isInteger(mebibytes)
    ? `${String(mebibytes)} MiB / ${String(bytes)} bytes`
    : `${String(bytes)} bytes`;
};

export const asarHeaderAdmissionRecovery = (
  admission: AsarHeaderAdmission,
): string =>
  [
    `ASAR header/index admission is limited to ${byteAllowance(admission.maximumBytes)}${admission.source === "setting" ? ` by ${ASAR_HEADER_ADMISSION_SETTING}` : ""}.`,
    `On MCP, call update_analysis_settings with setting asar.max_header_bytes, action set, and a value in bytes up to ${byteAllowance(MAXIMUM_ASAR_MAX_HEADER_BYTES)} (default ${byteAllowance(DEFAULT_ASAR_MAX_HEADER_BYTES)}), then retry the original request. It applies to the next operation without restarting REA. For CLI or future REA processes, set ${ASAR_HEADER_ADMISSION_SETTING} in the launch environment.`,
    "Selecting fewer sources or narrowing an internal path does not bypass header admission, because the archive index is read before any member can be selected.",
    "Raising max_heap_mb or available host memory does not raise it.",
    "Alternatively, analyze an extracted application directory, which does not admit an ASAR header.",
    "Repeating the unchanged request fails the same way.",
  ].join(" ");

export const asarHeaderAdmissionFailure = (
  admission: AsarHeaderAdmission,
  requiredBytes?: number,
): ArtifactReaderFailure =>
  new ArtifactReaderFailure("limit", asarHeaderAdmissionRecovery(admission), {
    admission: {
      kind: "asar-header",
      ...admission,
      ...(requiredBytes === undefined ? {} : { requiredBytes }),
    },
  });

const asarHeaderProbeBytes = (admission: AsarHeaderAdmission): number =>
  admission.maximumBytes + 8;

export interface AsarHeaderExtents {
  readonly archiveBytes: number;
  readonly headerBytes: number;
  readonly jsonBytes: number;
}

const alignedJsonBytes = (length: number): number => Math.ceil(length / 4) * 4;

const asarHeaderSlack = (
  extents: Pick<AsarHeaderExtents, "headerBytes" | "jsonBytes">,
): { readonly offset: number; readonly bytes: number } | null => {
  const offset = 16 + alignedJsonBytes(extents.jsonBytes);
  const headerEnd = 8 + extents.headerBytes;
  return headerEnd > offset ? { offset, bytes: headerEnd - offset } : null;
};

export const asarHeaderLimitations = (
  extents: Pick<AsarHeaderExtents, "headerBytes" | "jsonBytes">,
  firstNonzeroPadding: number | undefined,
): readonly string[] => {
  const headerSlack = asarHeaderSlack(extents);
  return [
    ...(firstNonzeroPadding === undefined
      ? []
      : [
          `The first nonzero byte in ASAR JSON alignment padding is at file offset ${String(firstNonzeroPadding)}.`,
        ]),
    ...(headerSlack === null
      ? []
      : [
          `${String(headerSlack.bytes)} byte(s) in the ASAR header pickle, the first at offset ${String(headerSlack.offset)}, follow the JSON header and its 4-byte alignment padding and were not examined.`,
        ]),
  ];
};

export type AsarHeaderProbeExtents = Pick<
  AsarHeaderExtents,
  "headerBytes" | "jsonBytes"
> & { readonly archiveBytes?: number };

export type AsarHeaderProbeObservation =
  | {
      readonly state: "pending";
      readonly extents?: AsarHeaderProbeExtents;
      readonly scannedJsonBytes: number;
    }
  | {
      readonly state: "matched" | "truncated";
      readonly extents: AsarHeaderProbeExtents;
      readonly signatureOffset: number;
      readonly scannedJsonBytes: number;
      readonly admission: AsarHeaderAdmission;
    }
  | {
      readonly state: "rejected";
      readonly reason:
        | "invalid-pickle-extents"
        | "archive-too-short"
        | "json-not-object";
      readonly extents?: AsarHeaderProbeExtents;
      readonly scannedJsonBytes: number;
    }
  | {
      readonly state: "limit";
      readonly extents?: AsarHeaderProbeExtents;
      readonly scannedJsonBytes: number;
      readonly limitBytes: number;
      readonly admission: AsarHeaderAdmission;
    };

export type FinalAsarHeaderProbeObservation = Exclude<
  AsarHeaderProbeObservation,
  { readonly state: "pending" }
>;

const ASAR_EXTENT_REFUSALS = {
  truncated: () =>
    truncatedArtifact("asar", "Truncated ASAR Pickle extent prefix", {
      offset: 0,
      field: "pickle-prefix",
    }),
  "invalid-pickle-extents": () =>
    malformedArtifact("asar", "ASAR header has invalid Pickle extents", {
      offset: 0,
      field: "pickle-prefix",
    }),
} as const satisfies Record<string, () => ArtifactReaderFailure>;
type AsarExtentRefusal = keyof typeof ASAR_EXTENT_REFUSALS;

const parseAsarHeaderExtents = (
  prefix: Uint8Array,
): Result<Omit<AsarHeaderExtents, "archiveBytes">, AsarExtentRefusal> => {
  if (prefix.byteLength < 16) return err("truncated");
  const reader = new BinaryReader(
    Buffer.from(prefix.buffer, prefix.byteOffset, 16),
    true,
    "asar",
  );
  const headerBytes = reader.u32(4);
  const payloadBytes = reader.u32(8);
  const jsonBytes = reader.u32(12);
  if (
    reader.u32(0) !== 4 ||
    headerBytes < 8 ||
    payloadBytes !== headerBytes - 4 ||
    jsonBytes > payloadBytes - 4
  )
    return err("invalid-pickle-extents");
  return ok({ headerBytes, jsonBytes });
};

export interface AsarHeaderSignatureProbe {
  readonly admission: AsarHeaderAdmission;
  readonly limit: number;
  readonly observation: AsarHeaderProbeObservation;
  write(input: Uint8Array): AsarHeaderProbeObservation;
  finish(archiveBytes: number): FinalAsarHeaderProbeObservation;
}

class AsarHeaderSignatureProbeImpl implements AsarHeaderSignatureProbe {
  readonly limit: number;
  readonly #fixed = Buffer.alloc(16);
  #fixedBytes = 0;
  // not-an-allowance: scan position in the JSON header; reaching the probe limit stops the probe, it charges nothing.
  #scannedJsonBytes = 0;
  #extents: Omit<AsarHeaderExtents, "archiveBytes"> | undefined;
  #stop: ProbeStop = { state: "pending" };

  constructor(readonly admission: AsarHeaderAdmission) {
    this.limit = asarHeaderProbeBytes(admission);
  }

  get observation(): AsarHeaderProbeObservation {
    return this.#observation();
  }

  write(input: Uint8Array): AsarHeaderProbeObservation {
    if (this.#stop.state === "finalized") return this.#stop.observation;
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    let offset = 0;
    while (offset < bytes.length && !this.#isTerminal()) {
      if (this.#fixedBytes < this.#fixed.length) {
        const count = Math.min(
          this.#fixed.length - this.#fixedBytes,
          bytes.length - offset,
        );
        bytes.copy(this.#fixed, this.#fixedBytes, offset, offset + count);
        this.#fixedBytes += count;
        offset += count;
        if (this.#fixedBytes === this.#fixed.length) this.#parseFixed();
        continue;
      }
      const extents = this.#extents;
      if (extents === undefined || this.#stop.state === "matched") break;
      const jsonRemaining = extents.jsonBytes - this.#scannedJsonBytes;
      if (jsonRemaining <= 0) {
        this.#stop = { state: "rejected", reason: "json-not-object" };
        break;
      }
      const archiveBytesScanned = 16 + this.#scannedJsonBytes;
      if (archiveBytesScanned >= this.limit) {
        this.#stop = { state: "limit" };
        break;
      }
      const count = Math.min(
        bytes.length - offset,
        jsonRemaining,
        this.limit - archiveBytesScanned,
      );
      for (let index = 0; index < count; index += 1) {
        const value = bytes[offset + index]!;
        if (!isJsonWhitespace(value)) {
          if (value === 0x7b)
            this.#stop = {
              state: "matched",
              signatureOffset: 16 + this.#scannedJsonBytes,
              extents,
            };
          else this.#stop = { state: "rejected", reason: "json-not-object" };
          break;
        }
        this.#scannedJsonBytes += 1;
      }
      offset += count;
      if (this.#stop.state !== "pending") break;
      if (this.#scannedJsonBytes >= extents.jsonBytes) {
        this.#stop = { state: "rejected", reason: "json-not-object" };
        break;
      }
      if (16 + this.#scannedJsonBytes >= this.limit)
        this.#stop = { state: "limit" };
    }
    return this.#observation();
  }

  finish(archiveBytes: number): FinalAsarHeaderProbeObservation {
    if (this.#stop.state === "finalized") return this.#stop.observation;
    if (this.#fixedBytes < this.#fixed.length) {
      this.#stop = { state: "rejected", reason: "invalid-pickle-extents" };
    } else if (this.#extents !== undefined) {
      if (!Number.isSafeInteger(archiveBytes) || archiveBytes < 8) {
        this.#stop = { state: "rejected", reason: "archive-too-short" };
      } else if (this.#extents.headerBytes > archiveBytes - 8) {
        this.#stop =
          this.#stop.state === "matched"
            ? { ...this.#stop, state: "truncated" }
            : { state: "rejected", reason: "archive-too-short" };
      } else if (
        this.#extents.headerBytes > this.admission.maximumBytes &&
        this.#stop.state === "matched"
      ) {
        this.#stop = { state: "limit" };
      }
    }
    const observation = this.#observation(archiveBytes);
    this.#stop = { state: "finalized", observation };
    return observation;
  }

  #parseFixed(): void {
    const result = parseAsarHeaderExtents(this.#fixed);
    if (!result.ok) {
      this.#stop = { state: "rejected", reason: "invalid-pickle-extents" };
      return;
    }
    this.#extents = result.value;
    if (this.#extents.jsonBytes === 0)
      this.#stop = { state: "rejected", reason: "json-not-object" };
  }

  #isTerminal(): boolean {
    return this.#stop.state !== "pending";
  }

  #observation(): AsarHeaderProbeObservation;
  #observation(archiveBytes: number): FinalAsarHeaderProbeObservation;
  #observation(
    archiveBytes?: number,
  ): AsarHeaderProbeObservation | FinalAsarHeaderProbeObservation {
    if (this.#stop.state === "finalized") return this.#stop.observation;
    const extents: AsarHeaderProbeExtents | undefined =
      this.#extents === undefined
        ? undefined
        : archiveBytes === undefined
          ? this.#extents
          : { archiveBytes, ...this.#extents };
    switch (this.#stop.state) {
      case "rejected":
        return {
          state: "rejected",
          reason: this.#stop.reason,
          ...(extents === undefined ? {} : { extents }),
          scannedJsonBytes: this.#scannedJsonBytes,
        };
      case "limit":
        return {
          state: "limit",
          ...(extents === undefined ? {} : { extents }),
          scannedJsonBytes: this.#scannedJsonBytes,
          limitBytes: this.limit,
          admission: this.admission,
        };
      case "matched":
      case "truncated":
        return {
          state: this.#stop.state,
          extents:
            archiveBytes === undefined
              ? this.#stop.extents
              : { archiveBytes, ...this.#stop.extents },
          signatureOffset: this.#stop.signatureOffset,
          scannedJsonBytes: this.#scannedJsonBytes,
          admission: this.admission,
        };
      case "pending":
        if (archiveBytes !== undefined && this.#extents !== undefined) {
          const finalizedExtents = {
            archiveBytes,
            ...this.#extents,
          };
          if (this.#scannedJsonBytes >= this.#extents.jsonBytes)
            return {
              state: "rejected",
              reason: "json-not-object",
              extents: finalizedExtents,
              scannedJsonBytes: this.#scannedJsonBytes,
            };
          return {
            state: "limit",
            extents: finalizedExtents,
            scannedJsonBytes: this.#scannedJsonBytes,
            limitBytes: this.limit,
            admission: this.admission,
          };
        }
        return {
          state: "pending",
          ...(extents === undefined ? {} : { extents }),
          scannedJsonBytes: this.#scannedJsonBytes,
        };
    }
  }
}

type ProbeStop =
  | { readonly state: "pending" }
  | {
      readonly state: "matched" | "truncated";
      readonly signatureOffset: number;
      readonly extents: Omit<AsarHeaderExtents, "archiveBytes">;
    }
  | {
      readonly state: "rejected";
      readonly reason:
        | "invalid-pickle-extents"
        | "archive-too-short"
        | "json-not-object";
    }
  | { readonly state: "limit" }
  | {
      readonly state: "finalized";
      readonly observation: FinalAsarHeaderProbeObservation;
    };

const isJsonWhitespace = (value: number): boolean =>
  value === 0x20 || value === 0x09 || value === 0x0a || value === 0x0d;

export const admitAsarHeader = async (
  handle: Pick<FileHandle, "read"> & { stat(): Promise<Stats> },
  signal?: AbortSignal,
  admission: AsarHeaderAdmission = DEFAULT_ASAR_HEADER_ADMISSION,
): Promise<AsarHeaderExtents> => {
  assertArtifactReadActive(signal);
  const observed = await handle.stat();
  assertArtifactReadActive(signal);
  if (!observed.isFile())
    throw new ArtifactReaderFailure(
      "path",
      "ASAR container is not a regular file",
    );
  const prefix = await readFileHandleRange(handle, 0, 16, () =>
    assertArtifactReadActive(signal),
  );
  assertArtifactReadActive(signal);
  if (prefix.length !== 16 && observed.size < 16)
    throw truncatedArtifact("asar", "Truncated ASAR size pickle", {
      offset: 0,
      field: "pickle-prefix",
      availableBytes: observed.size,
      requiredBytes: 16,
    });
  assertArtifactReadLength("ASAR size pickle", 0, 16, prefix.length);
  const parsed = parseAsarHeaderPrefix(prefix, observed.size);
  if (!parsed.ok) throw parsed.error;
  if (parsed.value.headerBytes > admission.maximumBytes)
    throw asarHeaderAdmissionFailure(admission, parsed.value.headerBytes);
  return parsed.value;
};

export const parseAsarHeaderPrefix = (
  prefix: Uint8Array,
  archiveBytes: number,
): Result<AsarHeaderExtents, ArtifactReaderFailure> => {
  const parsed = parseAsarHeaderExtents(prefix);
  if (!parsed.ok) return err(ASAR_EXTENT_REFUSALS[parsed.error]());
  if (!Number.isSafeInteger(archiveBytes) || archiveBytes < 16)
    return err(
      new ArtifactReaderFailure(
        "integrity",
        "ASAR size pickle exceeds the measured file size",
        { integrityCheck: "read-coverage" },
      ),
    );
  if (parsed.value.headerBytes > archiveBytes - 8)
    return err(
      truncatedArtifact("asar", "ASAR header leaves its observed container", {
        offset: 8,
        field: "header",
        availableBytes: archiveBytes - 8,
        requiredBytes: parsed.value.headerBytes,
      }),
    );
  return ok({ archiveBytes, ...parsed.value });
};

export const createAsarHeaderSignatureProbe = (
  admission: AsarHeaderAdmission = DEFAULT_ASAR_HEADER_ADMISSION,
): AsarHeaderSignatureProbe => new AsarHeaderSignatureProbeImpl(admission);

interface AsarHeaderJson {
  readonly header: unknown;
  readonly firstNonzeroPadding: number | undefined;
}

const asarJsonHeaderBytes = (
  extents: Pick<AsarHeaderExtents, "headerBytes" | "jsonBytes">,
): number =>
  Math.min(alignedJsonBytes(extents.jsonBytes), extents.headerBytes - 8);

export const readAsarHeader = async (
  handle: Pick<FileHandle, "read">,
  extents: AsarHeaderExtents,
  signal?: AbortSignal,
): Promise<AsarHeaderJson> => {
  const bytes = await readFileHandleRange(
    handle,
    16,
    asarJsonHeaderBytes(extents),
    () => assertArtifactReadActive(signal),
  );
  assertArtifactReadActive(signal);
  return parseAsarHeaderJson(bytes, extents);
};

export const parseAsarHeaderJson = (
  bytesAfterPrefix: Uint8Array,
  extents: Pick<AsarHeaderExtents, "headerBytes" | "jsonBytes">,
): AsarHeaderJson => {
  const length = asarJsonHeaderBytes(extents);
  const bytes = bytesAfterPrefix.subarray(0, length);
  assertArtifactReadLength("ASAR JSON header", 16, length, bytes.length);
  let json: string;
  try {
    json = decodeStrictUtf8(bytes.subarray(0, extents.jsonBytes), "preserve");
  } catch (cause: unknown) {
    throw malformedArtifact("asar", "ASAR JSON header is not valid UTF-8", {
      cause,
      offset: 16,
      field: "header",
    });
  }
  const parsed = parseJsonWithDuplicatePolicy(json, "reject", {
    name: "size",
    read: retainRoundedAsarSize,
  });
  if (!parsed.ok) {
    if (parsed.duplicate !== undefined)
      throw malformedArtifact(
        "asar",
        `ASAR JSON header declares member ${JSON.stringify(parsed.duplicate.name)} more than once in one object (offset ${String(parsed.duplicate.offset)})`,
      );
    throw malformedArtifact("asar", "ASAR JSON header is not valid JSON", {
      cause: parsed.cause,
      offset: 16,
      field: "header",
    });
  }
  const index = bytes
    .subarray(extents.jsonBytes)
    .findIndex((byte) => byte !== 0);
  return {
    header: parsed.value,
    firstNonzeroPadding: index < 0 ? undefined : 16 + extents.jsonBytes + index,
  };
};
