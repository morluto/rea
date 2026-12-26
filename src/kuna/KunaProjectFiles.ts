import { z } from "zod";

import { err, ok, type Result } from "../domain/result.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { isRecord } from "../kernel/isRecord.js";
import { KunaDocumentError } from "./KunaDocumentError.js";

export interface KunaProjectFunction {
  readonly name: string;
  readonly address: string;
  readonly cOffset: number;
  readonly cLength: number;
  readonly error: string | null;
}

const HEADER = /^\/\/ Function: (.+) @ (0x[0-9a-f]+)(?: {2}\(error: (.*)\))?$/u;
const HEADER_PREFIX = "// Function: ";

const SUMMARY = /functions: (\d+) ok, (\d+) failed/u;

export interface KunaExportSummary {
  readonly decompiled: number;
  readonly failed: number;
}

export const parseKunaExportSummary = (
  stdout: string,
): KunaExportSummary | undefined => {
  const match = SUMMARY.exec(stdout);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { decompiled: Number(match[1]), failed: Number(match[2]) };
};

const MAX_KEPT_LINE_BYTES = 64 * 1024;

interface KeptLine {
  readonly offset: number;
  readonly text: string;
}

export const decodeKunaProjectText = (
  bytes: Uint8Array,
  offset: number,
): Result<string, KunaDocumentError> => {
  try {
    return ok(decodeStrictUtf8(bytes, "preserve"));
  } catch (cause: unknown) {
    if (!(cause instanceof TypeError)) throw cause;
    return err(new KunaDocumentError("invalid_utf8", { byte_offset: offset }));
  }
};

const createLineScanner = (
  headBytes: number,
  keep: (head: Buffer) => boolean,
) => {
  const lines: KeptLine[] = [];
  let offset = 0;
  let lineStart = 0;
  const line: Buffer[] = [];
  let lineBytes = 0;
  let decided = false;
  let skipped = false;
  let error: string | undefined;
  const recordLine = (bytes: Buffer): string | undefined => {
    const decoded = decodeKunaProjectText(bytes, lineStart);
    if (!decoded.ok)
      return `the structural line at byte ${String(lineStart)} is not valid UTF-8`;
    lines.push({ offset: lineStart, text: decoded.value });
    return undefined;
  };
  const push = (chunk: Buffer): boolean => {
    if (error !== undefined) return false;
    let position = 0;
    while (position < chunk.length) {
      const newline = chunk.indexOf(0x0a, position);
      const end = newline === -1 ? chunk.length : newline;
      if (!skipped && line.length === 0) {
        const segment = chunk.subarray(position, end);
        if (newline !== -1) {
          if (keep(segment.subarray(0, headBytes))) {
            if (segment.length > MAX_KEPT_LINE_BYTES) {
              error = `the line at byte ${String(lineStart)} is too long`;
              return false;
            }
            const failure = recordLine(segment);
            if (failure !== undefined) {
              error = failure;
              return false;
            }
          }
          position = newline + 1;
          lineStart = offset + position;
          continue;
        }
        if (segment.length >= headBytes) {
          decided = true;
          if (!keep(segment.subarray(0, headBytes))) {
            skipped = true;
            break;
          }
        }
        if (segment.length > MAX_KEPT_LINE_BYTES) {
          error = `the line at byte ${String(lineStart)} is too long`;
          return false;
        }
        line.push(Buffer.from(segment));
        lineBytes = segment.length;
        break;
      }
      if (!skipped) {
        const segment = chunk.subarray(position, end);
        if (segment.length > 0) {
          line.push(Buffer.from(segment));
          lineBytes += segment.length;
        }
        let assembled: Buffer | undefined;
        if (!decided && (lineBytes >= headBytes || newline !== -1)) {
          decided = true;
          assembled = line.length === 1 ? line[0]! : Buffer.concat(line);
          if (!keep(assembled.subarray(0, headBytes))) {
            skipped = true;
            line.length = 0;
          }
        }
        if (!skipped) {
          if (lineBytes > MAX_KEPT_LINE_BYTES) {
            error = `the line at byte ${String(lineStart)} is too long`;
            return false;
          }
          if (newline !== -1) {
            const failure = recordLine(
              assembled ?? (line.length === 1 ? line[0]! : Buffer.concat(line)),
            );
            if (failure !== undefined) {
              error = failure;
              return false;
            }
          }
        }
      }
      if (newline === -1) break;
      position = newline + 1;
      lineStart = offset + position;
      line.length = 0;
      lineBytes = 0;
      decided = false;
      skipped = false;
    }
    offset += chunk.length;
    return true;
  };
  const finish = (): Result<
    { readonly lines: readonly KeptLine[]; readonly bytes: number },
    string
  > => {
    if (error !== undefined) return err(error);
    if (!skipped && lineBytes > 0) {
      const tail = line.length === 1 ? line[0]! : Buffer.concat(line);
      if (decided || keep(tail.subarray(0, headBytes))) {
        const failure = recordLine(tail);
        if (failure !== undefined) return err(failure);
      }
    }
    return ok({ lines, bytes: offset });
  };
  return { push, finish };
};

