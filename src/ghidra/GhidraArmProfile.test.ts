import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseConfig } from "../config/parseConfig.js";
import type {
  ArmElfMetadata,
  BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import { silentLogger } from "../logger.js";
import { GhidraProvider } from "./GhidraProvider.js";
import {
  ghidraArmBaseFloatFailure,
  ghidraArmProfileParameters,
  ghidraArmLanguageOverride,
} from "./GhidraArmProfile.js";
import { ghidraMipsLanguageOverride } from "./GhidraMipsProfile.js";
import {
  createSimulatedInstallDirectory,
  ghidraProfileInstallationHost as host,
} from "./GhidraInstallation.fixture.js";
import type { GhidraClientOptions } from "./GhidraClientTypes.js";
import type { GhidraHeadlessLauncher } from "./GhidraLauncher.js";
import { GHIDRA_SESSION_CAPABILITIES } from "./GhidraSessionValues.js";
import { ok } from "../domain/result.js";

let installDir = "";
let disposeInstallDir: (() => Promise<void>) | undefined;
beforeAll(async () => {
  const directory = await createSimulatedInstallDirectory(
    "rea-ghidra-arm-admission-",
  );
  installDir = directory.path;
  disposeInstallDir = directory.dispose;
  const languages = join(installDir, "Ghidra/Processors/ARM/data/languages");
  await mkdir(languages, { recursive: true });
  await writeFile(
    join(languages, "ARM.ldefs"),
    `<language_definitions><language processor="ARM" endian="little" size="32" variant="Cortex" version="1.0" slafile="ARM.sla" processorspec="ARM.pspec" id="ARM:LE:32:Cortex"><description>ARM Cortex override fixture</description><compiler name="default" spec="default.cspec" id="default"/></language></language_definitions>`,
  );
});
afterAll(async () => {
  await disposeInstallDir?.();
});
const config = () => {
  const parsed = parseConfig({ GHIDRA_INSTALL_DIR: installDir });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};
const target = (change: Partial<ArmElfMetadata> = {}): BinaryTarget => ({
  path: "/fixture.elf",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "arm",
  availableArchitectures: ["arm"],
  arm: {
    elfClass: 32,
    byteOrder: "little",
    headerSize: 52,
    type: 2,
    flags: 0x05000400,
    cpuArch: 10,
    cpuArchProfile: "A",
    ...change,
  },
});

describe("bounded Ghidra ARM admission", () => {
  it("admits a verified armhf header with a pinned 32-bit v7 language", async () => {
    const ghidra = new GhidraProvider(config(), silentLogger, {}, host);
    expect(ghidra.inspectTargetSupport(target()).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target());
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      arm_elf: {
        elf_class: 32,
        byte_order: "little",
        type: 2,
        flags: 0x05000400,
        cpu_arch: 10,
        cpu_arch_name: "v7",
        cpu_arch_profile: "A",
        float_abi: "hard",
      },
      arm_support_lane: "elf32-exec-le-eabi5-v7-pinned",
      language_id: "ARM:LE:32:v7",
      compiler_spec_id: "default",
      language_selection: "provider-pinned",
    });
  });

  it.each<[string, Partial<ArmElfMetadata>]>([
    ["hard-float ET_DYN with PT_INTERP", { type: 3, hasInterpreter: true }],
    [
      "soft-float ARMv5TE ET_EXEC",
      { flags: 0x05000200, cpuArch: 4, cpuArchProfile: null },
    ],
    [
      "EABI4 ET_EXEC",
      { flags: 0x04000000, cpuArch: null, cpuArchProfile: null },
    ],
    [
      "soft-float ARMv5TEJ ET_DYN with PT_INTERP",
      {
        type: 3,
        hasInterpreter: true,
        flags: 0x05000200,
        cpuArch: 5,
        cpuArchProfile: null,
      },
    ],
    ["soft-float ARMv7-A ET_EXEC", { flags: 0x05000200 }],
    ["hard-float shared library", { type: 3 }],
    [
      "soft-float ARMv5TEJ shared library",
      { type: 3, flags: 0x05000200, cpuArch: 5, cpuArchProfile: null },
    ],
    [
      "soft-float ARMv7-A shared library with an entry flag",
      { type: 3, flags: 0x05000202 },
    ],
    [
      "soft-float ARMv7-A ET_DYN with hardware divide and virtualization",
      {
        type: 3,
        hasInterpreter: true,
        flags: 0x05000200,
        extensions: [
          { tag: 44, value: 2 },
          { tag: 68, value: 3 },
        ],
      },
    ],
  ])(
    "uses the header-selected Ghidra importer for %s",
    async (_name, metadata) => {
      const ghidra = new GhidraProvider(config(), silentLogger, {}, host);
      const value = target(metadata);
      expect(ghidra.inspectTargetSupport(value).status).toBe("supported");
      const resolved = await ghidra.resolveAnalysisProfile(value);
      if (!resolved.ok) throw resolved.error;
      const parameters = resolved.value.profile?.parameters;
      expect(parameters).toMatchObject({
        arm_support_lane: "elf32-le-header-selected",
        arm_elf: {
          type: metadata.type ?? 2,
          flags: metadata.flags ?? 0x05000400,
        },
        language_id: "auto-from-header",
        compiler_spec_id: "auto-default",
      });
      expect(parameters).not.toHaveProperty("language_selection");
      expect(ghidraArmLanguageOverride(value)).toBeUndefined();
    },
  );

  it.each<[string, Partial<ArmElfMetadata>]>([
    ["EABI4 ET_EXEC", { flags: 0x04000000 }],
    [
      "soft-float ARMv5TE ET_EXEC",
      { flags: 0x05000200, cpuArch: 4, cpuArchProfile: null },
    ],
  ])(
    "refuses unsupported extensions in compatibility imports for %s",
    async (_name, metadata) => {
      const ghidra = new GhidraProvider(config(), silentLogger, {}, host);
      const value = target({
        ...metadata,
        extensions: [{ tag: 44, value: 2 }],
      });
      expect(ghidra.inspectTargetSupport(value)).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining("Tag_DIV_use=2"),
      });
      const resolved = await ghidra.resolveAnalysisProfile(value);
      expect(resolved.ok).toBe(false);
    },
  );

  it("admits declarations that leave the divide and virtualization extensions off", () => {
    const ghidra = new GhidraProvider(config(), silentLogger, {}, host);
    const value = target({
      extensions: [
        { tag: 44, value: 1 },
        { tag: 66, value: 0 },
        { tag: 68, value: 0 },
      ],
    });
    expect(ghidra.inspectTargetSupport(value).status).toBe("supported");
  });

  it.each([
    ["ET_REL", 1],
    ["ET_EXEC", 2],
    ["ET_DYN without PT_INTERP", 3],
  ])(
    "commits the base float convention for an ARMv7-A %s with neither float flag",
    async (_name, type) => {
      const ghidra = new GhidraProvider(config(), silentLogger, {}, host);
      const value = target({
        type,
        flags: 0x05000002,
        extensions: [
          { tag: 44, value: 2 },
          { tag: 68, value: 3 },
        ],
      });
      expect(ghidra.inspectTargetSupport(value).status).toBe("supported");
      const resolved = await ghidra.resolveAnalysisProfile(value);
      if (!resolved.ok) throw resolved.error;
      expect(resolved.value.profile?.parameters).toMatchObject({
        arm_support_lane: "elf32-le-eabi5-v7-base-float",
        arm_calling_convention: "softfp-prototype-v1",
        language_id: "auto-from-header",
      });
    },
  );

  it("fails when the session does not confirm the committed float convention", () => {
    const report = {
      policy: "softfp-prototype-v1",
      functions: 1,
      definitions: 0,
    } as const;
    expect(ghidraArmBaseFloatFailure(true, report)).toBeUndefined();
    expect(ghidraArmBaseFloatFailure(false, undefined)).toBeUndefined();
    expect(ghidraArmBaseFloatFailure(true, undefined)).toContain("did not");
    expect(ghidraArmBaseFloatFailure(false, report)).toContain(
      "did not commit",
    );
  });

  it("keeps the v7 pin for ARMv7-A images that declare hardware divide and virtualization", () => {
    expect(
      ghidraArmLanguageOverride(
        target({
          extensions: [
            { tag: 44, value: 2 },
            { tag: 68, value: 3 },
          ],
        }),
      ),
    ).toEqual({ languageId: "ARM:LE:32:v7", compilerSpecId: "default" });
  });

  it("records an unspecified float convention as such", () => {
    const parameters = ghidraArmProfileParameters(
      target({ flags: 0x05000000 }),
    );
    expect(parameters.arm_elf).toMatchObject({ float_abi: "unspecified" });
  });

  it.each([
    [{ elfClass: 64 }, "ELF32"],
    [{ byteOrder: "big" }, "little-endian"],
    [{ type: 1 }, "relocatable objects"],
    [{ type: 3, flags: 0x04000000 }, "EABI5"],
    [{ type: 3, hasInterpreter: true, flags: 0x04000000 }, "EABI5"],
    [{ type: 3, cpuArch: 14 }, "v8-A"],
    [{ type: 3, flags: 0x05800400 }, "BE8"],
    [{ type: 0xffa0 }, "ET_EXEC"],
    [{ flags: 0x03000400 }, "EABI5"],
    [{ flags: 0x05000200, cpuArch: 6 }, "FLOAT_SOFT"],
    [{ flags: 0x05000200, cpuArch: null }, "FLOAT_SOFT"],
    [{ flags: 0x05000200, cpuArchProfile: "R" }, "FLOAT_SOFT"],
    [{ flags: 0x05000200, cpuArch: 5 }, "FLOAT_SOFT"],
    [{ type: 3, flags: 0x05000200, cpuArch: 6 }, "FLOAT_SOFT"],
    [{ flags: 0x05800400 }, "BE8"],
    [{ flags: 0x05000600 }, "FLOAT_SOFT"],
    [
      { flags: 0x05000000, extensions: [{ tag: 28, value: 1 }] },
      "requires EF_ARM_ABI_FLOAT_HARD",
    ],
    [
      { type: 3, flags: 0x05000000, extensions: [{ tag: 28, value: 1 }] },
      "requires EF_ARM_ABI_FLOAT_HARD",
    ],
    [{ flags: 0x05000000, cpuArchProfile: "R" }, "EF_ARM_ABI_FLOAT_HARD"],
    [{ cpuArch: null }, "Tag_CPU_arch"],
    [{ cpuArch: 14 }, "v8-A"],
    [{ cpuArch: 6 }, "v6"],
    [{ cpuArch: 13 }, "v7E-M"],
    [{ cpuArch: 21 }, "v8.1-M Mainline"],
    [{ cpuArch: 22 }, "v9-A"],
    [{ cpuArch: 99 }, "unknown architecture (99)"],
    [{ cpuArchProfile: "R" }, "Realtime profile"],
    [{ cpuArchProfile: "M" }, "Microcontroller profile"],
    [{ cpuArchProfile: null }, "no Tag_CPU_arch_profile"],
    [{ cpuArchProfile: "\u0000" }, "Not Applicable profile"],
    [
      { limitations: ["ARM section header table extends beyond the file"] },
      "ARM section header table extends beyond the file",
    ],
    [
      {
        limitations: [
          "ARM attribute section at file offset 8192 exceeds the 65536-byte inspection bound; declarations remain unknown.",
        ],
      },
      "exceeds the 65536-byte inspection bound",
    ],
    [
      {
        flags: 0x05000200,
        cpuArch: 5,
        cpuArchProfile: null,
        extensions: [{ tag: 68, value: 3 }],
      },
      "Tag_Virtualization_use=3",
    ],
    [{ extensions: [{ tag: 68, value: 4 }] }, "Tag_Virtualization_use=4"],
    [
      { flags: 0x05000200, extensions: [{ tag: 68, value: 127 }] },
      "Tag_Virtualization_use=127",
    ],
    [{ extensions: [{ tag: 66, value: 1 }] }, "Tag_T2EE_use=1"],
  ] satisfies [Partial<ArmElfMetadata>, string][])(
    "refuses an unverified ARM interpretation %j",
    async (change, reason) => {
      const ghidra = new GhidraProvider(config(), silentLogger, {}, host);
      const value = target(change);
      expect(ghidra.inspectTargetSupport(value)).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
      const resolved = await ghidra.resolveAnalysisProfile(value);
      expect(resolved.ok).toBe(false);
    },
  );
});

