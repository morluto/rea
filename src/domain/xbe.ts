import { hexLiteral as hex } from "./hexLiteral.js";
import { isPrintableAsciiByte, printableAscii } from "./printableAscii.js";
import { nulTerminatedBytes } from "./nulTerminatedBytes.js";
import type {
  XbeEntryMetadata,
  XbeMetadata,
} from "./formatMetadata/xbeMetadata.js";
import { BinaryReader } from "./binaryContainer.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export type { XbeMetadata };

export const XBE_FORMAT = "xbe";
export const XBE_MAGIC = "XBEH";
export const XBE_IMAGE_HEADER_BYTES = 0x178;

export const XBE_FIELD = {
  baseAddress: 0x104,
  headersBytes: 0x108,
  imageBytes: 0x10c,
  imageHeaderBytes: 0x110,
  timeDate: 0x114,
  certificateAddress: 0x118,
  sectionCount: 0x11c,
  sectionHeadersAddress: 0x120,
  initializationFlags: 0x124,
  entryPoint: 0x128,
  tlsAddress: 0x12c,
  debugFilenameAddress: 0x150,
  kernelThunk: 0x158,
  libraryVersionCount: 0x160,
  libraryVersionsAddress: 0x164,
} as const;

export const XBE_SECTION_HEADER_BYTES = 0x38;
export const XBE_LIBRARY_VERSION_BYTES = 0x10;
export const XBE_CERTIFICATE_BYTES = 0xb0;
export const XBE_HEADER_ENTRY = "header.bin";

const ENTRY_KEYS = [
  ["retail", 0xa8fc_57ab],
  ["debug", 0x9485_9d4b],
] as const;

const REGION_BITS = [
  [0x1, "north-america"],
  [0x2, "japan"],
  [0x4, "rest-of-world"],
  [0x8000_0000, "manufacturing"],
] as const;

const STRICT_UTF16LE = new TextDecoder("utf-16le", {
  fatal: true,
  ignoreBOM: true,
});

export const hasXbeMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= XBE_MAGIC.length &&
  Buffer.from(prefix.subarray(0, XBE_MAGIC.length)).toString("latin1") ===
    XBE_MAGIC;

const truncatedImageHeader = (fileSize: number) =>
  truncatedInput(
    XBE_FORMAT,
    `XBE image header ends at ${hex(XBE_IMAGE_HEADER_BYTES)}; the file ends at offset ${hex(fileSize)}.`,
    {
      offset: fileSize,
      field: "image-header",
      extent: {
        availableBytes: fileSize,
        requiredBytes: XBE_IMAGE_HEADER_BYTES,
      },
    },
  );

const readerOf = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    XBE_FORMAT,
  );

const locateInHeaders = (
  baseAddress: number,
  headersBytes: number,
  address: number,
  length: number,
): number | null => {
  const at = address - baseAddress;
  return at >= 0 && at + length <= headersBytes ? at : null;
};

const headersFitFile = (prefix: Uint8Array, fileSize: number): boolean => {
  if (prefix.length < XBE_IMAGE_HEADER_BYTES) return false;
  const image = readerOf(prefix);
  const headersBytes = image.u32(XBE_FIELD.headersBytes);
  return (
    headersBytes >= XBE_IMAGE_HEADER_BYTES &&
    headersBytes <= fileSize &&
    locateInHeaders(
      image.u32(XBE_FIELD.baseAddress),
      headersBytes,
      image.u32(XBE_FIELD.sectionHeadersAddress),
      image.u32(XBE_FIELD.sectionCount) * XBE_SECTION_HEADER_BYTES,
    ) !== null
  );
};

export type XbeClaim =
  | { readonly state: "recognized" }
  | { readonly state: "signature" }
  | { readonly state: "refused"; readonly reason: string };

export const xbeRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): XbeClaim | undefined => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) return undefined;
  if (!hasXbeMagic(prefix)) return undefined;
  if (fileSize < XBE_IMAGE_HEADER_BYTES)
    return {
      state: "refused",
      reason: truncatedImageHeader(fileSize).message.replace(/\.$/u, ""),
    };
  return {
    state: headersFitFile(prefix, fileSize) ? "recognized" : "signature",
  };
};

