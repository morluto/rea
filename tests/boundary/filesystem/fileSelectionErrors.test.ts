import { createAppleIpsService } from "../../../src/composition/binaryDiagnostics/appleIps.js";
import { createBeamService } from "../../../src/composition/erlang.js";
import { createBinaryHardeningService } from "../../../src/composition/binaryDiagnostics/binaryHardening.js";
import { createDebPackageService } from "../../../src/composition/debPackage.js";
import { createDwarfUnitsService } from "../../../src/composition/binaryDiagnostics/dwarfUnits.js";
import { createElfDebugLinkService } from "../../../src/composition/binaryDiagnostics/elfDebugLink.js";
import { createElfDependenciesService } from "../../../src/composition/binaryDiagnostics/elfDependencies.js";
import { createElfNotesService } from "../../../src/composition/binaryDiagnostics/elfNotes.js";
import { createElfUnwindRangesService } from "../../../src/composition/binaryDiagnostics/elfUnwindRanges.js";
import { createKernelBuildConfigService } from "../../../src/composition/binaryDiagnostics/kernelBuildConfig.js";
import { createKernelModuleService } from "../../../src/composition/binaryDiagnostics/kernelModule.js";
import { createNativeInitializersService } from "../../../src/composition/binaryDiagnostics/nativeInitializers.js";
import { createNativeToolchainService } from "../../../src/composition/binaryDiagnostics/nativeToolchain.js";
import { createPeCertificatesService } from "../../../src/composition/binaryDiagnostics/peCertificates.js";
import { createPeImportsService } from "../../../src/composition/binaryDiagnostics/peImports.js";
import { createPeLoadConfigService } from "../../../src/composition/binaryDiagnostics/peLoadConfig.js";
import { createMachoUnwindRangesService } from "../../../src/composition/binaryDiagnostics/machoUnwindRanges.js";
import { createPeOverlayService } from "../../../src/composition/binaryDiagnostics/peOverlay.js";
import { createPeResourcesService } from "../../../src/composition/binaryDiagnostics/peResources.js";
import { createPythonPycService } from "../../../src/composition/pythonPyc.js";
import { createWindowsShortcutService } from "../../../src/composition/binaryDiagnostics/windowsShortcut.js";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each([
  ["inspect_apple_ips", createAppleIpsService],
  ["inspect_binary_hardening", createBinaryHardeningService],
  ["inspect_deb_package", createDebPackageService],
  ["inspect_dwarf_units", createDwarfUnitsService],
  ["inspect_elf_debug_link", createElfDebugLinkService],
  ["inspect_elf_dependencies", createElfDependenciesService],
  ["inspect_elf_notes", createElfNotesService],
  ["inspect_elf_unwind_ranges", createElfUnwindRangesService],
  ["inspect_erlang_beam", createBeamService],
  ["inspect_kernel_build_config", createKernelBuildConfigService],
  ["inspect_kernel_module", createKernelModuleService],
  ["inspect_macho_unwind_ranges", createMachoUnwindRangesService],
  ["inspect_native_initializers", createNativeInitializersService],
  ["identify_native_toolchain", createNativeToolchainService],
  ["inspect_pe_certificates", createPeCertificatesService],
  ["inspect_pe_imports", createPeImportsService],
  ["inspect_pe_load_config", createPeLoadConfigService],
  ["inspect_pe_overlay", createPeOverlayService],
  ["inspect_pe_resources", createPeResourcesService],
  ["inspect_python_pyc", createPythonPycService],
  ["inspect_windows_shortcut", createWindowsShortcutService],
] as const)(
  "%s reports directory, symlink and missing selections as caller input errors",
  async (operation, createService) => {
    const root = await createTestTempDirectory("rea-file-selection-");
    const path = join(root, "file");
    const alias = join(root, "alias");
    await writeFile(path, "selected");
    await symlink(path, alias);
    const service = closedAfterTest(createService());
    for (const [selected, reason] of [
      [root, "invalid_format"],
      [alias, "invalid_format"],
      [join(root, "missing"), "invalid_value"],
      [join(path, "child"), "invalid_value"],
    ] as const) {
      const result = await service.inspect({ path: selected });
      if (result.ok) throw new Error(`Expected refusal of ${selected}`);
      expect(result.error, selected).toMatchObject({
        _tag: "AnalysisInputError",
        operation,
        issues: [{ path: ["path"], reason, message: expect.any(String) }],
      });
    }
  },
);
