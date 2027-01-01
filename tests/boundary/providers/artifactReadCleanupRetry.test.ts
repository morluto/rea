import type { FileHandle } from "node:fs/promises";
import { writeFile } from "node:fs/promises";

import { join } from "node:path";
import { expectCancellationDuringRetry } from "../../fixtures/descriptorCloseFailure.js";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate, type PhaseGate } from "../../support/lifecycleHarness.js";

const cleanupState = vi.hoisted(() => ({
  failFirstClose: false,
  abortController: undefined as AbortController | undefined,
  firstHandle: undefined as FileHandle | undefined,
  firstHandleCloseAttempts: 0,
  openAttempts: 0,
  retryGate: undefined as PhaseGate | undefined,
}));

const openedFirstHandle = (): FileHandle => {
  const handle = cleanupState.firstHandle;
  if (handle === undefined) throw new Error("Missing admitted descriptor");
  return handle;
};

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      cleanupState.openAttempts += 1;
      const handle = await fs.open(...args);
      const close = handle.close.bind(handle);
      cleanupState.firstHandle ??= handle;
      if (cleanupState.abortController !== undefined)
        setImmediate(() => {
          cleanupState.abortController?.abort();
          cleanupState.abortController = undefined;
        });
      handle.close = async () => {
        if (handle === cleanupState.firstHandle)
          cleanupState.firstHandleCloseAttempts += 1;
        if (
          cleanupState.failFirstClose &&
          handle === cleanupState.firstHandle
        ) {
          cleanupState.failFirstClose = false;
          throw new Error("injected descriptor close failure");
        }
        if (handle === cleanupState.firstHandle && cleanupState.retryGate)
          await cleanupState.retryGate.hold();
        return close();
      };
      return handle;
    },
  };
});

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { inspectDelphiMapInputSchema } from "../../../src/domain/native/delphiMap.js";
import { inspectPythonPycInputSchema } from "../../../src/domain/python/pythonPyc.js";
import { DelphiMapProvider } from "../../../src/native/debugMap/DelphiMapProvider.js";
import type { ExecutionOptions } from "../../../src/ports/AnalysisProvider.js";
import { pythonPycFixture } from "../../../src/python/PythonPyc.fixture.js";
import { PythonPycProvider } from "../../../src/python/PythonPycProvider.js";
import { GoBinaryProvider } from "../../../src/go/GoBinaryProvider.js";
import { LabviewArtifactProvider } from "../../../src/labview/LabviewArtifactProvider.js";
import { PeResourcesProvider } from "../../../src/native/pe/PeResourcesProvider.js";
import { createGoBinaryFixture } from "../../fixtures/go/image.js";
import { labviewContainer } from "../../fixtures/labview/rsrc.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";

