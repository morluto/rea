import { open, stat } from "node:fs/promises";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import { RAW_INVENTORY_PROVIDER } from "../../domain/investigationProviders.js";
import {
  BYTE_ENTROPY_BLOCK_SIZE,
  countByteValues,
  entropyFromCounts,
  MAX_BYTE_ENTROPY_BLOCKS,
  wholeFileByteCounts,
} from "../../domain/native/byteEntropy.js";
import {
  FILE_STRING_MIN_LENGTH,
  MAX_FILE_STRINGS,
} from "../../domain/native/fileStrings.js";
import { computePeImageOverlay } from "../../domain/native/peOverlay.js";
import {
  readPeHeaderOffset,
  readPeImageAt,
} from "../../domain/native/peImage.js";
import {
  buildRawInventoryRanges,
  createRawInventoryScanner,
  inspectRawInventoryInputSchema,
  INITIAL_ZERO_RUN_BYTES,
  MAX_RAW_INVENTORY_CANDIDATES,
  MAX_RAW_INVENTORY_PENDING_PE,
  RAW_INVENTORY_FORMATS,
  RAW_INVENTORY_PE_HEADER_DISTANCE,
  rawInventoryProbeLimit,
  rawInventorySchema,
  type RawInventory,
  type RawInventoryCandidate,
  type RawInventoryIdentity,
  type RawInventoryProbe,
  type RawInventoryProbeBudget,
  type RawInventoryRange,
  type RawInventoryScan,
} from "../../domain/native/rawInventory.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import type { Result } from "../../domain/result.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { MAX_GZIP_HEADER_BYTES } from "./CompressedStreamProbe.js";
import {
  probeRawInventoryStreams,
  type RawInventoryStreams,
} from "./RawInventoryStreams.js";
import {
  WindowedFileInspection,
  ZERO_SIZE_LIMITATION,
  type FileRangeReader,
  type FileWindow,
  type WindowedFileScan,
} from "./WindowedFileInspection.js";

const OPERATION = "inspect_raw_inventory";
const LEADING_BYTES = 16;
const ENTROPY_READ_BYTES = 262_144;
const HIGH_ENTROPY = 7.2;
const HEADER_PROBE_BYTES = 256;
const ENTROPY_PROBE_BYTES =
  MAX_BYTE_ENTROPY_BLOCKS * BYTE_ENTROPY_BLOCK_SIZE.default_value;
const STRINGS_PROBE_BYTES =
  MAX_FILE_STRINGS * (FILE_STRING_MIN_LENGTH.default_value + 1);
const MAX_PE_FILE_BYTES = 0xffffffff;

export type RootFormatClassifierFactory = (fileSize: number) => {
  readonly write: (bytes: Uint8Array) => void;
  readonly finish: () => RawInventoryIdentity;
};

type PeExtent =
  | { readonly kind: "not-pe" }
  | { readonly kind: "exceeds-file" }
  | {
      readonly kind: "declared";
      readonly imageEnd: number;
      readonly certificateEnd: number;
    };

const readPeExtent = async (
  pe: number,
  source: Parameters<typeof readPeImageAt>[1],
): Promise<PeExtent> => {
  try {
    const layout = computePeImageOverlay(
      await readPeImageAt(pe, source, "headers"),
      MAX_PE_FILE_BYTES,
    );
    const certificates = layout.ranges.find(
      (range) => range.role === "certificate_table",
    );
    return {
      kind: "declared",
      imageEnd: layout.image_end,
      certificateEnd:
        certificates === undefined
          ? layout.image_end
          : certificates.offset + certificates.size,
    };
  } catch (cause) {
    if (!(cause instanceof ParseFailureError) || cause.kind === "limit")
      throw cause;
    return cause.kind === "truncated"
      ? { kind: "exceeds-file" }
      : { kind: "not-pe" };
  }
};

const createPeResolver = (fileSize: number, read: FileRangeReader) => {
  const extents = new Map<number, PeExtent>();
  return async (
    candidate: RawInventoryCandidate,
  ): Promise<RawInventoryCandidate | undefined> => {
    const { offset } = candidate;
    const size = fileSize - offset;
    const source = {
      size,
      prefix: await read(offset, Math.min(size, 64)),
      readRange: (at: number, length: number) => read(offset + at, length),
    };
    let pe: number;
    try {
      pe = await readPeHeaderOffset(source);
    } catch (cause) {
      if (!(cause instanceof ParseFailureError)) throw cause;
      if (cause.kind !== "truncated") return undefined;
      return { ...candidate, length: null, extent: "exceeds-file" };
    }
    const header = offset + pe;
    const extent = extents.get(header) ?? (await readPeExtent(pe, source));
    extents.set(header, extent);
    if (extent.kind === "not-pe") return undefined;
    const available = Math.min(size, MAX_PE_FILE_BYTES);
    if (extent.kind === "exceeds-file" || extent.imageEnd > available)
      return { ...candidate, length: null, extent: "exceeds-file" };
    return {
      ...candidate,
      length:
        extent.certificateEnd <= available
          ? extent.certificateEnd
          : extent.imageEnd,
      extent: "declared",
    };
  };
};

