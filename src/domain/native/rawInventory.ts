import { z } from "zod";

import { analysisParameterLimitSchema } from "../analysisSettingDefinitions.js";
import { readUint32At } from "../binaryContainer.js";
import { readNativeHeaderFormat } from "../binaryTarget.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { DDS_MAGIC, hasDdsHeader } from "../gpuAssetFormats.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { OGG_CAPTURE } from "../mediaAssetFormats.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

export const RAW_INVENTORY_FORMATS = [
  "pe",
  "elf",
  "mach-o",
  "dxbc",
  "spir-v",
  "png",
  "dds",
  "ogg",
  "gzip",
  "zlib",
  "zstd",
  "lz4",
] as const;
export type RawInventoryFormat = (typeof RAW_INVENTORY_FORMATS)[number];

export const MAX_RAW_INVENTORY_CANDIDATES = 4096;
export const MAX_RAW_INVENTORY_PENDING_PE = 65_536;
export const MAX_RAW_INVENTORY_ZERO_RUNS = 4096;
export const INITIAL_ZERO_RUN_BYTES = 16;
export const RAW_INVENTORY_PE_HEADER_DISTANCE = {
  minimum: 64,
  maximum: 16 * 1024 * 1024,
  default_value: 65_536,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const RAW_INVENTORY_PROBE_BUDGETS = {
  max_probe_encoded_bytes: {
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 256 * 1024 * 1024,
    unit: "bytes",
  },
  max_probe_decoded_bytes: {
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 1024 * 1024 * 1024,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export type RawInventoryProbeBudget = keyof typeof RAW_INVENTORY_PROBE_BUDGETS;

export const rawInventoryProbeLimit = parameterBudgetLimitFor(
  RAW_INVENTORY_PROBE_BUDGETS,
);

const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const inspectRawInventoryInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the file",
  ),
  offset: offsetSchema.default(0),
  length: offsetSchema.optional(),
  max_pe_header_distance: parameterBudgetSchema(
    RAW_INVENTORY_PE_HEADER_DISTANCE,
  ).describe("Farthest PE header searched, in bytes after its MZ"),
  max_probe_encoded_bytes: parameterBudgetSchema(
    RAW_INVENTORY_PROBE_BUDGETS.max_probe_encoded_bytes,
  ).describe(
    "Bytes fed to stream decoders, shared by all probes of this call (default 256 MiB); 0 disables stream probing; running out does not fail the call",
  ),
  max_probe_decoded_bytes: parameterBudgetSchema(
    RAW_INVENTORY_PROBE_BUDGETS.max_probe_decoded_bytes,
  ).describe(
    "Decoded output bytes counted, shared by all probes of this call (default 1 GiB); 0 disables stream probing; running out does not fail the call",
  ),
});

const formatSchema = z.enum(RAW_INVENTORY_FORMATS);
const spanShape = { offset: offsetSchema, length: offsetSchema };
const identitySchema = z.discriminatedUnion("verdict", [
  z.strictObject({ verdict: z.literal("recognised"), format: z.string() }),
  z.strictObject({
    verdict: z.literal("refused"),
    format: z.string().nullable(),
    reason: z.string(),
  }),
  z.strictObject({ verdict: z.literal("unrecognised") }),
]);
export type RawInventoryIdentity = z.infer<typeof identitySchema>;

const candidateSchema = z.strictObject({
  format: formatSchema,
  offset: offsetSchema,
  length: offsetSchema.nullable(),
  extent: z.enum(["declared", "not-declared", "exceeds-file", "decoded"]),
  decoded_length: offsetSchema.exactOptional(),
  probe: z
    .enum([
      "not_probed",
      "invalid",
      "truncated",
      "needs_dictionary",
      "window_too_large",
      "header_limit",
      "encoded_budget",
      "decoded_budget",
    ])
    .exactOptional(),
});
export type RawInventoryCandidate = z.infer<typeof candidateSchema>;

const rangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("candidate"), ...spanShape }),
  z.strictObject({ kind: z.literal("zero"), ...spanShape }),
  z.strictObject({
    kind: z.literal("unexplained"),
    ...spanShape,
    entropy: z.number().min(0).max(8),
  }),
]);
export type RawInventoryRange = z.infer<typeof rangeSchema>;

const probeSchema = z.strictObject({
  operation: z.enum([
    "inspect_artifact",
    "inspect_byte_entropy",
    "inspect_file_strings",
    "inspect_raw_inventory",
    "read_file_bytes",
  ]),
  range: z
    .strictObject({ offset: offsetSchema, length: offsetSchema.nullable() })
    .nullable(),
  requires_copy: z.boolean(),
  rationale: z.string(),
});
export type RawInventoryProbe = z.infer<typeof probeSchema>;

export const rawInventorySchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    bytes: offsetSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  window: z.strictObject(spanShape),
  leading_bytes: z.string().regex(/^(?:[0-9a-f]{2}){0,16}$/),
  identity: identitySchema,
  examined: z.strictObject({
    ...spanShape,
    status: knownCoverageStatusSchema,
    next_offset: offsetSchema.nullable(),
  }),
  probing: z.strictObject({
    status: z.union([knownCoverageStatusSchema, z.literal("disabled")]),
    next_offset: offsetSchema.nullable(),
    limit: analysisParameterLimitSchema.nullable(),
  }),
  minimum_zero_run: offsetSchema,
  candidate_counts: z.array(
    z.strictObject({ format: formatSchema, count: offsetSchema }),
  ),
  range_bytes: z.strictObject({
    candidate: offsetSchema,
    zero: offsetSchema,
    unexplained: offsetSchema,
  }),
  candidates: z.array(candidateSchema),
  ranges: z.array(rangeSchema),
  next_probes: z.array(probeSchema),
  limitations: z.array(z.string()),
});
export type RawInventory = z.infer<typeof rawInventorySchema>;

const HEADER_BYTES = 64;
const CARRY_BYTES = HEADER_BYTES - 1;

interface Signature {
  readonly format: RawInventoryFormat | "mz" | "pe-signature";
  readonly magic: ArrayLike<number>;
  readonly admits?: (
    header: Buffer,
    remaining: number,
  ) => Pick<RawInventoryCandidate, "length" | "extent"> | undefined;
}

const UNDECLARED = { length: null, extent: "not-declared" } as const;
const undeclaredWhen = (admitted: boolean) =>
  admitted ? UNDECLARED : undefined;

const nativeHeader =
  (format: "elf" | "mach-o") => (header: Buffer, remaining: number) => {
    const read = readNativeHeaderFormat(header, remaining);
    return undeclaredWhen(read.ok && read.value?.format === format);
  };

const admitsSpirv = (header: Buffer, little: boolean) => {
  if (header.length < 20) return undefined;
  const word = (offset: number): number => readUint32At(header, offset, little);
  const version = word(4);
  return undeclaredWhen(
    (version & 0xff0000ff) === 0 &&
      ((version >>> 16) & 0xff) === 1 &&
      ((version >>> 8) & 0xff) <= 6 &&
      word(12) !== 0 &&
      word(16) === 0,
  );
};