export interface XbeRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: XbeEntryMetadata;
}

export interface XbeImage {
  readonly metadata: XbeMetadata;
  readonly limitations: readonly string[];
  readonly entries: readonly XbeRegion[];
}

export const xbeHeadersBytes = (imageHeader: Uint8Array): number =>
  readerOf(imageHeader).u32(XBE_FIELD.headersBytes);

export const assertXbeImageHeader = (
  header: Uint8Array,
  fileSize: number,
): void => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    throw malformedInput(
      XBE_FORMAT,
      `The file size ${String(fileSize)} is not a non-negative integer.`,
      { offset: 0, field: "image-header" },
    );
  if (!hasXbeMagic(header))
    throw malformedInput(
      XBE_FORMAT,
      `The file does not start with "${XBE_MAGIC}".`,
      { offset: 0, field: "magic" },
    );
  if (fileSize < XBE_IMAGE_HEADER_BYTES) throw truncatedImageHeader(fileSize);
  if (header.length < XBE_IMAGE_HEADER_BYTES)
    throw malformedInput(
      XBE_FORMAT,
      `The image header needs ${String(XBE_IMAGE_HEADER_BYTES)} leading bytes; ${String(header.length)} were supplied.`,
      { offset: 0, field: "image-header" },
    );
};

interface StoredName {
  readonly text: string;
  readonly hex?: string;
}

const storedName = (bytes: Uint8Array): StoredName => ({
  text: printableAscii(bytes),
  ...(bytes.every(isPrintableAsciiByte)
    ? {}
    : { hex: Buffer.from(bytes).toString("hex") }),
});

const sectionFlags = (
  flags: number,
): NonNullable<XbeEntryMetadata["flags"]> => ({
  writable: (flags & 0x1) !== 0,
  preload: (flags & 0x2) !== 0,
  executable: (flags & 0x4) !== 0,
  inserted_file: (flags & 0x8) !== 0,
  head_page_read_only: (flags & 0x10) !== 0,
  tail_page_read_only: (flags & 0x20) !== 0,
});

