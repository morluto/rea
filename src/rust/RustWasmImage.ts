import type { ZstandardFramePause } from "../domain/compression/zstandardExactFrame.js";
import { readLeb128, ULEB32 } from "../domain/leb128.js";
import { isStrictUtf8, strictUtf8Decoder } from "../domain/strictUtf8.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import { readByteSourceSlice, type ByteSource } from "../domain/byteSource.js";
import { RUST_WASM_SECTION_BUDGET } from "../domain/rust/rustBinary.js";

export const WASM_FORMAT = "wasm";

const PREAMBLE = Buffer.from("\0asm", "latin1");
const CORE_MODULE_VERSION = Buffer.from([1, 0, 0, 0]);
const COMPONENT_LAYER = Buffer.from([1, 0]);
const CUSTOM_SECTION = 0;
const DATA_SECTION = 11;
const DEPENDENCY_SECTION = Buffer.from(".dep-v0", "latin1");

export interface WasmSectionRange {
  readonly offset: number;
  readonly size: number;
}

export interface RustWasmSections {
  readonly dependency_sections: readonly WasmSectionRange[];
  readonly data_section: WasmSectionRange | null;
}

const CUT_PREAMBLE_MIN_BYTES = 2;
const MODULE_HEADER_BYTES = PREAMBLE.length + CORE_MODULE_VERSION.length;

export const startsWasmModule = (prefix: Buffer, fileSize: number): boolean =>
  prefix.subarray(0, PREAMBLE.length).equals(PREAMBLE) ||
  (prefix.length === fileSize &&
    fileSize >= CUT_PREAMBLE_MIN_BYTES &&
    fileSize < PREAMBLE.length &&
    PREAMBLE.subarray(0, fileSize).equals(prefix));

const WASM_SECTION_HEADER_PROBE_BYTES = 16;
const WASM_YIELD_INTERVAL = 256;

export const readRustWasmSectionsFromReader = async (
  source: ByteSource,
  pause?: ZstandardFramePause,
  maxSections: number = RUST_WASM_SECTION_BUDGET.default_value,
): Promise<RustWasmSections> => {
  const readSlice = (offset: number, length: number) =>
    readByteSourceSlice(source, offset, length);
  if (source.size < MODULE_HEADER_BYTES)
    throw truncatedInput(WASM_FORMAT, "WebAssembly header is truncated", {
      offset: 0,
      field: "header",
      extent: {
        availableBytes: source.size,
        requiredBytes: MODULE_HEADER_BYTES,
      },
    });
  const header = await readSlice(0, MODULE_HEADER_BYTES);
  if (header.subarray(6, 8).equals(COMPONENT_LAYER))
    throw unsupportedInput(
      WASM_FORMAT,
      "WebAssembly components are unsupported; their embedded core modules are not inspected",
      { offset: 6, field: "layer" },
    );
  if (!header.subarray(4, 8).equals(CORE_MODULE_VERSION))
    throw unsupportedInput(
      WASM_FORMAT,
      "Only version 1 WebAssembly core modules are supported",
      { offset: 4, field: "version" },
    );
  const dependencies: WasmSectionRange[] = [];
  let data: WasmSectionRange | null = null;
  let cursor = 8;
  for (let sections = 0; cursor < source.size; sections += 1) {
    if (
      pause !== undefined &&
      sections > 0 &&
      sections % WASM_YIELD_INTERVAL === 0
    )
      await pause();
    const probe = await readSlice(cursor, WASM_SECTION_HEADER_PROBE_BYTES);
    const id = probe[0]!;
    const size = readU32(probe, 1, probe.length, {
      label: "section size",
      boundary: "file",
      baseOffset: cursor,
    });
    const payloadStart = cursor + size.end;
    const end = payloadStart + size.value;
    if (end > source.size)
      throw truncatedInput(
        WASM_FORMAT,
        "WebAssembly section extends past the end of the file",
        {
          offset: cursor,
          field: "section",
          extent: {
            availableBytes: source.size - cursor,
            requiredBytes: end - cursor,
          },
        },
      );
    if (sections === maxSections)
      throw decodeLimit(
        WASM_FORMAT,
        `WebAssembly module declares more than max_wasm_sections (${String(maxSections)}) sections`,
        { name: "max_wasm_sections", maximum: maxSections },
        { offset: cursor },
      );
    if (id === CUSTOM_SECTION) {
      const nameHeaderLen = Math.min(5, end - payloadStart);
      const nameHeaderEnd = size.end + nameHeaderLen;
      const nameHeader =
        nameHeaderEnd <= probe.length
          ? probe.subarray(size.end, nameHeaderEnd)
          : await readSlice(payloadStart, nameHeaderLen);
      const nameLen = readU32(nameHeader, 0, nameHeader.length, {
        label: "custom section name length",
        boundary: "section",
        baseOffset: payloadStart,
      });
      const nameStart = payloadStart + nameLen.end;
      if (nameLen.value > end - nameStart)
        throw malformedInput(
          WASM_FORMAT,
          "WebAssembly custom section name extends past its section",
          { offset: payloadStart, field: "custom section name" },
        );
      const matches = await isDependencyName(
        readSlice,
        nameStart,
        nameLen.value,
        pause,
      );
      const payload = nameStart + nameLen.value;
      if (matches) {
        dependencies.push({ offset: payload, size: end - payload });
        if (dependencies.length === 2) break;
      }
    } else if (id === DATA_SECTION) {
      if (data !== null)
        throw malformedInput(
          WASM_FORMAT,
          "WebAssembly module declares more than one data section",
          { offset: cursor, field: "data section" },
        );
      data = { offset: payloadStart, size: size.value };
    }
    cursor = end;
  }
  return { dependency_sections: dependencies, data_section: data };
};

