import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createElfDependenciesService } from "../../../src/composition/binaryDiagnostics/elfDependencies.js";
import { createElfNotesService } from "../../../src/composition/binaryDiagnostics/elfNotes.js";
import { createElfUnwindRangesService } from "../../../src/composition/binaryDiagnostics/elfUnwindRanges.js";
import { createKernelBuildConfigService } from "../../../src/composition/binaryDiagnostics/kernelBuildConfig.js";
import { createKernelModuleService } from "../../../src/composition/binaryDiagnostics/kernelModule.js";
import { createMachoFunctionStartsService } from "../../../src/composition/binaryDiagnostics/machoFunctionStarts.js";
import { createPeUnwindRangesService } from "../../../src/composition/binaryDiagnostics/peUnwindRanges.js";
import {
  primaryAnalysisError,
  resolvedAnalysisError,
} from "../../../src/domain/analysisErrorBase.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { arm64FunctionStartsImage } from "../../../src/native/apple/MachoFunctionStarts.fixture.js";
import {
  peUnwindImage,
  unwindInfo,
} from "../../../src/native/pe/PeUnwindRanges.fixture.js";
import { elfDependencyFixture } from "../../../src/native/elf/ElfDependencies.fixture.js";
import { elfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { elfUnwindFixture } from "../../../src/native/elf/ElfUnwindTables.fixture.js";
import { kernelBuildConfigFixture } from "../../../src/native/elf/KernelBuildConfig.fixture.js";
import { kernelModuleFixture } from "../../../src/native/elf/KernelModule.fixture.js";
import {
  expectRetainedDescriptor,
  withDescriptorCloseFailure,
} from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock(import("node:fs/promises"), { spy: true });

it.each([
  {
    operation: "inspect_elf_notes",
    format: "elf",
    createService: createElfNotesService,
    fixture: elfNoteFixture,
    observed: {
      entries: expect.arrayContaining([
        expect.objectContaining({
          type_name: "gnu_build_id",
          gnu: expect.objectContaining({
            build_id_hex: "0123456789abcdef0123456789abcdef01234567",
          }),
        }),
      ]),
    },
  },
  {
    operation: "inspect_elf_dependencies",
    format: "elf",
    createService: createElfDependenciesService,
    fixture: elfDependencyFixture,
    observed: {
      needed: expect.arrayContaining([
        expect.objectContaining({ name: "libc.so.6" }),
      ]),
    },
  },
  {
    operation: "inspect_elf_unwind_ranges",
    format: "elf",
    createService: createElfUnwindRangesService,
    fixture: elfUnwindFixture,
    observed: {
      ranges: expect.arrayContaining([
        expect.objectContaining({ start: "0x400100", end: "0x400120" }),
      ]),
    },
  },
  {
    operation: "inspect_kernel_build_config",
    format: "elf",
    createService: createKernelBuildConfigService,
    fixture: kernelBuildConfigFixture,
    observed: {
      banner: { version: "6.6.0" },
      config: { status: "present", option_count: 9 },
    },
  },
  {
    operation: "inspect_kernel_module",
    format: "elf",
    createService: createKernelModuleService,
    fixture: kernelModuleFixture,
    observed: {
      versions: {
        entries: expect.arrayContaining([
          expect.objectContaining({
            name: "printk",
            crc_hex: "0000000012345678",
          }),
        ]),
      },
      signature: { status: "present" },
    },
  },
  {
    operation: "inspect_macho_function_starts",
    format: "mach-o",
    createService: createMachoFunctionStartsService,
    fixture: arm64FunctionStartsImage,
    observed: { coverage: { total_starts: 3, total_data_in_code: 3 } },
  },
  {
    operation: "inspect_pe_unwind_ranges",
    format: "pe",
    createService: createPeUnwindRangesService,
    fixture: () =>
      peUnwindImage({
        entries: [{ begin: 0x1000, end: 0x1100, unwind: 0x2000 }],
        blobs: [{ rva: 0x2000, bytes: unwindInfo(0, 2) }],
      }),
    observed: { coverage: { total_entries: 1, primary_entries: 1 } },
  },
])(
  "$operation retains the verified report across descriptor close failure and retry",
  async ({ operation, format, createService, fixture, observed }) => {
    const path = join(
      await createTestTempDirectory("rea-report-finalization-"),
      "source",
    );
    const bytes = fixture();
    await writeFile(path, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const service = createService();
    const real =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const cleanup: Parameters<typeof withDescriptorCloseFailure>[1] = {
      path,
      denied: true,
      handles: [],
    };
    const openFile = vi.mocked(open);
    openFile.mockImplementation(withDescriptorCloseFailure(real, cleanup).open);
    try {
      const parameters = { path, max_file_bytes: bytes.length + 4096 };
      const result = await service.inspect(parameters);
      if (result.ok) throw new Error("Expected retained descriptor cleanup");
      expectRetainedDescriptor(result, cleanup, operation);
      const primary = primaryAnalysisError(result.error);
      const partial = result.error.partialObservation;
      const evidence = parseEvidence(partial);
      expect(evidence).toMatchObject({
        operation,
        parameters,
        subject: { identity: { format, sha256 }, local_path: path },
        normalized_result: {
          artifact: { path, bytes: bytes.length, sha256 },
          ...observed,
        },
      });
      if (operation === "inspect_elf_dependencies")
        expect(evidence.parameters).toEqual(parameters);
      cleanup.denied = false;
      await service.close();
      expect(cleanup.handles[0]?.fd).toBe(-1);
      expect(result.error.cleanupResources).toEqual([]);
      expect(resolvedAnalysisError(result.error)).toBe(primary);
      expect(primary.partialObservation).toBe(partial);
    } finally {
      cleanup.denied = false;
      openFile.mockReset();
      await service.close();
    }
  },
);
