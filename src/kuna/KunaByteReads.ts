import { z } from "zod";

import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { nativeByteReadSchema } from "../domain/native/nativeByteRead.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import { normalizeKunaAddress } from "./KunaAddress.js";
import { kunaProjectDeadline } from "./KunaConfiguration.js";
import { KunaDocumentError } from "./KunaDocumentError.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import { KunaJsonDocumentReader, parseKunaRow } from "./KunaJsonStream.js";
import { kunaQueryFailureForCaller } from "./KunaQueryErrors.js";
import type { KunaQueryWork } from "./KunaQueryWork.js";
import { KunaRunSlots } from "./KunaRunSlots.js";

const READ_AHEAD_BYTES = 64 * 1024;
const RETAINED_WINDOWS = 8;
const ADDRESS_SPACE_END = 1n << 64n;
const UNMAPPED_START = /^error: no bytes mapped at 0x[0-9a-f]+ in /mu;

const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const address = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,16})$/u);
const hexBytes = z.string().regex(/^(?:[0-9a-f]{2})*$/u);
const header = z.object({
  binary: z.string(),
  kind: z.literal("data"),
  start_hex: address,
  end_hex: address,
  bytes: count,
  hex: hexBytes,
  fixups_coverage: z.string(),
  fixups_reason: z.string().nullable(),
});
const rangeRow = z.object({
  start_hex: address,
  end_hex: address,
  source: z.enum(["file", "zero-fill", "repaired", "unknown"]),
  file_offset: count.nullable(),
});
const slotRow = z.object({
  address_hex: address,
  size: count,
  kind: z.string(),
  symbol: z.string().nullable(),
  target_hex: address.nullable(),
  file_bytes: hexBytes.nullable(),
  returned: z.enum(["file", "applied", "placeholder"]),
});

const scalarRows = (schema: { readonly shape: object }) => ({
  fields: new Set(Object.keys(schema.shape)),
  addresses: new Set<string>(),
  empty: new Set<string>(),
  nulls: new Set<string>(),
});

const DOCUMENT = {
  header: new Set(Object.keys(header.shape)),
  sections: new Map(),
  rows: new Map([
    ["provenance", scalarRows(rangeRow)],
    ["fixups", scalarRows(slotRow)],
  ]),
} as const;

interface ByteRange {
  readonly start: bigint;
  readonly end: bigint;
  readonly source: z.infer<typeof rangeRow>["source"];
  readonly fileOffset: number | null;
}

interface FixupSlot {
  readonly start: bigint;
  readonly end: bigint;
  readonly row: z.infer<typeof slotRow>;
}

interface ByteWindow {
  readonly start: bigint;
  readonly end: bigint;
  readonly requestedEnd: bigint;
  readonly bytes: Buffer;
  readonly ranges: readonly ByteRange[];
  readonly slots: readonly FixupSlot[];
  readonly fixupsCoverage: string;
  readonly fixupsReason: string | null;
}

type StopReason =
  | Exclude<ByteRange["source"], "file">
  | "segment-end"
  | "unmapped"
  | "unread-slot";

export interface KunaByteAnswer {
  readonly result: z.infer<typeof nativeByteReadSchema>;
  readonly source: JsonValue;
  readonly limitations: readonly string[];
}

class ByteWindowReader extends KunaJsonDocumentReader<ByteWindow> {
  readonly #ranges: ByteRange[] = [];
  readonly #slots: FixupSlot[] = [];

  constructor(
    private readonly start: bigint,
    private readonly requestedEnd: bigint,
  ) {
    super("kuna:read", "Kuna's byte listing", DOCUMENT);
  }