describe("Ghidra ARM client import wiring", () => {
  it.each(["pinned", "override", "conflicting override"] as const)(
    "binds ARM client import and readback for %s",
    async (mode) => {
      const plain = new GhidraProvider(config(), silentLogger, {}, host);
      const selected = parseConfig({
        GHIDRA_INSTALL_DIR: installDir,
        ...(mode === "pinned"
          ? {}
          : {
              REA_GHIDRA_LANGUAGE_ID: "ARM:LE:32:Cortex",
              REA_GHIDRA_COMPILER_SPEC_ID: "default",
            }),
      });
      if (!selected.ok) throw selected.error;
      const observed: GhidraClientOptions[] = [];
      const ghidra = new GhidraProvider(
        selected.value,
        silentLogger,
        {},
        host,
        (options) => {
          observed.push(options);
          return {
            start: () =>
              Promise.resolve(
                ok({
                  name: "REA Ghidra bridge" as const,
                  run_id: "11111111-1111-4111-8111-111111111111",
                  profile_digest: options.profileDigest,
                  provider: { id: "ghidra" as const, version: "12.1.4" },
                  read_only: false,
                  analysis_complete: true,
                  analysis_timed_out: false,
                  capabilities: [...GHIDRA_SESSION_CAPABILITIES],
                  target: {
                    name: "fixture.elf",
                    language_id: options.expectedLanguageId!,
                    compiler_spec_id: "default",
                    image_base: "0x0",
                    default_address_space: "ram",
                    sha256: "a".repeat(64),
                  },
                }),
              ),
            callTool: () => Promise.resolve(ok(null)),
            close: () => Promise.resolve(ok(null)),
          };
        },
      );
      const resolved = await (
        mode === "conflicting override" ? plain : ghidra
      ).resolveAnalysisProfile(target());
      if (!resolved.ok || resolved.value.profile === null)
        throw new Error("Expected ARM profile");
      const client = closedAfterTest(
        ghidra.createClient(target(), resolved.value.profile),
      );
      const health = await client.execute("health", {});
      if (mode === "conflicting override") {
        expect(health.ok).toBe(false);
        expect(observed).toHaveLength(0);
        return;
      }
      if (!health.ok) throw health.error;
      const language = mode === "pinned" ? "ARM:LE:32:v7" : "ARM:LE:32:Cortex";
      const [options] = observed;
      if (options === undefined) throw new Error("Expected client options");
      expect(options.expectedLanguageId).toBe(language);
      expect(options.expectedCompilerSpecId).toBe("default");
      expect(
        (options.launcher as GhidraHeadlessLauncher).options.languageOverride,
      ).toEqual({ languageId: language, compilerSpecId: "default" });
      expect(
        health.value.limitations.some((value) => value.includes("lane pins")),
      ).toBe(mode === "pinned");
      expect(health.value.limitations).toEqual(
        expect.arrayContaining([expect.stringContaining("float ABI")]),
      );
    },
  );
});

it("derives ARM pin applicability from target facts and keeps MIPS pin ownership separate", () => {
  const admitted = target();
  expect(ghidraArmLanguageOverride(admitted)).toEqual({
    languageId: "ARM:LE:32:v7",
    compilerSpecId: "default",
  });
  expect(ghidraArmLanguageOverride(target({ cpuArch: 14 }))).toBeUndefined();
  expect(ghidraMipsLanguageOverride(admitted)).toBeUndefined();
});
