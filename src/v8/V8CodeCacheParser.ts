import { createHash } from "node:crypto";
import {
  MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES,
  V8_CODE_CACHE_COMPILE_FUNCTION_BIT,
  V8_CODE_CACHE_LEGACY_MODULE_BIT,
  V8_CODE_CACHE_MODULE_BIT,
  V8_CODE_CACHE_HEADER_BYTES,
  V8_CODE_CACHE_LEGACY_HEADER_BYTES,
  V8_CODE_CACHE_MAX_HEADER_BYTES,
  V8_CODE_CACHE_MIN_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES,
  V8_CODE_CACHE_MAGIC_HIGH,
  V8_CODE_CACHE_SOURCE_HASH_HEADER_BYTES,
  V8_CODE_CACHE_SOURCE_LENGTH_MASK,
  V8_CODE_CACHE_TRUSTED_HEADER_BYTES,
  type V8CodeCache,
} from "../domain/v8/v8CodeCache.js";
import type { V8CodeCacheInputBudget } from "../domain/v8/v8CodeCacheBudget.js";
import { V8_CODE_CACHE_FORMAT } from "./V8CodeCache.errors.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { readAdmittedRange } from "../resources/index.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import type { PrefixedByteSource } from "../domain/byteSource.js";
import { isPrintableAsciiOrTab } from "../domain/printableAscii.js";

const unsupported = (message: string): never => {
  throw unsupportedInput(V8_CODE_CACHE_FORMAT, message);
};
const malformed = (message: string): never => {
  throw malformedInput(V8_CODE_CACHE_FORMAT, message);
};
const truncatedHeader = (availableBytes: number): never => {
  throw truncatedInput(
    V8_CODE_CACHE_FORMAT,
    `Selected file is shorter than the ${String(V8_CODE_CACHE_MIN_HEADER_BYTES)}-byte V8 code cache header.`,
    {
      offset: 0,
      field: "header",
      extent: {
        availableBytes,
        requiredBytes: V8_CODE_CACHE_MIN_HEADER_BYTES,
      },
    },
  );
};

interface HeaderRole {
  readonly role: string;
  readonly status: V8CodeCache["header"]["fields"][number]["status"];
}

const MAGIC: HeaderRole = { role: "magic", status: "confirmed" };
const VERSION_HASH: HeaderRole = { role: "version_hash", status: "inferred" };
const FLAG_HASH: HeaderRole = { role: "flag_hash", status: "inferred" };
const BUILD_CONSTANT: HeaderRole = {
  role: "build_constant",
  status: "inferred",
};
const PAYLOAD_LENGTH: HeaderRole = {
  role: "payload_length",
  status: "confirmed",
};
const TRUSTED_PAYLOAD_LENGTH: HeaderRole = {
  role: "trusted_payload_length",
  status: "inferred",
};
const RESERVED: HeaderRole = { role: "reserved", status: "unconfirmed" };
const SOURCE_LENGTH: HeaderRole = {
  role: "source_length",
  status: "confirmed",
};
const SOURCE_HASH: HeaderRole = { role: "source_hash", status: "confirmed" };

const SOURCE_FIELD_WORDS = 8;
const SOURCE_HASH_FIELD = Array.from(
  { length: SOURCE_FIELD_WORDS },
  () => SOURCE_HASH,
);
const WIDE_SOURCE_LENGTH_FIELD = [
  SOURCE_LENGTH,
  ...Array.from({ length: SOURCE_FIELD_WORDS - 1 }, () => RESERVED),
];

interface HeaderLayout {
  readonly name: string;
  readonly headerSizes: readonly number[];
  readonly roles: readonly HeaderRole[];
}

const LEGACY_LAYOUT: HeaderLayout = {
  name: "six-word",
  headerSizes: [V8_CODE_CACHE_LEGACY_HEADER_BYTES],
  roles: [
    MAGIC,
    VERSION_HASH,
    { ...SOURCE_LENGTH, status: "inferred" },
    FLAG_HASH,
    PAYLOAD_LENGTH,
    RESERVED,
  ],
};

