import { NonzeroByteCounts } from "../../domain/nonzeroByteCounts.js";
import {
  fitRegions,
  malformed,
  type AssetExtent,
  type AssetLayout,
  type AssetRead,
  type AssetRegion,
} from "../AssetLayout.js";
import type {
  DdsMetadata,
  GlbMetadata,
  GpuAssetRegionMetadata,
  Ktx2Metadata,
  KtxMetadata,
} from "../../domain/formatMetadata/gpuAssetMetadata.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import { boundedList } from "../../domain/boundedList.js";
import { parseLastWinsJson } from "../../domain/jsonDuplicateMember.js";
import { truncatedInput } from "../../domain/parseFailure.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import { unaccountedBytes } from "../../domain/unaccountedBytes.js";
import { asRecord } from "../../kernel/isRecord.js";

export type GpuAssetRegion = AssetRegion<GpuAssetRegionMetadata["role"]>;
export type GpuAssetLayout<Metadata> = AssetLayout<Metadata, GpuAssetRegion>;

export const GLB_JSON_PARSE_BYTES = 16 * 1024 * 1024;
const MAX_LEVELS = 32;
const MAX_GLB_IMAGES = 4096;
const MAX_GLB_CHUNKS = 1024;

const DXGI_NAMES = new Map<number, string>([
  [2, "R32G32B32A32_FLOAT"],
  [10, "R16G16B16A16_FLOAT"],
  [28, "R8G8B8A8_UNORM"],
  [29, "R8G8B8A8_UNORM_SRGB"],
  [66, "R1_UNORM"],
  [68, "R8G8_B8G8_UNORM"],
  [69, "G8R8_G8B8_UNORM"],
  [71, "BC1_UNORM"],
  [72, "BC1_UNORM_SRGB"],
  [74, "BC2_UNORM"],
  [75, "BC2_UNORM_SRGB"],
  [77, "BC3_UNORM"],
  [78, "BC3_UNORM_SRGB"],
  [80, "BC4_UNORM"],
  [81, "BC4_SNORM"],
  [83, "BC5_UNORM"],
  [84, "BC5_SNORM"],
  [87, "B8G8R8A8_UNORM"],
  [91, "B8G8R8A8_UNORM_SRGB"],
  [95, "BC6H_UF16"],
  [96, "BC6H_SF16"],
  [98, "BC7_UNORM"],
  [99, "BC7_UNORM_SRGB"],
  [100, "AYUV"],
  [101, "Y410"],
  [102, "Y416"],
  [103, "NV12"],
  [104, "P010"],
  [105, "P016"],
]);
const DDPF_FOURCC = 0x4;
const DDPF_UNCOMPRESSED = 0x2 | 0x40 | 0x200 | 0x20000;
const DDSCAPS2_CUBEMAP = 0x200;
const DDSD_PITCH = 0x8;
const DDSCAPS2_VOLUME = 0x200000;
const DDS_RESOURCE_MISC_TEXTURECUBE = 0x4;
const D3D10_RESOURCE_DIMENSION_TEXTURE2D = 3;
const D3D10_RESOURCE_DIMENSION_TEXTURE3D = 4;

type DdsStorageUnit =
  | { readonly width: number; readonly height: number; readonly bytes: number }
  | { readonly lumaBytes: 1 | 2 };

const dxgiRange = (first: number, last: number): number[] =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);
const storageUnits = (
  formats: readonly (number | string)[],
  width: number,
  height: number,
  bytes: number,
) => {
  const unit = { width, height, bytes };
  return formats.map((format) => [format, unit] as const);
};

const numericLegacyFourCcs = (...formats: readonly number[]): string[] =>
  formats.map((format) => String.fromCharCode(format, 0, 0, 0));
const AMBIGUOUS_LEGACY_DDS_FOUR_CCS = new Set(
  numericLegacyFourCcs(36, 110, 111, 112, 113, 114, 115),
);

const DDS_STORAGE_UNITS = new Map<number | string, DdsStorageUnit>([
  ...storageUnits([...dxgiRange(70, 72), ...dxgiRange(79, 81)], 4, 4, 8),
  ...storageUnits(["DXT1", "ATI1", "BC4U", "BC4S"], 4, 4, 8),
  ...storageUnits(
    [...dxgiRange(73, 78), ...dxgiRange(82, 84), ...dxgiRange(94, 99)],
    4,
    4,
    16,
  ),
  ...storageUnits(
    ["DXT2", "DXT3", "DXT4", "DXT5", "ATI2", "BC5U", "BC5S"],
    4,
    4,
    16,
  ),
  ...storageUnits(dxgiRange(1, 4), 1, 1, 16),
  ...storageUnits(dxgiRange(5, 8), 1, 1, 12),
  ...storageUnits([...dxgiRange(9, 22), 102], 1, 1, 8),
  ...storageUnits(
    [...dxgiRange(23, 47), 67, ...dxgiRange(87, 93), 100, 101],
    1,
    1,
    4,
  ),
  ...storageUnits([...dxgiRange(48, 59), 85, 86, 115, 191], 1, 1, 2),
  ...storageUnits(dxgiRange(60, 65), 1, 1, 1),
  [66, { width: 8, height: 1, bytes: 1 }],
  [103, { lumaBytes: 1 }],
  [104, { lumaBytes: 2 }],
  [105, { lumaBytes: 2 }],
  ...storageUnits([68, 69, 107, "RGBG", "GRGB", "UYVY", "YUY2"], 2, 1, 4),
  ...storageUnits([108, 109], 2, 1, 8),
  ...storageUnits(numericLegacyFourCcs(116), 1, 1, 16),
  ...storageUnits(numericLegacyFourCcs(117), 1, 1, 2),
]);