const scanLines = async (
  chunks: AsyncIterable<Buffer>,
  headBytes: number,
  keep: (head: Buffer) => boolean,
): Promise<
  Result<
    { readonly lines: readonly KeptLine[]; readonly bytes: number },
    string
  >
> => {
  const scanner = createLineScanner(headBytes, keep);
  for await (const chunk of chunks) if (!scanner.push(chunk)) break;
  return scanner.finish();
};

const HEADER_PREFIX_BYTES = Buffer.from(HEADER_PREFIX);

export const createKunaProjectSourceScanner = (summary: KunaExportSummary) => {
  const scanner = createLineScanner(HEADER_PREFIX_BYTES.length, (head) =>
    head.equals(HEADER_PREFIX_BYTES),
  );
  return {
    push: scanner.push,
    finish: (): Result<readonly KunaProjectFunction[], string> => {
      const scanned = scanner.finish();
      if (!scanned.ok) return scanned;
      return parseScannedKunaFunctions(scanned.value, summary);
    },
  };
};

export const scanKunaProjectSource = async (
  chunks: AsyncIterable<Buffer>,
  summary: KunaExportSummary,
): Promise<Result<readonly KunaProjectFunction[], string>> => {
  const scanner = createKunaProjectSourceScanner(summary);
  for await (const chunk of chunks) if (!scanner.push(chunk)) break;
  return scanner.finish();
};

const parseScannedKunaFunctions = (
  scanned: { readonly lines: readonly KeptLine[]; readonly bytes: number },
  summary: KunaExportSummary,
): Result<readonly KunaProjectFunction[], string> => {
  const headers: {
    readonly name: string;
    readonly address: string;
    readonly error: string | null;
    readonly offset: number;
  }[] = [];
  for (const { offset, text } of scanned.lines) {
    const match = HEADER.exec(text);
    if (match?.[1] === undefined || match[2] === undefined)
      return err(`unrecognized function header at byte ${String(offset)}`);
    headers.push({
      name: match[1],
      address: match[2],
      error: match[3] ?? null,
      offset,
    });
  }
  const total = scanned.bytes;
  const expected = summary.decompiled + summary.failed;
  if (headers.length !== expected)
    return err(
      `the .c holds ${String(headers.length)} function headers but Kuna reported ${String(expected)} functions`,
    );
  const failed = headers.filter(({ error }) => error !== null).length;
  if (failed !== summary.failed)
    return err(
      `the .c marks ${String(failed)} failed functions but Kuna reported ${String(summary.failed)}`,
    );
  const addresses = new Set<string>();
  const functions: KunaProjectFunction[] = [];
  for (const [index, header] of headers.entries()) {
    if (addresses.has(header.address))
      return err(`the .c repeats address ${header.address}`);
    addresses.add(header.address);
    const end = headers[index + 1]?.offset ?? total;
    functions.push({
      name: header.name,
      address: header.address,
      cOffset: header.offset,
      cLength: end - header.offset,
      error: header.error,
    });
  }
  return ok(functions);
};

const boundariesSchema = z.object({
  ranges: z.int().nonnegative(),
  dropped_inside: z.int().nonnegative(),
  unlisted: z.int().nonnegative(),
});

const inventorySchema = z.object({
  functions: z.array(
    z.object({
      name: z.string(),
      address_hex: z.string().regex(/^0x[0-9a-f]+$/u),
      aliases: z.array(z.string()),
      size: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }),
  ),
});