const HEADER_LAYOUTS: readonly HeaderLayout[] = [
  {
    name: "seven-word",
    headerSizes: [
      V8_CODE_CACHE_NARROW_HEADER_BYTES,
      V8_CODE_CACHE_HEADER_BYTES,
    ],
    roles: [
      MAGIC,
      VERSION_HASH,
      SOURCE_LENGTH,
      FLAG_HASH,
      BUILD_CONSTANT,
      PAYLOAD_LENGTH,
      RESERVED,
      RESERVED,
    ],
  },
  LEGACY_LAYOUT,
  {
    name: "wide-source",
    headerSizes: [V8_CODE_CACHE_SOURCE_HASH_HEADER_BYTES],
    roles: [
      MAGIC,
      VERSION_HASH,
      ...SOURCE_HASH_FIELD,
      FLAG_HASH,
      BUILD_CONSTANT,
      PAYLOAD_LENGTH,
      RESERVED,
    ],
  },
  {
    name: "trusted-length",
    headerSizes: [
      V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES,
      V8_CODE_CACHE_TRUSTED_HEADER_BYTES,
    ],
    roles: [
      MAGIC,
      VERSION_HASH,
      ...SOURCE_HASH_FIELD,
      FLAG_HASH,
      BUILD_CONSTANT,
      PAYLOAD_LENGTH,
      TRUSTED_PAYLOAD_LENGTH,
      RESERVED,
      RESERVED,
    ],
  },
  {
    name: "leading-length",
    headerSizes: [
      V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES,
      V8_CODE_CACHE_TRUSTED_HEADER_BYTES,
    ],
    roles: [
      MAGIC,
      PAYLOAD_LENGTH,
      TRUSTED_PAYLOAD_LENGTH,
      VERSION_HASH,
      ...SOURCE_HASH_FIELD,
      FLAG_HASH,
      BUILD_CONSTANT,
      RESERVED,
      RESERVED,
    ],
  },
];

const wordOffsetOf = (layout: HeaderLayout, role: HeaderRole): number =>
  layout.roles.indexOf(role) * Uint32Array.BYTES_PER_ELEMENT;

const LEGACY_LIMITATION =
  "This container has the six-word header of V8 8.8 through 11.7. That layout is taken from the V8 sources of those releases, not measured against one of their producers, so its source-length role is inferred too.";

const SOURCE_HASH_LIMITATION =
  "This container's 32-byte source field holds a digest, so neither the source length nor the producer family is recorded. V8 hashes compile flags and a string header along with the source text, so the digest is not the SHA-256 of the source file.";

const LIMITATIONS = [
  "The payload is serialized V8 heap data, not source. No logic is recovered and no bytecode is decompiled.",
  "Recovering logic requires a version-pinned V8 decompiler (View8-style) that this tool neither installs nor runs.",
  "Embedded strings are byte-pattern observations inside the payload, not parsed heap objects: a reported sequence is not proof V8 retained it as a string, and a missing literal is not proof it is absent.",
  "Header field roles beyond magic, the source field, and payload length are inferred from one producer and are version-dependent; treat them as observations, not a fixed ABI.",
  "An unflagged producer word is reported as unknown: whether V8 marks a vm.compileFunction cache at all is a build detail, so the container cannot separate a vm.Script from an unmarked function cache on its own.",
];

const MODULE_BITS = V8_CODE_CACHE_MODULE_BIT | V8_CODE_CACHE_LEGACY_MODULE_BIT;

const STREAM_CHUNK_BYTES = 1024 * 1024;

interface ParsedV8Header {
  readonly header: V8CodeCache["header"];
  readonly payloadOffset: number;
  readonly payloadLength: number;
  readonly limitations: readonly string[];
}

const candidateLayouts = (headerReader: BinaryReader, totalBytes: number) =>
  HEADER_LAYOUTS.flatMap((layout) => {
    const lengthOffset = wordOffsetOf(layout, PAYLOAD_LENGTH);
    if (lengthOffset + Uint32Array.BYTES_PER_ELEMENT > totalBytes) return [];
    const payloadLength = headerReader.u32(lengthOffset);
    return [
      {
        layout,
        lengthOffset,
        payloadLength,
        payloadOffset: totalBytes - payloadLength,
      },
    ];
  });

type LayoutCandidate = ReturnType<typeof candidateLayouts>[number];

const trustedSectionFits = (
  headerReader: BinaryReader,
  layout: HeaderLayout,
  payloadLength: number,
): boolean =>
  !layout.roles.includes(TRUSTED_PAYLOAD_LENGTH) ||
  headerReader.u32(wordOffsetOf(layout, TRUSTED_PAYLOAD_LENGTH)) <=
    payloadLength;

const describeCandidate = ({
  layout,
  lengthOffset,
  payloadLength,
  payloadOffset,
}: LayoutCandidate): string =>
  `a ${String(payloadLength)}-byte payload at 0x${lengthOffset.toString(16)}, leaving ${String(payloadOffset)} header bytes where the ${layout.name} layout has ${layout.headerSizes.join(" or ")}`;

