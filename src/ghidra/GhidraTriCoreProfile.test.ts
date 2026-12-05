import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../config/parseConfig.js";
import type {
  BinaryTarget,
  ElfFamilyMetadata,
} from "../domain/binaryTargetTypes.js";
import { HopperProvider } from "../hopper/HopperProvider.js";
import { IdaProvider } from "../ida/IdaProvider.js";
import { silentLogger } from "../logger.js";
import {
  ghidraPinnedLanguage,
  ghidraProfileLanguageOverride,
} from "./GhidraAnalysisProfile.js";
import {
  ghidraProfileInstallationHost as host,
  simulatedInstallDirectory,
} from "./GhidraInstallation.fixture.js";
import { ghidraHeadlessArguments } from "./GhidraLauncher.js";
import { GhidraProvider } from "./GhidraProvider.js";

const TRICORE_LDEFS = `<?xml version="1.0" encoding="UTF-8"?>
<language_definitions>
  <language processor="tricore" endian="little" size="32" variant="default"
            id="tricore:LE:32:default">
    <compiler name="default" spec="tricore.cspec" id="default"/>
  </language>
  <language processor="tricore" endian="little" size="32" variant="TC29x"
            id="tricore:LE:32:tc29x">
    <compiler name="default" spec="tricore.cspec" id="default"/>
  </language>
  <language processor="tricore" endian="little" size="32" variant="TC172x"
            id="tricore:LE:32:tc172x">
    <compiler name="default" spec="tricore.cspec" id="default"/>
  </language>
  <language processor="tricore" endian="little" size="32" variant="TC176x"
            id="tricore:LE:32:tc176x">
    <compiler name="default" spec="tricore.cspec" id="default"/>
  </language>
</language_definitions>
`;

const configFor = (environment: NodeJS.ProcessEnv) => {
  const parsed = parseConfig({ GHIDRA_INSTALL_DIR: "/ghidra", ...environment });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};
const config = configFor({});

const target = (change: Partial<ElfFamilyMetadata> = {}): BinaryTarget => ({
  path: "/fixture/aurix_ecu.elf",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "tricore",
  availableArchitectures: ["tricore"],
  tricore: {
    elfClass: 32,
    byteOrder: "little",
    type: 2,
    flags: 0x0040_0000,
    ...change,
  },
});

describe("bounded Ghidra Infineon TriCore ELF admission", () => {
  it.each([
    [0x0000_0000, "tricore:LE:32:default", "elf32-le-exec-generic"],
    [0x8000_0000, "tricore:LE:32:default", "elf32-le-exec-v1.1"],
    [0x2000_0000, "tricore:LE:32:tc176x", "elf32-le-exec-v1.3-tc176x"],
    [0x0080_0000, "tricore:LE:32:tc172x", "elf32-le-exec-v1.3.1-tc172x"],
    [0x0040_0000, "tricore:LE:32:tc29x", "elf32-le-exec-v1.6-tc29x"],
    [0x0220_0000, "tricore:LE:32:tc29x", "elf32-le-exec-v1.6.1-tc29x"],
    [0x0010_0000, "tricore:LE:32:default", "elf32-le-exec-v1.6.2"],
  ] as const)(
    "admits EABI e_flags %i as %s (%s) with pinned default compilerSpecId",
    async (flags, expectedLang, expectedLane) => {
      const t = target({ flags });
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      expect(ghidra.inspectTargetSupport(t)).toMatchObject({
        status: "supported",
        code: null,
        reason: null,
      });
      const resolved = await ghidra.resolveAnalysisProfile(t);
      if (!resolved.ok) throw resolved.error;
      const params = resolved.value.profile?.parameters ?? {};
      expect(params).toMatchObject({
        architecture: "tricore",
        language_id: expectedLang,
        compiler_spec_id: "default",
        language_selection: "provider-pinned",
        tricore_support_lane: expectedLane,
      });
      expect(ghidraProfileLanguageOverride(params)).toEqual(
        ghidraPinnedLanguage(t),
      );
    },
  );

  it("honors REA_GHIDRA_LANGUAGE_ID overrides against an inspected TriCore catalog", async () => {
    const installDir = await simulatedInstallDirectory("rea-ghidra-tricore-");
    const langDir = join(
      installDir,
      "Ghidra",
      "Processors",
      "tricore",
      "data",
      "languages",
    );
    await mkdir(langDir, { recursive: true });
    await writeFile(join(langDir, "tricore.ldefs"), TRICORE_LDEFS);

    const customCfg = configFor({
      GHIDRA_INSTALL_DIR: installDir,
      REA_GHIDRA_LANGUAGE_ID: "tricore:LE:32:tc172x",
    });
    const ghidra = new GhidraProvider(customCfg, silentLogger, {}, host);
    const resolved = await ghidra.resolveAnalysisProfile(target());
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      language_id: "tricore:LE:32:tc172x",
      language_selection: "configured",
    });
  });

  it.each([
    [{ byteOrder: "big" as const }, "little-endian"],
    [{ type: 1 }, "ET_EXEC"],
    [{ flags: 0x0008_0000 }, "outside the verified EABI"],
    [{ flags: 0x0060_0000 }, "multiple mutually exclusive"],
    [{ flags: 0x0300_0000 }, "simultaneously"],
  ])("fails closed on unverified TriCore ELF metadata %o", (change, text) => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    const support = ghidra.inspectTargetSupport(target(change));
    expect(support).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
    });
    expect(support.reason).toContain(text);
  });

  it("forwards -processor and -cspec default to analyzeHeadless and declines Windows Ghidra P0", async () => {
    const t = target({ flags: 0x0040_0000 });
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    const resolved = await ghidra.resolveAnalysisProfile(t);
    if (!resolved.ok) throw resolved.error;
    const params = resolved.value.profile?.parameters ?? {};
    const languageOverride = ghidraProfileLanguageOverride(params);
    expect(languageOverride).toEqual({
      languageId: "tricore:LE:32:tc29x",
      compilerSpecId: "default",
    });
    if (languageOverride === undefined) {
      throw new Error("expected TriCore languageOverride");
    }
    const args = ghidraHeadlessArguments({
      projectRoot: "/tmp/project",
      targetPath: "/tmp/aurix_ecu.elf",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      languageOverride,
    });
    const procIdx = args.indexOf("-processor");
    expect(procIdx).toBeGreaterThanOrEqual(0);
    expect(args[procIdx + 1]).toBe("tricore:LE:32:tc29x");
    const cspecIdx = args.indexOf("-cspec");
    expect(cspecIdx).toBeGreaterThanOrEqual(0);
    expect(args[cspecIdx + 1]).toBe("default");

    const windowsGhidra = new GhidraProvider(
      config,
      silentLogger,
      {},
      { ...host, platform: "win32" },
    );
    expect(windowsGhidra.inspectTargetSupport(t)).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });

  it("declines TriCore cleanly in Hopper and IDA with Ghidra guidance", () => {
    const t = target();
    const hopperCfg = parseConfig({ HOPPER_PATH: "/usr/local/bin/hopper" });
    if (!hopperCfg.ok) throw hopperCfg.error;
    const hopper = new HopperProvider(hopperCfg.value, silentLogger, {});
    expect(hopper.inspectTargetSupport(t)).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
    });
    const ida = new IdaProvider(config, {});
    const idaSupport = ida.inspectTargetSupport(t);
    expect(idaSupport).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
    });
    expect(idaSupport.reason).toContain("Ghidra");
  });
});