const WASM_NAME_CHUNK_BYTES = 64 * 1024;

const invalidNameUtf8 = (offset: number) =>
  malformedInput(
    WASM_FORMAT,
    "WebAssembly custom section name is not valid UTF-8",
    {
      offset,
      field: "custom section name",
    },
  );

const isDependencyName = async (
  readRange: (offset: number, length: number) => Promise<Buffer>,
  offset: number,
  size: number,
  pause: ZstandardFramePause | undefined,
): Promise<boolean> => {
  const decoder =
    size > WASM_NAME_CHUNK_BYTES ? strictUtf8Decoder("preserve") : undefined;
  let at = 0;
  do {
    if (at > 0) await pause?.();
    const length = Math.min(WASM_NAME_CHUNK_BYTES, size - at);
    const bytes = await readRange(offset + at, length);
    if (bytes.length !== length)
      throw truncatedInput(
        WASM_FORMAT,
        "WebAssembly custom section name read ended early",
        {
          offset: offset + at,
          field: "custom section name",
          extent: { availableBytes: bytes.length, requiredBytes: length },
        },
      );
    if (decoder === undefined) {
      if (!isStrictUtf8(bytes)) throw invalidNameUtf8(offset);
      return bytes.equals(DEPENDENCY_SECTION);
    }
    at += length;
    try {
      decoder.decode(bytes, { stream: at < size });
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
      throw invalidNameUtf8(offset);
    }
  } while (at < size);
  return false;
};

const readU32 = (
  bytes: Buffer,
  offset: number,
  end: number,
  {
    label,
    boundary,
    baseOffset,
  }: {
    readonly label: string;
    readonly boundary: "file" | "section";
    readonly baseOffset: number;
  },
): { readonly value: number; readonly end: number } => {
  const read = readLeb128(bytes, offset, end, ULEB32);
  if ("value" in read) return { value: Number(read.value), end: read.next };
  const site = { offset: baseOffset + offset, field: label };
  if (read.failure === "truncated" && boundary === "file") {
    const availableBytes = read.at - offset;
    throw truncatedInput(
      WASM_FORMAT,
      `WebAssembly ${label} extends past the end of the file`,
      {
        ...site,
        extent: { availableBytes, requiredBytes: availableBytes + 1 },
      },
    );
  }
  throw malformedInput(
    WASM_FORMAT,
    read.failure === "truncated"
      ? `WebAssembly ${label} extends past its section`
      : `WebAssembly ${label} does not fit a 32-bit LEB128 integer`,
    site,
  );
};