const ddsStorageUnit = (
  format: number | string | null,
  flags: number,
  bits: number,
): DdsStorageUnit | undefined => {
  if (format !== null) return DDS_STORAGE_UNITS.get(format);
  return (flags & DDPF_UNCOMPRESSED) !== 0 && bits > 0 && bits % 8 === 0
    ? { width: 1, height: 1, bytes: bits / 8 }
    : undefined;
};

const ddsRowBytes = (width: number, unit: DdsStorageUnit): number =>
  "lumaBytes" in unit
    ? width * unit.lumaBytes
    : Math.ceil(width / unit.width) * unit.bytes;

interface DdsGeometry {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly layers: number;
  readonly faces: number;
  readonly mips: number;
  readonly dx10: DdsMetadata["dx10"];
}

const ddsExpectedBytes = (
  unit: DdsStorageUnit,
  { width, height, depth, layers, faces, mips, dx10 }: DdsGeometry,
): number | null => {
  let total = 0;
  if ("lumaBytes" in unit) {
    if (
      dx10?.resource_dimension !== D3D10_RESOURCE_DIMENSION_TEXTURE2D ||
      dx10.array_size === 0 ||
      faces !== 1 ||
      mips !== 1 ||
      width === 0 ||
      height === 0 ||
      width % 2 !== 0 ||
      height % 2 !== 0
    )
      return null;
    total = ddsRowBytes(width, unit) * (height + height / 2);
  } else
    for (let level = 0; level < mips; level++) {
      const w = Math.max(1, width >>> level);
      const h = Math.max(1, height >>> level);
      const d = Math.max(1, depth >>> level);
      total += ddsRowBytes(w, unit) * Math.ceil(h / unit.height) * d;
    }
  total *= layers;
  return Number.isSafeInteger(total) ? total : null;
};

export const ddsLayout = (
  header: Buffer,
  fileSize: number,
): GpuAssetLayout<DdsMetadata> => {
  if (header.length < 128)
    throw truncatedInput("dds", "DDS header is cut off", {
      offset: 4,
      extent: { availableBytes: header.length, requiredBytes: 128 },
    });
  const fields = new BinaryReader(header, true, "dds");
  const u32 = (at: number) => fields.u32(at);
  if (u32(76) !== 32)
    throw malformed("dds", "DDS_PIXELFORMAT dwSize is not 32", 76);
  const pfFlags = u32(80);
  const fourCc =
    (pfFlags & DDPF_FOURCC) !== 0 ? header.toString("latin1", 84, 88) : null;
  const ambiguousFourCc =
    fourCc !== null && AMBIGUOUS_LEGACY_DDS_FOUR_CCS.has(fourCc);
  const hasDx10 = fourCc === "DX10";
  if (hasDx10 && header.length < 148)
    throw truncatedInput("dds", "DDS_HEADER_DXT10 is cut off", {
      offset: 128,
      extent: { availableBytes: header.length, requiredBytes: 148 },
    });
  const dx10 = hasDx10
    ? {
        dxgi_format: u32(128),
        dxgi_format_name: DXGI_NAMES.get(u32(128)) ?? null,
        resource_dimension: u32(132),
        misc_flag: u32(136),
        array_size: u32(140),
        misc_flags2: u32(144),
      }
    : null;
  const width = u32(16);
  const height = u32(12);
  const caps2 = u32(112);
  const volume =
    dx10 === null
      ? (caps2 & DDSCAPS2_VOLUME) !== 0
      : dx10.resource_dimension === D3D10_RESOURCE_DIMENSION_TEXTURE3D;
  const invalidVolumeArray = volume && dx10 !== null && dx10.array_size !== 1;
  const depth = volume ? Math.max(1, u32(24)) : 1;
  const declaredMips = Math.max(1, u32(28));
  const mips = declaredMips <= MAX_LEVELS ? declaredMips : undefined;
  const faces =
    dx10 === null
      ? (caps2 & DDSCAPS2_CUBEMAP) !== 0
        ? Math.max(1, popcount((caps2 >>> 10) & 0x3f))
        : 1
      : (dx10.misc_flag & DDS_RESOURCE_MISC_TEXTURECUBE) !== 0
        ? 6
        : 1;
  const layers = faces * (dx10 === null ? 1 : Math.max(1, dx10.array_size));
  const unit = ambiguousFourCc
    ? undefined
    : ddsStorageUnit(dx10?.dxgi_format ?? fourCc, pfFlags, u32(88));
  const pitchDeclared = (u32(8) & DDSD_PITCH) !== 0;
  const rowsUnpadded =
    unit === undefined ||
    ("height" in unit && unit.height > 1) ||
    !pitchDeclared ||
    u32(20) === ddsRowBytes(width, unit);
  const expected =
    unit === undefined ||
    invalidVolumeArray ||
    mips === undefined ||
    !rowsUnpadded
      ? null
      : ddsExpectedBytes(unit, {
          width,
          height,
          depth,
          layers,
          faces,
          mips,
          dx10,
        });
  const payloadOffset = hasDx10 ? 148 : 128;
  const payloadBytes = Math.max(0, fileSize - payloadOffset);
  const limitations: string[] = [];
  let extent: DdsMetadata["extent_check"] = "consistent";
  if (expected !== null && expected !== payloadBytes) {
    extent = expected > payloadBytes ? "truncated" : "trailing-bytes";
    limitations.push(
      `DDS payload holds ${String(payloadBytes)} byte(s) but its declared dimensions, mips and format need ${String(expected)}; the file is ${extent === "truncated" ? "truncated" : "followed by undeclared bytes"}.`,
    );
  }
  if (expected === null && payloadBytes === 0) {
    extent = "truncated";
    limitations.push(
      "DDS payload holds 0 bytes but the header declares at least one texel; the file is truncated.",
    );
  }
  if (ambiguousFourCc)
    limitations.push(
      `DDS numeric FourCC ${String(u32(84))} can name a D3DFORMAT or DXGI_FORMAT. The payload size was not derived.`,
    );
  if (invalidVolumeArray)
    limitations.push(
      `DDS 3D textures require arraySize 1. The DX10 header declares ${String(dx10.array_size)}; the payload size was not derived.`,
    );
  if (mips === undefined)
    limitations.push(
      `The DDS header declares ${String(declaredMips)} mip levels, more than ${String(MAX_LEVELS)}; the payload size was not derived.`,
    );
  else if (!rowsUnpadded)
    limitations.push(
      "The DDS rows are padded to a declared pitch; the payload size was not derived.",
    );
  else if (expected === null && !invalidVolumeArray && !ambiguousFourCc)
    limitations.push(
      "The DDS payload size was not derived for this pixel format; payload bytes are listed but not checked against the declared dimensions.",
    );
  return {
    metadata: {
      kind: "dds",
      header_flags: u32(8),
      height,
      width,
      depth: u32(24),
      pitch_or_linear_size: u32(20),
      mip_map_count: u32(28),
      pixel_format_flags: pfFlags,
      four_cc: fourCc,
      rgb_bit_count: u32(88),
      caps: u32(108),
      caps2,
      dx10,
      payload_offset: payloadOffset,
      payload_bytes: payloadBytes,
      expected_payload_bytes: expected,
      extent_check: extent,
    },
    regions:
      payloadBytes === 0
        ? []
        : [
            {
              path: "payload.bin",
              role: "payload",
              index: 0,
              offset: payloadOffset,
              length: payloadBytes,
            },
          ],
    limitations,
    regionsExamined:
      invalidVolumeArray || ambiguousFourCc ? "unknown" : "complete",
  };
};

