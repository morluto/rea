import {
  fatImage,
  machoImage,
} from "../../../../src/artifacts/apple/MachoImage.fixture.js";
import { buildManagedPeFixture } from "../../../../src/dotnet/ManagedPe.fixture.js";
import {
  peCertificateFixture,
  pkcs7SignedDataFixture,
} from "../../../../src/native/pe/PeCertificates.fixture.js";
import {
  cmsMessage,
  profilePlist,
  unsupportedCmsType,
} from "../../../fixtures/provisioningProfile.js";
import { appleIpsBytes } from "../../../fixtures/binaryDiagnostics/appleIps.js";
import { peImportImage } from "../../../fixtures/binaryDiagnostics/peImports.js";
import {
  ggufFixture,
  safetensorsFixture,
} from "../../../fixtures/model/model.js";
import { pytorchZipFixture } from "../../../fixtures/model/pytorch.js";
import { peOverlayImage } from "../../../../src/native/pe/PeOverlay.fixture.js";
import {
  ARM64_UNWIND,
  arm64UnwindImage,
  machoUnwindImage,
  unwindInfoSection,
} from "../../../../src/native/apple/MachoUnwindRanges.fixture.js";
import { devicetreeFixture } from "../../../../src/domain/firmware/devicetree.fixture.js";
import { pythonPycFixture } from "../../../../src/python/PythonPyc.fixture.js";
import { targetFailureReaders, type TargetFailureCase } from "../registry.js";

const elfMagicOnly = {
  name: "elf-magic-only",
  bytes: () => Buffer.from("\x7fELF"),
  identity: true,
};

const truncatedElfHeader: TargetFailureCase = {
  ...elfMagicOnly,
  kind: "truncated",
  facts: {
    format: "elf",
    field: "identification",
    offset: 0,
    available_bytes: 4,
    required_bytes: 16,
  },
};

const malformedElfMagic: TargetFailureCase = {
  ...elfMagicOnly,
  kind: "malformed",
};

const unsupportedElfMagic: TargetFailureCase = {
  ...elfMagicOnly,
  kind: "unsupported",
};

const truncatedMzHeader: TargetFailureCase = {
  name: "mz-magic-only",
  kind: "truncated",
  bytes: () => Buffer.from("MZ"),
  facts: {
    format: "native-binary",
    field: "header",
    offset: 0,
    available_bytes: 2,
    required_bytes: 28,
  },
  identity: true,
};

const shortForeignPrefix: TargetFailureCase = {
  name: "short-foreign-prefix",
  kind: "unrecognized",
  bytes: () => Buffer.from("MZ"),
  identity: true,
};

const shortElfMismatch: TargetFailureCase = {
  name: "short-elf-mismatch",
  kind: "unrecognized",
  bytes: () => Buffer.from([0x7f, 0x00]),
  identity: true,
};

const foreignElfHeader: TargetFailureCase = {
  ...elfMagicOnly,
  kind: "unrecognized",
};

const machoObject = {
  name: "arm64-macho-object",
  kind: "unrecognized",
  bytes: () =>
    Buffer.from(
      "z/rt/gwAAAEAAAAAAQAAAAQAAAAYAQAAAAAAAAAAAAAZAAAAmAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
        "AAAAAAAAAAgAAAAAAAAAOAEAAAAAAAAIAAAAAAAAAAcAAAAHAAAAAQAAAAAAAABfX3RleHQAAAAA" +
        "AAAAAAAAX19URVhUAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAA4AQAAAAAAAAAAAAAAAAAAAAQA" +
        "gAAAAAAAAAAAAAAAADIAAAAYAAAAAQAAAAAACwAAAAAAAAAAAAIAAAAYAAAAQAEAAAIAAABgAQAA" +
        "EAAAAAsAAABQAAAAAAAAAAEAAAABAAAAAQAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAWAUsADX9YJAAAADgEAAAAAAAAAAAAAAQAAAA8B" +
        "AAAAAAAAAAAAAABfYW5zd2VyAGx0bXAwAAA=",
      "base64",
    ),
  identity: true,
} satisfies TargetFailureCase;

const managedSectionPastEof = (): Buffer => {
  const bytes = buildManagedPeFixture();
  const pe = bytes.readUInt32LE(0x3c);
  const sections = pe + 24 + bytes.readUInt16LE(pe + 20);
  bytes.writeUInt32LE(bytes.length + 0x1000, sections + 20);
  return bytes;
};