const rangeEntropy = async (
  offset: number,
  length: number,
  read: FileRangeReader,
): Promise<number> => {
  const counts = wholeFileByteCounts();
  for (let done = 0; done < length; done += ENTROPY_READ_BYTES)
    countByteValues(
      await read(offset + done, Math.min(ENTROPY_READ_BYTES, length - done)),
      counts,
    );
  return entropyFromCounts(counts, length);
};

const continueProbing = (
  { offset, parameter }: NonNullable<RawInventoryStreams["stopped"]>,
  windowStart: number,
): string =>
  offset === windowStart
    ? `The stream at offset ${String(offset)} needs more than ${parameter}, so repeating this call stops there again: raise ${parameter}, or skip that stream with offset ${String(offset + 1)}.`
    : `Continue with offset ${String(offset)}, where ${parameter} ran out.`;

const nextProbes = ({
  identity,
  candidates,
  ranges,
  nextOffset,
  window,
  stopped,
}: {
  readonly identity: RawInventoryIdentity;
  readonly candidates: readonly RawInventoryCandidate[];
  readonly ranges: readonly RawInventoryRange[];
  readonly nextOffset: number | null;
  readonly window: FileWindow;
  readonly stopped: RawInventoryStreams["stopped"];
}): RawInventoryProbe[] => {
  const windowEnd = window.offset + window.length;
  const probes: RawInventoryProbe[] = [];
  if (identity.verdict === "recognised")
    probes.push({
      operation: "inspect_artifact",
      range: null,
      requires_copy: false,
      rationale: `The whole file is recognised as ${identity.format}.`,
    });
  if (identity.verdict === "unrecognised")
    probes.push({
      operation: "inspect_artifact",
      range: null,
      requires_copy: false,
      rationale:
        "It runs the root checks named in limitations and may recognise the file; skip it if it already rejected this file.",
    });
  for (const format of ["pe", "elf", "mach-o"] as const) {
    const embedded = candidates.find(
      (candidate) => candidate.format === format && candidate.offset > 0,
    );
    if (embedded === undefined) continue;
    probes.push({
      operation: "inspect_artifact",
      range: { offset: embedded.offset, length: embedded.length },
      requires_copy: true,
      rationale: `No native tool opens an image at an offset: copy this ${format} candidate's bytes to their own file first.${embedded.length === null ? " Its extent is unknown." : ""}`,
    });
  }
  let largest: Extract<RawInventoryRange, { kind: "unexplained" }> | undefined;
  for (const range of ranges)
    if (range.kind === "unexplained" && range.length > (largest?.length ?? 0))
      largest = range;
  if (largest !== undefined) {
    const high = largest.entropy >= HIGH_ENTROPY;
    probes.push({
      operation: high ? "inspect_byte_entropy" : "inspect_file_strings",
      range: {
        offset: largest.offset,
        length: Math.min(
          largest.length,
          high ? ENTROPY_PROBE_BYTES : STRINGS_PROBE_BYTES,
        ),
      },
      requires_copy: false,
      rationale: high
        ? "The largest unexplained range has high entropy; one call at the default block size covers at most 128 MiB of it."
        : largest.length > STRINGS_PROBE_BYTES
          ? `The largest unexplained range may hold readable strings; its first ${STRINGS_PROBE_BYTES.toLocaleString("en-US")} bytes always fit one call at the default settings, and a longer length fits when strings are sparse.`
          : "The largest unexplained range may hold readable strings.",
    });
    probes.push({
      operation: "read_file_bytes",
      range: {
        offset: largest.offset,
        length: Math.min(largest.length, HEADER_PROBE_BYTES),
      },
      requires_copy: false,
      rationale: "The start of that range may hold a header.",
    });
  }
  if (nextOffset !== null)
    probes.push({
      operation: OPERATION,
      range: { offset: nextOffset, length: windowEnd - nextOffset },
      requires_copy: false,
      rationale: "Continue the inventory where it stopped.",
    });
  if (stopped !== null)
    probes.push({
      operation: OPERATION,
      range: { offset: stopped.offset, length: windowEnd - stopped.offset },
      requires_copy: false,
      rationale: continueProbing(stopped, window.offset),
    });
  return probes;
};