const popcount = (value: number): number => {
  let count = 0;
  for (let bits = value; bits !== 0; bits &= bits - 1) count++;
  return count;
};

const GLB_JSON = 0x4e4f534a;
const GLB_BIN = 0x004e4942;
const GLB_MIME_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/ktx2", "ktx2"],
]);

const arrayOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];
const indexOf = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
const isDataUri = (value: unknown): boolean =>
  typeof value === "string" && /^data:/iu.test(value);

const imageViewRange = (
  view: Readonly<Record<string, unknown>>,
  limit: number | undefined,
) => {
  const start =
    view["byteOffset"] === undefined ? 0 : indexOf(view["byteOffset"]);
  const length = indexOf(view["byteLength"]);
  if (
    limit === undefined ||
    start === undefined ||
    length === undefined ||
    length === 0 ||
    length > limit - start
  )
    return undefined;
  return { start, length };
};

const readGlbJsonChunk = async (
  read: AssetRead,
  offset: number,
  length: number,
): Promise<{
  readonly status: GlbMetadata["json_status"];
  readonly json: Readonly<Record<string, unknown>>;
}> => {
  if (length > GLB_JSON_PARSE_BYTES) return { status: "limit", json: {} };
  const bytes = await read(offset, length);
  try {
    const parsed = asRecord(
      parseLastWinsJson(decodeStrictUtf8(bytes, "strip-signature")),
    );
    return parsed === undefined
      ? { status: "invalid", json: {} }
      : { status: "parsed", json: parsed };
  } catch {
    return { status: "invalid", json: {} };
  }
};