import { inspectPeImportsInputSchema } from "../../../src/domain/native/peImports.js";
import { PeImportsProvider } from "../../../src/native/pe/PeImportsProvider.js";
import { peImportImage } from "../../fixtures/binaryDiagnostics/peImports.js";
import { inspectPeLoadConfigInputSchema } from "../../../src/domain/native/peLoadConfig.js";
import { PeLoadConfigProvider } from "../../../src/native/pe/PeLoadConfigProvider.js";
import { peLoadConfigImage } from "../../../src/native/pe/PeLoadConfig.fixture.js";
import { inspectPeCertificatesInputSchema } from "../../../src/domain/native/peCertificates.js";
import { PeCertificatesProvider } from "../../../src/native/pe/PeCertificatesProvider.js";
import { peCertificateFixture } from "../../../src/native/pe/PeCertificates.fixture.js";
import { inspectNativeExportsInputSchema } from "../../../src/domain/native/nativeExports.js";
import { NativeExportsProvider } from "../../../src/native/exports/NativeExportsProvider.js";
import { peExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { inspectWindowsMinidumpInputSchema } from "../../../src/domain/native/windowsMinidump.js";
import { WindowsMinidumpProvider } from "../../../src/native/minidump/WindowsMinidumpProvider.js";
import { windowsMinidumpFixture } from "../../../src/native/minidump/WindowsMinidump.fixture.js";
import { inspectWindowsShortcutInputSchema } from "../../../src/domain/native/windowsShortcut.js";
import { WindowsShortcutProvider } from "../../../src/native/windows/WindowsShortcutProvider.js";
import { windowsShortcutBytes } from "../../fixtures/binaryDiagnostics/windowsShortcut.js";
import { inspectDwarfUnitsInputSchema } from "../../../src/domain/native/dwarfUnits.js";
import { DwarfUnitsProvider } from "../../../src/native/dwarf/DwarfUnitsProvider.js";
import { elfImage } from "../../../src/native/dwarf/DwarfUnits.fixture.js";
import { inspectElfDebugLinkInputSchema } from "../../../src/domain/native/elfDebugLink.js";
import { ElfDebugLinkProvider } from "../../../src/native/elf/ElfDebugLinkProvider.js";
import { elfDebugLinkFixture } from "../../../src/native/elf/ElfDebugLink.fixture.js";
import { inspectV8CodeCacheInputSchema } from "../../../src/domain/v8/v8CodeCache.js";
import { V8CodeCacheProvider } from "../../../src/v8/V8CodeCacheProvider.js";
import { v8CodeCacheFixture } from "../../../src/v8/V8CodeCache.fixture.js";
import { identifyNativeToolchainInputSchema } from "../../../src/domain/native/nativeToolchain.js";
import { NativeToolchainProvider } from "../../../src/native/toolchain/NativeToolchainProvider.js";
import { inspectCppClassesInputSchema } from "../../../src/domain/native/cppClasses.js";
import { CppClassesProvider } from "../../../src/native/cpp/CppClassesProvider.js";
import { buildRttiImage } from "../../fixtures/rttiImage.js";
import { inspectRustBinaryInputSchema } from "../../../src/domain/rust/rustBinary.js";
import { RustBinaryProvider } from "../../../src/rust/RustBinaryProvider.js";
import { createRustImage } from "../../fixtures/rust/image.js";
import { inspectFirmwareArchitectureCandidatesInputSchema } from "../../../src/domain/firmware/firmwareArchitectureCandidates.js";
import { FirmwareArchitectureCandidatesProvider } from "../../../src/firmware/architectureCandidates/FirmwareArchitectureCandidatesProvider.js";

import { cubinFixture } from "../../fixtures/gpu/codeObjects.js";
import { createIl2cppMetadataFixture } from "../../fixtures/il2cpp/metadata.js";
import { ggufFixture } from "../../fixtures/model/model.js";
import {
  cmsMessage,
  profilePlist,
} from "../../fixtures/provisioningProfile.js";
import { inspectFirmwareMmioInputSchema } from "../../../src/domain/firmware/firmwareMmio.js";
import { FirmwareMmioProvider } from "../../../src/firmware/mmio/FirmwareMmioProvider.js";
import { inspectFirmwareVectorTableInputSchema } from "../../../src/domain/firmware/firmwareVectorTable.js";
import { FirmwareVectorTableProvider } from "../../../src/firmware/vectorTable/FirmwareVectorTableProvider.js";
import { inspectGpuCodeObjectsInputSchema } from "../../../src/domain/gpu/gpuCodeObjects.js";
import { GpuCodeObjectsProvider } from "../../../src/gpu/GpuCodeObjectsProvider.js";
import { inspectIl2cppMetadataInputSchema } from "../../../src/domain/il2cpp/il2cppMetadata.js";
import { Il2cppMetadataProvider } from "../../../src/il2cpp/Il2cppMetadataProvider.js";
import { inspectModelArtifactInputSchema } from "../../../src/domain/model/modelArtifactQuery.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import { inspectProvisioningProfileInputSchema } from "../../../src/domain/apple/provisioningProfile.js";
import { ProvisioningProfileProvider } from "../../../src/native/apple/ProvisioningProfileProvider.js";
import { inspectBinaryHardeningInputSchema } from "../../../src/domain/native/binaryHardening.js";
import { BinaryHardeningProvider } from "../../../src/native/hardening/BinaryHardeningProvider.js";
import { elfHardeningFixture } from "../../../src/native/hardening/BinaryHardening.fixture.js";

const bindInspection = <Input, Report>(
  provider: {
    inspect(input: Input, options?: ExecutionOptions): Promise<Report>;
    close(): Promise<void>;
  },
  input: Input,
) => ({
  inspect: (options?: ExecutionOptions) => provider.inspect(input, options),
  close: () => provider.close(),
});

const fileLimits = {
  max_file_bytes: 8 * 1024 * 1024,
  max_metadata_bytes: 16 * 1024 * 1024,
  max_entries: 4096,
};

it.each([
  {
    name: "firmware MMIO",
    filename: "firmware.bin",
    bytes: () => Buffer.alloc(128),
    create: (path: string) =>
      bindInspection(
        new FirmwareMmioProvider(),
        inspectFirmwareMmioInputSchema.parse({
          path,
          architecture: "riscv32",
          base_address: "0x08000000",
        }),
      ),
  },
  {
    name: "firmware vector table",
    filename: "vectors.bin",
    bytes: () => Buffer.alloc(128),
    create: (path: string) =>
      bindInspection(
        new FirmwareVectorTableProvider(),
        inspectFirmwareVectorTableInputSchema.parse({
          path,
          architecture: "armv7-m",
          base_address: "0x08000000",
        }),
      ),
  },
  {
    name: "GPU code object",
    filename: "input.cubin",
    bytes: cubinFixture,
    create: (path: string) =>
      bindInspection(
        new GpuCodeObjectsProvider(),
        inspectGpuCodeObjectsInputSchema.parse({ path }),
      ),
  },
  {
    name: "IL2CPP metadata",
    filename: "global-metadata.dat",
    bytes: () => createIl2cppMetadataFixture().bytes,
    create: (path: string) =>
      bindInspection(
        new Il2cppMetadataProvider(),
        inspectIl2cppMetadataInputSchema.parse({ path }),
      ),
  },
  {
    name: "model artifact",
    filename: "model.gguf",
    bytes: () => ggufFixture().bytes,
    create: (path: string) =>
      bindInspection(
        new ModelArtifactProvider(),
        inspectModelArtifactInputSchema.parse({ path }),
      ),
  },
  {
    name: "provisioning profile",
    filename: "Fixture.mobileprovision",
    bytes: () => cmsMessage(profilePlist()),
    create: (path: string) => {
      const provider = new ProvisioningProfileProvider();
      const input = inspectProvisioningProfileInputSchema.parse({ path });
      return {
        inspect: (options?: ExecutionOptions) =>
          provider.inspect(input, undefined, options),
        close: () => provider.close(),
      };
    },
  },
  {
    name: "binary hardening",
    filename: "program.elf",
    bytes: () => elfHardeningFixture(),
    create: (path: string) =>
      bindInspection(
        new BinaryHardeningProvider(),
        inspectBinaryHardeningInputSchema.parse({ path }),
      ),
  },
  {
    name: "PE import",
    filename: "program.exe",
    bytes: peImportImage,
    create: (path: string) =>
      bindInspection(
        new PeImportsProvider(),
        inspectPeImportsInputSchema.parse({ path }),
      ),
  },
  {
    name: "PE load config",
    filename: "program.exe",
    bytes: peLoadConfigImage,
    create: (path: string) =>
      bindInspection(
        new PeLoadConfigProvider(),
        inspectPeLoadConfigInputSchema.parse({ path }),
      ),
  },
  {
    name: "PE certificate",
    filename: "program.exe",
    bytes: peCertificateFixture,
    create: (path: string) =>
      bindInspection(
        new PeCertificatesProvider(),
        inspectPeCertificatesInputSchema.parse({ path }),
      ),
  },
  {
    name: "native export",
    filename: "program.dll",
    bytes: () => peExportImage({}),
    create: (path: string) =>
      bindInspection(
        new NativeExportsProvider(),
        inspectNativeExportsInputSchema.parse({ path }),
      ),
  },
  {
    name: "Windows minidump",
    filename: "memory.dmp",
    bytes: () => windowsMinidumpFixture().bytes,
    create: (path: string) =>
      bindInspection(
        new WindowsMinidumpProvider(),
        inspectWindowsMinidumpInputSchema.parse({ path }),
      ),
  },
  {
    name: "Windows shortcut",
    filename: "file.lnk",
    bytes: windowsShortcutBytes,
    create: (path: string) =>
      bindInspection(
        new WindowsShortcutProvider(),
        inspectWindowsShortcutInputSchema.parse({ path }),
      ),
  },
  {
    name: "DWARF unit",
    filename: "program.elf",
    bytes: elfImage,
    create: (path: string) =>
      bindInspection(
        new DwarfUnitsProvider(),
        inspectDwarfUnitsInputSchema.parse({ path }),
      ),
  },
  {
    name: "ELF debug link",
    filename: "program.elf",
    bytes: elfDebugLinkFixture,
    create: (path: string) =>
      bindInspection(
        new ElfDebugLinkProvider(),
        inspectElfDebugLinkInputSchema.parse({ path }),
      ),
  },
  {
    name: "V8 code cache",
    filename: "module.jsc",
    bytes: v8CodeCacheFixture,
    create: (path: string) =>
      bindInspection(
        new V8CodeCacheProvider(),
        inspectV8CodeCacheInputSchema.parse({ path }),
      ),
  },
  {
    name: "native toolchain",
    filename: "program.elf",
    bytes: elfImage,
    create: (path: string) =>
      bindInspection(
        new NativeToolchainProvider(),
        identifyNativeToolchainInputSchema.parse({ path }),
      ),
  },
  {
    name: "C++ classes",
    filename: "program.exe",
    bytes: () =>
      buildRttiImage([{ type: ".?AVShape@@", vftables: [{ slots: ["code"] }] }])
        .bytes,
    create: (path: string) =>
      bindInspection(
        new CppClassesProvider(),
        inspectCppClassesInputSchema.parse({ path }),
      ),
  },
  {
    name: "Rust binary",
    filename: "program.elf",
    bytes: () => createRustImage({ format: "elf" }),
    create: (path: string) =>
      bindInspection(
        new RustBinaryProvider(),
        inspectRustBinaryInputSchema.parse({ path }),
      ),
  },
  {
    name: "firmware architecture",
    filename: "program.bin",
    bytes: elfImage,
    create: (path: string) =>
      bindInspection(
        new FirmwareArchitectureCandidatesProvider(),
        inspectFirmwareArchitectureCandidatesInputSchema.parse({ path }),
      ),
  },
  {
    name: "Go binary",
    filename: "program.elf",
    bytes: () => createGoBinaryFixture().bytes,
    create: (path: string) =>
      bindInspection(new GoBinaryProvider(), { path, ...fileLimits }),
  },
  {
    name: "PE resource",
    filename: "program.exe",
    bytes: () => peResourceFixture().bytes,
    create: (path: string) =>
      bindInspection(new PeResourcesProvider(), { path, ...fileLimits }),
  },
  {
    name: "LabVIEW artifact",
    filename: "program.vi",
    bytes: labviewContainer,
    cleanupCancellation: (path: string) => ({
      execution_failure: "cancelled",
      resources: [path],
    }),
    create: (path: string) =>
      bindInspection(new LabviewArtifactProvider(), { path }),
  },
  {
    name: "Delphi MAP",
    filename: "program.map",
    bytes: () => " Address Publics by Name\n 0001:0020 Fixture.Symbol\n",
    create: (path: string) =>
      bindInspection(
        new DelphiMapProvider(),
        inspectDelphiMapInputSchema.parse({ path }),
      ),
  },
  {
    name: "Python bytecode",
    filename: "program.pyc",
    bytes: () => pythonPycFixture(),
    create: (path: string) =>
      bindInspection(
        new PythonPycProvider(),
        inspectPythonPycInputSchema.parse({ path }),
      ),
  },
])(
  "$name provider honors cancellation while retrying a retained descriptor close",
  async ({ filename, bytes, create, cleanupCancellation }) => {
    const root = await createTestTempDirectory("rea-read-cleanup-");
    const path = join(root, filename);
    await writeFile(path, bytes());
    const provider = create(path);
    cleanupState.failFirstClose = true;
    const controller = new AbortController();
    cleanupState.abortController = controller;
    cleanupState.firstHandle = undefined;
    cleanupState.firstHandleCloseAttempts = 0;
    cleanupState.openAttempts = 0;
    try {
      const first = await provider.inspect({
        signal: controller.signal,
      });
      if (first.ok) throw new Error("Injected close failure was not returned");
      expect(projectAnalysisError(first.error)).toMatchObject({
        code: "cleanup_incomplete",
        details: cleanupCancellation?.(path) ?? {
          diagnostics: { primary_error: { code: "cancelled" } },
        },
      });
      if (cleanupCancellation === undefined) {
        expect(first.error.cause).toBeInstanceOf(AggregateError);
        if (!(first.error.cause instanceof AggregateError))
          throw first.error.cause;
        expect(first.error.cause.errors[1]).toMatchObject({
          cleanupResources: [path],
        });
      } else {
        expect(first.error.cause).toBe(controller.signal.reason);
      }
      expect(cleanupState.firstHandleCloseAttempts).toBe(1);
      const retainedHandle = openedFirstHandle();
      expect(retainedHandle.fd).toBeGreaterThanOrEqual(0);

      const gate = phaseGate();
      cleanupState.retryGate = gate;
      await expectCancellationDuringRetry(
        gate,
        (signal) => provider.inspect({ signal }),
        () => {
          expect(cleanupState.openAttempts).toBe(1);
          expect(retainedHandle.fd).toBeGreaterThanOrEqual(0);
        },
      );

      const retry = await provider.inspect();
      expect(retry.ok).toBe(true);
      expect(cleanupState.openAttempts).toBe(2);
      expect(cleanupState.firstHandleCloseAttempts).toBe(2);
      expect(retainedHandle.fd).toBe(-1);
    } finally {
      await provider.close();
      cleanupState.failFirstClose = false;
      cleanupState.abortController = undefined;
      cleanupState.firstHandle = undefined;
      cleanupState.firstHandleCloseAttempts = 0;
      cleanupState.openAttempts = 0;
      cleanupState.retryGate = undefined;
    }
  },
);