const selectLayout = (
  headerReader: BinaryReader,
  totalBytes: number,
): LayoutCandidate => {
  const candidates = candidateLayouts(headerReader, totalBytes);
  const fitting = candidates.filter(({ layout, payloadOffset }) =>
    layout.headerSizes.includes(payloadOffset),
  );
  const [selected, ...others] = fitting.filter(({ layout, payloadLength }) =>
    trustedSectionFits(headerReader, layout, payloadLength),
  );
  if (selected === undefined && fitting.length > 0)
    return malformed(
      `Header declares a trusted section longer than its payload: ${fitting.map(describeCandidate).join(", or ")}.`,
    );
  if (selected === undefined)
    return malformed(
      `Header declares ${candidates.map(describeCandidate).join(", and ")}; the container is truncated, corrupt, or written with a header this reader does not admit.`,
    );
  if (others.length > 0)
    malformed(
      `More than one admitted layout fits this container, so its header is ambiguous: ${[selected, ...others].map(describeCandidate).join(", or ")}.`,
    );
  return selected;
};

const refuseTruncatedHeader = (
  headerReader: BinaryReader,
  totalBytes: number,
  { lengthOffset, payloadLength, payloadOffset }: LayoutCandidate,
): void => {
  const longerExtents = HEADER_LAYOUTS.filter(
    (layout) =>
      wordOffsetOf(layout, PAYLOAD_LENGTH) === lengthOffset &&
      trustedSectionFits(headerReader, layout, payloadLength),
  )
    .flatMap(({ headerSizes }) => headerSizes)
    .filter((bytes) => bytes > payloadOffset && bytes <= totalBytes);
  for (const extent of longerExtents) {
    const lastWordOffset = extent - Uint32Array.BYTES_PER_ELEMENT;
    if (headerReader.u32(lastWordOffset) === 0)
      malformed(
        `A ${String(payloadOffset)}-byte header extent with a zero word at 0x${lastWordOffset.toString(16)} is ambiguous: the file may have that word in its payload or be a truncated ${String(extent)}-byte layout.`,
      );
  }
};

const headerFields = (
  headerReader: BinaryReader,
  { layout, payloadOffset }: LayoutCandidate,
): V8CodeCache["header"]["fields"] => {
  const words = layout.roles
    .slice(0, payloadOffset / Uint32Array.BYTES_PER_ELEMENT)
    .map((entry, index) => {
      const offset = index * Uint32Array.BYTES_PER_ELEMENT;
      return { offset, value: headerReader.u32(offset), ...entry };
    });
  const hashStart = layout.roles.indexOf(SOURCE_HASH);
  if (hashStart < 0) return words;
  const upperWords = words.slice(hashStart + 1, hashStart + SOURCE_FIELD_WORDS);
  if (upperWords.some(({ value }) => value !== 0)) return words;
  return words.map((word, index) => ({
    ...word,
    ...WIDE_SOURCE_LENGTH_FIELD[index - hashStart],
  }));
};

const describeSource = (
  fields: V8CodeCache["header"]["fields"],
): Pick<V8CodeCache["header"], "source_length" | "producer"> => {
  const sourceWord = fields.find(({ role }) => role === "source_length")?.value;
  if (sourceWord === undefined)
    return { source_length: null, producer: "unknown" };
  return {
    source_length: sourceWord & V8_CODE_CACHE_SOURCE_LENGTH_MASK,
    producer:
      (sourceWord & MODULE_BITS) !== 0
        ? "module"
        : (sourceWord & V8_CODE_CACHE_COMPILE_FUNCTION_BIT) !== 0
          ? "compile_function"
          : "unknown",
  };
};

const parseV8CodeCacheHeader = (
  headerBytes: Buffer,
  totalBytes: number,
): ParsedV8Header => {
  if (totalBytes < Uint32Array.BYTES_PER_ELEMENT) truncatedHeader(totalBytes);

  const headerReader = new BinaryReader(
    headerBytes.subarray(
      0,
      Math.min(headerBytes.length, V8_CODE_CACHE_MAX_HEADER_BYTES),
    ),
    true,
    V8_CODE_CACHE_FORMAT,
  );
  const magic = headerReader.u32(0);
  const magicHigh = magic >>> 16;
  if (magicHigh !== V8_CODE_CACHE_MAGIC_HIGH)
    unsupported(
      `Container magic 0x${magic.toString(16).padStart(8, "0")} does not carry the V8 code cache high half 0x${V8_CODE_CACHE_MAGIC_HIGH.toString(16)}; this file is not a V8 code cache.`,
    );

  if (totalBytes < V8_CODE_CACHE_MIN_HEADER_BYTES) truncatedHeader(totalBytes);

  const selected = selectLayout(headerReader, totalBytes);
  refuseTruncatedHeader(headerReader, totalBytes, selected);
  const { layout, payloadLength, payloadOffset } = selected;
  const fields = headerFields(headerReader, selected);
  const source = describeSource(fields);

  return {
    header: {
      magic,
      magic_build_stable: magicHigh,
      fields,
      header_bytes: payloadOffset,
      ...source,
    },
    payloadOffset,
    payloadLength,
    limitations: [
      ...LIMITATIONS,
      ...(layout === LEGACY_LAYOUT ? [LEGACY_LIMITATION] : []),
      ...(source.source_length === null ? [SOURCE_HASH_LIMITATION] : []),
    ],
  };
};