export const glbLayout = async (
  header: Buffer,
  fileSize: number,
  read: AssetRead,
): Promise<GpuAssetLayout<GlbMetadata>> => {
  if (header.length < 12)
    throw truncatedInput("glb", "GLB header is cut off", {
      offset: 0,
      extent: { availableBytes: header.length, requiredBytes: 12 },
    });
  const fields = new BinaryReader(header, true, "glb");
  const version = fields.u32(4);
  const declaredLength = fields.u32(8);
  if (declaredLength < 20)
    throw malformed("glb", "GLB length cannot hold a JSON chunk", 8);
  const chunks: GlbMetadata["chunks"] = [];
  const limitations: string[] = [];
  const regions: GpuAssetRegion[] = [];
  const end = Math.min(declaredLength, fileSize);
  let jsonStatus: GlbMetadata["json_status"] = "invalid";
  let json: Readonly<Record<string, unknown>> = {};
  let bin: GlbMetadata["chunks"][number] | undefined;
  let regionsExamined: GpuAssetLayout<GlbMetadata>["regionsExamined"] =
    "complete";
  let at = 12;
  for (let index = 0; at + 8 <= end; index++) {
    if (index === MAX_GLB_CHUNKS) {
      regionsExamined = "unknown";
      limitations.push(
        `The GLB has more than ${String(MAX_GLB_CHUNKS)} chunks; chunks from offset ${String(at)} were not listed.`,
      );
      break;
    }
    const chunkHeader = await read(at, 8);
    if (chunkHeader.length < 8) break;
    const chunk = new BinaryReader(chunkHeader, true, "glb");
    const length = chunk.u32(0);
    const type = chunk.u32(4);
    if (index === 0 && type !== GLB_JSON)
      throw malformed("glb", "the first GLB chunk is not JSON", at);
    if (length % 4 !== 0)
      throw malformed("glb", "GLB chunk length is not 4-byte aligned", at);
    const offset = at + 8;
    if (offset + length > declaredLength)
      throw malformed("glb", "GLB chunk crosses the declared GLB length", at);
    const kind =
      type === GLB_JSON ? "JSON" : type === GLB_BIN ? "BIN" : undefined;
    const record = {
      type: kind ?? type.toString(16).padStart(8, "0"),
      offset,
      length,
    };
    chunks.push(record);
    regions.push({
      path: `chunks/${String(index)}.${kind === "JSON" ? "json" : "bin"}`,
      role:
        kind === "JSON" ? "json-chunk" : kind === "BIN" ? "bin-chunk" : "chunk",
      index,
      offset,
      length,
    });
    if (index === 0 && offset + length <= fileSize) {
      const parsed = await readGlbJsonChunk(read, offset, length);
      jsonStatus = parsed.status;
      json = parsed.json;
    }
    if (kind === "BIN") bin ??= record;
    at += 8 + length;
  }
  if (
    regionsExamined === "complete" &&
    declaredLength <= fileSize &&
    at !== declaredLength
  )
    throw malformed(
      "glb",
      `GLB chunks end at ${String(at)}, not at the declared length ${String(declaredLength)}`,
      at,
    );
  if (version === 2) {
    const misplaced = chunks.find(
      ({ type }, index) =>
        (type === "JSON" && index !== 0) || (type === "BIN" && index !== 1),
    );
    if (misplaced !== undefined) {
      regionsExamined = "unknown";
      limitations.push(
        `GLB 2 allows one initial JSON chunk and an optional BIN chunk in second position. The ${misplaced.type} chunk with data at offset ${String(misplaced.offset)} is out of place.`,
      );
    }
  }
  if (jsonStatus !== "parsed") regionsExamined = "unknown";
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(json))
    if (Array.isArray(value)) counts[key] = value.length;
  const bufferViews = arrayOf(json["bufferViews"]);
  if (Object.hasOwn(json, "images") && !Array.isArray(json["images"])) {
    regionsExamined = "unknown";
    limitations.push(
      "The GLB images member is not a JSON array; embedded images were not listed.",
    );
  }
  const images = boundedList(arrayOf(json["images"]), MAX_GLB_IMAGES);
  if (images.omitted > 0) regionsExamined = "unknown";
  let invalidUriViews = 0;
  let conflictingImages = 0;
  let unresolvedImages = 0;
  let externalImages = 0;
  const buffers = arrayOf(json["buffers"]);
  const firstBuffer = asRecord(buffers[0]);
  const bufferLength =
    firstBuffer?.["uri"] === undefined
      ? indexOf(firstBuffer?.["byteLength"])
      : undefined;
  if (
    version === 2 &&
    bufferLength !== undefined &&
    (bin === undefined
      ? at === declaredLength
      : bin.length < bufferLength || bin.length - bufferLength > 3)
  ) {
    regionsExamined = "unknown";
    limitations.push(
      bin === undefined
        ? `GLB buffers[0] declares ${String(bufferLength)} embedded bytes but the file has no BIN chunk.`
        : bin.length < bufferLength
          ? `The GLB BIN chunk declares ${String(bin.length)} bytes but buffers[0] requires ${String(bufferLength)}.`
          : `The GLB BIN chunk contains ${String(bin.length - bufferLength)} bytes beyond buffers[0]. Alignment permits at most 3 padding bytes.`,
    );
  }
  const embeddedByteLimit =
    bufferLength === undefined
      ? undefined
      : Math.min(bufferLength, bin?.length ?? 0);
  if (images.omitted > 0)
    limitations.push(
      `The GLB declares ${String(images.omitted)} image(s) past the ${String(MAX_GLB_IMAGES)}-image listing allowance; their bytes stay inside the BIN chunk region.`,
    );
  images.items.forEach((image, index) => {
    const imageRecord = asRecord(image);
    if (imageRecord === undefined) {
      unresolvedImages++;
      return;
    }
    if (imageRecord["bufferView"] === undefined) {
      if (typeof imageRecord["uri"] === "string") {
        if (!isDataUri(imageRecord["uri"])) externalImages++;
      } else unresolvedImages++;
      return;
    }
    if (Object.hasOwn(imageRecord, "uri")) {
      conflictingImages++;
      return;
    }
    const viewIndex = indexOf(imageRecord["bufferView"]);
    const view =
      viewIndex === undefined ? undefined : asRecord(bufferViews[viewIndex]);
    if (view === undefined) {
      unresolvedImages++;
      return;
    }
    const bufferIndex = indexOf(view["buffer"]);
    const buffer =
      bufferIndex === undefined ? undefined : asRecord(buffers[bufferIndex]);
    if (buffer !== undefined && typeof buffer["uri"] === "string") {
      if (!isDataUri(buffer["uri"])) externalImages++;
      if (imageViewRange(view, indexOf(buffer["byteLength"])) === undefined)
        invalidUriViews++;
      return;
    }
    const range =
      bufferIndex === 0 ? imageViewRange(view, embeddedByteLimit) : undefined;
    if (bin === undefined || range === undefined) {
      unresolvedImages++;
      return;
    }
    const { start, length } = range;
    const mime = imageRecord["mimeType"];
    const extension =
      typeof mime === "string"
        ? (GLB_MIME_EXTENSIONS.get(mime) ?? "bin")
        : "bin";
    regions.push({
      path: `images/${String(index)}.${extension}`,
      role: "image",
      index,
      offset: bin.offset + start,
      length,
    });
  });
  if (invalidUriViews > 0) {
    regionsExamined = "unknown";
    limitations.push(
      `${String(invalidUriViews)} GLB image(s) lack a valid nonempty range within their declared URI-backed buffer.`,
    );
  }
  if (conflictingImages > 0) {
    regionsExamined = "unknown";
    limitations.push(
      `${String(conflictingImages)} GLB image(s) declare both uri and bufferView. Their sources are ambiguous and were not listed.`,
    );
  }
  if (unresolvedImages > 0) {
    regionsExamined = "unknown";
    limitations.push(
      `${String(unresolvedImages)} GLB image(s) name no URI and no bufferView that resolves inside the BIN chunk; they were not listed.`,
    );
  }
  const asset = asRecord(json["asset"]);
  const fit = fitRegions("GLB", regions, fileSize, declaredLength);
  return {
    metadata: {
      kind: "glb",
      version,
      declared_length: declaredLength,
      chunks,
      asset_version:
        typeof asset?.["version"] === "string" ? asset["version"] : null,
      asset_generator:
        typeof asset?.["generator"] === "string" ? asset["generator"] : null,
      counts,
      extensions_used: arrayOf(json["extensionsUsed"]).filter(
        (value): value is string => typeof value === "string",
      ),
      json_status: jsonStatus,
      external_images: externalImages,
      extent_check: fit.extent,
    },
    regions: fit.regions,
    limitations: [
      ...fit.limitations,
      ...limitations,
      ...(jsonStatus === "parsed"
        ? []
        : [
            jsonStatus === "limit"
              ? `The GLB JSON chunk exceeds the ${String(GLB_JSON_PARSE_BYTES)}-byte parse allowance; collection counts were not read.`
              : "The GLB JSON chunk is not a readable JSON object; collection counts were not read.",
          ]),
    ],
    regionsExamined,
  };
};