type ProbeBudgets = Readonly<Record<RawInventoryProbeBudget, number>>;

const probingReport = (
  budgets: ProbeBudgets,
  { stopped, disabled }: RawInventoryStreams,
): RawInventory["probing"] => {
  if (disabled) return { status: "disabled", next_offset: null, limit: null };
  return stopped === null
    ? { status: "complete", next_offset: null, limit: null }
    : {
        status: "partial",
        next_offset: stopped.offset,
        limit: rawInventoryProbeLimit(
          stopped.parameter,
          budgets[stopped.parameter],
        ),
      };
};

const probingLimitations = (
  budgets: ProbeBudgets,
  { stopped, candidates, disabled }: RawInventoryStreams,
  windowStart: number,
): string[] => [
  ...(disabled
    ? [
        "gzip and zstd candidates are unverified and zlib was not searched because a probe budget is 0; raw deflate has no signature.",
      ]
    : [
        "zlib is listed only when its stream decodes to a verified end outside every known extent; truncated and preset-dictionary zlib streams are not reported; raw deflate has no signature and LZ4 is not decoded.",
      ]),
  ...(stopped === null
    ? []
    : [
        `Stream probing stopped at offset ${String(stopped.offset)} when ${stopped.parameter} (${String(budgets[stopped.parameter])} bytes) ran out: zlib was not searched from there and later gzip and zstd candidates are not_probed. ${continueProbing(stopped, windowStart)}`,
      ]),
  ...(candidates.some((candidate) => candidate.probe === "header_limit")
    ? [
        `A gzip header longer than ${MAX_GZIP_HEADER_BYTES.toLocaleString("en-US")} bytes is not decoded; this release has no override and the probe budgets do not raise it.`,
      ]
    : []),
];

const inventoryLimitations = (
  window: FileWindow,
  { verdict }: RawInventoryIdentity,
  {
    nextOffset,
    minimumZeroRun,
    stoppedBy,
  }: Pick<RawInventoryScan, "nextOffset" | "minimumZeroRun" | "stoppedBy">,
  maxPeHeaderDistance: number,
): string[] => [
  'Candidates are signature matches, not identifications; only extent "decoded" marks a verified compressed stream.',
  `PE images whose header is more than ${maxPeHeaderDistance.toLocaleString("en-US")} bytes after MZ are not searched${maxPeHeaderDistance < RAW_INVENTORY_PE_HEADER_DISTANCE.maximum ? `; raise max_pe_header_distance (at most ${RAW_INVENTORY_PE_HEADER_DISTANCE.maximum.toLocaleString("en-US")}) to search farther` : ""}.`,
  "A candidate's length is given only when its header declares one or its stream was decoded to its end; a signature with an unknown extent stays inside an unexplained range.",
  "Entropy covers each whole unexplained range and does not separate compression from encryption.",
  ...(verdict === "unrecognised"
    ? [
        "The unrecognised verdict did not check for UEFI firmware volumes, ESP flash partition layouts, embedded Godot PCK or appended ZIP archives, JVM classes larger than the recognition prefix, or formats selected by file name (DMG, PKG, ASAR, and truncated iNES, Qualcomm MBN or RIFF XMA2); inspect_artifact does.",
      ]
    : []),
  ...(nextOffset === null
    ? []
    : [
        stoppedBy === "pending-pe"
          ? `The scan stopped at offset ${String(nextOffset)} because more than ${MAX_RAW_INVENTORY_PENDING_PE.toLocaleString("en-US")} MZ starts were waiting for a distant PE header, and probing covers only the bytes before that offset; continue with offset ${String(nextOffset)} and the same max_pe_header_distance, or lower max_pe_header_distance.`
          : `The scan stopped at the cap of ${String(MAX_RAW_INVENTORY_CANDIDATES)} candidates, at offset ${String(nextOffset)}, and probing covers only the bytes before it; continue with offset ${String(nextOffset)}.`,
      ]),
  ...(minimumZeroRun === INITIAL_ZERO_RUN_BYTES
    ? []
    : [
        `Zero runs shorter than ${String(minimumZeroRun)} bytes are left in the surrounding ranges.`,
      ]),
  ...(window.offset === 0 && window.length === window.size
    ? []
    : ["Signatures crossing a window edge are not reported."]),
  ...(window.size === 0 ? [ZERO_SIZE_LIMITATION] : []),
];