export interface KunaInventoryBounds {
  readonly ranges: number;
  readonly droppedInside: number;
  readonly unlisted: number;
}

export interface KunaInventory {
  readonly functions: readonly KunaInventoryFunction[];
  readonly bounds: KunaInventoryBounds | null;
}

const inventoryBounds = (value: unknown): KunaInventoryBounds | null => {
  const parsed = boundariesSchema.safeParse(
    isRecord(value) ? value.boundaries : undefined,
  );
  return parsed.success
    ? {
        ranges: parsed.data.ranges,
        droppedInside: parsed.data.dropped_inside,
        unlisted: parsed.data.unlisted,
      }
    : null;
};

export interface KunaInventoryFunction {
  readonly name: string;
  readonly address: string;
  readonly aliases: readonly string[];
  readonly size: number;
}

const isLowerHexPrefixed = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length < 3) return false;
  if (value.charCodeAt(0) !== 48 || value.charCodeAt(1) !== 120) return false;
  for (let i = 2; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102)))
      return false;
  }
  return true;
};

const isStringArray = (value: unknown): value is readonly string[] => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
};

export const parseKunaInventory = (
  text: string,
): Result<KunaInventory, string> => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return err("the function inventory is not JSON");
  }
  if (isRecord(value) && Array.isArray(value.functions)) {
    const rawFunctions: unknown[] = value.functions;
    const functions: KunaInventoryFunction[] = new Array(rawFunctions.length);
    let valid = true;
    for (let i = 0; i < rawFunctions.length; i += 1) {
      const entry = rawFunctions[i];
      if (
        !isRecord(entry) ||
        typeof entry.name !== "string" ||
        !isLowerHexPrefixed(entry.address_hex) ||
        !isStringArray(entry.aliases) ||
        typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      ) {
        valid = false;
        break;
      }
      functions[i] = {
        name: entry.name,
        address: entry.address_hex,
        aliases: entry.aliases,
        size: entry.size,
      };
    }
    if (valid) return ok({ functions, bounds: inventoryBounds(value) });
  }
  const parsed = inventorySchema.safeParse(value);
  if (!parsed.success)
    return err(
      `the function inventory does not match Kuna's document: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    );
  return ok({
    functions: parsed.data.functions.map((entry) => ({
      name: entry.name,
      address: entry.address_hex,
      aliases: entry.aliases,
      size: entry.size,
    })),
    bounds: inventoryBounds(value),
  });
};

export interface KunaAssemblySpan {
  readonly name: string;
  readonly address: string;
  readonly offset: number;
  readonly length: number;
}

export interface KunaAssemblyIndex {
  readonly code: ReadonlyMap<string, KunaAssemblySpan>;
  readonly data: ReadonlyMap<string, string>;
}

const LABEL = /^(.+):  ; (0x[0-9a-f]+)(?: = dat_[0-9a-f]+)?$/u;
const SECTION_MARKER = "; --- ";
const DATA_MARKER = "; --- data ---";
const SPACE = 0x20;
const TAB = 0x09;

export const scanKunaAssembly = async (
  chunks: AsyncIterable<Buffer>,
): Promise<Result<KunaAssemblyIndex, string>> => {
  const scanned = await scanLines(
    chunks,
    1,
    (head) => head[0] !== SPACE && head[0] !== TAB && head.length > 0,
  );
  if (!scanned.ok) return scanned;
  const code = new Map<string, KunaAssemblySpan>();
  const data = new Map<string, string>();
  let inData = false;
  let open: { name: string; address: string; offset: number } | undefined;
  const close = (end: number) => {
    if (open === undefined) return;
    code.set(open.address, { ...open, length: end - open.offset });
    open = undefined;
  };
  for (const { offset, text } of scanned.value.lines) {
    if (text.startsWith(SECTION_MARKER)) {
      close(offset);
      if (text.startsWith(DATA_MARKER)) inData = true;
      continue;
    }
    const match = LABEL.exec(text);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (inData) {
      if (!data.has(match[2])) data.set(match[2], match[1]);
      continue;
    }
    close(offset);
    if (code.has(match[2]))
      return err(`the .asm repeats code address ${match[2]}`);
    open = { name: match[1], address: match[2], offset };
  }
  close(scanned.value.bytes);
  return ok({ code, data });
};