const ktxDimensionLimitations = (
  faces: number,
  dimensions: Pick<KtxMetadata, "pixel_width" | "pixel_height" | "pixel_depth">,
  levels: number,
  paletted = false,
): string[] => {
  const {
    pixel_width: width,
    pixel_height: height,
    pixel_depth: depth,
  } = dimensions;
  if (faces === 1) {
    if (width === 0) return ["Texture pixel width must be greater than zero."];
    if (depth > 0 && height === 0)
      return [
        "A texture with nonzero pixel depth must have a nonzero pixel height.",
      ];
  } else if (paletted)
    return [
      `A paletted KTX texture must have one face but declares a face count of ${String(faces)}.`,
    ];
  else if (faces !== 6)
    return [
      `The declared face count is ${String(faces)}. Expected one face or six cubemap faces.`,
    ];
  else if (width === 0 || width !== height || depth !== 0)
    return [
      `Cubemap faces must be square with zero pixel depth. The header declares ${String(width)} by ${String(height)} with depth ${String(depth)}.`,
    ];
  const longest = Math.max(width, height, depth);
  const maximum = 1 + Math.floor(Math.log2(longest));
  if (levels > maximum)
    return [
      `The header declares ${String(levels)} mip levels, but the largest dimension of ${String(longest)} allows at most ${String(maximum)}.`,
    ];
  return [];
};

const ktxLevel = (index: number, offset: number, length: number) => ({
  path: `levels/${String(index)}.bin`,
  role: "level" as const,
  index,
  offset,
  length,
});

