import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createBinaryHardeningService } from "../../../src/composition/binaryDiagnostics/binaryHardening.js";
import { createDwarfUnitsService } from "../../../src/composition/binaryDiagnostics/dwarfUnits.js";
import { createNativeExportsService } from "../../../src/composition/binaryDiagnostics/nativeExports.js";
import { createNativeInitializersService } from "../../../src/composition/binaryDiagnostics/nativeInitializers.js";
import { createNativeToolchainService } from "../../../src/composition/binaryDiagnostics/nativeToolchain.js";
import { createUniffiLibraryService } from "../../../src/composition/binaryDiagnostics/uniffiLibrary.js";
import { createGoBinaryService } from "../../../src/composition/go.js";
import { createRustBinaryService } from "../../../src/composition/rust.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const ELF_IDENT = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);

const TOOLS = [
  ["inspect_native_exports", createNativeExportsService, "unsupported"],
  ["inspect_binary_hardening", createBinaryHardeningService, "unsupported"],
  [
    "inspect_native_initializers",
    createNativeInitializersService,
    "unrecognized",
  ],
  ["inspect_dwarf_units", createDwarfUnitsService, "unsupported"],
  ["inspect_uniffi_library", createUniffiLibraryService, "unrecognized"],
  ["identify_native_toolchain", createNativeToolchainService, "unrecognized"],
  ["inspect_go_binary", createGoBinaryService, "unrecognized"],
  ["inspect_rust_binary", createRustBinaryService, "unrecognized"],
] as const;

const inspect = async (create: (typeof TOOLS)[number][1], bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-native-cut-elf-");
  const path = join(root, "image.so");
  await writeFile(path, bytes);
  const service = create();
  try {
    return await service.inspect({ path });
  } finally {
    await service.close();
  }
};

const CONTROLS = [
  ["an empty file", Buffer.alloc(0)],
  [
    "a short file that differs inside the magic",
    Buffer.from([0x7f, 0x45, 0x58]),
  ],
  [
    "a longer file that only starts like the magic",
    Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x58]), Buffer.alloc(60)]),
  ],
] as const;

describe.each(TOOLS)(
  "%s on a file cut inside the ELF magic",
  (operation, create, refusal) => {
    it.each([1, 2, 3, 4])(
      "reports a %i-byte magic prefix as a truncated identification",
      async (length) => {
        expect(
          await inspect(create, ELF_IDENT.subarray(0, length)),
        ).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisTargetFailureError",
            operation,
            failure: {
              kind: "truncated",
              format: "elf",
              field: "identification",
              offset: 0,
              extent: { availableBytes: length, requiredBytes: 16 },
            },
          },
        });
      },
    );

    it.each(CONTROLS)("does not claim %s as ELF", async (_label, bytes) => {
      expect(await inspect(create, bytes)).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          operation,
          failure: { kind: refusal, format: "native-binary" },
        },
      });
    });
  },
);