const SIGNATURES: readonly Signature[] = [
  { format: "mz", magic: Buffer.from("MZ") },
  { format: "pe-signature", magic: Buffer.from("PE\0\0") },
  {
    format: "elf",
    magic: [0x7f, 0x45, 0x4c, 0x46],
    admits: nativeHeader("elf"),
  },
  ...[
    [0xfe, 0xed, 0xfa, 0xce],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xcf, 0xfa, 0xed, 0xfe],
  ].map((magic): Signature => ({
    format: "mach-o",
    magic,
    admits: nativeHeader("mach-o"),
  })),
  {
    format: "dxbc",
    magic: Buffer.from("DXBC"),
    admits: (header, remaining) => {
      if (header.length < 28 || readUint32At(header, 20, true) !== 1)
        return undefined;
      const total = readUint32At(header, 24, true);
      if (total < 32) return undefined;
      return total <= remaining
        ? { length: total, extent: "declared" }
        : { length: null, extent: "exceeds-file" };
    },
  },
  {
    format: "spir-v",
    magic: [0x03, 0x02, 0x23, 0x07],
    admits: (header) => admitsSpirv(header, true),
  },
  {
    format: "spir-v",
    magic: [0x07, 0x23, 0x02, 0x03],
    admits: (header) => admitsSpirv(header, false),
  },
  {
    format: "png",
    magic: [137, 80, 78, 71, 13, 10, 26, 10],
    admits: () => UNDECLARED,
  },
  {
    format: "dds",
    magic: DDS_MAGIC,
    admits: (header) =>
      undeclaredWhen(header.length >= 8 && hasDdsHeader(header)),
  },
  {
    format: "ogg",
    magic: OGG_CAPTURE,
    admits: (header) =>
      undeclaredWhen(
        header.length >= 6 && header[4] === 0 && (header[5]! & 0x02) !== 0,
      ),
  },
  {
    format: "gzip",
    magic: [0x1f, 0x8b, 0x08],
    admits: (header) =>
      undeclaredWhen(header.length >= 4 && (header[3]! & 0xe0) === 0),
  },
  {
    format: "zstd",
    magic: [0x28, 0xb5, 0x2f, 0xfd],
    admits: (header) =>
      undeclaredWhen(header.length >= 5 && (header[4]! & 0x08) === 0),
  },
  {
    format: "lz4",
    magic: [0x04, 0x22, 0x4d, 0x18],
    admits: (header) =>
      undeclaredWhen(
        header.length >= 6 &&
          header[4]! >> 6 === 1 &&
          (header[4]! & 0x02) === 0 &&
          (header[5]! & 0x8f) === 0 &&
          header[5]! >> 4 >= 4,
      ),
  },
];

const SIGNATURES_BY_FIRST_BYTE = Array.from({ length: 256 }, (_, byte) => {
  const matching = SIGNATURES.filter(({ magic }) => magic[0] === byte);
  return matching.length === 0 ? undefined : matching;
});

const matchesAt = (
  bytes: Buffer,
  index: number,
  magic: ArrayLike<number>,
): boolean => {
  if (index + magic.length > bytes.length) return false;
  for (let next = 1; next < magic.length; next++)
    if (bytes[index + next] !== magic[next]) return false;
  return true;
};

export const isZlibHeader = (first: number, second: number): boolean =>
  (first & 0x8f) === 8 &&
  (second & 0x20) === 0 &&
  ((first << 8) | second) % 31 === 0;

export interface RawInventorySpan {
  readonly offset: number;
  readonly length: number;
}

export interface RawInventoryScan {
  readonly candidates: readonly RawInventoryCandidate[];
  readonly zeroRuns: readonly RawInventorySpan[];
  readonly minimumZeroRun: number;
  readonly examinedEnd: number;
  readonly nextOffset: number | null;
  readonly stoppedBy: "candidates" | "pending-pe" | null;
}

const createZeroRunScanner = () => {
  let runs: RawInventorySpan[] = [];
  let minimum = INITIAL_ZERO_RUN_BYTES;
  let open: number | null = null;
  const close = (start: number, end: number): void => {
    if (end - start < minimum) return;
    runs.push({ offset: start, length: end - start });
    while (runs.length > MAX_RAW_INVENTORY_ZERO_RUNS) {
      minimum *= 2;
      runs = runs.filter((run) => run.length >= minimum);
    }
  };
  const zerosEnd = (bytes: Buffer, from: number): number => {
    let index = from;
    while (index < bytes.length && bytes[index] === 0) index++;
    return index;
  };
  return {
    push(bytes: Buffer, position: number): void {
      let index = 0;
      if (open !== null) {
        index = zerosEnd(bytes, 0);
        if (index === bytes.length) return;
        close(open, position + index);
        open = null;
      }
      while (index + minimum <= bytes.length) {
        let back = index + minimum - 1;
        while (back >= index && bytes[back] === 0) back--;
        if (back >= index) {
          index = back + 1;
          continue;
        }
        const end = zerosEnd(bytes, index + minimum);
        if (end === bytes.length) {
          open = position + index;
          return;
        }
        close(position + index, position + end);
        index = end + 1;
      }
      let start = bytes.length;
      while (start > index && bytes[start - 1] === 0) start--;
      if (start < bytes.length) open = position + start;
    },
    finish(end: number) {
      if (open !== null) close(open, end);
      open = null;
      return { runs, minimum };
    },
  };
};