export const ktxLayout = async (
  header: Buffer,
  fileSize: number,
  read: AssetRead,
): Promise<GpuAssetLayout<KtxMetadata>> => {
  if (header.length < 64)
    throw truncatedInput("ktx", "KTX header is cut off", {
      offset: 0,
      extent: { availableBytes: header.length, requiredBytes: 64 },
    });
  const marker = new BinaryReader(header, true, "ktx").u32(12);
  const endianness =
    marker === 0x04030201
      ? "little"
      : marker === 0x01020304
        ? "big"
        : undefined;
  if (endianness === undefined)
    throw malformed("ktx", "KTX endianness field is neither byte order", 12);
  const little = endianness === "little";
  const fields = new BinaryReader(header, little, "ktx");
  const field = (index: number) => fields.u32(16 + index * 4);
  const arrayElements = field(8);
  const faces = field(9);
  const levels = field(10);
  const keyValueBytes = field(11);
  const internalFormat = field(3);
  const paletted = internalFormat >= 0x8b90 && internalFormat <= 0x8b99;
  const storedLevels = paletted ? 1 : Math.max(1, levels);
  if (levels > MAX_LEVELS)
    throw malformed("ktx", `KTX declares ${String(levels)} mip levels`, 56);
  const regions: GpuAssetRegion[] = [];
  if (keyValueBytes > 0)
    regions.push({
      path: "key-value-data.bin",
      role: "key-value-data",
      index: 0,
      offset: 64,
      length: keyValueBytes,
    });
  let at = 64 + keyValueBytes;
  let levelsRead = 0;
  const paddingCounts = new NonzeroByteCounts();
  const cube = !paletted && faces === 6 && arrayElements === 0;
  for (; levelsRead < storedLevels; levelsRead++) {
    const sizeBytes = await read(at, 4);
    if (sizeBytes.length < 4) break;
    const imageSize = new BinaryReader(sizeBytes, little, "ktx").u32(0);
    const stored = cube
      ? 6 * (imageSize + ((4 - (imageSize % 4)) % 4))
      : imageSize;
    regions.push(ktxLevel(levelsRead, at + 4, stored));
    const paddingStart = at + 4 + stored;
    at = paddingStart + ((4 - (stored % 4)) % 4);
    if (at === paddingStart || paddingStart >= fileSize) continue;
    const padding = await read(paddingStart, at - paddingStart);
    paddingCounts.observe(padding, paddingStart);
  }
  const fit = fitRegions("KTX", regions, fileSize, at);
  const missingLevels = levelsRead < storedLevels;
  if (missingLevels)
    fit.limitations.push(
      `KTX requires ${String(storedLevels)} image data block(s) but the file ends at ${String(fileSize)} after ${String(levelsRead)}; the file is truncated.`,
    );
  const hasNonzeroPadding = paddingCounts.firstNonzero !== undefined;
  if (hasNonzeroPadding)
    fit.limitations.push(
      `${String(paddingCounts.nonzeroBytes)} nonzero byte(s) in KTX mip padding, the first at offset ${String(paddingCounts.firstNonzero)}, were not exposed as entries.`,
    );
  const dimensions = {
    pixel_width: field(5),
    pixel_height: field(6),
    pixel_depth: field(7),
  };
  const headerIssues = ktxDimensionLimitations(
    faces,
    dimensions,
    levels,
    paletted,
  );
  const extent: AssetExtent = missingLevels ? "truncated" : fit.extent;
  return {
    metadata: {
      kind: "ktx",
      endianness,
      gl_type: field(0),
      gl_type_size: field(1),
      gl_format: field(2),
      gl_internal_format: internalFormat,
      gl_base_internal_format: field(4),
      ...dimensions,
      array_elements: arrayElements,
      faces,
      mip_levels: levels,
      key_value_bytes: keyValueBytes,
      levels_read: levelsRead,
      extent_check: extent,
    },
    regions: fit.regions,
    limitations: [...fit.limitations, ...headerIssues],
    regionsExamined:
      hasNonzeroPadding || headerIssues.length > 0 ? "unknown" : "complete",
  };
};

const KTX2_SUPERCOMPRESSION = ["none", "BasisLZ", "Zstandard", "ZLIB"];

const KTX2_LEVEL_ALIGNMENTS: readonly (readonly [number, number])[] = [
  [22, 4],
  [36, 12],
  [83, 4],
  [90, 12],
  [97, 8],
  [100, 4],
  [103, 8],
  [106, 12],
  [109, 16],
  [112, 8],
  [115, 16],
  [118, 24],
  [121, 32],
  [129, 4],
  [130, 8],
];

const KTX2_BLOCK_FORMATS = [
  { first: 131, last: 134, alignment: 8, dimensions: 2 },
  { first: 135, last: 138, alignment: 16, dimensions: 2 },
  { first: 139, last: 140, alignment: 8, dimensions: 2 },
  { first: 141, last: 146, alignment: 16, dimensions: 2 },
  { first: 147, last: 150, alignment: 8, dimensions: 2 },
  { first: 151, last: 152, alignment: 16, dimensions: 2 },
  { first: 153, last: 154, alignment: 8, dimensions: 2 },
  { first: 155, last: 184, alignment: 16, dimensions: 2 },
  { first: 1000054000, last: 1000054007, alignment: 8, dimensions: 2 },
  { first: 1000066000, last: 1000066013, alignment: 16, dimensions: 2 },
  { first: 1000288000, last: 1000288029, alignment: 16, dimensions: 3 },
] as const;

