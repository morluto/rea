import { err, ok, type Result } from "../result.js";
import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { byteToHex } from "../../kernel/byteToHex.js";
import {
  ARSC_CHUNK_HEADER_BYTES,
  ARSC_CHUNK_TYPE,
  ARSC_HEADER_BYTES,
} from "../arscFormat.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../firmware/regionDecoder.js";
import {
  escapeAttr,
  escapedAttrByteLength,
  FORBIDDEN_XML,
  hexRef,
  renderTypedValue,
  StringPool,
  type ChunkHeader,
} from "./axmlDocument.js";

const CHUNK_STRING_POOL = 0x0001;
const CHUNK_PACKAGE = 0x0200;
const CHUNK_TYPE_SPEC = 0x0202;
const CHUNK_TYPE = 0x0201;
const CHUNK_LIBRARY = 0x0203;
const CHUNK_OVERLAYABLE = 0x0204;
const CHUNK_OVERLAYABLE_POLICY = 0x0205;
const CHUNK_STAGED_ALIAS = 0x0206;

const ENTRY_COMPLEX = 0x0001;
const ENTRY_COMPACT = 0x0008;
const SPEC_PUBLIC = 0x40000000;
const NO_ENTRY = 0xffffffff;

const RES_VALUE_BYTES = 8;
const PACKAGE_HEADER_MIN_BYTES = 284;
const PACKAGE_HEADER_ID_OFFSET_BYTES = 288;
const TYPE_SPEC_HEADER_BYTES = 16;
const TYPE_HEADER_MIN_BYTES = 24;

const TYPE_FLAG_SPARSE = 0x01;
const TYPE_FLAG_OFFSET16 = 0x02;

const ARSC_MAX_FILE_BYTES = 64 * 1024 * 1024;
const ARSC_MAX_PACKAGES = 256;
const ARSC_MAX_STRINGS = 0x100000;
const ARSC_MAX_STRING_BYTES = 64 * 1024 * 1024;
const ARSC_MAX_ENTRIES = 0x100000;
const ARSC_MAX_OUTPUT_BYTES = 96 * 1024 * 1024;

export interface ArscDecodeLimits {
  readonly fileBytes: number;
  readonly packages: number;
  readonly strings: number;
  readonly stringBytes: number;
  readonly entries: number;
  readonly outputBytes: number;
}

export const DEFAULT_ARSC_DECODE_LIMITS: ArscDecodeLimits = {
  fileBytes: ARSC_MAX_FILE_BYTES,
  packages: ARSC_MAX_PACKAGES,
  strings: ARSC_MAX_STRINGS,
  stringBytes: ARSC_MAX_STRING_BYTES,
  entries: ARSC_MAX_ENTRIES,
  outputBytes: ARSC_MAX_OUTPUT_BYTES,
};

const arscRecovery = (parameter: string): string =>
  `Raise it through artifact_limits.arsc.${parameter} on the next call.`;

export interface ArscDocumentImage {
  readonly metadata: {
    readonly package_count: number;
    readonly type_count: number;
    readonly entry_count: number;
    readonly string_count: number;
    readonly declared_size: number;
  };
  readonly xml: Uint8Array;
  readonly terminated: boolean;
  readonly unexamined: boolean;
  readonly limitations: readonly string[];
}

const formatFailure = (message: string): Result<never, RegionDecodeFailure> =>
  err({ kind: "malformed", message });

type ArscLimitField =
  | "file_bytes"
  | "packages"
  | "strings"
  | "string_bytes"
  | "entries"
  | "output_bytes";

const arscLimitFailure = (
  field: ArscLimitField,
  effective: number,
  unit: "bytes" | "count",
  boundary: NonNullable<RegionDecodeFailure["boundary"]>,
  message: string,
  required?: number,
): Result<never, RegionDecodeFailure> =>
  err({
    kind: "limit",
    message,
    boundary,
    readerLimit: {
      parameter: `artifact_limits.arsc.${field}`,
      effective,
      unit,
      ...(required === undefined ? {} : { required }),
    },
  });

const readPackageName = (
  reader: BinaryReader,
  base: number,
): string | undefined => {
  const units: number[] = [];
  for (let i = 0; i < 128; i++) {
    const unit = reader.u16(base + 12 + i * 2);
    if (unit === 0) break;
    units.push(unit);
  }
  try {
    return new TextDecoder("utf-16le", {
      ignoreBOM: true,
      fatal: true,
    }).decode(new Uint16Array(units).buffer as ArrayBuffer);
  } catch {
    return undefined;
  }
};

const unpackLocale = (packed: number, base: number): string =>
  String.fromCharCode(
    base + (packed & 0x1f),
    base + ((packed >> 5) & 0x1f),
    base + ((packed >> 10) & 0x1f),
  );

const readLocaleField = (
  hi: number,
  lo: number,
  packedBase: number,
): string | undefined => {
  if (hi === 0 && lo === 0) return undefined;
  if ((hi & 0x80) !== 0) return unpackLocale((hi << 8) | lo, packedBase);
  return String.fromCharCode(hi, lo);
};