const universalMachoBytes = (): Buffer => {
  const slice = (type: number, subtype: number) => ({
    cpu: { type, subtype },
    bytes: machoImage({ cpu: { type, subtype }, wide: true }),
  });
  return Buffer.from(fatImage([slice(0x01000007, 3), slice(0x0100000c, 0)]));
};

const overlappingUniversalMacho = (): Buffer => {
  const bytes = universalMachoBytes();
  const first = bytes.readUInt32BE(8 + 8);
  const second = bytes.readUInt32BE(8 + 20 + 8);
  bytes.writeUInt32BE(second - first + 16, 8 + 12);
  return bytes;
};

const truncatedUniversalMacho = (): Buffer =>
  universalMachoBytes().subarray(0, 20);

const invalidCertificateEntryLength = (): Buffer => {
  const bytes = peCertificateFixture();
  bytes.writeUInt32LE(4, bytes.readUInt32LE(0x98 + 96 + 4 * 8));
  return bytes;
};

const certificateDirectorySizeAt = 0x98 + 96 + 4 * 8 + 4;

const certificateTableWithDeclaredSize = (size: number): Buffer => {
  const bytes = peCertificateFixture(false, Buffer.from([1]), 0x0001);
  bytes.writeUInt32LE(size, certificateDirectorySizeAt);
  return bytes;
};

const certificatePaddingCutShort = (): Buffer => {
  const bytes = peCertificateFixture(
    false,
    pkcs7SignedDataFixture("x".repeat(3)),
  );
  const tableSize = bytes.readUInt32LE(certificateDirectorySizeAt);
  bytes.writeUInt32LE(tableSize - 1, certificateDirectorySizeAt);
  return bytes;
};

const truncatedSlices: TargetFailureCase = {
  name: "macho-fat-table-cut-off",
  kind: "truncated",
  bytes: truncatedUniversalMacho,
  facts: { format: "macho", available_bytes: 20, required_bytes: 48 },
  cli: ["--architecture", "arm64"],
  mcp: { architecture: "arm64" },
  identity: true,
};

const managedCase: TargetFailureCase = {
  name: "pe-cli-section-past-eof",
  kind: "malformed",
  bytes: managedSectionPastEof,
  facts: { format: "pe-cli", field: "pe.section-data" },
  identity: false,
};

const overlappingSlices: TargetFailureCase = {
  name: "macho-overlapping-slices",
  kind: "malformed",
  bytes: overlappingUniversalMacho,
  facts: { format: "macho", reason: "Mach-O slices 0 and 1 overlap." },
  cli: ["--architecture", "arm64"],
  mcp: { architecture: "arm64" },
  identity: true,
};

const shortFdtHeader: TargetFailureCase = {
  name: "fdt-header-cut-short",
  kind: "truncated",
  bytes: () => devicetreeFixture().subarray(0, 32),
  facts: {
    format: "devicetree",
    field: "header",
    available_bytes: 32,
    required_bytes: 40,
  },
  identity: true,
};

const fdtTotalsizePastEof = (): Buffer => {
  const bytes = devicetreeFixture();
  return bytes.subarray(0, bytes.length - 16);
};

const safetensorsWeight = (): Buffer =>
  safetensorsFixture(
    JSON.stringify({
      weight: { dtype: "F32", shape: [2], data_offsets: [0, 8] },
    }).padEnd(64, " "),
    Buffer.alloc(8),
  ).bytes;