class V8CodeCachePayloadScanner {
  readonly #hash = createHash("sha256");
  readonly #observations: V8CodeCache["embedded_strings"] = [];
  readonly #runBuffer = Buffer.allocUnsafe(
    MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES,
  );
  readonly #payloadOffset: number;
  readonly #minStringBytes: number;
  readonly #maxStrings: number;
  #cursor = 0;
  #runStart = -1;
  // not-an-allowance: fixed scratch buffer write length capped at MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES
  #retainedLength = 0;

  constructor(payloadOffset: number, input: V8CodeCacheInputBudget) {
    this.#payloadOffset = payloadOffset;
    this.#minStringBytes = input.min_string_bytes;
    this.#maxStrings = input.max_strings;
  }

  #flush(): void {
    if (this.#runStart < 0) return;
    const runBytes = this.#cursor - this.#runStart;
    if (runBytes >= this.#minStringBytes) {
      if (this.#observations.length >= this.#maxStrings)
        throw decodeLimit(
          V8_CODE_CACHE_FORMAT,
          `Payload contains more than ${String(this.#maxStrings)} printable runs of at least ${String(this.#minStringBytes)} bytes, so the max_strings observation budget was exhausted before the scan finished.`,
          { name: "max_strings", maximum: this.#maxStrings },
        );
      const retained = this.#retainedLength;
      this.#observations.push({
        offset: this.#payloadOffset + this.#runStart,
        bytes: runBytes,
        retained_bytes: retained,
        truncated: retained < runBytes,
        text: this.#runBuffer.toString("latin1", 0, retained),
      });
    }
    this.#runStart = -1;
    this.#retainedLength = 0;
  }

  update(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#hash.update(chunk);
    const length = chunk.length;
    for (let index = 0; index < length; index += 1) {
      const byte = chunk[index]!;
      if (isPrintableAsciiOrTab(byte)) {
        if (this.#runStart < 0) this.#runStart = this.#cursor;
        if (this.#retainedLength < MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES) {
          this.#runBuffer[this.#retainedLength] = byte;
          this.#retainedLength += 1;
        }
      } else {
        this.#flush();
      }
      this.#cursor += 1;
    }
  }

  finish(): {
    readonly sha256: string;
    readonly scannedBytes: number;
    readonly observations: V8CodeCache["embedded_strings"];
  } {
    this.#flush();
    return {
      sha256: this.#hash.digest("hex"),
      scannedBytes: this.#cursor,
      observations: this.#observations,
    };
  }
}

const buildV8CodeCacheReport = (
  parsed: ParsedV8Header,
  artifact: { path: string; sha256: string; bytes: number },
  scanned: ReturnType<V8CodeCachePayloadScanner["finish"]>,
): V8CodeCache => ({
  artifact,
  header: parsed.header,
  payload: {
    offset: parsed.payloadOffset,
    bytes: parsed.payloadLength,
    sha256: scanned.sha256,
    trailing_bytes: 0,
  },
  embedded_strings: scanned.observations,
  coverage: {
    status: "complete",
    scanned_bytes: scanned.scannedBytes,
    strings: scanned.observations.length,
  },
  limitations: [...parsed.limitations],
});

export const parseV8CodeCacheFromHandle = async (
  source: PrefixedByteSource,
  artifact: { path: string; sha256: string; bytes: number },
  input: V8CodeCacheInputBudget,
): Promise<V8CodeCache> => {
  if (source.size !== artifact.bytes)
    malformed("Selected artifact length disagrees with the retained bytes.");
  const headerNeeded = Math.min(source.size, V8_CODE_CACHE_MAX_HEADER_BYTES);
  const headerBytes =
    source.prefix.length >= headerNeeded
      ? source.prefix
      : await readAdmittedRange("V8 code cache", source, 0, headerNeeded);
  const parsed = parseV8CodeCacheHeader(headerBytes, source.size);
  const scanner = new V8CodeCachePayloadScanner(parsed.payloadOffset, input);
  let cursor = parsed.payloadOffset;
  if (source.prefix.length > cursor) {
    scanner.update(source.prefix.subarray(cursor));
    cursor = source.prefix.length;
  }
  while (cursor < source.size) {
    const length = Math.min(STREAM_CHUNK_BYTES, source.size - cursor);
    scanner.update(
      await readAdmittedRange("V8 code cache", source, cursor, length),
    );
    cursor += length;
  }
  return buildV8CodeCacheReport(parsed, artifact, scanner.finish());
};