export const parseXbe = (headers: Uint8Array, fileSize: number): XbeImage => {
  assertXbeImageHeader(headers, fileSize);
  const image = readerOf(headers);
  const word = (at: number): number => image.u32(at);
  const limitations: string[] = [];

  const baseAddress = word(XBE_FIELD.baseAddress);
  const headersBytes = word(XBE_FIELD.headersBytes);
  const imageHeaderBytes = word(XBE_FIELD.imageHeaderBytes);
  if (headersBytes < XBE_IMAGE_HEADER_BYTES)
    throw malformedInput(
      XBE_FORMAT,
      `The headers size ${hex(headersBytes)} is smaller than the ${hex(XBE_IMAGE_HEADER_BYTES)}-byte image header.`,
      { offset: XBE_FIELD.headersBytes, field: "headers-size" },
    );
  if (
    imageHeaderBytes < XBE_IMAGE_HEADER_BYTES ||
    imageHeaderBytes > headersBytes
  )
    limitations.push(
      `The image header size ${hex(imageHeaderBytes)} is outside ${hex(XBE_IMAGE_HEADER_BYTES)} to the headers size ${hex(headersBytes)}.`,
    );
  const available = Math.min(headers.length, headersBytes);
  if (fileSize < headersBytes)
    limitations.push(
      `The headers end at offset ${hex(headersBytes)}; the file ends at offset ${hex(fileSize)}, so header.bin holds ${String(fileSize)} bytes and structures past that offset are not read.`,
    );

  const located = (address: number, length: number): number | null =>
    locateInHeaders(baseAddress, available, address, length);
  const loaded = headers.subarray(0, available);
  let unreadNameBytes: number | null = available;
  const nameAt = (address: number, label: string): StoredName | null => {
    const at = located(address, 1);
    if (at === null) {
      limitations.push(
        `The ${label} at ${hex(address)} does not lie inside the loaded header bytes.`,
      );
      return null;
    }
    if (unreadNameBytes === null) return null;
    const nul = loaded.indexOf(0, at);
    const end = nul < 0 ? available : nul;
    if (end - at > unreadNameBytes) {
      unreadNameBytes = null;
      limitations.push(
        `The section and debug file names overlap and together exceed the ${String(available)} loaded header bytes; the ${label} and later names are not read.`,
      );
      return null;
    }
    unreadNameBytes -= end - at;
    if (nul < 0) {
      limitations.push(
        `The ${label} at ${hex(address)} has no NUL before the loaded header bytes end.`,
      );
      return null;
    }
    return storedName(loaded.subarray(at, nul));
  };

  const sectionCount = word(XBE_FIELD.sectionCount);
  const sectionAddress = word(XBE_FIELD.sectionHeadersAddress);
  const sectionTable = located(
    sectionAddress,
    sectionCount * XBE_SECTION_HEADER_BYTES,
  );
  if (sectionTable === null)
    throw (fileSize < headersBytes ? truncatedInput : malformedInput)(
      XBE_FORMAT,
      `The ${String(sectionCount)} section headers at ${hex(sectionAddress)} do not lie inside the ${hex(available)} header bytes loaded at ${hex(baseAddress)}.`,
      { offset: XBE_FIELD.sectionHeadersAddress, field: "section-headers" },
    );

  const entries: XbeRegion[] = [
    {
      path: XBE_HEADER_ENTRY,
      offset: 0,
      length: Math.min(headersBytes, fileSize),
      metadata: {
        kind: "xbe-entry",
        role: "header",
        section_index: null,
        name: null,
        virtual_address: null,
        virtual_size: null,
        raw_size: null,
        flags: null,
      },
    },
  ];
  const sections: { index: number; address: number; size: number }[] = [];
  for (let index = 0; index < sectionCount; index += 1) {
    const at = sectionTable + index * XBE_SECTION_HEADER_BYTES;
    const virtualAddress = word(at + 0x04);
    const virtualSize = word(at + 0x08);
    const rawAddress = word(at + 0x0c);
    const rawSize = word(at + 0x10);
    const nameAddress = word(at + 0x14);
    const name = nameAt(nameAddress, `section ${String(index)} name`);
    sections.push({ index, address: virtualAddress, size: virtualSize });
    const present = Math.max(0, Math.min(rawSize, fileSize - rawAddress));
    if (present < rawSize)
      limitations.push(
        `Section ${String(index)} declares ${String(rawSize)} raw bytes from offset ${hex(rawAddress)}; the file ends at offset ${hex(fileSize)}, so section-${String(index)}.bin holds ${String(present)} bytes.`,
      );
    entries.push({
      path: `section-${String(index)}.bin`,
      offset: Math.min(rawAddress, fileSize),
      length: present,
      metadata: {
        kind: "xbe-entry",
        role: "section",
        section_index: index,
        name: name?.text ?? null,
        ...(name?.hex === undefined ? {} : { name_hex: name.hex }),
        virtual_address: virtualAddress,
        virtual_size: virtualSize,
        raw_size: rawSize,
        flags: sectionFlags(word(at)),
      },
    });
  }

  const encodedEntry = word(XBE_FIELD.entryPoint);
  const entryPointCandidates = ENTRY_KEYS.flatMap(([build, key]) => {
    const address = (encodedEntry ^ key) >>> 0;
    return sections.flatMap((section) =>
      address >= section.address && address - section.address < section.size
        ? [{ build, address, section_index: section.index }]
        : [],
    );
  });

  const certificateAddress = word(XBE_FIELD.certificateAddress);
  const certificateAt = located(certificateAddress, XBE_CERTIFICATE_BYTES);
  const certificateBytes = certificateAt === null ? 0 : word(certificateAt);
  let certificate: XbeMetadata["certificate"] = null;
  if (certificateAt === null)
    limitations.push(
      `The certificate at ${hex(certificateAddress)} does not lie inside the loaded header bytes.`,
    );
  else if (certificateBytes < XBE_CERTIFICATE_BYTES)
    limitations.push(
      `The certificate at ${hex(certificateAddress)} declares ${hex(certificateBytes)} bytes, fewer than the ${hex(XBE_CERTIFICATE_BYTES)} its fields need, so it is not read.`,
    );
  else {
    const titleBytes = headers.subarray(
      certificateAt + 0x0c,
      certificateAt + 0x5c,
    );
    let units = 0;
    while (units < 40 && image.u16(certificateAt + 0x0c + units * 2) !== 0)
      units += 1;
    let titleName: string | null;
    try {
      titleName = STRICT_UTF16LE.decode(titleBytes.subarray(0, units * 2));
    } catch {
      titleName = null;
      limitations.push(
        "The certificate title name is not well-formed UTF-16LE.",
      );
    }
    const gameRegion = word(certificateAt + 0xa0);
    certificate = {
      title_id: word(certificateAt + 0x08),
      title_name: titleName,
      time_date: word(certificateAt + 0x04),
      allowed_media_types: word(certificateAt + 0x9c),
      game_region: gameRegion,
      regions: REGION_BITS.flatMap(([bit, region]) =>
        (gameRegion & bit) >>> 0 === bit ? [region] : [],
      ),
      game_ratings: word(certificateAt + 0xa4),
      disk_number: word(certificateAt + 0xa8),
      version: word(certificateAt + 0xac),
    };
  }

  const libraryCount = word(XBE_FIELD.libraryVersionCount);
  const librariesAddress = word(XBE_FIELD.libraryVersionsAddress);
  const librariesAt =
    libraryCount === 0
      ? 0
      : located(librariesAddress, libraryCount * XBE_LIBRARY_VERSION_BYTES);
  const libraryVersions: XbeMetadata["library_versions"] = [];
  if (librariesAt === null)
    limitations.push(
      `The ${String(libraryCount)} library versions at ${hex(librariesAddress)} do not lie inside the loaded header bytes.`,
    );
  else
    for (let index = 0; index < libraryCount; index += 1) {
      const at = librariesAt + index * XBE_LIBRARY_VERSION_BYTES;
      const flags = image.u16(at + 0x0e);
      const name = storedName(nulTerminatedBytes(headers.subarray(at, at + 8)));
      libraryVersions.push({
        name: name.text,
        ...(name.hex === undefined ? {} : { name_hex: name.hex }),
        major: image.u16(at + 0x08),
        minor: image.u16(at + 0x0a),
        build: image.u16(at + 0x0c),
        qfe: flags & 0x1fff,
        approved: (flags >>> 13) & 0x3,
        debug: (flags & 0x8000) !== 0,
      });
    }

  const debugFilenameAddress = word(XBE_FIELD.debugFilenameAddress);
  const debugFilename =
    debugFilenameAddress === 0
      ? null
      : nameAt(debugFilenameAddress, "debug file name");
  const metadata = {
    kind: "xbe",
    file_bytes: fileSize,
    base_address: baseAddress,
    headers_bytes: headersBytes,
    image_bytes: word(XBE_FIELD.imageBytes),
    image_header_bytes: imageHeaderBytes,
    time_date: word(XBE_FIELD.timeDate),
    initialization_flags: word(XBE_FIELD.initializationFlags),
    entry_point_encoded: encodedEntry,
    entry_point_candidates: entryPointCandidates,
    kernel_thunk_encoded: word(XBE_FIELD.kernelThunk),
    tls_address: word(XBE_FIELD.tlsAddress),
    section_count: sectionCount,
    debug_filename: debugFilename?.text ?? null,
    ...(debugFilename?.hex === undefined
      ? {}
      : { debug_filename_hex: debugFilename.hex }),
    certificate,
    library_versions: libraryVersions,
  } satisfies XbeMetadata;
  return { metadata, limitations, entries };
};