  override finish(input: string): Result<ByteWindow, AnalysisError> {
    const completed = this.complete();
    if (!completed.ok) return completed;
    const parsed = header.safeParse(completed.value.header);
    if (!parsed.success)
      return err(this.unusable("the byte listing header is not Kuna's"));
    const { data } = parsed;
    const end = BigInt(data.end_hex);
    let tiled = this.start;
    for (const range of this.#ranges) {
      if (range.start !== tiled || range.end <= range.start)
        return err(this.unusable("its source ranges do not tile the listing"));
      tiled = range.end;
    }
    if (
      data.binary !== input ||
      BigInt(data.start_hex) !== this.start ||
      end > this.requestedEnd ||
      tiled !== end ||
      BigInt(data.bytes) !== end - this.start ||
      data.hex.length !== data.bytes * 2
    )
      return err(this.unusable("its extent disagrees with the request"));
    return ok({
      start: this.start,
      end,
      requestedEnd: this.requestedEnd,
      bytes: Buffer.from(data.hex, "hex"),
      ranges: this.#ranges,
      slots: this.#slots,
      fixupsCoverage: data.fixups_coverage,
      fixupsReason: data.fixups_reason,
    });
  }

  protected override acceptRow(
    member: string,
    fields: Readonly<Record<string, unknown>>,
  ): void {
    if (member === "provenance") {
      const row = parseKunaRow(rangeRow, member, fields);
      if (row.source === "file" && row.file_offset === null)
        throw new KunaDocumentError("source_offset");
      this.#ranges.push({
        start: BigInt(row.start_hex),
        end: BigInt(row.end_hex),
        source: row.source,
        fileOffset: row.file_offset,
      });
      return;
    }
    const row = parseKunaRow(slotRow, member, fields);
    if (row.file_bytes !== null && row.file_bytes.length !== row.size * 2)
      throw new KunaDocumentError("slot_size");
    const start = BigInt(row.address_hex);
    this.#slots.push({ start, end: start + BigInt(row.size), row });
  }

  protected override discardRows(): void {
    this.#ranges.length = 0;
    this.#slots.length = 0;
  }
}

const hex = (value: bigint): string => `0x${value.toString(16)}`;

const answersFrom = (window: ByteWindow, start: bigint, end: bigint): boolean =>
  start >= window.start &&
  start < window.end &&
  (end <= window.end || window.end < window.requestedEnd);

const readWindow = (
  window: ByteWindow,
  start: bigint,
  length: number,
): KunaByteAnswer => {
  const requestedEnd = start + BigInt(length);
  let end = requestedEnd < window.end ? requestedEnd : window.end;
  let stopped: StopReason | null = end === requestedEnd ? null : "segment-end";
  for (const range of window.ranges)
    if (range.source !== "file" && range.end > start && range.start < end) {
      end = range.start > start ? range.start : start;
      stopped = range.source;
      break;
    }
  const overlapping = window.slots.filter(
    (slot) => slot.end > start && slot.start < end,
  );
  const unread = overlapping.find(
    ({ row }) => row.returned === "placeholder" && row.file_bytes === null,
  );
  if (unread !== undefined) {
    end = unread.start > start ? unread.start : start;
    stopped = "unread-slot";
  }
  const slots =
    end > start ? overlapping.filter((slot) => slot.start < end) : [];
  const bytes = Buffer.from(
    window.bytes.subarray(
      Number(start - window.start),
      Number(end - window.start),
    ),
  );
  const imports = slots.filter(({ row }) => row.returned === "placeholder");
  for (const slot of imports) {
    const from = slot.start > start ? slot.start : start;
    const to = slot.end < end ? slot.end : end;
    Buffer.from(slot.row.file_bytes!, "hex").copy(
      bytes,
      Number(from - start),
      Number(from - slot.start),
      Number(to - slot.start),
    );
  }
  return {
    result: {
      address: hex(start),
      requested_bytes: length,
      returned_bytes: bytes.length,
      bytes_hex: bytes.toString("hex"),
      complete: bytes.length === length,
    },
    source: {
      kind: "kuna-load-image",
      stopped: stopped === null ? null : { address: hex(end), reason: stopped },
      file_ranges: window.ranges
        .filter(
          (range) =>
            range.source === "file" &&
            end > start &&
            range.end > start &&
            range.start < end,
        )
        .map((range) => {
          const from = range.start > start ? range.start : start;
          return {
            start: hex(from),
            end: hex(range.end < end ? range.end : end),
            file_offset: range.fileOffset! + Number(from - range.start),
          };
        }),
      fixups_coverage: window.fixupsCoverage,
      fixups_reason: window.fixupsReason,
      fixups: slots.map(({ start: slotStart, row }) => ({
        address: hex(slotStart),
        size: row.size,
        kind: row.kind,
        symbol: row.symbol,
        target: row.target_hex,
        file_bytes: row.file_bytes,
        shown: row.returned === "applied" ? "target" : "file",
      })),
    },
    limitations: [
      ...(imports.length === 0
        ? []
        : [
            "Import slots in this range show the file's bytes, because the loader fills in their addresses at run time.",
          ]),
      ...(window.fixupsCoverage === "partial"
        ? [
            `Kuna could not read all of the image's fixups${window.fixupsReason === null ? "" : ` (${window.fixupsReason})`}, so some pointers may show file bytes instead of their targets.`,
          ]
        : []),
    ],
  };
};