const ORIENTATIONS = ["", "port", "land", "square"] as const;
const TOUCHSCREENS = ["", "notouch", "stylus", "finger"] as const;
const KEYBOARDS = ["", "nokeys", "qwerty", "12key"] as const;
const NAVIGATIONS = ["", "nonav", "dpad", "trackball", "wheel"] as const;
const KEYS_HIDDEN = ["", "keysexposed", "keyshidden", "keyssoft"] as const;
const NAV_HIDDEN = ["", "navexposed", "navhidden"] as const;
const GRAMMATICAL_INFLECTIONS = [
  "",
  "neuter",
  "feminine",
  "masculine",
] as const;
const SCREEN_LAYOUT_SIZES = ["", "small", "normal", "large", "xlarge"] as const;
const UI_MODES = [
  "",
  "normal",
  "desk",
  "car",
  "television",
  "appliance",
  "watch",
  "vrheadset",
] as const;
const SCREEN_ROUNDS = ["", "notround", "round"] as const;
const WIDE_COLOR_GAMUTS = ["", "nowidecg", "widecg"] as const;
const HDR_MODES = ["", "lowdr", "highdr"] as const;

const lookup = (
  table: readonly string[],
  index: number,
  fallback: string,
): string => {
  const entry = table[index];
  return entry !== undefined && entry.length > 0
    ? entry
    : `${fallback}${index}`;
};

const readFixedAscii = (
  bytes: Uint8Array,
  start: number,
  length: number,
): string | undefined => {
  let end = start;
  while (end < start + length && bytes[end] !== 0) end++;
  if (end === start) return undefined;
  let out = "";
  for (let i = start; i < end; i++) {
    const b = bytes[i]!;
    if (b < 0x20 || b > 0x7e) return undefined;
    out += String.fromCharCode(b);
  }
  return out;
};

const hasNonZeroBytes = (
  bytes: Uint8Array,
  start: number,
  end: number,
): boolean => {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return true;
  }
  return false;
};

const hexSlice = (bytes: Uint8Array, start: number, end: number): string => {
  let out = "";
  for (let i = start; i < end; i++) out += byteToHex(bytes[i]!);
  return out;
};

const renderExtendedConfig = (
  bytes: Uint8Array,
  base: number,
  size: number,
  parts: string[],
  maxBytes: number,
): boolean => {
  const before = parts.length;
  if (size >= 40) {
    const script = readFixedAscii(bytes, base + 36, 4);
    if (script !== undefined) parts.push(`script-${script}`);
    else if (hasNonZeroBytes(bytes, base + 36, base + 40))
      parts.push(`raw36-${hexSlice(bytes, base + 36, base + 40)}`);
  }
  if (size >= 48) {
    const variant = readFixedAscii(bytes, base + 40, 8);
    if (variant !== undefined) parts.push(`variant-${variant}`);
    else if (hasNonZeroBytes(bytes, base + 40, base + 48))
      parts.push(`raw40-${hexSlice(bytes, base + 40, base + 48)}`);
  }
  if (size >= 49) {
    const layout2 = bytes[base + 48]!;
    if ((layout2 & 0x03) !== 0)
      parts.push(lookup(SCREEN_ROUNDS, layout2 & 0x03, "round"));
    if ((layout2 & 0xfc) !== 0)
      parts.push(`layout2x${byteToHex(layout2 & 0xfc)}`);
  }
  if (size >= 50) {
    const colorMode = bytes[base + 49]!;
    if ((colorMode & 0x03) !== 0)
      parts.push(lookup(WIDE_COLOR_GAMUTS, colorMode & 0x03, "widecg"));
    if ((colorMode & 0x0c) !== 0)
      parts.push(lookup(HDR_MODES, (colorMode >> 2) & 0x03, "hdr"));
    if ((colorMode & 0xf0) !== 0)
      parts.push(`colorx${byteToHex(colorMode & 0xf0)}`);
  }
  if (size >= 52 && hasNonZeroBytes(bytes, base + 50, base + 52))
    parts.push(`raw50-${hexSlice(bytes, base + 50, base + 52)}`);
  if (size >= 60) {
    const numbering = readFixedAscii(bytes, base + 52, 8);
    if (numbering !== undefined) parts.push(`u-nu-${numbering}`);
    else if (hasNonZeroBytes(bytes, base + 52, base + 60))
      parts.push(`raw52-${hexSlice(bytes, base + 52, base + 60)}`);
  }
  const tailStart =
    size >= 60
      ? 60
      : size >= 52
        ? 52
        : size >= 50
          ? 50
          : size >= 49
            ? 49
            : size >= 48
              ? 48
              : size >= 40
                ? 40
                : 36;
  if (
    size > tailStart &&
    hasNonZeroBytes(bytes, base + tailStart, base + size)
  ) {
    let used = 0;
    for (let i = 0; i < parts.length; i++)
      used += parts[i]!.length + (i === 0 ? 0 : 1);
    const tag = `raw${tailStart}-`;
    const needed =
      used + (parts.length > 0 ? 1 : 0) + tag.length + (size - tailStart) * 2;
    if (needed > maxBytes) return false;
    parts.push(`${tag}${hexSlice(bytes, base + tailStart, base + size)}`);
  }
  if (parts.length === before) parts.push(`fields${size}`);
  return true;
};