const declaredPeTarget = (
  bytes: Buffer,
  index: number,
  at: number,
  fileBytes: number,
  maxPeHeaderDistance: number,
): number | undefined => {
  if (index + HEADER_BYTES > bytes.length) return undefined;
  const headerOffset = readUint32At(bytes, index + 60, true);
  return headerOffset >= HEADER_BYTES &&
    headerOffset <= maxPeHeaderDistance &&
    at + headerOffset + 4 <= fileBytes
    ? at + headerOffset
    : undefined;
};

const clipRuns = (
  runs: readonly RawInventorySpan[],
  end: number,
  minimum: number,
): RawInventorySpan[] =>
  runs.flatMap(({ offset, length }) => {
    const clipped = Math.min(offset + length, end) - offset;
    return clipped >= minimum ? [{ offset, length: clipped }] : [];
  });

export const createRawInventoryScanner = ({
  offset,
  length,
  fileBytes,
  maxPeHeaderDistance = RAW_INVENTORY_PE_HEADER_DISTANCE.default_value,
}: {
  readonly offset: number;
  readonly length: number;
  readonly fileBytes: number;
  readonly maxPeHeaderDistance?: number;
}) => {
  const end = offset + length;
  const zeros = createZeroRunScanner();
  const pendingPe = new Map<number, number[]>();
  let pendingStarts = 0;
  let stoppedBy: RawInventoryScan["stoppedBy"] = null;
  let candidates: RawInventoryCandidate[] = [];
  let stop = Number.POSITIVE_INFINITY;
  const carry = Buffer.alloc(CARRY_BYTES);
  const seam = Buffer.alloc(2 * CARRY_BYTES);
  let carried = 0;
  let carryOffset = offset;

  const compact = (): void => {
    candidates.sort((left, right) => left.offset - right.offset);
    const first = candidates[MAX_RAW_INVENTORY_CANDIDATES];
    if (first === undefined) return;
    stop = first.offset;
    stoppedBy = "candidates";
    candidates.length = MAX_RAW_INVENTORY_CANDIDATES;
  };
  const record = (candidate: RawInventoryCandidate): void => {
    if (candidate.offset >= stop) return;
    candidates.push(candidate);
    if (candidates.length >= 2 * MAX_RAW_INVENTORY_CANDIDATES) compact();
  };
  const admitsPendingPe = (at: number): boolean => {
    if (pendingStarts < 2 * MAX_RAW_INVENTORY_PENDING_PE) return true;
    for (const [target, starts] of pendingPe) {
      if (target >= at) continue;
      pendingPe.delete(target);
      pendingStarts -= starts.length;
    }
    return pendingStarts <= MAX_RAW_INVENTORY_PENDING_PE;
  };
  const scan = (
    bytes: Buffer,
    from: number,
    to: number,
    base: number,
  ): void => {
    for (let index = from; index < to; index++) {
      const signatures = SIGNATURES_BY_FIRST_BYTE[bytes[index]!];
      if (signatures === undefined) continue;
      for (const { format, magic, admits } of signatures) {
        if (!matchesAt(bytes, index, magic)) continue;
        const at = base + index;
        if (format === "pe-signature") {
          for (const mz of pendingPe.get(at) ?? [])
            record({ format: "pe", offset: mz, ...UNDECLARED });
          continue;
        }
        if (at >= stop) continue;
        if (format === "mz") {
          const target = declaredPeTarget(
            bytes,
            index,
            at,
            fileBytes,
            maxPeHeaderDistance,
          );
          if (target === undefined) continue;
          if (!admitsPendingPe(at)) {
            stop = at;
            stoppedBy = "pending-pe";
            continue;
          }
          pendingStarts++;
          const starts = pendingPe.get(target);
          if (starts === undefined) pendingPe.set(target, [at]);
          else starts.push(at);
          continue;
        }
        const admitted = admits?.(
          bytes.subarray(index, index + HEADER_BYTES),
          fileBytes - at,
        );
        if (admitted !== undefined) record({ format, offset: at, ...admitted });
      }
    }
  };

  return {
    push(bytes: Buffer, position: number): void {
      if (position < stop) zeros.push(bytes, position);
      const head = Math.min(CARRY_BYTES, bytes.length);
      carry.copy(seam, 0, 0, carried);
      bytes.copy(seam, carried, 0, head);
      const joined = seam.subarray(0, carried + head);
      const ready = Math.max(0, Math.min(carried, joined.length - CARRY_BYTES));
      scan(joined, 0, ready, carryOffset);
      if (bytes.length < CARRY_BYTES) {
        carried = joined.copy(carry, 0, ready);
        carryOffset += ready;
      } else {
        const last = bytes.length - CARRY_BYTES;
        scan(bytes, 0, last, position);
        carried = bytes.copy(carry, 0, last);
        carryOffset = position + last;
      }
    },
    finish(): RawInventoryScan {
      scan(carry.subarray(0, carried), 0, carried, carryOffset);
      const { runs, minimum } = zeros.finish(end);
      compact();
      const examinedEnd = Math.min(stop, end);
      return {
        candidates,
        zeroRuns: runs,
        minimumZeroRun: minimum,
        examinedEnd,
        nextOffset: stop < end ? stop : null,
        stoppedBy,
      };
    },
  };
};