const reportsUnmappedStart = (error: AnalysisError): boolean =>
  error instanceof ProviderAdapterError &&
  !error.cleanupIncomplete &&
  error.capturedOutput?.exit_code === 1 &&
  UNMAPPED_START.test(error.capturedOutput.stderr);

const unmapped = (start: bigint, length: number): KunaByteAnswer => ({
  result: {
    address: hex(start),
    requested_bytes: length,
    returned_bytes: 0,
    bytes_hex: "",
    complete: false,
  },
  source: {
    kind: "kuna-load-image",
    stopped: { address: hex(start), reason: "unmapped" },
  },
  limitations: [],
});

export class KunaByteReads {
  readonly #slot = new KunaRunSlots(1);
  readonly #windows: ByteWindow[] = [];

  constructor(private readonly work: KunaQueryWork) {}

  async read(
    parameters: Readonly<Record<string, JsonValue>>,
    installation: KunaInstallation,
    signal: AbortSignal,
  ): Promise<Result<KunaByteAnswer, AnalysisError>> {
    const address = normalizeKunaAddress(parameters.address);
    if (address === undefined)
      return err(
        new AnalysisInputError(
          "read_bytes",
          { userMessage: "Use an explicit hexadecimal u64 address." },
          [{ path: ["address"], reason: "invalid_format" }],
        ),
      );
    const start = BigInt(address);
    const length = Number(parameters.length);
    const release = await this.#slot.acquire(signal);
    if (release === undefined) return err(cancelledBy("read_bytes", signal));
    try {
      const retained = this.#windows.find((window) =>
        answersFrom(window, start, start + BigInt(length)),
      );
      if (retained !== undefined)
        return ok(readWindow(retained, start, length));
      const window = await this.#load(start, length, installation, signal);
      if (!window.ok)
        return reportsUnmappedStart(window.error)
          ? ok(unmapped(start, length))
          : err(kunaQueryFailureForCaller(window.error, "read_bytes"));
      this.#windows.push(window.value);
      if (this.#windows.length > RETAINED_WINDOWS) this.#windows.shift();
      return ok(readWindow(window.value, start, length));
    } finally {
      release();
    }
  }

  async #load(
    start: bigint,
    length: number,
    installation: KunaInstallation,
    signal: AbortSignal,
  ): Promise<Result<ByteWindow, AnalysisError>> {
    const deadline = readRuntimeSetting(() =>
      kunaProjectDeadline(installation.configuration),
    );
    if (!deadline.ok) return deadline;
    const wanted = start + BigInt(Math.max(length, READ_AHEAD_BYTES));
    const requestedEnd =
      wanted < ADDRESS_SPACE_END ? wanted : ADDRESS_SPACE_END;
    return this.work.scan(
      {
        installation,
        operation: "kuna:read",
        arguments: (input) => [
          "read",
          input,
          hex(start),
          "--addr",
          "--bytes",
          String(requestedEnd - start),
          "--json",
        ],
        deadline: deadline.value,
      },
      new ByteWindowReader(start, requestedEnd),
      signal,
      () => {},
    );
  }

  clear(): void {
    this.#windows.length = 0;
  }
}