const KTX2_EXTENSION_LEVEL_ALIGNMENTS: readonly (readonly [
  first: number,
  last: number,
  alignment: number,
])[] = [
  [1000156000, 1000156001, 4],
  [1000156007, 1000156008, 4],
  [1000156009, 1000156011, 8],
  [1000156017, 1000156018, 4],
  [1000156019, 1000156021, 8],
  [1000156027, 1000156028, 8],
  [1000340000, 1000340001, 4],
  [1000460000, 1000460003, 4],
  [1000464000, 1000464000, 4],
  [1000470000, 1000470001, 4],
  [1000609000, 1000609001, 4],
  [1000609002, 1000609002, 8],
  [1000609003, 1000609004, 4],
  [1000609005, 1000609005, 8],
  [1000609006, 1000609007, 4],
  [1000609008, 1000609008, 8],
  [1000609009, 1000609010, 4],
  [1000609011, 1000609011, 8],
];

const KHR_DF_MODEL_UASTC = 166;

const ktx2BasicDescriptor = async (
  dfd: Ktx2Metadata["dfd"],
  header: Buffer,
  read: AssetRead,
) => {
  const sizeWordBytes = 4;
  const basicHeaderBytes = 24;
  const prefixBytes = sizeWordBytes + basicHeaderBytes;
  if (dfd.length < prefixBytes) return undefined;
  const end = dfd.offset + prefixBytes;
  const block =
    end <= header.length
      ? header.subarray(dfd.offset, end)
      : await read(dfd.offset, prefixBytes);
  if (block.length < prefixBytes) return undefined;
  const fields = new BinaryReader(block, true, "ktx2");
  const blockBytes = fields.u16(10);
  if (
    fields.u32(0) !== dfd.length ||
    fields.u32(4) !== 0 ||
    fields.u16(8) !== 2 ||
    blockBytes < basicHeaderBytes ||
    blockBytes > dfd.length - sizeWordBytes
  )
    return undefined;
  return { colorModel: fields.u8(12), bytesPlane0: fields.u8(20) };
};

const ktx2FallbackLevelAlignment = (
  vkFormat: number,
  texelBlockBytes: number | undefined,
): number | undefined => {
  if (vkFormat !== 0)
    return (
      KTX2_LEVEL_ALIGNMENTS.find(([highest]) => vkFormat <= highest)?.[1] ??
      KTX2_EXTENSION_LEVEL_ALIGNMENTS.find(
        ([first, last]) => vkFormat >= first && vkFormat <= last,
      )?.[2]
    );
  if (texelBlockBytes === undefined || texelBlockBytes === 0) return undefined;
  return texelBlockBytes % 4 === 0
    ? texelBlockBytes
    : texelBlockBytes * (texelBlockBytes % 2 === 0 ? 2 : 4);
};

const ktx2ExtentLimitations = async (
  headerEnd: number,
  gapEnd: number,
  fileSize: number,
  levelAlignment: number | undefined,
  regions: readonly GpuAssetRegion[],
  read: AssetRead,
): Promise<readonly string[]> => {
  let reach = headerEnd;
  let overlaps = 0;
  let firstOverlap: number | null = null;
  const padding: { offset: number; size: number }[] = [];
  for (const region of regions
    .filter((region) => region.length > 0)
    .sort((left, right) => left.offset - right.offset)) {
    if (region.offset < reach) {
      overlaps += 1;
      firstOverlap ??= region.offset;
    } else if (region.offset > reach) {
      const alignment =
        region.role === "supercompression-global-data"
          ? 8
          : region.role === "level"
            ? levelAlignment
            : undefined;
      if (
        alignment !== undefined &&
        Math.ceil(reach / alignment) * alignment === region.offset
      ) {
        const bytes = await read(reach, region.offset - reach);
        if (
          bytes.length === region.offset - reach &&
          bytes.every((byte) => byte === 0)
        )
          padding.push({ offset: reach, size: region.offset - reach });
      }
    }
    reach = Math.max(reach, region.offset + region.length);
  }
  const gap = unaccountedBytes(headerEnd, gapEnd, [
    ...regions
      .filter((region) => region.offset <= fileSize)
      .map((region) => ({ offset: region.offset, size: region.length })),
    ...padding,
  ]);
  return [
    ...(gap.firstOffset === null
      ? []
      : [
          `${String(gap.bytes)} byte(s) in ${String(gap.ranges)} range(s), the first at offset ${String(gap.firstOffset)}, lie outside the header, level index and every declared region and were not exposed as entries.`,
        ]),
    ...(firstOverlap === null
      ? []
      : [
          `${String(overlaps)} declared KTX2 region(s), the first at offset ${String(firstOverlap)}, overlap bytes already claimed by the header, level index or another declared region.`,
        ]),
  ];
};

const ktx2LevelLengthLimitations = (
  scheme: number,
  levels: Ktx2Metadata["levels"],
): string[] => {
  if (scheme !== 0 && scheme !== 1) return [];
  const limitations: string[] = [];
  for (const [level, row] of levels.entries()) {
    if (row.uncompressed_length === (scheme === 0 ? row.length : 0)) continue;
    const requirement =
      scheme === 0
        ? `match byteLength ${String(row.length)} without supercompression`
        : "be zero for BasisLZ";
    limitations.push(
      `KTX2 level ${String(level)} declares uncompressedByteLength ${String(row.uncompressed_length)}. It must ${requirement}.`,
    );
  }
  return limitations;
};