export type RawInventoryLayoutRange = RawInventorySpan & {
  readonly kind: RawInventoryRange["kind"];
};

export const buildRawInventoryRanges = (
  examined: RawInventorySpan,
  candidates: readonly RawInventoryCandidate[],
  zeroRuns: readonly RawInventorySpan[],
  minimumZeroRun: number,
): RawInventoryLayoutRange[] => {
  const end = examined.offset + examined.length;
  const covered: { start: number; end: number }[] = [];
  for (const { offset, length } of candidates) {
    if (length === null) continue;
    const start = Math.max(offset, examined.offset);
    const stop = Math.min(offset + length, end);
    if (start >= stop) continue;
    const last = covered.at(-1);
    if (last !== undefined && start <= last.end)
      last.end = Math.max(last.end, stop);
    else covered.push({ start, end: stop });
  }
  const explained: RawInventoryLayoutRange[] = covered.map((span) => ({
    kind: "candidate",
    offset: span.start,
    length: span.end - span.start,
  }));
  let next = 0;
  for (const run of clipRuns(zeroRuns, end, minimumZeroRun)) {
    let start = run.offset;
    const runEnd = run.offset + run.length;
    while (next < covered.length && covered[next]!.end <= start) next++;
    for (let index = next; start < runEnd; index++) {
      const span = covered[index];
      const stop = Math.min(runEnd, span?.start ?? runEnd);
      if (stop - start >= minimumZeroRun)
        explained.push({ kind: "zero", offset: start, length: stop - start });
      if (span === undefined) break;
      start = Math.max(start, span.end);
    }
  }
  explained.sort((left, right) => left.offset - right.offset);
  const ranges: RawInventoryLayoutRange[] = [];
  let position = examined.offset;
  const gap = (to: number): void => {
    if (to > position)
      ranges.push({
        kind: "unexplained",
        offset: position,
        length: to - position,
      });
  };
  for (const range of explained) {
    gap(range.offset);
    ranges.push(range);
    position = range.offset + range.length;
  }
  gap(end);
  return ranges;
};
