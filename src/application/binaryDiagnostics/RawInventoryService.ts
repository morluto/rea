import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import {
  createInflate,
  createInflateRaw,
  type Gunzip,
  type Inflate,
  type InflateRaw,
} from "node:zlib";
import type { z } from "zod";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { RAW_INVENTORY_PROVIDER } from "../../domain/investigationProviders.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisOutputError,
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  cancelledBy,
  carriedReason,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { hexBytes } from "../../kernel/byteToHex.js";
import {
  printableAscii,
  readFileBytesInputSchema,
  readFileBytesSchema,
  type ReadFileBytes,
} from "../../domain/native/fileBytes.js";
import {
  clipRange,
  confirmsPeSignature,
  coverageGaps,
  Crc32,
  EntropySampler,
  findSignatureMatches,
  mergeByteRanges,
  parseDxbcExtent,
  parsePeExtent,
  recognizeNativeRootFormat,
  ZeroRunTracker,
  inspectRawInventoryInputSchema,
  rawInventorySchema,
  MAX_RAW_INVENTORY_GAP_ENTROPY_BYTES,
  MAX_RAW_INVENTORY_COVERAGE_RANGES,
  MAX_SIGNATURE_BYTES,
  PE_CANDIDATE_PROBE_BYTES,
  RAW_INVENTORY_LEADING_BYTES,
  RAW_INVENTORY_SCAN_CHUNK_BYTES,
  type ByteRange,
  type RawInventory,
  type RawInventoryCandidate,
  type RawInventoryCandidateKind,
  type RawInventorySignatureMatch,
  type RawInventoryStreamProbe,
} from "../../domain/native/rawInventory.js";
import { recognizeBoundedArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import {
  gzipMemberHeaderBytes,
  gzipMemberHeaderFault,
} from "../../domain/tarFormat.js";
import { readUint32At } from "../../domain/binaryContainer.js";
import { boundedList } from "../../domain/boundedList.js";
import { createXmlPlistSignatureProbe } from "../../domain/apple/appleArchiveFormat.js";
import { err, type Result } from "../../domain/result.js";
import {
  ArtifactResourceScope,
  withArtifactFileHandle,
  bindArtifactFileCleanup,
  ArtifactFileCleanupFailure,
  artifactFileCompletion,
  assertArtifactReadActive,
  artifactFileCancellationCause,
  artifactSelectedPathErrno,
  ArtifactReaderFailure,
} from "../../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { sameRegularFileState } from "../../filesystem/RegularFile.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { parseAnalysisInput } from "../AnalysisInput.js";

const INSPECT = "inspect_raw_inventory";
const READ_BYTES = "read_file_bytes";

const OFFSET_LIMITATION =
  "Offsets are absolute positions in the file on disk, not program memory addresses; a loader-adjusted address from an analyzed program generally differs.";
const ZERO_SIZE_LIMITATION =
  "The file reports a size of 0, so no bytes were read. Generated files such as Linux /proc entries can report 0 while holding content; this result does not show that the file is empty.";
const CANDIDATE_LIMITATION =
  "Candidates are byte-signature sightings, not identifications; an extent comes only from a declared header field or a completed decompression probe.";

const invalidInput = (operation: string, field: string, message: string) =>
  new AnalysisInputError(operation, undefined, [
    { path: [field], reason: "invalid_value", message },
  ]);

type InventoryInput = z.infer<typeof inspectRawInventoryInputSchema>;
type ReadBytesInput = z.infer<typeof readFileBytesInputSchema>;

/** The admitted, stability-checked file one operation reads. */
interface AdmittedFile {
  readonly file: FileHandle;
  readonly size: number;
  readonly signal?: AbortSignal | undefined;
  readonly invalid: (field: string, message: string) => AnalysisInputError;
  readonly readExactly: (
    buffer: Buffer,
    bufferOffset: number,
    length: number,
    position: number,
  ) => Promise<void>;
}

/** One operation's read: its report plus the Evidence parameters that selected it. */
interface RawInventoryObservation<
  Report extends {
    readonly artifact: { readonly path: string };
    readonly limitations: readonly string[];
  },
> {
  readonly operation: string;
  readonly path: string;
  readonly parameters: Record<string, unknown>;
  readonly schema: z.ZodType<Report>;
  readonly read: (admitted: AdmittedFile) => Promise<Report>;
}

const nextProbe = (
  path: string,
  offset?: number,
  length?: number,
): RawInventoryCandidate["next_probe"] => ({
  operation: "read_file_bytes",
  parameters: {
    path,
    ...(offset === undefined ? {} : { offset }),
    ...(length === undefined ? {} : { length }),
  },
});

/** What one bounded inflate feed learned; decoded bytes are counted and discarded, never returned. */
interface ProbeFeed {
  readonly decoded: number;
  /** Encoded bytes the engine had consumed when the stream ended or failed. */
  readonly written: number;
  readonly cleanEnd: boolean;
}

/**
 * Feed an inflate engine from `start` with one reused chunk buffer. Every
 * write is awaited before the buffer is reused, because zlib holds the
 * supplied buffer until its callback runs, and feeding stops as soon as the
 * stream ends or fails. Decoded bytes are counted and observed by the caller
 * (checksums), never retained.
 */
const feedInflater = async (
  engine: Inflate | Gunzip | InflateRaw,
  admitted: AdmittedFile,
  start: number,
  maxDecodedBytes: number,
  observe: (chunk: Buffer) => void,
): Promise<ProbeFeed> => {
  let decoded = 0;
  let written = 0;
  let cleanEnd = false;
  const done = new Promise<"end" | "error" | "close">((resolve) => {
    engine.on("data", (piece: unknown) => {
      const buffer = Buffer.isBuffer(piece)
        ? piece
        : (piece as { buffer: Buffer }).buffer;
      decoded += buffer.length;
      observe(buffer);
      if (decoded > maxDecodedBytes) engine.destroy();
    });
    engine.on("end", () => {
      cleanEnd = true;
      written = engine.bytesWritten;
      resolve("end");
    });
    engine.on("error", () => {
      written = engine.bytesWritten;
      resolve("error");
    });
    engine.on("close", () => resolve("close"));
  });
  const chunk = Buffer.alloc(RAW_INVENTORY_SCAN_CHUNK_BYTES);
  let position = start;
  const end = admitted.size;
  try {
    let settled = false;
    while (position < end && decoded <= maxDecodedBytes) {
      assertArtifactReadActive(admitted.signal);
      const wanted = Math.min(chunk.length, end - position);
      await admitted.readExactly(chunk, 0, wanted, position);
      position += wanted;
      const outcome = await Promise.race([
        new Promise<"written">((resolve) => {
          engine.write(chunk.subarray(0, wanted), () => resolve("written"));
        }),
        done,
      ]);
      if (outcome !== "written") {
        settled = true;
        break;
      }
    }
    // Input exhausted or the decoded cap reached without a clean end: close
    // the writable side so a truncated stream fails instead of hanging.
    if (!settled && decoded <= maxDecodedBytes) engine.end();
    await done;
  } finally {
    if (!cleanEnd) engine.destroy();
  }
  return {
    decoded: Math.min(decoded, maxDecodedBytes),
    written,
    cleanEnd,
  };
};

/**
 * Probe one gzip member: parse the RFC 1952 header, inflate the raw deflate
 * payload to its own end (unrelated trailing bytes are never fed), then
 * verify the CRC32 and ISIZE trailer. A member whose trailer fails or is cut
 * off is reported without an extent; a valid member followed by unrelated
 * bytes is reported with its exact encoded extent.
 */
/** Largest gzip member header the probe reads: a maximal extra field plus room for a name and comment. */
const GZIP_HEADER_CEILING_BYTES = 256 * 1024;

const crc32Of = (bytes: Uint8Array): number => {
  const crc = new Crc32();
  crc.write(bytes);
  return crc.digest();
};

const probeGzipMember = async (
  admitted: AdmittedFile,
  offset: number,
  maxDecodedBytes: number,
): Promise<RawInventoryStreamProbe> => {
  // The header is read in growing windows: a maximal FEXTRA alone is 65,547
  // bytes, past one scan chunk. Names and comments are unbounded in the
  // format, so the read stops at a header ceiling and the member then stays
  // unexplained like any other undecodable candidate.
  const available = admitted.size - offset;
  let headerWindow = Buffer.alloc(
    Math.min(RAW_INVENTORY_SCAN_CHUNK_BYTES, available),
  );
  await admitted.readExactly(headerWindow, 0, headerWindow.length, offset);
  let headerBytes = gzipMemberHeaderBytes(headerWindow);
  while (
    headerBytes === undefined &&
    headerWindow.length < Math.min(available, GZIP_HEADER_CEILING_BYTES)
  ) {
    const grown = Buffer.alloc(
      Math.min(headerWindow.length * 2, available, GZIP_HEADER_CEILING_BYTES),
    );
    headerWindow.copy(grown);
    await admitted.readExactly(
      grown,
      headerWindow.length,
      grown.length - headerWindow.length,
      offset + headerWindow.length,
    );
    headerWindow = grown;
    headerBytes = gzipMemberHeaderBytes(headerWindow);
  }
  if (
    headerBytes === undefined ||
    gzipMemberHeaderFault(headerWindow.subarray(0, headerBytes), crc32Of)
  )
    return { encoded_extent: null, decoded_bytes: 0, clean_end: false };
  const crc = new Crc32();
  const feed = await feedInflater(
    createInflateRaw({ info: true }),
    admitted,
    offset + headerBytes,
    maxDecodedBytes,
    (chunk) => crc.write(chunk),
  );
  if (!feed.cleanEnd)
    return {
      encoded_extent: null,
      decoded_bytes: feed.decoded,
      clean_end: false,
    };
  const extent = headerBytes + feed.written + 8;
  if (offset + extent > admitted.size)
    // The trailer is cut off; the member is truncated.
    return {
      encoded_extent: null,
      decoded_bytes: feed.decoded,
      clean_end: false,
    };
  const trailer = Buffer.alloc(8);
  await admitted.readExactly(
    trailer,
    0,
    trailer.length,
    offset + headerBytes + feed.written,
  );
  if (
    readUint32At(trailer, 0, true) !== crc.digest() ||
    readUint32At(trailer, 4, true) !== feed.decoded % 2 ** 32
  )
    return {
      encoded_extent: null,
      decoded_bytes: feed.decoded,
      clean_end: false,
    };
  return {
    encoded_extent: extent,
    decoded_bytes: feed.decoded,
    clean_end: true,
  };
};

/**
 * Bounded decompression probe for one zlib or gzip stream candidate. Decoded
 * bytes are counted and discarded; they never enter the result. The probe
 * stops at the decoded cap, at the stream's clean end, at EOF, or on a stream
 * error, and says which.
 */
const probeCompressedStream = async (
  admitted: AdmittedFile,
  offset: number,
  kind: RawInventoryCandidateKind,
  maxDecodedBytes: number,
): Promise<RawInventoryStreamProbe> => {
  if (kind === "gzip-stream")
    return probeGzipMember(admitted, offset, maxDecodedBytes);
  const feed = await feedInflater(
    createInflate({ info: true }),
    admitted,
    offset,
    maxDecodedBytes,
    () => {},
  );
  return {
    encoded_extent: feed.cleanEnd ? feed.written : null,
    decoded_bytes: feed.decoded,
    clean_end: feed.cleanEnd,
  };
};

/** Offline raw inventory and file-offset byte reads shared by CLI and MCP. */
export class RawInventoryService {
  readonly #resources: ArtifactResourceScope;

  constructor(
    private readonly files: Pick<
      typeof import("node:fs/promises"),
      "open" | "stat"
    > = { open, stat },
    resources: ArtifactResourceScope = new ArtifactResourceScope(),
  ) {
    this.#resources = resources;
  }

  /** Return the bounded raw inventory of one file REA does not have to recognize. */
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#guarded(INSPECT, async () => {
      const parsed = parseAnalysisInput(
        INSPECT,
        rawInput,
        inspectRawInventoryInputSchema,
        options?.signal,
      );
      if (!parsed.ok) return parsed;
      const input = parsed.value;
      return this.#observe(
        {
          operation: INSPECT,
          path: input.path,
          parameters: {
            path: input.path,
            offset: input.offset,
            ...(input.length === undefined ? {} : { length: input.length }),
            max_candidates: input.max_candidates,
            probe_streams: input.probe_streams,
            max_probed_streams: input.max_probed_streams,
            max_decoded_bytes: input.max_decoded_bytes,
            max_gap_entropy_bytes: input.max_gap_entropy_bytes,
          },
          schema: rawInventorySchema,
          read: (admitted) => this.#inventory(admitted, input),
        },
        options,
      );
    });
  }

  /** Return one bounded slice of a file at an absolute offset, with its file-wide SHA-256. */
  readFileBytes(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#guarded(READ_BYTES, async () => {
      const parsed = parseAnalysisInput(
        READ_BYTES,
        rawInput,
        readFileBytesInputSchema,
        options?.signal,
      );
      if (!parsed.ok) return parsed;
      const input = parsed.value;
      return this.#observe(
        {
          operation: READ_BYTES,
          path: input.path,
          parameters: {
            path: input.path,
            offset: input.offset,
            length: input.length,
            ...(input.expected_sha256 === undefined
              ? {}
              : { expected_sha256: input.expected_sha256 }),
          },
          schema: readFileBytesSchema,
          read: (admitted): Promise<ReadFileBytes> =>
            this.#fileBytes(admitted, input),
        },
        options,
      );
    });
  }

  close(): Promise<void> {
    return this.#resources.close();
  }

  async #inventory(
    admitted: AdmittedFile,
    input: InventoryInput,
  ): Promise<RawInventory> {
    const { size, invalid } = admitted;
    if (input.offset > size)
      throw invalid(
        "offset",
        "Examined window starts beyond the end of the file.",
      );
    const length = input.length ?? size - input.offset;
    if (length > size - input.offset)
      throw invalid(
        "length",
        "Examined window extends beyond the end of the file.",
      );
    const windowEnd = input.offset + length;
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(RAW_INVENTORY_SCAN_CHUNK_BYTES);
    const zeroRuns = new ZeroRunTracker();
    let leading: Buffer = Buffer.alloc(0);
    let prefix: Buffer = Buffer.alloc(0);
    let carry: Buffer = Buffer.alloc(0);
    let reportedThrough = input.offset;
    let scanning = true;
    let examinedEnd = windowEnd;
    const sightings: RawInventorySignatureMatch[] = [];
    let position = 0;
    while (position < size) {
      assertArtifactReadActive(admitted.signal);
      const wanted = Math.min(buffer.length, size - position);
      await admitted.readExactly(buffer, 0, wanted, position);
      const chunk = buffer.subarray(0, wanted);
      hash.update(chunk);
      if (position === 0) {
        leading = Buffer.from(
          chunk.subarray(0, Math.min(RAW_INVENTORY_LEADING_BYTES, wanted)),
        );
        prefix = Buffer.from(chunk);
      }
      const overlapStart = Math.max(position, input.offset);
      const overlapEnd = Math.min(position + wanted, windowEnd);
      if (scanning && overlapStart < overlapEnd) {
        const scanBase = Math.max(0, overlapStart - carry.length);
        const scanBuffer = Buffer.concat([
          carry,
          chunk.subarray(overlapStart - position, overlapEnd - position),
        ]);
        zeroRuns.write(
          chunk.subarray(overlapStart - position, overlapEnd - position),
          overlapStart,
        );
        for (const match of findSignatureMatches(scanBuffer, scanBase)) {
          if (
            match.offset + match.span <= reportedThrough ||
            match.offset < input.offset ||
            match.offset >= windowEnd
          )
            continue;
          if (sightings.length >= input.max_candidates) {
            // The cap stopped the scan here; the caller resumes at next_offset.
            scanning = false;
            examinedEnd = match.offset;
            break;
          }
          sightings.push(match);
        }
        if (scanning) reportedThrough = overlapEnd;
      }
      carry = Buffer.from(
        buffer.subarray(
          Math.max(0, wanted - (MAX_SIGNATURE_BYTES - 1)),
          wanted,
        ),
      );
      position += wanted;
    }
    if (scanning) reportedThrough = windowEnd;
    const examined: ByteRange = {
      offset: input.offset,
      length: examinedEnd - input.offset,
    };
    const padding = mergeByteRanges(
      zeroRuns
        .finish(reportedThrough)
        .map((range) => clipRange(range, examined))
        .filter((range) => range !== undefined),
    );

    // Confirm, size and probe each admitted candidate with bounded reads.
    const candidates: RawInventoryCandidate[] = [];
    let probedStreams = 0;
    let probesFailed = 0;
    let probesCapped = 0;
    for (const sighting of sightings) {
      assertArtifactReadActive(admitted.signal);
      let kind = sighting.kind;
      let extent: number | null = null;
      let probe: RawInventoryStreamProbe | null = null;
      if (kind === "pe-image") {
        const header = Buffer.alloc(
          Math.min(PE_CANDIDATE_PROBE_BYTES, size - sighting.offset),
        );
        await admitted.readExactly(header, 0, header.length, sighting.offset);
        if (!confirmsPeSignature(header)) kind = "dos-mz";
        else extent = parsePeExtent(header, size, sighting.offset);
      } else if (kind === "dxbc-container") {
        const header = Buffer.alloc(Math.min(32, size - sighting.offset));
        await admitted.readExactly(header, 0, header.length, sighting.offset);
        extent = parseDxbcExtent(header, size, sighting.offset);
      } else if (
        (kind === "zlib-stream" || kind === "gzip-stream") &&
        input.probe_streams
      ) {
        if (probedStreams < input.max_probed_streams) {
          probedStreams += 1;
          probe = await probeCompressedStream(
            admitted,
            sighting.offset,
            kind,
            input.max_decoded_bytes,
          );
          if (probe.clean_end && probe.encoded_extent !== null)
            extent = probe.encoded_extent;
          else if (probe.decoded_bytes >= input.max_decoded_bytes)
            probesCapped += 1;
          else probesFailed += 1;
        }
      }
      candidates.push({
        kind,
        offset: sighting.offset,
        extent,
        probe,
        next_probe: nextProbe(
          input.path,
          sighting.offset,
          Math.min(4096, size - sighting.offset),
        ),
      });
    }

    const explained = mergeByteRanges(
      candidates
        .filter((candidate) => candidate.extent !== null)
        .map((candidate) => {
          const clipped = clipRange(
            { offset: candidate.offset, length: candidate.extent! },
            examined,
          );
          return clipped ?? { offset: candidate.offset, length: 0 };
        }),
    );
    const gapRanges = coverageGaps(examined, [...explained, ...padding]);
    let coverageTruncated = zeroRuns.truncated;
    const retainedGapList = boundedList(
      gapRanges,
      MAX_RAW_INVENTORY_COVERAGE_RANGES,
    );
    const retainedGaps = retainedGapList.items;
    if (retainedGapList.omitted > 0) coverageTruncated = true;
    const gaps: RawInventory["coverage"]["gaps"] = [];
    let entropyBudget = MAX_RAW_INVENTORY_GAP_ENTROPY_BYTES;
    for (const gap of retainedGaps) {
      assertArtifactReadActive(admitted.signal);
      let entropy: number | null = null;
      if (
        gap.length <= input.max_gap_entropy_bytes &&
        gap.length > 0 &&
        gap.length <= entropyBudget
      ) {
        // The whole admitted gap is counted in chunks, never buffered; the
        // per-call budget bounds total re-reads across many gaps.
        entropyBudget -= gap.length;
        const sampler = new EntropySampler(gap.length);
        const countsSample = Buffer.alloc(
          Math.min(RAW_INVENTORY_SCAN_CHUNK_BYTES, gap.length),
        );
        let remaining = gap.length;
        let at = gap.offset;
        while (remaining > 0) {
          const wanted = Math.min(countsSample.length, remaining);
          await admitted.readExactly(countsSample, 0, wanted, at);
          sampler.write(countsSample.subarray(0, wanted));
          remaining -= wanted;
          at += wanted;
        }
        entropy = sampler.finish();
      }
      gaps.push({
        offset: gap.offset,
        length: gap.length,
        entropy,
        next_probe: nextProbe(
          input.path,
          gap.offset,
          Math.min(4096, gap.length),
        ),
      });
    }

    const xmlProbe = createXmlPlistSignatureProbe();
    const xmlState = xmlProbe.write(prefix);
    const recognized =
      size === 0
        ? undefined
        : (recognizeBoundedArtifactFormat({
            prefix,
            fileSize: size,
            xmlPlistSignature: xmlState === "matched",
          }) ?? recognizeNativeRootFormat(prefix));
    const complete = scanning;
    let eligibleStreams = 0;
    for (const sighting of sightings)
      if (sighting.kind === "zlib-stream" || sighting.kind === "gzip-stream")
        eligibleStreams += 1;
    const limitations = [
      OFFSET_LIMITATION,
      CANDIDATE_LIMITATION,
      "The file-wide SHA-256 covers the entire file; candidates, padding and gaps cover only the examined window. The whole file is read even for a window.",
      "Raw deflate streams have no reliable signature and are not detected; zstd and lz4 candidates are not decompressed by the probe.",
      ...(probesFailed > 0
        ? [
            `${String(probesFailed)} compressed-stream candidate(s) did not decode to a clean end within the probe budget; they may be truncated, padded, or not compressed streams.`,
          ]
        : []),
      ...(probesCapped > 0
        ? [
            `${String(probesCapped)} compressed-stream probe(s) reached max_decoded_bytes without the stream ending; the decoded size is a lower bound.`,
          ]
        : []),
      ...(input.probe_streams && eligibleStreams - probedStreams > 0
        ? [
            "The probe budget was reached; remaining zlib or gzip candidates have no probe. Raise max_probed_streams or page with next_offset.",
          ]
        : []),
      ...(coverageTruncated
        ? [
            "Coverage tracking hit the range cap; padding and gap lists are truncated for this window. Page with next_offset to continue.",
          ]
        : []),
      ...(recognized === undefined
        ? []
        : [
            `REA recognizes this file's root format as "${recognized}"; inspect_artifact is the routed inspection. This inventory still reports its raw layout.`,
          ]),
      ...(size === 0 ? [ZERO_SIZE_LIMITATION] : []),
      ...(complete
        ? []
        : [
            "The candidate limit stopped the scan before the window's end; coverage spans only the examined range. Repeat with offset set to next_offset to continue.",
          ]),
    ];
    return {
      artifact: { path: input.path, bytes: size, sha256: hash.digest("hex") },
      verdict: "unrecognised",
      recognized_format: recognized ?? null,
      leading_bytes_hex: hexBytes(leading),
      window: { offset: input.offset, length },
      candidates,
      probed_streams: probedStreams,
      coverage: {
        examined: examined.length > 0 ? [examined] : [],
        explained_by_candidates: explained,
        zero_padding: padding,
        gaps,
        truncated: coverageTruncated,
      },
      complete,
      next_offset: complete ? null : examinedEnd,
      next_probes: [
        ...(recognized === undefined
          ? []
          : [
              {
                operation: "inspect_artifact",
                parameters: { path: input.path },
              },
            ]),
        {
          operation: "inspect_byte_entropy",
          parameters: { path: input.path },
        },
      ],
      limitations,
    };
  }

  async #fileBytes(
    admitted: AdmittedFile,
    input: ReadBytesInput,
  ): Promise<ReadFileBytes> {
    const { size, invalid } = admitted;
    if (input.offset > size)
      throw invalid(
        "offset",
        "Selected byte window starts beyond the end of the file.",
      );
    const length = Math.min(input.length, size - input.offset);
    const window = Buffer.alloc(length);
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(RAW_INVENTORY_SCAN_CHUNK_BYTES);
    let captured = 0;
    let position = 0;
    const windowEnd = input.offset + length;
    while (position < size) {
      assertArtifactReadActive(admitted.signal);
      const wanted = Math.min(buffer.length, size - position);
      await admitted.readExactly(buffer, 0, wanted, position);
      const chunk = buffer.subarray(0, wanted);
      hash.update(chunk);
      const overlapStart = Math.max(position, input.offset);
      const overlapEnd = Math.min(position + wanted, windowEnd);
      if (overlapStart < overlapEnd) {
        buffer.copy(
          window,
          overlapStart - input.offset,
          overlapStart - position,
          overlapEnd - position,
        );
        captured += overlapEnd - overlapStart;
      }
      position += wanted;
    }
    if (captured !== length)
      throw new AnalysisArtifactChangedError(
        READ_BYTES,
        input.path,
        "File identity, size or timestamps changed during the byte read.",
      );
    const sha256 = hash.digest("hex");
    if (input.expected_sha256 !== undefined && input.expected_sha256 !== sha256)
      throw new AnalysisArtifactChangedError(
        READ_BYTES,
        input.path,
        `Selected file does not match expected_sha256 ${input.expected_sha256}; its current SHA-256 is ${sha256}.`,
      );
    const complete = windowEnd >= size;
    return {
      artifact: { path: input.path, bytes: size, sha256 },
      window: { offset: input.offset, length },
      data_hex: window.toString("hex"),
      ascii: printableAscii(window),
      complete,
      next_offset: complete ? null : windowEnd,
      limitations: [
        OFFSET_LIMITATION,
        "The SHA-256 covers the entire file; data_hex and ascii cover only the selected window. The whole file is read even for a small window.",
        ...(size === 0 ? [ZERO_SIZE_LIMITATION] : []),
      ],
    };
  }

  async #guarded(
    operation: string,
    run: () => Promise<Result<Evidence, AnalysisError>>,
  ): Promise<Result<Evidence, AnalysisError>> {
    try {
      return await this.#resources.run(run);
    } catch (cause: unknown) {
      const failure = new AnalysisOutputError(
        operation,
        "A retained raw-inventory file descriptor could not be released before inspection.",
        {
          cause,
          ...(cause instanceof ArtifactReaderFailure &&
          cause.cleanup !== undefined
            ? { cleanup: cause.cleanup }
            : {}),
        },
      );
      bindArtifactFileCleanup(cause, failure);
      return err(failure);
    }
  }

  async #observe<
    Report extends {
      readonly artifact: { readonly path: string; readonly sha256: string };
      readonly limitations: readonly string[];
    },
  >(
    observation: RawInventoryObservation<Report>,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const { operation, path } = observation;
    const invalid = (field: string, message: string) =>
      invalidInput(operation, field, message);
    const evidenceFromReport = (report: Report): Evidence =>
      createEvidence(
        { path, format: "file", sha256: report.artifact.sha256 },
        RAW_INVENTORY_PROVIDER,
        {
          operation,
          parameters: observation.parameters,
          result: report,
          rawResult: null,
          confidence: "observed",
          limitations: report.limitations,
          locations: [{ kind: "artifact-path", path }],
        },
      );
    // Cleanup errors erase the callback's generic type. Validate their completed
    // value before publishing it as this operation's observation.
    const completedObservation = (value: unknown): Evidence | undefined => {
      const report = observation.schema.safeParse(value);
      return report.success && report.data.artifact.path === path
        ? evidenceFromReport(report.data)
        : undefined;
    };
    let admitted = false;
    const readFailure = (rawCause: unknown) =>
      classifyProviderFailure(rawCause, {
        providerId: RAW_INVENTORY_PROVIDER.id,
        operation,
        recognise: (cause, details) => {
          if (cause instanceof Error && "code" in cause) {
            if (cause.code === "EACCES" || cause.code === "EPERM")
              return new AnalysisAccessDeniedError(
                operation,
                path,
                cause.code,
                {
                  ...details,
                  cause,
                },
              );
            const pathErrno = artifactSelectedPathErrno(cause);
            if (pathErrno !== undefined)
              return admitted
                ? new AnalysisArtifactChangedError(
                    operation,
                    path,
                    "Selected file path changed during raw inventory inspection.",
                    { ...details, cause },
                  )
                : new AnalysisInputError(operation, { ...details, cause }, [
                    {
                      path: ["path"],
                      reason: "invalid_value",
                      message:
                        pathErrno === "ENOENT" || pathErrno === "ENOTDIR"
                          ? "Selected file could not be found."
                          : pathErrno === "ELOOP"
                            ? `Selected file path could not be resolved because symbolic-link traversal looped or exceeded the host limit (ELOOP): ${path}`
                            : `Selected file path exceeds the host path or component length limit (ENAMETOOLONG): ${path}`,
                    },
                  ]);
          }
          return undefined;
        },
        unclassified: (cause, details) =>
          new AnalysisOutputError(
            operation,
            cause instanceof ArtifactReaderFailure
              ? cause.message
              : "Could not read complete raw inventory evidence.",
            { ...details, cause },
          ),
      });
    try {
      const before = await this.files.stat(path, { bigint: true });
      if (!before.isFile()) throw invalid("path", "Expected a regular file.");
      admitted = true;
      const handle = await this.files.open(
        path,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      const report = await withArtifactFileHandle(
        path,
        handle,
        this.#resources,
        options?.signal,
        async (file) => {
          const initial = await file.stat({ bigint: true });
          const changed = () =>
            new AnalysisArtifactChangedError(
              operation,
              path,
              "File identity, size or timestamps changed during raw inventory inspection.",
            );
          if (!initial.isFile() || !sameRegularFileState(initial, before))
            throw changed();
          const size = Number(initial.size);
          if (!Number.isSafeInteger(size))
            throw invalid(
              "path",
              "File size exceeds exact numeric offset representation.",
            );
          const result = await observation.read({
            file,
            size,
            signal: options?.signal,
            invalid,
            readExactly: async (buffer, bufferOffset, readLength, at) => {
              let filled = 0;
              while (filled < readLength) {
                assertArtifactReadActive(options?.signal);
                const { bytesRead } = await file.read(
                  buffer,
                  bufferOffset + filled,
                  readLength - filled,
                  at + filled,
                );
                if (bytesRead === 0) throw changed();
                filled += bytesRead;
              }
            },
          });
          if (
            !sameRegularFileState(initial, await file.stat({ bigint: true })) ||
            !sameRegularFileState(
              initial,
              await this.files.stat(path, { bigint: true }),
            )
          )
            throw changed();
          assertArtifactReadActive(options?.signal);
          return result;
        },
      );
      return completeProviderEvidence(
        evidenceFromReport(report),
        options?.signal,
      );
    } catch (cause) {
      const completion = artifactFileCompletion(cause);
      if (cause instanceof ArtifactFileCleanupFailure) {
        const outcome = cause.fileCleanupFailure.outcome;
        const cleanup = new AnalysisOutputError(
          operation,
          "Could not confirm closing the selected file.",
          {
            cause,
            cleanup: cause.cleanup,
            ...(completion === undefined
              ? {}
              : { partialObservation: completedObservation(completion.value) }),
          },
        );
        bindArtifactFileCleanup(cause, cleanup);
        if (
          outcome.kind === "failed" &&
          outcome.cause instanceof ArtifactReaderFailure &&
          outcome.cause.reason === "cancelled"
        ) {
          const cancelled = cancelledBy(
            operation,
            carriedReason(artifactFileCancellationCause(outcome.cause)),
            {
              cleanup: cause.cleanup,
            },
          ).retainSecondaryFailure(cleanup);
          bindArtifactFileCleanup(cause, cancelled);
          return err(cancelled);
        }
        const cancellation = completion?.cancellation;
        if (cancellation !== undefined) {
          const cancelled = cancelledBy(
            operation,
            carriedReason(cancellation.reason),
            {
              partialObservation: cleanup.partialObservation,
              cleanup: cause.cleanup,
            },
          ).retainSecondaryFailure(cleanup);
          bindArtifactFileCleanup(cause, cancelled);
          return err(cancelled);
        }
        if (outcome.kind === "failed") {
          const primary = readFailure(outcome.cause);
          return err(
            analysisErrorWithCleanupDependencies(primary, cleanup, operation),
          );
        }
        return err(cleanup);
      }
      if (cause instanceof ArtifactReaderFailure) {
        if (cause.reason === "cancelled") {
          const cancelled = cancelledBy(
            operation,
            carriedReason(artifactFileCancellationCause(cause)),
            completion === undefined
              ? {}
              : {
                  partialObservation: completedObservation(completion.value),
                },
          );
          bindArtifactFileCleanup(cause, cancelled);
          return err(cancelled);
        }
        const retry = new AnalysisOutputError(
          operation,
          "A previous raw-inventory file descriptor is still owned; cleanup must succeed before another file can be inspected.",
          {
            cause,
            ...(cause.cleanup === undefined ? {} : { cleanup: cause.cleanup }),
          },
        );
        bindArtifactFileCleanup(cause, retry);
        return err(retry);
      }
      return err(readFailure(cause));
    }
  }
}