export default targetFailureReaders([
  {
    operation: "inspect_devicetree",
    cases: [
      unsupportedElfMagic,
      shortFdtHeader,
      {
        name: "fdt-totalsize-past-eof",
        kind: "truncated",
        bytes: fdtTotalsizePastEof,
        facts: {
          format: "devicetree",
          field: "totalsize",
          available_bytes: devicetreeFixture().length - 16,
          required_bytes: devicetreeFixture().length,
        },
        identity: true,
      },
    ],
  },
  {
    operation: "inspect_python_pyc",
    cases: [
      malformedElfMagic,
      {
        name: "pyc-magic-cut-short",
        kind: "truncated",
        bytes: () => Buffer.from([0xcb, 0x0d]),
        facts: {
          format: "python-pyc",
          offset: 0,
          field: "magic",
          available_bytes: 2,
          required_bytes: 4,
        },
        identity: true,
      },
      {
        name: "pyc-invalid-carriage-return",
        kind: "malformed",
        bytes: () => Buffer.from([0xcb, 0x0d, 0x00]),
        facts: { format: "python-pyc" },
        identity: true,
      },
      {
        name: "pyc-header-cut-short",
        kind: "truncated",
        bytes: () => pythonPycFixture("py311").subarray(0, 8),
        facts: {
          format: "python-pyc",
          offset: 0,
          field: "header",
          available_bytes: 8,
          required_bytes: 16,
        },
        identity: true,
      },
    ],
  },
  ...["inspect_native_exports", "inspect_binary_hardening"].map(
    (operation) => ({ operation, cases: [truncatedElfHeader] }),
  ),
  {
    operation: "inspect_v8_code_cache",
    cases: [
      {
        name: "v8-code-cache-short-foreign-magic",
        kind: "unsupported",
        bytes: () => Buffer.from([0xef, 0xbe, 0xad, 0xde, 0, 0, 0, 0]),
        facts: { format: "v8-code-cache" },
        identity: true,
      },
      {
        name: "v8-code-cache-header-cut-short",
        kind: "truncated",
        bytes: () =>
          Buffer.from([0x06, 0x89, 0xde, 0xc0, 0x00, 0x00, 0x00, 0x00]),
        facts: {
          format: "v8-code-cache",
          offset: 0,
          field: "header",
          available_bytes: 8,
          required_bytes: 24,
        },
        identity: true,
      },
    ],
  },
  ...[
    "inspect_elf_notes",
    "inspect_elf_dependencies",
    "inspect_elf_debug_link",
    "inspect_elf_unwind_ranges",
    "inspect_kernel_module",
  ].map((operation) => ({
    operation,
    cases: [
      truncatedElfHeader,
      machoObject,
      shortForeignPrefix,
      shortElfMismatch,
    ],
  })),
  {
    operation: "inspect_elf_unwind_ranges",
    cases: [
      {
        ...machoObject,
        name: "mach-o-magic-only",
        bytes: () => machoObject.bytes().subarray(0, 4),
      },
    ],
  },
  {
    operation: "inspect_elf_dependencies",
    cases: [
      {
        name: "pe32-plus",
        kind: "unrecognized",
        bytes: () => peImportImage({ bits: 64 }),
        facts: { format: "native-binary" },
        identity: true,
      },
    ],
  },
  ...[
    "inspect_pe_imports",
    "inspect_pe_load_config",
    "inspect_pe_resources",
    "inspect_pe_unwind_ranges",
  ].map((operation) => ({
    operation,
    cases: [truncatedMzHeader, foreignElfHeader, machoObject],
  })),
  {
    operation: "inspect_cpp_classes",
    cases: [
      truncatedMzHeader,
      truncatedElfHeader,
      shortElfMismatch,
      machoObject,
    ],
  },
  {
    operation: "inspect_macho_unwind_ranges",
    cases: [
      foreignElfHeader,
      {
        name: "macho-unwind-section-short",
        kind: "truncated",
        bytes: () => arm64UnwindImage({ sectionBytes: 20 }),
        facts: {
          format: "macho",
          field: "unwind_info header",
          available_bytes: 20,
          required_bytes: 28,
        },
        identity: true,
      },
      {
        name: "macho-unwind-version",
        kind: "unsupported",
        bytes: () =>
          machoUnwindImage(unwindInfoSection({ ...ARM64_UNWIND, version: 2 })),
        facts: { format: "macho", field: "version" },
        identity: true,
      },
    ],
  },
  {
    operation: "inspect_pe_overlay",
    cases: [
      truncatedMzHeader,
      foreignElfHeader,
      machoObject,
      {
        name: "pe-overlay-section-past-eof",
        kind: "truncated",
        bytes: () =>
          peOverlayImage({
            fileSize: 0x300,
            sections: [
              { name: ".text", rawOffset: 0x200, rawSize: 0x100 },
              { name: ".data", rawOffset: 0x400, rawSize: 0x100 },
            ],
          }),
        facts: {
          format: "pe",
          offset: 0x400,
          field: "section[1].PointerToRawData",
          available_bytes: 0,
          required_bytes: 0x100,
        },
        identity: true,
      },
      {
        name: "pe-overlay-headers-past-eof",
        kind: "truncated",
        bytes: () => {
          const bytes = peOverlayImage();
          bytes.writeUInt32LE(0x500, 0x98 + 60);
          return bytes;
        },
        facts: {
          format: "pe",
          offset: 0,
          field: "SizeOfHeaders",
          available_bytes: 0x400,
          required_bytes: 0x500,
        },
        identity: true,
      },
    ],
  },
  ...[
    "inspect_go_binary",
    "inspect_rust_binary",
    "inspect_native_initializers",
  ].map((operation) => ({
    operation,
    cases: [truncatedElfHeader, overlappingSlices, truncatedSlices],
  })),
  ...["inspect_dwarf_units", "identify_native_toolchain"].map((operation) => ({
    operation,
    cases: [overlappingSlices, truncatedSlices],
  })),
  {
    operation: "inspect_apple_ips",
    cases: [
      malformedElfMagic,
      {
        name: "ips-truncated-body",
        kind: "malformed",
        bytes: () => appleIpsBytes({ truncateBody: true }),
        identity: true,
      },
    ],
  },
  {
    operation: "inspect_provisioning_profile",
    cases: [
      {
        name: "provisioning-profile-truncated",
        kind: "truncated",
        bytes: () => cmsMessage(profilePlist()).subarray(0, 700),
        facts: {
          format: "provisioning-profile",
          offset: 0,
          available_bytes: 700,
          required_bytes: cmsMessage(profilePlist()).length,
        },
        identity: true,
      },
      {
        name: "provisioning-profile-other-cms-type",
        kind: "malformed",
        bytes: unsupportedCmsType,
        identity: true,
      },
    ],
  },
  {
    operation: "inspect_erlang_beam",
    cases: [
      malformedElfMagic,
      {
        name: "beam-form-header-only",
        kind: "truncated",
        bytes: () => Buffer.from("FOR1"),
        facts: {
          format: "beam",
          offset: 0,
          field: "header",
          available_bytes: 4,
          required_bytes: 12,
        },
        identity: true,
      },
      {
        name: "beam-form-past-eof",
        kind: "truncated",
        bytes: () => Buffer.from("FOR1\0\0\0\x20BEAM", "latin1"),
        facts: {
          format: "beam",
          offset: 8,
          field: "form",
          available_bytes: 4,
          required_bytes: 32,
        },
        identity: true,
      },
      {
        name: "beam-chunk-header-cut-by-form",
        kind: "truncated",
        bytes: () => {
          const bytes = Buffer.alloc(24);
          bytes.write("FOR1");
          bytes.writeUInt32BE(10, 4);
          bytes.write("BEAM", 8);
          bytes.write("AtU8", 12);
          return bytes;
        },
        facts: {
          format: "beam",
          offset: 12,
          field: "chunk_header",
          available_bytes: 6,
          required_bytes: 8,
        },
        identity: true,
      },
    ],
  },
  {
    operation: "inspect_pe_certificates",
    cases: [
      truncatedMzHeader,
      foreignElfHeader,
      machoObject,
      {
        name: "certificate-entry-length-smaller-than-header",
        kind: "malformed",
        bytes: invalidCertificateEntryLength,
        facts: { format: "pe-certificate-table" },
        identity: true,
      },
      {
        name: "certificate-table-past-file-end",
        kind: "truncated",
        bytes: () => certificateTableWithDeclaredSize(24),
        facts: {
          format: "pe-certificate-table",
          offset: 512,
          field: "certificate table",
          available_bytes: 16,
          required_bytes: 24,
        },
        identity: true,
      },
      {
        name: "certificate-entry-header-cut-short",
        kind: "truncated",
        bytes: () => certificateTableWithDeclaredSize(4),
        facts: {
          format: "pe-certificate-table",
          offset: 512,
          field: "WIN_CERTIFICATE header",
          available_bytes: 4,
          required_bytes: 8,
        },
        identity: true,
      },
      {
        name: "certificate-padding-cut-short",
        kind: "truncated",
        bytes: certificatePaddingCutShort,
        facts: {
          format: "pe-certificate-table",
          offset: 870,
          field: "WIN_CERTIFICATE alignment padding",
          available_bytes: 1,
          required_bytes: 2,
        },
        identity: true,
      },
    ],
  },
  ...[
    "inspect_managed_artifact",
    "inspect_managed_members",
    "inspect_managed_native_boundaries",
  ].map((operation) => ({ operation, cases: [managedCase] })),
  {
    operation: "inspect_model_artifact",
    cases: [
      {
        name: "gguf-header-cut-short",
        kind: "truncated",
        bytes: () =>
          Buffer.concat([
            Buffer.from("GGUF"),
            Buffer.from([3, 0, 0, 0]),
            Buffer.alloc(8),
          ]),
        facts: {
          format: "model",
          offset: 0,
          field: "header",
          available_bytes: 16,
          required_bytes: 24,
        },
        identity: false,
      },
      {
        name: "gguf-directory-cut-short",
        kind: "truncated",
        bytes: () =>
          Buffer.concat([
            Buffer.from("GGUF"),
            Buffer.from([3, 0, 0, 0]),
            Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
            Buffer.alloc(8),
          ]),
        facts: {
          format: "model",
          offset: 24,
          field: "directory",
          available_bytes: 0,
          required_bytes: 24,
        },
        identity: false,
      },
      {
        name: "gguf-tensor-data-cut-short",
        kind: "truncated",
        bytes: () => {
          const { bytes, dataOffset } = ggufFixture({
            metadata: [],
            tensors: [
              { name: "w", type: 0, shape: [4n], offset: 0n, bytes: 16 },
            ],
          });
          return bytes.subarray(0, dataOffset + 8);
        },
        partialResult: {
          declared_tensor_count: 1,
          tensor_declarations: [{ name: "w", file_offset: null }],
        },
        facts: {
          format: "model",
          offset: 64,
          field: "tensors.w.data_offset",
          available_bytes: 8,
          required_bytes: 16,
        },
        identity: false,
      },
      {
        name: "safetensors-header-cut-short",
        kind: "truncated",
        bytes: () => safetensorsWeight().subarray(0, 20),
        facts: {
          format: "model",
          offset: 0,
          field: "header",
          available_bytes: 20,
          required_bytes: 72,
        },
        identity: false,
      },
      {
        name: "safetensors-tensor-data-cut-short",
        kind: "truncated",
        bytes: () => safetensorsWeight().subarray(0, 74),
        partialResult: {
          declared_tensor_count: 1,
          tensors: [],
          tensor_declarations: [
            {
              name: "weight",
              file_offset: null,
              storage_validation: "not-established",
            },
          ],
        },
        facts: {
          format: "model",
          offset: 72,
          field: "tensors.weight.data_offsets",
          available_bytes: 2,
          required_bytes: 8,
        },
        identity: false,
      },
      {
        name: "pytorch-zip-entry-cut-short",
        kind: "truncated",
        bytes: () => pytorchZipFixture().subarray(0, 100),
        facts: {
          format: "zip",
          offset: 0,
          field: "data",
          available_bytes: 100,
          required_bytes: 317,
        },
        identity: false,
      },
      {
        name: "pytorch-zip-deferred-entry-cut-short",
        kind: "truncated",
        bytes: () =>
          pytorchZipFixture({ dataDescriptors: true }).subarray(0, 100),
        facts: { format: "zip", offset: 0, field: "data" },
        identity: false,
      },
    ],
  },
  {
    operation: "inspect_windows_shortcut",
    cases: [
      {
        name: "shell-link-header-cut-short",
        kind: "truncated",
        bytes: () =>
          Buffer.from(
            "4c0000000114020000000000c0000000000000460000000000000000",
            "hex",
          ),
        facts: {
          format: "windows-shortcut",
          field: "header",
          available_bytes: 28,
          required_bytes: 76,
        },
        identity: true,
      },
    ],
  },
  {
    operation: "inspect_gpu_code_objects",
    cases: [
      {
        name: "ccob-header-cut-short",
        kind: "truncated",
        bytes: () =>
          Buffer.concat([Buffer.from("CCOB"), Buffer.from([3, 0, 1, 0])]),
        facts: {
          format: "hip-bundle",
          offset: 0,
          field: "header",
          available_bytes: 8,
          required_bytes: 32,
        },
        identity: false,
      },
      {
        name: "clang-bundle-header-cut-short",
        kind: "truncated",
        bytes: () => Buffer.from("__CLANG_OFFLOAD_BUNDLE__\0\0\0\0"),
        facts: {
          format: "hip-bundle",
          offset: 0,
          field: "header",
          available_bytes: 28,
          required_bytes: 32,
        },
        identity: false,
      },
      {
        name: "cuda-fatbin-header-cut-short",
        kind: "truncated",
        bytes: () => Buffer.from([0x50, 0xed, 0x55, 0xba, 1, 0, 16, 0]),
        facts: {
          format: "cuda-fatbin",
          offset: 0,
          field: "header",
          available_bytes: 8,
          required_bytes: 16,
        },
        identity: false,
      },
    ],
  },
]);