export const ktx2Layout = async (
  header: Buffer,
  fileSize: number,
  read: AssetRead,
): Promise<GpuAssetLayout<Ktx2Metadata>> => {
  if (header.length < 80)
    throw truncatedInput("ktx2", "KTX2 header is cut off", {
      offset: 0,
      extent: { availableBytes: header.length, requiredBytes: 80 },
    });
  const fields = new BinaryReader(header, true, "ktx2");
  const u64 = (
    reader: BinaryReader,
    base: number,
    at: number,
    field: string,
  ) => {
    const value = reader.word(at, 64);
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw malformed("ktx2", `${field} is not a safe byte count`, base + at);
    return Number(value);
  };
  const levelCount = fields.u32(40);
  const levels = Math.max(1, levelCount);
  if (levels > MAX_LEVELS)
    throw malformed("ktx2", `KTX2 declares ${String(levelCount)} levels`, 40);
  const indexOffset = 80;
  const index = await read(indexOffset, levels * 24);
  if (index.length < levels * 24)
    throw truncatedInput("ktx2", "KTX2 level index is cut off", {
      offset: indexOffset,
      extent: {
        availableBytes: indexOffset + index.length,
        requiredBytes: indexOffset + levels * 24,
      },
    });
  const indexFields = new BinaryReader(index, true, "ktx2");
  const levelRows = Array.from({ length: levels }, (_, level) => ({
    offset: u64(indexFields, indexOffset, level * 24, "level byteOffset"),
    length: u64(indexFields, indexOffset, level * 24 + 8, "level byteLength"),
    uncompressed_length: u64(
      indexFields,
      indexOffset,
      level * 24 + 16,
      "level uncompressedByteLength",
    ),
  }));
  const dfd = { offset: fields.u32(48), length: fields.u32(52) };
  const kvd = { offset: fields.u32(56), length: fields.u32(60) };
  const sgd = {
    offset: u64(fields, 0, 64, "sgdByteOffset"),
    length: u64(fields, 0, 72, "sgdByteLength"),
  };
  const regions: GpuAssetRegion[] = [
    ...(
      [
        [dfd, "data-format-descriptor", "dfd.bin"],
        [kvd, "key-value-data", "kvd.bin"],
        [sgd, "supercompression-global-data", "sgd.bin"],
      ] as const
    ).flatMap(([range, role, path]) =>
      range.length === 0
        ? []
        : [{ path, role, index: 0, ...range } satisfies GpuAssetRegion],
    ),
    ...levelRows.map((row, level) => ktxLevel(level, row.offset, row.length)),
  ];
  const headerEnd = indexOffset + levels * 24;
  const declaredEnd = Math.max(
    headerEnd,
    ...regions
      .filter((region) => region.length > 0)
      .map((region) => region.offset + region.length),
  );
  const fit = fitRegions("KTX2", regions, fileSize, declaredEnd);
  const vkFormat = fields.u32(12);
  const scheme = fields.u32(44);
  const block = KTX2_BLOCK_FORMATS.find(
    ({ first, last }) => vkFormat >= first && vkFormat <= last,
  );
  const dimensions = {
    pixel_width: fields.u32(20),
    pixel_height: fields.u32(24),
    pixel_depth: fields.u32(28),
  };
  const faces = fields.u32(36);
  const headerLimitations = [
    ...ktxDimensionLimitations(faces, dimensions, levelCount),
    ...ktx2LevelLengthLimitations(scheme, levelRows),
  ];
  const needsBlockCheck = dimensions.pixel_height === 0 || levelCount === 0;
  const basic =
    vkFormat === 0 &&
    (scheme === 0 || (scheme !== 1 && needsBlockCheck)) &&
    dfd.offset >= headerEnd &&
    dfd.offset + dfd.length <= fileSize
      ? await ktx2BasicDescriptor(dfd, header, read)
      : undefined;
  if (block || scheme === 1 || basic?.colorModel === KHR_DF_MODEL_UASTC) {
    if (dimensions.pixel_height === 0)
      headerLimitations.push(
        "Block-compressed KTX2 requires a nonzero pixel height.",
      );
    if (block?.dimensions === 3 && dimensions.pixel_depth === 0)
      headerLimitations.push(
        "KTX2 with 3D blocks requires a nonzero pixel depth.",
      );
    if (levelCount === 0)
      headerLimitations.push(
        "Block-compressed KTX2 requires a nonzero level count.",
      );
  }
  const extentLimitations = await ktx2ExtentLimitations(
    headerEnd,
    fit.extent === "trailing-bytes" ? declaredEnd : fileSize,
    fileSize,
    scheme === 0
      ? (block?.alignment ??
          ktx2FallbackLevelAlignment(vkFormat, basic?.bytesPlane0))
      : undefined,
    regions,
    read,
  );
  return {
    metadata: {
      kind: "ktx2",
      vk_format: vkFormat,
      type_size: fields.u32(16),
      ...dimensions,
      layer_count: fields.u32(32),
      face_count: faces,
      level_count: levelCount,
      supercompression_scheme: scheme,
      supercompression_name: KTX2_SUPERCOMPRESSION[scheme] ?? null,
      dfd,
      kvd,
      sgd,
      levels: levelRows,
      extent_check: fit.extent,
    },
    regions: fit.regions,
    limitations: [
      ...fit.limitations,
      ...extentLimitations,
      ...headerLimitations,
    ],
    regionsExamined:
      extentLimitations.length === 0 && headerLimitations.length === 0
        ? "complete"
        : "unknown",
  };
};
