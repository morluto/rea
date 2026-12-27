import { BinaryReader, matchesMagic } from "./binaryContainer.js";
import type { SpirvMetadata } from "./formatMetadata/spirvMetadata.js";
import {
  captureParseFailure,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "./parseFailure.js";
import { ShaderReflection, shaderLimitation } from "./shaderReflection.js";

export const SPIRV_HEADER_BYTES = 20;
export const SPIRV_MAGICS = [
  Buffer.of(3, 2, 35, 7),
  Buffer.of(7, 35, 2, 3),
] as const;
const byteOrder = (bytes: Uint8Array) =>
  matchesMagic(bytes, SPIRV_MAGICS[0])
    ? "little"
    : matchesMagic(bytes, SPIRV_MAGICS[1])
      ? "big"
      : null;
export const hasSpirvMagic = (bytes: Uint8Array): boolean =>
  byteOrder(bytes) !== null;

const executionModels = new Map<number, string>([
  [0, "Vertex"],
  [1, "TessellationControl"],
  [2, "TessellationEvaluation"],
  [3, "Geometry"],
  [4, "Fragment"],
  [5, "GLCompute"],
  [6, "Kernel"],
  [5267, "TaskNV"],
  [5268, "MeshNV"],
  [5313, "RayGenerationKHR"],
  [5314, "IntersectionKHR"],
  [5315, "AnyHitKHR"],
  [5316, "ClosestHitKHR"],
  [5317, "MissKHR"],
  [5318, "CallableKHR"],
  [5364, "TaskEXT"],
  [5365, "MeshEXT"],
]);
const capabilities = new Map<number, string>([
  [0, "Matrix"],
  [1, "Shader"],
  [2, "Geometry"],
  [3, "Tessellation"],
  [4, "Addresses"],
  [5, "Linkage"],
  [6, "Kernel"],
  [7, "Vector16"],
  [8, "Float16Buffer"],
  [9, "Float16"],
  [10, "Float64"],
  [11, "Int64"],
  [12, "Int64Atomics"],
  [13, "ImageBasic"],
  [14, "ImageReadWrite"],
  [15, "ImageMipmap"],
  [17, "Pipes"],
  [18, "Groups"],
  [19, "DeviceEnqueue"],
  [20, "LiteralSampler"],
  [21, "AtomicStorage"],
  [22, "Int16"],
  [23, "TessellationPointSize"],
  [24, "GeometryPointSize"],
  [25, "ImageGatherExtended"],
  [27, "StorageImageMultisample"],
  [28, "UniformBufferArrayDynamicIndexing"],
  [29, "SampledImageArrayDynamicIndexing"],
  [30, "StorageBufferArrayDynamicIndexing"],
  [31, "StorageImageArrayDynamicIndexing"],
  [32, "ClipDistance"],
  [33, "CullDistance"],
  [34, "ImageCubeArray"],
  [35, "SampleRateShading"],
  [36, "ImageRect"],
  [37, "SampledRect"],
  [38, "GenericPointer"],
  [39, "Int8"],
  [40, "InputAttachment"],
  [41, "SparseResidency"],
  [42, "MinLod"],
  [43, "Sampled1D"],
  [44, "Image1D"],
  [45, "SampledCubeArray"],
  [46, "SampledBuffer"],
  [47, "ImageBuffer"],
  [48, "ImageMSArray"],
  [49, "StorageImageExtendedFormats"],
  [50, "ImageQuery"],
  [51, "DerivativeControl"],
  [52, "InterpolationFunction"],
  [53, "TransformFeedback"],
  [54, "GeometryStreams"],
  [55, "StorageImageReadWithoutFormat"],
  [56, "StorageImageWriteWithoutFormat"],
  [57, "MultiViewport"],
  [61, "GroupNonUniform"],
  [4479, "RayTracingKHR"],
  [5283, "MeshShadingEXT"],
]);

export const readSpirvHeader = (bytes: Buffer) => {
  const endianness = byteOrder(bytes);
  if (endianness === null)
    throw unrecognizedInput("spirv", "Expected SPIR-V magic", {
      offset: 0,
      field: "magic",
    });
  const reader = new BinaryReader(bytes, endianness === "little", "spirv");
  reader.range(0, SPIRV_HEADER_BYTES, "SPIR-V header");
  const version = reader.u32(4),
    major = version >>> 16,
    minor = (version >>> 8) & 255;
  if ((version & 0xff0000ff) !== 0 || major === 0)
    throw malformedInput("spirv", "Invalid SPIR-V version word", {
      offset: 4,
      field: "version",
    });
  if (major !== 1 || minor > 6)
    throw unsupportedInput("spirv", "Unsupported SPIR-V version", {
      offset: 4,
      field: "version",
    });
  const generator_magic = reader.u32(8),
    bound = reader.u32(12),
    schema = reader.u32(16);
  if (bound === 0)
    throw malformedInput("spirv", "SPIR-V ID bound must be positive", {
      offset: 12,
      field: "bound",
    });
  if (schema !== 0)
    throw unsupportedInput("spirv", "Unsupported SPIR-V schema", {
      offset: 16,
      field: "schema",
    });
  return {
    endianness,
    version: { major, minor, formatted: `${String(major)}.${String(minor)}` },
    generator_magic,
    generator_tool_id: generator_magic >>> 16,
    generator_version: generator_magic & 0xffff,
    bound,
    schema,
  } as const;
};

const literalString = (
  reader: BinaryReader,
  [offset, end]: readonly [number, number],
  field: "extension" | "entry point",
  reflection: ShaderReflection,
) => {
  const raw = reader.range(offset, end - offset, field);
  const bytes = reader.little ? raw : Buffer.from(raw).swap32();
  const nul = bytes.indexOf(0);
  const padded = (nul + 4) & ~3;
  if (
    nul < 0 ||
    bytes.subarray(nul, padded).some((byte) => byte !== 0) ||
    (field === "extension" && padded !== bytes.length)
  )
    throw malformedInput(
      "spirv",
      `Invalid NUL termination or padding in SPIR-V ${field}`,
      { offset, field },
    );
  return reflection.text(bytes.subarray(0, nul), offset, field);
};

export const parseSpirv = (bytes: Buffer) => {
  const metadata: SpirvMetadata = {
    kind: "spirv",
    ...readSpirvHeader(bytes),
    capabilities: [],
    extensions: [],
    entry_points: [],
  };
  const reader = new BinaryReader(
    bytes,
    metadata.endianness === "little",
    "spirv",
  );
  const reflection = new ShaderReflection("spirv");
  let offset = SPIRV_HEADER_BYTES;
  const walked = captureParseFailure(() => {
    while (offset < bytes.length) {
      const word = reader.u32(offset),
        count = word >>> 16,
        opcode = word & 0xffff;
      const end = offset + count * 4;
      if (end > bytes.length)
        throw truncatedInput("spirv", "SPIR-V instruction is truncated", {
          offset,
          field: "instruction",
          extent: {
            availableBytes: bytes.length - offset,
            requiredBytes: count * 4,
          },
        });
      if (
        count === 0 ||
        (opcode === 17 && count !== 2) ||
        (opcode === 10 && count < 2) ||
        (opcode === 15 && count < 4)
      )
        throw malformedInput(
          "spirv",
          `Invalid word count for SPIR-V opcode ${String(opcode)}`,
          { offset, field: "word_count" },
        );
      if (opcode === 17) {
        reflection.records(1, offset);
        const id = reader.u32(offset + 4);
        metadata.capabilities.push({
          id,
          name: capabilities.get(id) ?? "unknown",
        });
      } else if (opcode === 10) {
        reflection.records(1, offset);
        metadata.extensions.push(
          literalString(reader, [offset + 4, end], "extension", reflection),
        );
      } else if (opcode === 15) {
        reflection.records(1, offset);
        const id = reader.u32(offset + 4),
          entry_point_id = reader.u32(offset + 8);
        if (entry_point_id === 0 || entry_point_id >= metadata.bound)
          throw malformedInput(
            "spirv",
            "Entry point ID is outside the module bound",
            { offset: offset + 8, field: "entry_point_id" },
          );
        metadata.entry_points.push({
          execution_model: { id, name: executionModels.get(id) ?? "unknown" },
          entry_point_id,
          name: literalString(
            reader,
            [offset + 12, end],
            "entry point",
            reflection,
          ),
        });
      }
      offset = end;
    }
  });
  return {
    metadata,
    examinedWords: (offset - SPIRV_HEADER_BYTES) / 4,
    limitations: walked.ok ? [] : [shaderLimitation(walked.error)],
  };
};