const renderConfig = (
  reader: BinaryReader,
  base: number,
  size: number,
  maxBytes: number,
): string | undefined => {
  const parts: string[] = [];
  if (size >= 8) {
    const mcc = reader.u16(base + 4);
    const mnc = reader.u16(base + 6);
    if (mcc !== 0) parts.push(`mcc${mcc}`);
    if (mnc !== 0) parts.push(`mnc${mnc}`);
  }
  if (size >= 12) {
    const language = readLocaleField(
      reader.bytes[base + 8]!,
      reader.bytes[base + 9]!,
      0x61,
    );
    const region = readLocaleField(
      reader.bytes[base + 10]!,
      reader.bytes[base + 11]!,
      0x30,
    );
    if (language !== undefined)
      parts.push(region === undefined ? language : `${language}-r${region}`);
    else if (region !== undefined) parts.push(`r${region}`);
  }
  if (size >= 16) {
    const orientation = reader.bytes[base + 12]!;
    const touchscreen = reader.bytes[base + 13]!;
    const density = reader.u16(base + 14);
    if (orientation !== 0)
      parts.push(lookup(ORIENTATIONS, orientation, "orientation"));
    if (touchscreen !== 0)
      parts.push(lookup(TOUCHSCREENS, touchscreen, "touch"));
    if (density === 0xffff) parts.push("nodpi");
    else if (density === 0xfffe) parts.push("anydpi");
    else if (density !== 0) parts.push(`${density}dpi`);
  }
  if (size >= 20) {
    const keyboard = reader.bytes[base + 16]!;
    const navigation = reader.bytes[base + 17]!;
    const inputFlags = reader.bytes[base + 18]!;
    const grammatical = reader.bytes[base + 19]!;
    if (keyboard !== 0) parts.push(lookup(KEYBOARDS, keyboard, "kbd"));
    if (navigation !== 0) parts.push(lookup(NAVIGATIONS, navigation, "nav"));
    if ((inputFlags & 0x03) !== 0)
      parts.push(lookup(KEYS_HIDDEN, inputFlags & 0x03, "keyshidden"));
    if ((inputFlags & 0x0c) !== 0)
      parts.push(lookup(NAV_HIDDEN, (inputFlags >> 2) & 0x03, "navhidden"));
    if ((inputFlags & 0xf0) !== 0)
      parts.push(`inputx${byteToHex(inputFlags & 0xf0)}`);
    if (grammatical !== 0)
      parts.push(lookup(GRAMMATICAL_INFLECTIONS, grammatical, "grammatical"));
  }
  if (size >= 24) {
    const width = reader.u16(base + 20);
    const height = reader.u16(base + 22);
    if (width !== 0 || height !== 0) parts.push(`${width}x${height}`);
  }
  if (size >= 28) {
    const sdk = reader.u16(base + 24);
    const minor = reader.u16(base + 26);
    if (sdk !== 0) parts.push(minor !== 0 ? `v${sdk}.${minor}` : `v${sdk}`);
  }
  if (size >= 32) {
    const layout = reader.bytes[base + 28]!;
    const uiMode = reader.bytes[base + 29]!;
    const smallestWidth = reader.u16(base + 30);
    if ((layout & 0x0f) !== 0)
      parts.push(lookup(SCREEN_LAYOUT_SIZES, layout & 0x0f, "size"));
    const screenLong = layout & 0x30;
    if (screenLong === 0x10) parts.push("notlong");
    else if (screenLong === 0x20) parts.push("long");
    else if (screenLong !== 0) parts.push(`long${screenLong >> 4}`);
    const layoutDir = layout & 0xc0;
    if (layoutDir === 0x40) parts.push("ldltr");
    else if (layoutDir === 0x80) parts.push("ldrtl");
    else if (layoutDir !== 0) parts.push(`ld${layoutDir >> 6}`);
    if ((uiMode & 0x0f) !== 0)
      parts.push(lookup(UI_MODES, uiMode & 0x0f, "uimode"));
    const night = uiMode & 0x30;
    if (night === 0x10) parts.push("notnight");
    else if (night === 0x20) parts.push("night");
    else if (night !== 0) parts.push(`night${night >> 4}`);
    if ((uiMode & 0xc0) !== 0) parts.push(`uimodex${byteToHex(uiMode & 0xc0)}`);
    if (smallestWidth !== 0) parts.push(`sw${smallestWidth}dp`);
  }
  if (size >= 36) {
    const widthDp = reader.u16(base + 32);
    const heightDp = reader.u16(base + 34);
    if (widthDp !== 0) parts.push(`w${widthDp}dp`);
    if (heightDp !== 0) parts.push(`h${heightDp}dp`);
  }
  if (
    size > 36 &&
    !renderExtendedConfig(reader.bytes, base, size, parts, maxBytes)
  )
    return undefined;
  let total = 0;
  for (let i = 0; i < parts.length; i++)
    total += parts[i]!.length + (i === 0 ? 0 : 1);
  if (parts.length === 0) return 7 <= maxBytes ? "default" : undefined;
  if (total > maxBytes) return undefined;
  return parts.join("-");
};