const beginInventory = (
  classify: RootFormatClassifierFactory,
  {
    path,
    max_pe_header_distance: maxPeHeaderDistance,
    max_probe_encoded_bytes,
    max_probe_decoded_bytes,
  }: ProbeBudgets & {
    readonly path: string;
    readonly max_pe_header_distance: number;
  },
  window: FileWindow,
): WindowedFileScan<RawInventory> => {
  const budgets = { max_probe_encoded_bytes, max_probe_decoded_bytes };
  const classifier = classify(window.size);
  const scanner = createRawInventoryScanner({
    offset: window.offset,
    length: window.length,
    fileBytes: window.size,
    maxPeHeaderDistance,
  });
  const leading = Buffer.alloc(Math.min(window.size, LEADING_BYTES));
  let scanned: ReturnType<typeof scanner.finish> | undefined;
  let streams: RawInventoryStreams | undefined;
  const ranges: RawInventoryRange[] = [];
  return {
    chunk: (bytes, position, selected) => {
      if (position < leading.length) bytes.copy(leading, position);
      classifier.write(bytes);
      if (selected) scanner.push(bytes, position);
    },
    readRanges: async (read) => {
      scanned = scanner.finish();
      streams = await probeRawInventoryStreams({
        scan: scanned,
        window,
        budgets,
        read,
        resolvePe: createPeResolver(window.size, read),
      });
      const layout = buildRawInventoryRanges(
        {
          offset: window.offset,
          length: streams.examinedEnd - window.offset,
        },
        streams.candidates,
        scanned.zeroRuns,
        scanned.minimumZeroRun,
      );
      for (const range of layout)
        ranges.push(
          range.kind === "unexplained"
            ? {
                ...range,
                kind: range.kind,
                entropy: await rangeEntropy(range.offset, range.length, read),
              }
            : { ...range, kind: range.kind },
        );
    },
    finish: (sha256) => {
      const { minimumZeroRun } = scanned!;
      const { candidates, examinedEnd, nextOffset, stoppedBy, stopped } =
        streams!;
      const identity = classifier.finish();
      const rangeBytes = { candidate: 0, zero: 0, unexplained: 0 };
      for (const range of ranges) rangeBytes[range.kind] += range.length;
      return {
        artifact: { path, bytes: window.size, sha256 },
        window: { offset: window.offset, length: window.length },
        leading_bytes: leading.toString("hex"),
        identity,
        examined: {
          offset: window.offset,
          length: examinedEnd - window.offset,
          status: nextOffset === null ? "complete" : "partial",
          next_offset: nextOffset,
        },
        probing: probingReport(budgets, streams!),
        minimum_zero_run: minimumZeroRun,
        candidate_counts: RAW_INVENTORY_FORMATS.flatMap((format) => {
          const count = candidates.filter(
            (candidate) => candidate.format === format,
          ).length;
          return count === 0 ? [] : [{ format, count }];
        }),
        range_bytes: rangeBytes,
        candidates: [...candidates],
        ranges,
        next_probes: nextProbes({
          identity,
          candidates,
          ranges,
          nextOffset,
          window,
          stopped,
        }),
        limitations: [
          ...probingLimitations(budgets, streams!, window.offset),
          ...inventoryLimitations(
            window,
            identity,
            { nextOffset, minimumZeroRun, stoppedBy },
            maxPeHeaderDistance,
          ),
        ],
      };
    },
  };
};

export class RawInventoryService {
  readonly #inspection;

  constructor(
    classify: RootFormatClassifierFactory,
    files: Pick<typeof import("node:fs/promises"), "open" | "stat"> = {
      open,
      stat,
    },
    resources: ArtifactResourceScope = new ArtifactResourceScope(),
    platform: NodeJS.Platform = HOST_PLATFORM.platform,
  ) {
    this.#inspection = new WindowedFileInspection(
      {
        operation: OPERATION,
        provider: RAW_INVENTORY_PROVIDER,
        inputSchema: inspectRawInventoryInputSchema,
        reportSchema: rawInventorySchema,
        activity: "raw inventory",
        descriptorLabel: "raw-inventory",
        unreadableMessage: "Could not read complete raw inventory evidence.",
        parameters: (input, rawInput) =>
          callerAnalysisParameters(rawInput)(input),
        begin: (input, window) => beginInventory(classify, input, window),
      },
      files,
      resources,
      platform,
    );
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#inspection.inspect(rawInput, options);
  }

  close(): Promise<void> {
    return this.#inspection.close();
  }
}
