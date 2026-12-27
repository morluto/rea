import { BinaryReader, matchesMagic } from "./binaryContainer.js";
import type { DxbcMetadata } from "./formatMetadata/dxbcMetadata.js";
import {
  captureParseFailure,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "./parseFailure.js";
import { ShaderReflection, shaderLimitation } from "./shaderReflection.js";

export const DXBC_MAGIC = Buffer.from("DXBC");
export const DXBC_HEADER_BYTES = 32;
export const hasDxbcMagic = (bytes: Uint8Array): boolean =>
  matchesMagic(bytes, DXBC_MAGIC);

const partNames = new Map(
  Object.entries({
    RDEF: "Resource definition",
    ISGN: "Input signature",
    ISG1: "Input signature",
    OSGN: "Output signature",
    OSG1: "Output signature",
    OSG5: "Output signature",
    PCSG: "Patch constant signature",
    PSG1: "Patch constant signature",
    SHDR: "Shader bytecode",
    SHEX: "Extended shader bytecode",
    STAT: "Shader statistics",
    SFI0: "Shader feature information",
    PSV0: "Pipeline state validation",
    RTS0: "Root signature",
    HASH: "Shader hash",
    ILDN: "Debug name",
    DXIL: "DXIL program",
    ILDB: "DXIL debug information",
    SPDB: "Shader debug information",
    IFCE: "Class linkage",
    Aon9: "Level 9 shader",
    RDAT: "Runtime data",
    VERS: "Compiler version",
  }),
);
const profiles = [
  ["pixel", "ps"],
  ["vertex", "vs"],
  ["geometry", "gs"],
  ["hull", "hs"],
  ["domain", "ds"],
  ["compute", "cs"],
  ["library", "lib"],
  ["raygeneration", null],
  ["intersection", null],
  ["anyhit", null],
  ["closesthit", null],
  ["miss", null],
  ["callable", null],
  ["mesh", "ms"],
  ["amplification", "as"],
  ["node", null],
] as const;

export const readDxbcHeader = (bytes: Buffer) => {
  if (!hasDxbcMagic(bytes))
    throw unrecognizedInput("dxbc", "Expected DXBC magic", {
      offset: 0,
      field: "magic",
    });
  const reader = new BinaryReader(bytes, true, "dxbc");
  reader.range(0, DXBC_HEADER_BYTES, "DXBC header");
  const version = reader.u32(20),
    total_size = reader.u32(24),
    part_count = reader.u32(28);
  if (version !== 1)
    throw unsupportedInput(
      "dxbc",
      `Unsupported DXBC version ${String(version)}`,
      { offset: 20, field: "version" },
    );
  if (total_size < DXBC_HEADER_BYTES + 12 * part_count)
    throw malformedInput(
      "dxbc",
      "DXBC part directory and part headers exceed total_size",
      { offset: 28, field: "part_count" },
    );
  return {
    version,
    total_size,
    part_count,
    digest_md5: reader.range(4, 16, "digest").toString("hex"),
  };
};

type Part = DxbcMetadata["parts"][number];
const reflectPart = (
  reader: BinaryReader,
  part: Part,
  reflection: ShaderReflection,
): void => {
  const { fourcc, offset, size } = part;
  const requireBytes = (requiredBytes: number) => {
    if (size < requiredBytes)
      throw truncatedInput("dxbc", `${fourcc} payload is too short`, {
        offset,
        field: fourcc,
        extent: { availableBytes: size, requiredBytes },
      });
  };
  if (fourcc === "RTS0") {
    requireBytes(4);
    part.rts0 = { version: reader.u32(offset) };
  } else if (fourcc === "ILDN") {
    requireBytes(4);
    const flags = reader.u16(offset),
      name_length = reader.u16(offset + 2);
    requireBytes(4 + name_length);
    const name = reader.range(offset + 4, name_length, "debug_name");
    let end = name.length;
    while (end > 0 && name[end - 1] === 0) end--;
    part.ildn = {
      flags,
      name_length,
      debug_name: reflection.text(
        name.subarray(0, end),
        offset + 4,
        "debug_name",
      ),
    };
  } else if (fourcc === "DXIL") {
    requireBytes(24);
    const raw = reader.u32(offset),
      size_in_uint32 = reader.u32(offset + 4);
    if (size_in_uint32 < 6 || size_in_uint32 * 4 > size)
      throw malformedInput("dxbc", "DXIL program size is outside its part", {
        offset: offset + 4,
        field: "size_in_uint32",
      });
    if (!reader.range(offset + 8, 4, "dxil_magic").equals(Buffer.from("DXIL")))
      throw malformedInput("dxbc", "Invalid DXIL bitcode header magic", {
        offset: offset + 8,
        field: "dxil_magic",
      });
    const bitcode_offset = reader.u32(offset + 16),
      bitcode_size = reader.u32(offset + 20);
    if (
      bitcode_offset < 16 ||
      8 + bitcode_offset + bitcode_size > size_in_uint32 * 4
    )
      throw malformedInput("dxbc", "DXIL bitcode is outside the program", {
        offset: offset + 16,
        field: "bitcode_offset",
      });
    const shader_kind_id = raw >>> 16,
      major = (raw >>> 4) & 15,
      minor = raw & 15;
    const [shader_kind, prefix] = profiles[shader_kind_id] ?? ["unknown", null];
    part.dxil = {
      program_version: {
        raw,
        shader_kind_id,
        shader_kind,
        major,
        minor,
        model:
          prefix === null
            ? null
            : `${prefix}_${String(major)}_${String(minor)}`,
      },
      size_in_uint32,
      dxil_magic: "DXIL",
      dxil_version: reader.u32(offset + 12),
      bitcode_offset,
      bitcode_size,
      has_llvm_bitcode_magic:
        bitcode_size >= 4 &&
        reader.u32(offset + 8 + bitcode_offset) === 0xdec04342,
    };
  }
};

export const parseDxbc = (bytes: Buffer) => {
  const header = readDxbcHeader(bytes);
  const reflection = new ShaderReflection("dxbc");
  reflection.records(header.part_count, 28);
  const reader = new BinaryReader(
    bytes.subarray(0, header.total_size),
    true,
    "dxbc",
  );
  const parts: Part[] = [];
  const limitations: string[] = [];
  if (header.total_size < bytes.length)
    limitations.push(
      "Trailing bytes after the declared DXBC container are not listed.",
    );
  if (header.total_size > bytes.length)
    limitations.push(
      `DXBC container is truncated. The header declares ${String(header.total_size)} bytes and only ${String(bytes.length)} are available.`,
    );
  const tableEnd = DXBC_HEADER_BYTES + 4 * header.part_count;
  reader.range(DXBC_HEADER_BYTES, 4 * header.part_count, "part_offsets");
  const offsets = Array.from({ length: header.part_count }, (_, index) =>
    reader.u32(DXBC_HEADER_BYTES + 4 * index),
  );
  const ordered = offsets.toSorted((a, b) => a - b);
  const ends = new Map(
    ordered.map((at, i) => [at, ordered[i + 1] ?? header.total_size]),
  );
  if (ends.size !== offsets.length)
    throw malformedInput("dxbc", "Duplicate DXBC part offsets", {
      offset: DXBC_HEADER_BYTES,
      field: "part_offsets",
    });
  for (const [index, at] of offsets.entries()) {
    const parsed = captureParseFailure(() => {
      if (at < tableEnd || at + 8 > header.total_size)
        throw malformedInput(
          "dxbc",
          "DXBC part header is outside the part area",
          { offset: DXBC_HEADER_BYTES + 4 * index, field: "part_offset" },
        );
      if (at + 8 > bytes.length)
        throw truncatedInput("dxbc", "DXBC part header is truncated", {
          offset: at,
          field: "part_header",
          extent: {
            availableBytes: Math.max(0, bytes.length - at),
            requiredBytes: 8,
          },
        });
      const fourcc = reader.range(at, 4, "fourcc").toString("latin1");
      if (!/^[ -~]{4}$/u.test(fourcc))
        throw malformedInput("dxbc", "Invalid DXBC FourCC", {
          offset: at,
          field: "fourcc",
        });
      const size = reader.u32(at + 4),
        offset = at + 8;
      if (offset + size > Math.min(ends.get(at)!, header.total_size))
        throw malformedInput("dxbc", "DXBC payload exceeds its part range", {
          offset: at + 4,
          field: "size",
        });
      reader.range(offset, size, "DXBC part payload");
      const part: Part = {
        index,
        fourcc,
        known_name: partNames.get(fourcc) ?? "unknown",
        offset,
        size,
      };
      parts.push(part);
      reflectPart(reader, part, reflection);
    });
    if (!parsed.ok) limitations.push(shaderLimitation(parsed.error));
  }
  const metadata: DxbcMetadata = { kind: "dxbc", ...header, parts };
  return { metadata, limitations };
};