class BufferedArscDecoder implements RegionDecoder<ArscDocumentImage> {
  #chunks: Uint8Array[] = [];
  #inputBudget: Budget;

  constructor(
    private readonly fileBytes: number,
    private readonly limits: ArscDecodeLimits,
  ) {
    this.#inputBudget = new Budget(limits.fileBytes);
  }

  write(chunk: Uint8Array): Result<void, RegionDecodeFailure> {
    if (!this.#inputBudget.tryCharge(chunk.length))
      return arscLimitFailure(
        "file_bytes",
        this.limits.fileBytes,
        "bytes",
        "file-size",
        `arsc input exceeds the ${this.limits.fileBytes}-byte bound. ` +
          arscRecovery("file_bytes"),
      );
    this.#chunks.push(chunk.slice());
    return ok(undefined);
  }

  finish(): Result<ArscDocumentImage, RegionDecodeFailure> {
    const bytes = new Uint8Array(this.#inputBudget.used);
    let at = 0;
    for (const part of this.#chunks) {
      bytes.set(part, at);
      at += part.length;
    }
    this.#chunks = [];
    const limits = this.limits;
    if (bytes.length < ARSC_HEADER_BYTES)
      return formatFailure("arsc table is shorter than the 12-byte header");
    const reader = new BinaryReader(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
      true,
      "arsc",
    );
    if (reader.u16(0) !== ARSC_CHUNK_TYPE)
      return formatFailure("missing RES_TABLE_TYPE header");
    const headerSize = reader.u16(2);
    if (headerSize < ARSC_HEADER_BYTES)
      return formatFailure(
        `table header ${headerSize} is below the fixed 12 bytes`,
      );
    const declaredSize = reader.u32(4);
    const declaredPackages = reader.u32(8);
    if (declaredSize < headerSize)
      return formatFailure(
        `declared size ${declaredSize} is below the table header`,
      );
    if (declaredPackages > limits.packages)
      return arscLimitFailure(
        "packages",
        limits.packages,
        "count",
        "capacity",
        `table declares ${declaredPackages} packages above the ${limits.packages} bound. ` +
          arscRecovery("packages"),
        declaredPackages,
      );
    const limitations: string[] = [];
    let documentEnd = declaredSize;
    if (declaredSize > bytes.length) {
      limitations.push(
        `table declares ${declaredSize} bytes; only ${bytes.length} were admitted`,
      );
      documentEnd = bytes.length;
    }

    const readChunk = (
      at: number,
      end: number,
    ): Result<ChunkHeader, RegionDecodeFailure> => {
      if (at + ARSC_CHUNK_HEADER_BYTES > end)
        return formatFailure(`chunk header at ${at} is truncated`);
      const type = reader.u16(at);
      const chunkHeaderSize = reader.u16(at + 2);
      const size = reader.u32(at + 4);
      if (chunkHeaderSize < ARSC_CHUNK_HEADER_BYTES || size < chunkHeaderSize)
        return formatFailure(
          `chunk 0x${type.toString(16)} at ${at} has impossible header ${chunkHeaderSize}/size ${size}`,
        );
      if (at + size > end)
        return formatFailure(
          `chunk 0x${type.toString(16)} at ${at} extends past its enclosing extent`,
        );
      return ok({ type, headerSize: chunkHeaderSize, size });
    };

    const out: Uint8Array[] = [];
    const outputBudget = new Budget(limits.outputBytes);
    const encoder = new TextEncoder();
    const emit = (text: string): boolean => {
      const encoded = encoder.encode(text);
      if (!outputBudget.tryCharge(encoded.length)) return false;
      out.push(encoded);
      return true;
    };
    const emitOrLimit = (
      text: string,
    ): Result<never, RegionDecodeFailure> | undefined =>
      emit(text)
        ? undefined
        : arscLimitFailure(
            "output_bytes",
            limits.outputBytes,
            "bytes",
            "capacity",
            `projected output exceeds the ${limits.outputBytes}-byte bound. ` +
              arscRecovery("output_bytes"),
          );
    const emitXml = (
      parts: readonly (string | { attr: string })[],
    ): Result<never, RegionDecodeFailure> | undefined => {
      let bytes = 0;
      for (const part of parts)
        bytes +=
          typeof part === "string"
            ? part.length
            : escapedAttrByteLength(part.attr);
      if (!outputBudget.tryCharge(bytes))
        return arscLimitFailure(
          "output_bytes",
          limits.outputBytes,
          "bytes",
          "capacity",
          `projected output exceeds the ${limits.outputBytes}-byte bound. ` +
            arscRecovery("output_bytes"),
        );
      let text = "";
      for (const part of parts)
        text += typeof part === "string" ? part : escapeAttr(part.attr);
      out.push(encoder.encode(text));
      return undefined;
    };

    let packageCount = 0;
    let typeCount = 0;
    let entryCount = 0;
    let skippedChunks = 0;
    let packageGapBytes = 0;
    let unrenderedValues = 0;
    let globalPool: StringPool | undefined;

    const emitType = (
      base: number,
      header: ChunkHeader,
      typeStrings: StringPool,
      keyStrings: StringPool,
      packageId: number,
      typeIdOffset: number,
      specFlags: readonly number[] | undefined,
    ): Result<never, RegionDecodeFailure> | undefined => {
      if (header.headerSize < TYPE_HEADER_MIN_BYTES)
        return formatFailure(
          `type chunk header ${header.headerSize} is below the fixed 24 bytes`,
        );
      const typeId = reader.bytes[base + 8]!;
      const flags = reader.bytes[base + 9]!;
      const count = reader.u32(base + 12);
      const entriesStart = reader.u32(base + 16);
      const configSize = reader.u32(base + 20);
      if (configSize < 4 || 20 + configSize > header.headerSize)
        return formatFailure(
          `type config ${configSize} exceeds the chunk header ${header.headerSize}`,
        );
      const sparse = (flags & TYPE_FLAG_SPARSE) !== 0;
      const offset16 = (flags & TYPE_FLAG_OFFSET16) !== 0;
      if (sparse && offset16)
        return formatFailure(
          `type ${typeId} combines the sparse and offset16 layouts`,
        );
      if (entriesStart < header.headerSize || entriesStart > header.size)
        return formatFailure(
          `type entries start ${entriesStart} lies outside the chunk`,
        );
      const slotBytes = offset16 ? 2 : 4;
      if (header.headerSize + count * slotBytes > entriesStart)
        return formatFailure(
          `type ${typeId} declares ${count} entry offsets past the table end`,
        );
      if (count > limits.entries)
        return arscLimitFailure(
          "entries",
          limits.entries,
          "count",
          "capacity",
          `type ${typeId} declares ${count} entries above the ${limits.entries} bound. ` +
            arscRecovery("entries"),
          count,
        );
      if (typeId + typeIdOffset > 0xff)
        return formatFailure(
          `type ${typeId} with id offset ${typeIdOffset} escapes the 8-bit type field`,
        );
      if (count > 0x10000)
        return formatFailure(
          `type ${typeId} declares ${count} entries past the 16-bit index field`,
        );
      const typeName = typeStrings.get(typeId - 1);
      if (typeName === undefined || typeName === null)
        return formatFailure(
          `type ${typeId} has no name in the package type pool`,
        );
      const typePrefix = `    <type id="${hexRef(typeId + typeIdOffset)}" name="`;
      const fixedTypeBytes =
        typePrefix.length +
        escapedAttrByteLength(typeName) +
        '" config="'.length +
        '">\n'.length;
      if (fixedTypeBytes > outputBudget.remaining)
        return arscLimitFailure(
          "output_bytes",
          limits.outputBytes,
          "bytes",
          "capacity",
          `projected output exceeds the ${limits.outputBytes}-byte bound. ` +
            arscRecovery("output_bytes"),
        );
      const config = renderConfig(
        reader,
        base + 20,
        configSize,
        outputBudget.remaining - fixedTypeBytes,
      );
      if (config === undefined)
        return arscLimitFailure(
          "output_bytes",
          limits.outputBytes,
          "bytes",
          "capacity",
          `projected output exceeds the ${limits.outputBytes}-byte bound. ` +
            arscRecovery("output_bytes"),
        );
      const failing = emitXml([
        typePrefix,
        { attr: typeName },
        `" config="`,
        { attr: config },
        `">\n`,
      ]);
      if (failing !== undefined) return failing;
      const entriesBase = base + entriesStart;
      const slotAt = (i: number): { index: number; rel: number } => {
        const at = base + header.headerSize + i * slotBytes;
        if (sparse) {
          const index = reader.u16(at);
          const offset = reader.u16(at + 2);
          return {
            index,
            rel: offset === 0xffff ? NO_ENTRY : offset * 4,
          };
        }
        if (offset16) {
          const slot = reader.u16(at);
          return {
            index: i,
            rel: slot === 0xffff ? NO_ENTRY : slot * 4,
          };
        }
        return { index: i, rel: reader.u32(at) };
      };
      for (let i = 0; i < count; i++) {
        const { index, rel } = slotAt(i);
        if (rel === NO_ENTRY) continue;
        const entryBase = entriesBase + rel;
        if (rel + 8 > header.size - entriesStart)
          return formatFailure(
            `entry ${index} of type ${typeId} lies outside the entry block`,
          );
        const entryFlags = reader.u16(entryBase + 2);
        if ((entryFlags & ENTRY_COMPACT) !== 0) {
          if ((entryFlags & ENTRY_COMPLEX) !== 0)
            return formatFailure(
              `entry ${index} of type ${typeId} combines compact and complex flags`,
            );
          const keyIndex = reader.u16(entryBase);
          const valueType = entryFlags >>> 8;
          const valueData = reader.u32(entryBase + 4);
          const name = keyStrings.get(keyIndex);
          if (name === undefined || name === null)
            return formatFailure(
              `entry ${index} of type ${typeId} has no key in the package key pool`,
            );
          const id =
            (packageId << 24) | ((typeId + typeIdOffset) << 16) | index;
          const rendered = globalPool
            ? renderTypedValue(valueType, valueData, globalPool)
            : undefined;
          const parts: (string | { attr: string })[] = [
            `      <entry id="${hexRef(id)}" name="`,
            { attr: name },
            '"',
          ];
          if ((specFlags?.[index] ?? 0) & SPEC_PUBLIC)
            parts.push(' public="true"');
          if (rendered === undefined) {
            unrenderedValues += 1;
            parts.push(
              ` value="${hexRef(valueData)}"`,
              ` type="0x${byteToHex(valueType)}"`,
            );
          } else {
            parts.push(' value="', { attr: rendered }, '"');
          }
          parts.push("/>\n");
          entryCount += 1;
          if (entryCount > limits.entries)
            return arscLimitFailure(
              "entries",
              limits.entries,
              "count",
              "capacity",
              `table projects more than the ${limits.entries}-entry bound. ` +
                arscRecovery("entries"),
            );
          const inner = emitXml(parts);
          if (inner !== undefined) return inner;
          continue;
        }
        const entrySize = reader.u16(entryBase);
        if (entryBase + entrySize > base + header.size)
          return formatFailure(
            `entry ${index} of type ${typeId} extends past the chunk end`,
          );
        const keyIndex = reader.u32(entryBase + 4);
        if (entrySize < RES_VALUE_BYTES)
          return formatFailure(
            `entry ${index} of type ${typeId} is shorter than 8 bytes`,
          );
        const name = keyStrings.get(keyIndex);
        if (name === undefined || name === null)
          return formatFailure(
            `entry ${index} of type ${typeId} has no key in the package key pool`,
          );
        const id = (packageId << 24) | ((typeId + typeIdOffset) << 16) | index;
        const parts: (string | { attr: string })[] = [
          `      <entry id="${hexRef(id)}" name="`,
          { attr: name },
          '"',
        ];
        if ((specFlags?.[index] ?? 0) & SPEC_PUBLIC)
          parts.push(' public="true"');
        entryCount += 1;
        if (entryCount > limits.entries)
          return arscLimitFailure(
            "entries",
            limits.entries,
            "count",
            "capacity",
            `table projects more than the ${limits.entries}-entry bound. ` +
              arscRecovery("entries"),
          );
        if ((entryFlags & ENTRY_COMPLEX) === 0) {
          const valueAt = entryBase + entrySize;
          if (valueAt + RES_VALUE_BYTES > base + header.size)
            return formatFailure(
              `entry ${index} of type ${typeId} carries a truncated value`,
            );
          if (
            reader.u16(valueAt) !== RES_VALUE_BYTES ||
            reader.bytes[valueAt + 2] !== 0
          )
            return formatFailure(
              `entry ${index} of type ${typeId} carries an invalid Res_value header`,
            );
          const valueType = reader.bytes[valueAt + 3]!;
          const valueData = reader.u32(valueAt + 4);
          const rendered = globalPool
            ? renderTypedValue(valueType, valueData, globalPool)
            : undefined;
          if (rendered === undefined) {
            unrenderedValues += 1;
            parts.push(
              ` value="${hexRef(valueData)}"`,
              ` type="0x${byteToHex(valueType)}"`,
            );
          } else {
            parts.push(' value="', { attr: rendered }, '"');
          }
          parts.push("/>\n");
          const inner = emitXml(parts);
          if (inner !== undefined) return inner;
          continue;
        }
        if (entrySize < 16)
          return formatFailure(
            `complex entry ${index} of type ${typeId} lacks the map header`,
          );
        const parent = reader.u32(entryBase + 8);
        const mapCount = reader.u32(entryBase + 12);
        if (entryBase + entrySize + mapCount * 12 > base + header.size)
          return formatFailure(
            `complex entry ${index} of type ${typeId} declares ${mapCount} items past the chunk end`,
          );
        if (parent !== 0) parts.push(` parent="${hexRef(parent)}"`);
        parts.push(">\n");
        const open = emitXml(parts);
        if (open !== undefined) return open;
        for (let m = 0; m < mapCount; m++) {
          const mapBase = entryBase + entrySize + m * 12;
          const mapName = reader.u32(mapBase);
          if (
            reader.u16(mapBase + 4) !== RES_VALUE_BYTES ||
            reader.bytes[mapBase + 6] !== 0
          )
            return formatFailure(
              `item ${m} of complex entry ${index} in type ${typeId} carries an invalid Res_value header`,
            );
          const valueType = reader.bytes[mapBase + 7]!;
          const valueData = reader.u32(mapBase + 8);
          const rendered = globalPool
            ? renderTypedValue(valueType, valueData, globalPool)
            : undefined;
          const itemParts: (string | { attr: string })[] = [
            `        <item name="@${hexRef(mapName)}"`,
          ];
          if (rendered === undefined) {
            unrenderedValues += 1;
            itemParts.push(
              ` value="${hexRef(valueData)}"`,
              ` type="0x${byteToHex(valueType)}"`,
            );
          } else {
            itemParts.push(' value="', { attr: rendered }, '"');
          }
          itemParts.push("/>\n");
          const item = emitXml(itemParts);
          if (item !== undefined) return item;
        }
        const close = emitOrLimit("      </entry>\n");
        if (close !== undefined) return close;
      }
      return emitOrLimit("    </type>\n");
    };

    if (!emit("<resources>\n"))
      return arscLimitFailure(
        "output_bytes",
        limits.outputBytes,
        "bytes",
        "capacity",
        `projected output exceeds the ${limits.outputBytes}-byte bound. ` +
          arscRecovery("output_bytes"),
      );
    let cursor = headerSize;
    while (cursor < documentEnd) {
      const header = readChunk(cursor, documentEnd);
      if (!header.ok) return header;
      const h = header.value;
      if (h.type === CHUNK_STRING_POOL) {
        if (globalPool !== undefined || packageCount > 0)
          return formatFailure(
            `unexpected string pool at ${cursor} inside the table body`,
          );
        const pool = StringPool.parse(reader, cursor, h, documentEnd, {
          maxStrings: limits.strings,
          maxStringBytes: limits.stringBytes,
          requireXmlChars: true,
          stringsParameter: "artifact_limits.arsc.strings",
          stringBytesParameter: "artifact_limits.arsc.string_bytes",
        });
        if (!pool.ok) return pool;
        globalPool = pool.value;
      } else if (h.type === CHUNK_PACKAGE) {
        if (h.headerSize < PACKAGE_HEADER_MIN_BYTES)
          return formatFailure(
            `package header ${h.headerSize} is below the fixed ${PACKAGE_HEADER_MIN_BYTES} bytes`,
          );
        if (globalPool === undefined)
          return formatFailure("a package precedes the global string pool");
        const packageName = readPackageName(reader, cursor);
        if (packageName === undefined || FORBIDDEN_XML.test(packageName))
          return formatFailure(
            "package name contains characters XML cannot represent",
          );
        const packageEmitted = emitXml([
          `  <package id="${hexRef(reader.u32(cursor + 8))}" name="`,
          { attr: packageName },
          `">\n`,
        ]);
        if (packageEmitted !== undefined) return packageEmitted;
        const packageEnd = cursor + h.size;
        const typeStringsAt = reader.u32(cursor + 268);
        const keyStringsAt = reader.u32(cursor + 276);
        const typeIdOffset =
          h.headerSize >= PACKAGE_HEADER_ID_OFFSET_BYTES
            ? reader.u32(cursor + 284)
            : 0;
        const packageId = reader.u32(cursor + 8);
        if (packageId > 0xff)
          return formatFailure(
            `package id ${packageId} exceeds the one-byte id space`,
          );
        if (typeStringsAt < h.headerSize || keyStringsAt < h.headerSize)
          return formatFailure(
            "package string pool offsets point inside the package header",
          );
        const typePoolHeader = readChunk(cursor + typeStringsAt, packageEnd);
        if (!typePoolHeader.ok) return typePoolHeader;
        const keyPoolHeader = readChunk(cursor + keyStringsAt, packageEnd);
        if (!keyPoolHeader.ok) return keyPoolHeader;
        if (
          typePoolHeader.value.type !== CHUNK_STRING_POOL ||
          keyPoolHeader.value.type !== CHUNK_STRING_POOL
        )
          return formatFailure(
            "package type/key string offsets do not lead to string pools",
          );
        const typeStrings = StringPool.parse(
          reader,
          cursor + typeStringsAt,
          typePoolHeader.value,
          packageEnd,
          {
            maxStrings: limits.strings,
            maxStringBytes: limits.stringBytes,
            requireXmlChars: true,
            stringsParameter: "artifact_limits.arsc.strings",
            stringBytesParameter: "artifact_limits.arsc.string_bytes",
          },
        );
        if (!typeStrings.ok) return typeStrings;
        const keyStrings = StringPool.parse(
          reader,
          cursor + keyStringsAt,
          keyPoolHeader.value,
          packageEnd,
          {
            maxStrings: limits.strings,
            maxStringBytes: limits.stringBytes,
            requireXmlChars: true,
            stringsParameter: "artifact_limits.arsc.strings",
            stringBytesParameter: "artifact_limits.arsc.string_bytes",
          },
        );
        if (!keyStrings.ok) return keyStrings;
        const firstPoolAt = Math.min(typeStringsAt, keyStringsAt);
        const firstPool =
          typeStringsAt <= keyStringsAt ? typePoolHeader : keyPoolHeader;
        const firstPoolEnd = firstPoolAt + firstPool.value.size;
        const secondPoolAt = Math.max(typeStringsAt, keyStringsAt);
        if (firstPoolAt > h.headerSize)
          packageGapBytes += firstPoolAt - h.headerSize;
        if (firstPoolEnd < secondPoolAt)
          packageGapBytes += secondPoolAt - firstPoolEnd;
        if (firstPoolEnd > secondPoolAt && secondPoolAt !== firstPoolAt)
          return formatFailure(
            "package type/key string pools overlap each other",
          );
        let inner = cursor + secondPoolAt;
        const last =
          inner === cursor + typeStringsAt ? typePoolHeader : keyPoolHeader;
        inner += last.value.size;
        const specs = new Map<number, readonly number[]>();
        while (inner < packageEnd) {
          const sub = readChunk(inner, packageEnd);
          if (!sub.ok) return sub;
          const s = sub.value;
          if (s.type === CHUNK_TYPE_SPEC) {
            if (s.headerSize < TYPE_SPEC_HEADER_BYTES)
              return formatFailure(
                `type spec header ${s.headerSize} is below the fixed ${TYPE_SPEC_HEADER_BYTES} bytes`,
              );
            const specId = reader.bytes[inner + 8]!;
            const specCount = reader.u32(inner + 12);
            if (specCount > limits.entries)
              return arscLimitFailure(
                "entries",
                limits.entries,
                "count",
                "capacity",
                `type spec ${specId} declares ${specCount} flags above the ${limits.entries} bound. ` +
                  arscRecovery("entries"),
                specCount,
              );
            if (s.headerSize + specCount * 4 > s.size)
              return formatFailure(
                `type spec ${specId} declares ${specCount} flags past the chunk end`,
              );
            const flags: number[] = new Array(specCount);
            for (let i = 0; i < specCount; i++)
              flags[i] = reader.u32(inner + s.headerSize + i * 4);
            specs.set(specId, flags);
          } else if (s.type === CHUNK_TYPE) {
            const emitted = emitType(
              inner,
              s,
              typeStrings.value,
              keyStrings.value,
              packageId,
              typeIdOffset,
              specs.get(reader.bytes[inner + 8]!),
            );
            if (emitted !== undefined) return emitted;
            typeCount += 1;
          } else if (
            s.type === CHUNK_LIBRARY ||
            s.type === CHUNK_OVERLAYABLE ||
            s.type === CHUNK_OVERLAYABLE_POLICY ||
            s.type === CHUNK_STAGED_ALIAS
          ) {
            skippedChunks += 1;
          } else {
            return formatFailure(
              `unexpected chunk 0x${s.type.toString(16)} at ${inner} inside the package`,
            );
          }
          inner += s.size;
        }
        const closePackage = emitOrLimit("  </package>\n");
        if (closePackage !== undefined) return closePackage;
        packageCount += 1;
        if (packageCount > limits.packages)
          return arscLimitFailure(
            "packages",
            limits.packages,
            "count",
            "capacity",
            `table walks more than the ${limits.packages}-package bound. ` +
              arscRecovery("packages"),
          );
      } else {
        return formatFailure(
          `unexpected chunk 0x${h.type.toString(16)} at ${cursor} in the table`,
        );
      }
      cursor += h.size;
    }
    if (globalPool === undefined)
      return formatFailure("the table declares no global string pool");
    if (packageCount === 0)
      return formatFailure("the table declares no packages");
    if (packageCount !== declaredPackages)
      limitations.push(
        `table declares ${declaredPackages} packages; ${packageCount} were walked`,
      );
    if (documentEnd < bytes.length)
      limitations.push(
        `${bytes.length - documentEnd} trailing bytes past the declared table size were not examined`,
      );
    if (skippedChunks !== 0)
      limitations.push(
        `${skippedChunks} library/overlay/staged-alias chunks were walked but not projected`,
      );
    if (packageGapBytes !== 0)
      limitations.push(
        `${packageGapBytes} package-body bytes before or between the string pools were not examined`,
      );
    if (unrenderedValues !== 0)
      limitations.push(
        `${unrenderedValues} values carried an unrenderable type or a missing global string`,
      );

    if (!emit("</resources>\n"))
      return arscLimitFailure(
        "output_bytes",
        limits.outputBytes,
        "bytes",
        "capacity",
        `projected output exceeds the ${limits.outputBytes}-byte bound. ` +
          arscRecovery("output_bytes"),
      );
    const xml = new Uint8Array(outputBudget.used);
    let offset = 0;
    for (const part of out) {
      xml.set(part, offset);
      offset += part.length;
    }
    return ok({
      metadata: {
        package_count: packageCount,
        type_count: typeCount,
        entry_count: entryCount,
        string_count: globalPool.count,
        declared_size: declaredSize,
      },
      xml,
      terminated: cursor === documentEnd && documentEnd === declaredSize,
      unexamined:
        skippedChunks !== 0 ||
        packageGapBytes !== 0 ||
        bytes.length > declaredSize,
      limitations,
    });
  }
}

export const createArscDecoder = (
  fileBytes: number,
  limits: ArscDecodeLimits = DEFAULT_ARSC_DECODE_LIMITS,
): Result<RegionDecoder<ArscDocumentImage>, RegionDecodeFailure> => {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 0)
    return err({ kind: "malformed", message: "invalid file size" });
  if (fileBytes > limits.fileBytes)
    return arscLimitFailure(
      "file_bytes",
      limits.fileBytes,
      "bytes",
      "file-size",
      `arsc file ${fileBytes} exceeds the ${limits.fileBytes}-byte bound. ` +
        arscRecovery("file_bytes"),
      fileBytes,
    );
  return ok(new BufferedArscDecoder(fileBytes, limits));
};
