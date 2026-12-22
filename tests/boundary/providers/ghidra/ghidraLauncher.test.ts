import { createHash } from "node:crypto";
import { createTestArtifactResourceScope } from "../../../fixtures/artifactResourceScope.js";
import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { EventEmitter } from "node:events";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fingerprintGhidraProject } from "../../../../src/ghidra/GhidraProjectSnapshot.js";
import { z } from "zod";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { createGhidraTestRuntime } from "../../../fixtures/ghidraRuntime.js";
import type { PrivateRuntimeRoot } from "../../../../src/process/PrivateRuntimeRoot.js";
import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessHandle,
  SpawnedOwnedProviderProcess,
} from "../../../../src/process/ProviderProcess.js";

import { GhidraAdmissionError } from "../../../../src/ghidra/GhidraAdmissionError.js";
import {
  ghidraHeadlessArguments,
  ghidraHeadlessCommand,
  GhidraHeadlessLauncher,
} from "../../../../src/ghidra/GhidraLauncher.js";
import { GHIDRA_RAW_ENTRY_CONTEXT } from "../../../../src/ghidra/GhidraRawBinaryLanguage.js";
import {
  GHIDRA_RISCV_CALLING_CONVENTION_IDS,
  type GhidraRiscvLoadPreparation,
} from "../../../../src/ghidra/GhidraRiscvProfile.js";

const ESP_PREPARATION: GhidraRiscvLoadPreparation = {
  policy: "nobits-reservation-overlay-v1",
  code: {
    index: 15,
    name: ".flash.text",
    address: "0x42000020",
    size: "0xfff2",
    offset: "0xc020",
  },
  reservation: {
    index: 16,
    name: ".flash_rodata_dummy",
    address: "0x42000020",
    size: "0x18000",
  },
};
import { waitFor } from "../../../support/testWait.js";

const fixturePath = fileURLToPath(
  new URL(
    process.platform === "win32"
      ? "../../../fixtures/captureGhidraLaunch.cmd"
      : "../../../fixtures/captureGhidraLaunch.mjs",
    import.meta.url,
  ),
);
const runtimes: PrivateRuntimeRoot[] = [];

const launchCaptureSchema = z.object({
  arguments: z.array(z.string()),
  environment: z.record(z.string(), z.string()),
  descriptor_mode: z.number().int(),
  descriptor_has_token: z.boolean(),
});

const expectOptions = (
  arguments_: readonly string[],
  options: readonly (readonly [string, string])[],
): void => {
  for (const [flag, value] of options) {
    const index = arguments_.indexOf(flag);
    expect(index, flag).toBeGreaterThanOrEqual(0);
    expect(arguments_[index + 1], flag).toBe(value);
  }
};

const expectIsolatedEnvironment = (
  environment: Record<string, string>,
  runtimeRoot: string,
  javaHome: string,
) => {
  expect(environment).toMatchObject({
    HOME: join(runtimeRoot, "home"),
    ...(process.platform === "win32"
      ? {
          USERPROFILE: join(runtimeRoot, "home"),
          APPDATA: join(runtimeRoot, "config"),
          LOCALAPPDATA: join(runtimeRoot, "cache"),
          TEMP: join(runtimeRoot, "tmp"),
          TMP: join(runtimeRoot, "tmp"),
        }
      : {}),
    TMPDIR: join(runtimeRoot, "tmp"),
    XDG_CACHE_HOME: join(runtimeRoot, "cache"),
    XDG_CONFIG_HOME: join(runtimeRoot, "config"),
    XDG_DATA_HOME: join(runtimeRoot, "data"),
    GHIDRA_JAVA_OPTIONS: "",
    JAVA_TOOL_OPTIONS: "",
    JDK_JAVA_OPTIONS:
      process.platform === "win32"
        ? `"-Duser.home=${join(runtimeRoot, "home")}" "-Djava.io.tmpdir=${join(runtimeRoot, "tmp")}" "-XX:-UsePerfData"`
        : "",
    _JAVA_OPTIONS: "",
    JAVA_HOME: javaHome,
    REA_PROCESS_RUN_ID: "d6fcbb66-e829-4ff6-a535-0035aec63139",
  });
  expect(environment.PATH).toBe(
    `${join(javaHome, "bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
  );
};

beforeAll(async () => {
  if (process.platform !== "win32") await chmod(fixturePath, 0o755);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

describe("Ghidra COM loader", () => {
  it("loads explicit COM at its PSP-relative entry before auto-analysis", () => {
    const arguments_ = ghidraHeadlessArguments({
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target.com",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      dosCom: { loader: "ComLoader" },
    });
    expectOptions(arguments_, [
      ["-loader", "ComLoader"],
      ["-processor", "x86:LE:16:Real Mode"],
      ["-cspec", "default"],
    ]);
    expect(arguments_).not.toContain("-loader-baseAddr");
    const prepare = arguments_.indexOf("-preScript");
    expect(arguments_[prepare + 1]).toBe(
      join("/package/bridge", "ReaGhidraPrepareCom.java"),
    );
    expect(prepare).toBeLessThan(arguments_.indexOf("-postScript"));
    expect(arguments_).toContain("-readOnly");
    expect(arguments_).toContain("-deleteProject");
  });

  it("keeps BinaryLoader at 1000:0100 when ComLoader is not selected", () => {
    const arguments_ = ghidraHeadlessArguments({
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target.bin",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      dosCom: { loader: "BinaryLoader" },
    });
    expectOptions(arguments_, [
      ["-loader", "BinaryLoader"],
      ["-loader-baseAddr", "1000:0100"],
      ["-processor", "x86:LE:16:Real Mode"],
      ["-cspec", "default"],
    ]);
    expect(arguments_).toContain(
      join("/package/bridge", "ReaGhidraPrepareCom.java"),
    );
  });
});

describe("Ghidra ESP app loader", () => {
  const importLanguage = {
    languageId: "RISCV:LE:32:default",
    compilerSpecId: "gcc",
  };

  it.skipIf(process.platform === "win32")(
    "hands off the selected dump offsets in a private file before auto-analysis",
    async () => {
      const parent = await createTestTempDirectory("rea-esp-plan-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const targetPath = join(runtime.path, "flash.bin");
      const bridgeScriptPath = join(parent, "ReaGhidraBridge.java");
      const planPath = join(runtime.path, "esp-app-regions.txt");
      const plan = "1077411840\n1107296288,4,48,rx\n1077411840,4,60,rwx\n";
      const javaLaunch = vi.fn<
        NonNullable<GhidraHeadlessLauncher["options"]["javaLaunch"]>
      >(async ({ arguments: args }) => {
        expectOptions(args, [
          ["-import", targetPath],
          ["-loader", "BinaryLoader"],
          ["-loader-baseAddr", "0"],
          ["-loader-applyLabels", "false"],
          ["-processor", importLanguage.languageId],
          ["-cspec", importLanguage.compilerSpecId],
        ]);
        const prepare = args.indexOf("-preScript");
        expect(prepare).toBeGreaterThan(-1);
        expect(args.slice(prepare + 1, prepare + 5)).toEqual([
          join(parent, "ReaGhidraPrepareEspApp.java"),
          importLanguage.languageId,
          importLanguage.compilerSpecId,
          planPath,
        ]);
        expect(prepare).toBeLessThan(args.indexOf("-postScript"));
        expect(await readFile(planPath, "utf8")).toBe(plan);
        expect((await stat(planPath)).mode & 0o777).toBe(0o600);
        const descriptor = await readFile(
          join(runtime.path, "session.json"),
          "utf8",
        );
        expect(descriptor).not.toContain("target_backing");
        throw new Error("fixture stops before process creation");
      });
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "linux",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        analyzeHeadlessPath: fixturePath,
        javaHome: "/opt/fixture-jdk",
        bridgeScriptPath,
        javaLaunch,
        espApp: { ...importLanguage, plan },
      });
      const result = await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "fixture-token",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath,
          targetSha256: "b".repeat(64),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(javaLaunch).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        ok: false,
        error: { cause: { message: "fixture stops before process creation" } },
      });
    },
  );

  it.each([
    { packedProgramPath: "/tmp/checkpoint.gzf" },
    { existingProject: { programName: "old.bin", projectName: "prior" } },
    { languageOverride: importLanguage },
    { seedPath: "/tmp/seeds.json" },
    { platform: "darwin" as const },
  ])("rejects an incompatible import plan %o", (override) => {
    expect(() =>
      ghidraHeadlessArguments({
        projectRoot: "/tmp/project",
        targetPath: "/tmp/flash.bin",
        bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
        descriptorPath: "/tmp/session.json",
        ghidraLogPath: "/tmp/ghidra.log",
        scriptLogPath: "/tmp/script.log",
        platform: "linux",
        espApp: { ...importLanguage, planPath: "/tmp/esp-app-regions.txt" },
        ...override,
      }),
    ).toThrow(GhidraAdmissionError);
  });
});

describe("Ghidra raw-binary loader", () => {
  it("loads caller-supplied architecture and entry before auto-analysis", () => {
    const arguments_ = ghidraHeadlessArguments({
      projectRoot: "/tmp/project",
      targetPath: "/tmp/ecu.bin",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      rawBinary: {
        languageId: "ARM:LE:32:v7",
        compilerSpecId: "default",
        baseAddr: "0x8000000",
        entryPoint: "0x8000000",
      },
    });
    expectOptions(arguments_, [
      ["-loader", "BinaryLoader"],
      ["-loader-baseAddr", "0x8000000"],
      ["-processor", "ARM:LE:32:v7"],
      ["-cspec", "default"],
    ]);
    const prepare = arguments_.indexOf("-preScript");
    expect(arguments_[prepare + 1]).toBe(
      join("/package/bridge", "ReaGhidraPrepareRaw.java"),
    );
    expect(arguments_.slice(prepare + 2, prepare + 6)).toEqual([
      "ARM:LE:32:v7",
      "0x8000000",
      "0x8000000",
      "language-default",
    ]);
    expect(prepare).toBeLessThan(arguments_.indexOf("-postScript"));
    expect(arguments_).toContain("-readOnly");
    expect(arguments_).toContain("-deleteProject");
    expect(arguments_).not.toContain("-loader-applyLabels");
  });

  it("maps file offset 0 at the base and asks for the committed Thumb entry context", () => {
    const arguments_ = ghidraHeadlessArguments({
      projectRoot: "/tmp/project",
      targetPath: "/tmp/flash.bin",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      rawBinary: {
        languageId: "ARM:LE:32:v8-m",
        compilerSpecId: "default",
        baseAddr: "0x8000000",
        entryPoint: "0x80001c4",
        entryContext: { register: "TMode", value: "0x1" },
        applyProcessorLabels: false,
      },
    });
    expectOptions(arguments_, [
      ["-loader", "BinaryLoader"],
      ["-loader-baseAddr", "0x8000000"],
      ["-loader-applyLabels", "false"],
      ["-processor", "ARM:LE:32:v8-m"],
      ["-cspec", "default"],
    ]);
    const prepare = arguments_.indexOf("-preScript");
    expect(arguments_.slice(prepare + 1, prepare + 6)).toEqual([
      join("/package/bridge", "ReaGhidraPrepareRaw.java"),
      "ARM:LE:32:v8-m",
      "0x8000000",
      "0x80001c4",
      "TMode=0x1",
    ]);
  });
});

describe("Ghidra GameCube DOL loader", () => {
  const dolBase = {
    platform: "darwin" as const,
    projectRoot: "/tmp/project",
    targetPath: "/tmp/main.dol",
    bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
    descriptorPath: "/tmp/session.json",
    ghidraLogPath: "/tmp/ghidra.log",
    scriptLogPath: "/tmp/script.log",
  };

  it("loads the DOL as a zero-based BinaryLoader block with the stock language", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...dolBase,
      gamecubeDol: {
        languageId: "PowerPC:BE:32:default",
        sectionFilePath: "/tmp/gamecube-dol-sections.txt",
      },
    });
    expectOptions(arguments_, [
      ["-loader", "BinaryLoader"],
      ["-loader-baseAddr", "0x0"],
      ["-processor", "PowerPC:BE:32:default"],
    ]);
    expect(arguments_).not.toContain("-cspec");
    expect(arguments_.indexOf("-loader")).toBeGreaterThan(
      arguments_.indexOf("-import"),
    );
  });

  it("passes an optional compiler spec only when the override carries one", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...dolBase,
      gamecubeDol: {
        languageId: "PowerPC:BE:32:Gekko_Broadway",
        compilerSpecId: "default",
        sectionFilePath: "/tmp/gamecube-dol-sections.txt",
      },
    });
    expectOptions(arguments_, [
      ["-processor", "PowerPC:BE:32:Gekko_Broadway"],
      ["-cspec", "default"],
    ]);
  });

  it("runs the section pre-script with its section file after the loader", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...dolBase,
      gamecubeDol: {
        languageId: "PowerPC:BE:32:default",
        sectionFilePath: "/tmp/gamecube-dol-sections.txt",
      },
    });
    const prepare = arguments_.indexOf(
      "/package/bridge/ReaGhidraPrepareDol.java",
    );
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(arguments_[prepare - 1]).toBe("-preScript");
    expect(arguments_[prepare + 1]).toBe("/tmp/gamecube-dol-sections.txt");
    expect(prepare).toBeLessThan(arguments_.indexOf("-postScript"));
    expect(arguments_).not.toContain(
      "/package/bridge/ReaGhidraPrepareRaw.java",
    );
    expect(arguments_).not.toContain(
      "/package/bridge/ReaGhidraPrepareCom.java",
    );
    expect(arguments_).toContain("-readOnly");
    expect(arguments_).toContain("-deleteProject");
  });

  it.each([
    ["PSP", { psp: true }],
    ["DOS MZ", { dosMz: true }],
    ["DOS COM", { dosCom: { loader: "ComLoader" } }],
    ["MIPS soft-float", { mipsSoftFloat: true }],
    ["Xtensa call0", { xtensaCall0: true }],
    [
      "RISC-V calling convention",
      { riscvCallingConvention: "ilp32-prototype-v1" },
    ],
    [
      "raw binary",
      {
        rawBinary: {
          languageId: "ARM:LE:32:v7",
          compilerSpecId: "default",
          baseAddr: "0x8000000",
          entryPoint: "0x8000000",
        },
      },
    ],
    [
      "language override",
      { languageOverride: { languageId: "PowerPC:BE:32:Gekko_Broadway" } },
    ],
  ] as const)("refuses a DOL import combined with %s", (_label, conflict) => {
    expect(() =>
      ghidraHeadlessArguments({
        ...dolBase,
        ...conflict,
        gamecubeDol: {
          languageId: "PowerPC:BE:32:default",
          sectionFilePath: "/tmp/gamecube-dol-sections.txt",
        },
      }),
    ).toThrow(
      expect.objectContaining({
        _tag: "GhidraAdmissionError",
        code: "gamecube_dol_combined",
      }),
    );
  });
});

describe("Ghidra headless launcher", () => {
  it("forces the admitted real-mode language and loader for DOS MZ", () => {
    const arguments_ = ghidraHeadlessArguments({
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      dosMz: true,
    });
    expectOptions(arguments_, [
      ["-loader", "MzLoader"],
      ["-processor", "x86:LE:16:Real Mode"],
      ["-cspec", "default"],
    ]);
    expect(arguments_).toContain("-readOnly");
    expect(arguments_).toContain("-deleteProject");
  });
  it("builds a read-only ephemeral import with its bridge descriptor", () => {
    const arguments_ = ghidraHeadlessArguments({
      platform: "darwin",
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
    });
    expect(arguments_.slice(0, 2)).toEqual(["/tmp/project", "rea-project"]);
    expectOptions(arguments_, [
      ["-import", "/tmp/target"],
      ["-log", "/tmp/ghidra.log"],
      ["-scriptlog", "/tmp/script.log"],
      ["-scriptPath", "/package/bridge"],
      ["-postScript", "/package/bridge/ReaGhidraNoReturnFix.java"],
    ]);
    const fix = arguments_.indexOf("/package/bridge/ReaGhidraNoReturnFix.java");
    const bridge = arguments_.indexOf("/package/bridge/ReaGhidraBridge.java");
    expect(fix).toBeLessThan(bridge);
    expect(arguments_[bridge + 1]).toBe("/tmp/session.json");
    expect(arguments_).toContain("-readOnly");
    expect(arguments_).toContain("-deleteProject");
  });
});

describe("Ghidra post-analysis calling-convention scripts", () => {
  it("remaps soft-float storage after the no-return fix and before the bridge", () => {
    const base = {
      platform: "linux" as const,
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
    };
    const soft = "/package/bridge/ReaGhidraMipsSoftFloat.java";
    expect(ghidraHeadlessArguments(base)).not.toContain(soft);
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      mipsSoftFloat: true,
    });
    expect(arguments_[arguments_.indexOf(soft) - 1]).toBe("-postScript");
    expect(
      arguments_.indexOf("/package/bridge/ReaGhidraNoReturnFix.java"),
    ).toBeLessThan(arguments_.indexOf(soft));
    expect(arguments_.indexOf(soft)).toBeLessThan(
      arguments_.indexOf("/package/bridge/ReaGhidraBridge.java"),
    );
    for (const conflict of [
      { psp: true as const },
      { dosMz: true as const },
      { dosCom: { loader: "ComLoader" } as const },
      {
        rawBinary: {
          languageId: "x86:LE:32:default",
          compilerSpecId: "default",
          baseAddr: "0x1000",
          entryPoint: "0x1000",
        },
      },
    ])
      expect(() =>
        ghidraHeadlessArguments({ ...base, mipsSoftFloat: true, ...conflict }),
      ).toThrow(
        expect.objectContaining({
          _tag: "GhidraAdmissionError",
          code: "mips_soft_float_scope",
        }),
      );
  });
});

describe("Ghidra RISC-V calling-convention policy", () => {
  it.each(GHIDRA_RISCV_CALLING_CONVENTION_IDS)(
    "runs the committed RISC-V policy %s after the no-return refit and before the bridge",
    (policy) => {
      const base = {
        platform: "linux" as const,
        projectRoot: "/tmp/project",
        targetPath: "/tmp/target",
        bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
        descriptorPath: "/tmp/session.json",
        ghidraLogPath: "/tmp/ghidra.log",
        scriptLogPath: "/tmp/script.log",
        languageOverride: {
          languageId: "RISCV:LE:32:default",
          compilerSpecId: "gcc",
        },
      };
      const script = "/package/bridge/ReaGhidraRiscvCallingConvention.java";
      const { languageOverride: _pin, ...unpinned } = base;
      expect(ghidraHeadlessArguments(base)).not.toContain(script);
      const arguments_ = ghidraHeadlessArguments({
        ...base,
        riscvCallingConvention: policy,
      });
      const at = arguments_.indexOf(script);
      expect(arguments_.slice(at - 1, at + 2)).toEqual([
        "-postScript",
        script,
        policy,
      ]);
      expect(
        arguments_.indexOf("/package/bridge/ReaGhidraNoReturnFix.java"),
      ).toBeLessThan(at);
      expect(at).toBeLessThan(
        arguments_.indexOf("/package/bridge/ReaGhidraBridge.java"),
      );
      for (const conflict of [
        { psp: true as const },
        { mipsSoftFloat: true as const },
        { dosMz: true as const },
        { dosCom: { loader: "ComLoader" } as const },
        {
          rawBinary: {
            languageId: "x86:LE:32:default",
            compilerSpecId: "default",
            baseAddr: "0x1000",
            entryPoint: "0x1000",
          },
        },
      ])
        expect(() =>
          ghidraHeadlessArguments({
            ...unpinned,
            riscvCallingConvention: policy,
            ...conflict,
          }),
        ).toThrow(
          expect.objectContaining({
            _tag: "GhidraAdmissionError",
            code: "riscv_calling_convention_scope",
          }),
        );
    },
  );
});

describe("Ghidra RISC-V load preparation arguments", () => {
  it("prepares a committed RISC-V section overlap after the loader and before seeds", () => {
    const base = {
      platform: "linux" as const,
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
      languageOverride: {
        languageId: "RISCV:LE:32:default",
        compilerSpecId: "gcc",
      },
      seedPath: "/tmp/runtime/seeds/seeds.tsv",
      disabledAnalyzersPath: "/tmp/runtime/disabled-analyzers.txt",
    };
    const script = "/package/bridge/ReaGhidraPrepareElfLoad.java";
    expect(ghidraHeadlessArguments(base)).not.toContain(script);
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      riscvLoadPreparation: ESP_PREPARATION,
    });
    const at = arguments_.indexOf(script);
    expect(arguments_.slice(at - 1, at + 7)).toEqual([
      "-preScript",
      script,
      "nobits-reservation-overlay-v1",
      "0x42000020",
      "0xfff2",
      "0xc020",
      "0x42000020",
      "0x18000",
    ]);
    expect(at).toBeGreaterThan(arguments_.indexOf("-import"));
    for (const later of [
      "/package/bridge/ReaGhidraApplySeeds.java",
      "/package/bridge/ReaGhidraAnalysisOptions.java",
      "/package/bridge/ReaGhidraNoReturnFix.java",
    ])
      expect(at).toBeLessThan(arguments_.indexOf(later));
    const { languageOverride: _pin, ...unpinned } = base;
    for (const conflict of [
      { psp: true as const },
      { mipsSoftFloat: true as const },
      { dosMz: true as const },
      { dosCom: { loader: "ComLoader" } as const },
      { elfImageBase: "400000" },
      {
        rawBinary: {
          languageId: "x86:LE:32:default",
          compilerSpecId: "default",
          baseAddr: "0x1000",
          entryPoint: "0x1000",
        },
      },
    ])
      expect(() =>
        ghidraHeadlessArguments({
          ...unpinned,
          riscvLoadPreparation: ESP_PREPARATION,
          ...conflict,
        }),
      ).toThrow(
        expect.objectContaining({
          _tag: "GhidraAdmissionError",
          code: "riscv_load_preparation_scope",
        }),
      );
    expect(() =>
      ghidraHeadlessArguments({
        ...unpinned,
        riscvLoadPreparation: ESP_PREPARATION,
        gamecubeDol: {
          languageId: "PowerPC:BE:32:default",
          sectionFilePath: "/tmp/gamecube-dol-sections.txt",
        },
      }),
    ).toThrow(expect.objectContaining({ code: "gamecube_dol_combined" }));
  });
  it("assigns the call0 prototype after the no-return fix and before the bridge", () => {
    const base = {
      platform: "linux" as const,
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
    };
    const call0 = "/package/bridge/ReaGhidraXtensaCall0.java";
    expect(ghidraHeadlessArguments(base)).not.toContain(call0);
    const arguments_ = ghidraHeadlessArguments({ ...base, xtensaCall0: true });
    const restored = ghidraHeadlessArguments({
      ...base,
      xtensaCall0: true,
      packedProgramPath: "/tmp/runtime/restored-program.gzf",
    });
    expect(restored).not.toContain(call0);
    expect(restored).toContain("-noanalysis");
    expect(restored).toContain(base.bridgeScriptPath);
    expect(arguments_[arguments_.indexOf(call0) - 1]).toBe("-postScript");
    expect(
      arguments_.indexOf("/package/bridge/ReaGhidraNoReturnFix.java"),
    ).toBeLessThan(arguments_.indexOf(call0));
    expect(arguments_.indexOf(call0)).toBeLessThan(
      arguments_.indexOf("/package/bridge/ReaGhidraBridge.java"),
    );
    for (const conflict of [
      { psp: true as const },
      { dosMz: true as const },
      { dosCom: { loader: "ComLoader" } as const },
      { mipsSoftFloat: true as const },
      { riscvCallingConvention: "ilp32-prototype-v1" as const },
      {
        rawBinary: {
          languageId: "x86:LE:32:default",
          compilerSpecId: "default",
          baseAddr: "0x1000",
          entryPoint: "0x1000",
        },
      },
    ])
      expect(() =>
        ghidraHeadlessArguments({ ...base, xtensaCall0: true, ...conflict }),
      ).toThrow(
        expect.objectContaining({
          _tag: "GhidraAdmissionError",
          code: "xtensa_call0_scope",
        }),
      );
  });
});

describe("Ghidra configured import language and seeds", () => {
  const base = {
    platform: "darwin" as const,
    projectRoot: "/tmp/project",
    targetPath: "/tmp/target",
    bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
    descriptorPath: "/tmp/session.json",
    ghidraLogPath: "/tmp/ghidra.log",
    scriptLogPath: "/tmp/script.log",
  };

  it("passes a configured language and compiler spec to the import", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      languageOverride: {
        languageId: "x86:LE:32:default",
        compilerSpecId: "borlandcpp",
      },
    });
    expectOptions(arguments_, [
      ["-processor", "x86:LE:32:default"],
      ["-cspec", "borlandcpp"],
    ]);
    expect(arguments_).not.toContain("-loader");
    expect(arguments_.indexOf("-processor")).toBeGreaterThan(
      arguments_.indexOf("-import"),
    );
  });

  it("lets Ghidra choose the language default compiler spec", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      languageOverride: { languageId: "x86:LE:32:default" },
    });
    expectOptions(arguments_, [["-processor", "x86:LE:32:default"]]);
    expect(arguments_).not.toContain("-cspec");
  });

  it("never combines a configured language with a DOS import", () => {
    expect(() =>
      ghidraHeadlessArguments({
        ...base,
        dosMz: true,
        languageOverride: { languageId: "x86:LE:32:default" },
      }),
    ).toThrow(
      expect.objectContaining({
        _tag: "GhidraAdmissionError",
        code: "language_override_dos",
      }),
    );
  });

  it("never combines a configured language with a raw-binary import", () => {
    expect(() =>
      ghidraHeadlessArguments({
        ...base,
        languageOverride: { languageId: "x86:LE:32:default" },
        rawBinary: {
          languageId: "ARM:LE:32:v7",
          compilerSpecId: "default",
          baseAddr: "0x8000000",
          entryPoint: "0x8000000",
        },
      }),
    ).toThrow(
      expect.objectContaining({
        _tag: "GhidraAdmissionError",
        code: "language_override_raw_binary",
      }),
    );
  });

  it.each(["darwin", "win32"] as const)(
    "applies seeds after loader preparation and before analysis scripts on %s",
    (platform) => {
      const path = platform === "win32" ? win32 : posix;
      const bridgeDirectory = path.join("/package", "bridge");
      const seedPath = path.join("/tmp/runtime/seeds", "seeds.tsv");
      const arguments_ = ghidraHeadlessArguments({
        ...base,
        platform,
        bridgeScriptPath: path.join(bridgeDirectory, "ReaGhidraBridge.java"),
        dosCom: { loader: "ComLoader" },
        seedPath,
      });
      const prepare = arguments_.indexOf(
        path.join(bridgeDirectory, "ReaGhidraPrepareCom.java"),
      );
      const seeds = arguments_.indexOf(
        path.join(bridgeDirectory, "ReaGhidraApplySeeds.java"),
      );
      expect(prepare).toBeGreaterThanOrEqual(0);
      expect(arguments_[seeds - 1]).toBe("-preScript");
      expect(arguments_[seeds + 1]).toBe(seedPath);
      expect(prepare).toBeLessThan(seeds);
      expect(seeds).toBeLessThan(arguments_.indexOf("-postScript"));
    },
  );

  it("adds no seed script without a seed snapshot", () => {
    expect(ghidraHeadlessArguments(base)).not.toContain(
      posix.join("/package/bridge", "ReaGhidraApplySeeds.java"),
    );
  });
});

describe("Ghidra committed ELF image base", () => {
  const base = {
    platform: "darwin" as const,
    projectRoot: "/tmp/project",
    targetPath: "/tmp/target",
    bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
    descriptorPath: "/tmp/session.json",
    ghidraLogPath: "/tmp/ghidra.log",
    scriptLogPath: "/tmp/script.log",
  };

  it("selects the ELF loader at the committed image base, with or without a language", () => {
    expectOptions(ghidraHeadlessArguments({ ...base, elfImageBase: "0" }), [
      ["-loader", "ElfLoader"],
      ["-loader-imagebase", "0"],
    ]);
    const pinned = ghidraHeadlessArguments({
      ...base,
      elfImageBase: "2aaa0000",
      languageOverride: { languageId: "MIPS:BE:32:default" },
    });
    expectOptions(pinned, [
      ["-loader-imagebase", "2aaa0000"],
      ["-processor", "MIPS:BE:32:default"],
    ]);
  });

  it.each([
    [{ psp: true as const }, "elf_image_base_scope"],
    [{ dosMz: true as const }, "elf_image_base_scope"],
    [
      {
        rawBinary: {
          languageId: "ARM:LE:32:v7",
          compilerSpecId: "default",
          baseAddr: "0x8000000",
          entryPoint: "0x8000000",
        },
      },
      "elf_image_base_scope",
    ],
    [
      {
        gamecubeDol: {
          languageId: "PowerPC:BE:32:default",
          sectionFilePath: "/tmp/gamecube-dol-sections.txt",
        },
      },
      "elf_image_base_scope",
    ],
    [
      { packedProgramPath: "/tmp/runtime/restored-program.gzf" },
      "elf_image_base_scope",
    ],
    [{}, "elf_image_base_format", "0x0"],
    [{}, "elf_image_base_format", "100000000"],
  ])(
    "refuses an image base it cannot apply %j",
    (conflict, code, value = "0") => {
      expect(() =>
        ghidraHeadlessArguments({ ...base, ...conflict, elfImageBase: value }),
      ).toThrow(
        expect.objectContaining({ _tag: "GhidraAdmissionError", code }),
      );
    },
  );
});

describe("Ghidra disabled analyzers", () => {
  const base = {
    platform: "darwin" as const,
    projectRoot: "/tmp/project",
    targetPath: "/tmp/target",
    bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
    descriptorPath: "/tmp/session.json",
    ghidraLogPath: "/tmp/ghidra.log",
    scriptLogPath: "/tmp/script.log",
  };

  it("applies the analyzer options after seeds and before analysis scripts", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      dosCom: { loader: "ComLoader" },
      seedPath: posix.join("/tmp/runtime/seeds", "seeds.tsv"),
      disabledAnalyzersPath: "/tmp/runtime/disabled-analyzers.txt",
    });
    const options = arguments_.indexOf(
      posix.join("/package/bridge", "ReaGhidraAnalysisOptions.java"),
    );
    expect(arguments_[options - 1]).toBe("-preScript");
    expect(arguments_[options + 1]).toBe("/tmp/runtime/disabled-analyzers.txt");
    const prepare = arguments_.indexOf(
      posix.join("/package/bridge", "ReaGhidraPrepareCom.java"),
    );
    const seeds = arguments_.indexOf(
      posix.join("/package/bridge", "ReaGhidraApplySeeds.java"),
    );
    expect(prepare).toBeGreaterThanOrEqual(0);
    expect(prepare).toBeLessThan(seeds);
    expect(seeds).toBeLessThan(options);
    expect(options).toBeLessThan(arguments_.indexOf("-postScript"));
  });

  it("passes the analyzer-option file after disabling analyzers and before analysis scripts", () => {
    const file = posix.join("/tmp/runtime", "analyzer-options.json");
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      disabledAnalyzersPath: "/tmp/runtime/disabled-analyzers.txt",
      analyzerOptionsPath: file,
    });
    const script = posix.join(
      "/package/bridge",
      "ReaGhidraAnalyzerOptions.java",
    );
    const at = arguments_.indexOf(script);
    expect(arguments_.slice(at - 1, at + 2)).toEqual([
      "-preScript",
      script,
      file,
    ]);
    expect(at).toBeGreaterThan(
      arguments_.indexOf(
        posix.join("/package/bridge", "ReaGhidraAnalysisOptions.java"),
      ),
    );
    expect(at).toBeLessThan(arguments_.indexOf("-postScript"));
    expect(ghidraHeadlessArguments(base)).not.toContain(script);
  });

  it("passes the Windows script path and runtime analyzer file path", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...base,
      platform: "win32",
      bridgeScriptPath: "C:\\package\\bridge\\ReaGhidraBridge.java",
      disabledAnalyzersPath: "C:\\REA Runtime\\disabled-analyzers.txt",
    });
    const script = "C:\\package\\bridge\\ReaGhidraAnalysisOptions.java";
    const options = arguments_.indexOf(script);
    expect(arguments_.slice(options - 1, options + 2)).toEqual([
      "-preScript",
      script,
      "C:\\REA Runtime\\disabled-analyzers.txt",
    ]);
    expect(options).toBeLessThan(arguments_.indexOf("-postScript"));
  });

  it("keeps the invocation byte-identical with no disabled analyzer file path", () => {
    const arguments_ = ghidraHeadlessArguments(base);
    expect(arguments_).toEqual([
      "/tmp/project",
      "rea-project",
      "-import",
      "/tmp/target",
      "-readOnly",
      "-deleteProject",
      "-log",
      "/tmp/ghidra.log",
      "-scriptlog",
      "/tmp/script.log",
      "-scriptPath",
      "/package/bridge",
      "-postScript",
      "/package/bridge/ReaGhidraNoReturnFix.java",
      "-postScript",
      "/package/bridge/ReaGhidraBridge.java",
      "/tmp/session.json",
    ]);
  });
});

describe("Ghidra existing project", () => {
  const base = {
    platform: "darwin" as const,
    projectRoot: "/tmp/project",
    targetPath: "/tmp/target",
    bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
    descriptorPath: "/tmp/session.json",
    ghidraLogPath: "/tmp/ghidra.log",
    scriptLogPath: "/tmp/script.log",
    existingProject: { projectName: "rea-project", programName: "game.exe" },
  };

  it("opens a pre-imported program without importing or deleting the project", () => {
    const arguments_ = ghidraHeadlessArguments({
      ...base,
    });
    expect(arguments_).toEqual([
      "/tmp/project",
      "rea-project",
      "-process",
      "game.exe",
      "-noanalysis",
      "-readOnly",
      "-log",
      "/tmp/ghidra.log",
      "-scriptlog",
      "/tmp/script.log",
      "-scriptPath",
      "/package/bridge",
      "-postScript",
      "/package/bridge/ReaGhidraBridge.java",
      "/tmp/session.json",
    ]);
  });

  it.each([
    [{ dosMz: true as const }, "existing_project_dos"],
    [{ dosCom: { loader: "ComLoader" } as const }, "existing_project_dos"],
    [
      {
        rawBinary: {
          languageId: "ARM:LE:32:v7",
          compilerSpecId: "default",
          baseAddr: "0x8000000",
          entryPoint: "0x8000000",
        },
      },
      "existing_project_raw_binary",
    ],
    [
      { languageOverride: { languageId: "x86:LE:32:default" } },
      "existing_project_language_override",
    ],
    [{ psp: true as const }, "existing_project_psp"],
    [{ mipsSoftFloat: true as const }, "existing_project_mips_soft_float"],
    [
      { riscvCallingConvention: "ilp32-prototype-v1" as const },
      "existing_project_riscv_calling_convention",
    ],
    [
      { riscvLoadPreparation: ESP_PREPARATION },
      "existing_project_riscv_load_preparation",
    ],
    [{ xtensaCall0: true as const }, "existing_project_xtensa_call0"],
    [{ elfImageBase: "0" }, "existing_project_elf_image_base"],
    [{ seedPath: "/tmp/runtime/seeds/seeds.tsv" }, "existing_project_analysis"],
    [
      { analyzerOptionsPath: "/tmp/runtime/analyzer-options.json" },
      "existing_project_analysis",
    ],
    [
      { disabledAnalyzersPath: "/tmp/runtime/disabled-analyzers.txt" },
      "existing_project_analysis",
    ],
  ] as const)(
    "rejects the import-only option %o with an existing project",
    (conflict, code) => {
      expect(() =>
        ghidraHeadlessArguments({
          ...base,
          ...conflict,
        }),
      ).toThrow(
        expect.objectContaining({ _tag: "GhidraAdmissionError", code }),
      );
    },
  );

  it("rejects a Windows existing-project open on the P0 launch path", () => {
    expect(() =>
      ghidraHeadlessArguments({
        ...base,
        platform: "win32",
        bridgeScriptPath: win32.join(
          "/package",
          "bridge",
          "ReaGhidraBridge.java",
        ),
      }),
    ).toThrow(
      expect.objectContaining({
        _tag: "GhidraAdmissionError",
        code: "existing_project_windows",
      }),
    );
  });

  it("requires a program name for -process", () => {
    expect(() =>
      ghidraHeadlessArguments({
        ...base,
        existingProject: { projectName: "rea-project", programName: "   " },
      }),
    ).toThrow(
      expect.objectContaining({
        _tag: "GhidraAdmissionError",
        code: "existing_project_program_name",
      }),
    );
  });
});

const fakeSpawnedProcess = (runId: string): SpawnedOwnedProviderProcess => {
  const handle: ProviderProcessHandle = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdout: null,
    stdin: null,
    stderr: null,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  return {
    process: handle,
    ownership: { runId, leaderPid: 4242, processGroupId: 4242 },
  };
};

const createFakeJavaHome = async (parent: string): Promise<string> => {
  const javaHome = join(parent, "jdk");
  await mkdir(join(javaHome, "bin"), { recursive: true });
  await writeFile(join(javaHome, "bin", "java"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  return javaHome;
};

const launchExistingProject = async (
  runtimeRoot: string,
  parent: string,
  projectPath: string,
  {
    spawned,
    commitment = "a".repeat(64),
    observeSpawn,
  }: {
    spawned: OwnedProviderProcessSpawnOptions[];
    commitment?: string;
    observeSpawn?: () => Promise<void>;
  },
) => {
  const javaHome = await createFakeJavaHome(parent);
  const launcher = new GhidraHeadlessLauncher({
    environment: process.env,
    analyzeHeadlessPath: fixturePath,
    platform: "linux",
    configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
    javaHome,
    bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
    existingProject: {
      projectPath,
      projectName: "rea-project",
      programName: "game.exe",
      sha256: commitment,
    },
    spawnProcess: async (options) => {
      spawned.push(options);
      await observeSpawn?.();
      return fakeSpawnedProcess(options.runId);
    },
  });
  return launcher.launch(
    {
      runtimeRoot,
      transport: "unix-socket",
      endpointPath: join(runtimeRoot, "bridge.sock"),
      token: "secret-token-that-must-not-leak",
      runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
      targetPath: "/tmp/target",
      targetSha256: "b".repeat(64),
      providerVersion: "12.1.4",
      profileDigest: "a".repeat(64),
    },
    { resourceScope: createTestArtifactResourceScope() },
  );
};

describe("Ghidra existing project launcher", () => {
  it.skipIf(process.platform === "win32")(
    "copies the caller's project into the owned runtime before launching",
    async () => {
      const parent = await createTestTempDirectory("rea-launcher-test-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const sourceProject = join(parent, "user-project");
      await mkdir(join(sourceProject, "rea-project.rep"), {
        recursive: true,
      });
      const projectMarker = join(sourceProject, "rea-project.gpr");
      await writeFile(projectMarker, "pre-imported");
      await writeFile(
        join(sourceProject, "rea-project.rep", "marker"),
        "recursive",
      );
      const commitment = await fingerprintGhidraProject(
        sourceProject,
        "rea-project",
        createTestArtifactResourceScope(),
      );
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const launched = await launchExistingProject(
        runtime.path,
        parent,
        sourceProject,
        {
          spawned,
          commitment,
          observeSpawn: async () => {
            const copiedProject = join(runtime.path, "project");
            expect(
              await readFile(join(copiedProject, "rea-project.gpr"), "utf8"),
            ).toBe("pre-imported");
            expect(
              await readFile(
                join(copiedProject, "rea-project.rep", "marker"),
                "utf8",
              ),
            ).toBe("recursive");
          },
        },
      );
      if (!launched.ok) throw launched.error;
      try {
        expect(spawned).toHaveLength(1);
        expect(spawned[0]?.arguments).not.toContain("-import");
        expect(spawned[0]?.arguments).not.toContain("-deleteProject");
        expectOptions(spawned[0]?.arguments ?? [], [["-process", "game.exe"]]);
        expect(spawned[0]?.arguments).toContain("-noanalysis");
        expect(spawned[0]?.arguments).toContain("-readOnly");
        expect(await readFile(projectMarker, { encoding: "utf8" })).toBe(
          "pre-imported",
        );
        expect((await stat(projectMarker)).isFile()).toBe(true);
      } finally {
        await launched.value.cleanup?.();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a missing project directory before starting Ghidra",
    async () => {
      const parent = await createTestTempDirectory("rea-launcher-test-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const launched = await launchExistingProject(
        runtime.path,
        parent,
        join(parent, "absent-project"),
        { spawned },
      );
      if (launched.ok) throw new Error("launch unexpectedly succeeded");
      expect(String(launched.error.cause)).toMatch(/does not exist/u);
      expect(spawned).toHaveLength(0);
    },
  );

  it.skipIf(process.platform === "win32").each([".", "project"])(
    "rejects a source at %s relative to the runtime root before copying",
    async (relativeSource) => {
      const parent = await createTestTempDirectory("rea-launcher-test-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const launched = await launchExistingProject(
        runtime.path,
        parent,
        join(runtime.path, relativeSource),
        { spawned },
      );
      if (launched.ok) throw new Error("launch unexpectedly succeeded");
      expect(String(launched.error.cause)).toMatch(
        /overlaps the REA runtime directory/u,
      );
      expect(spawned).toHaveLength(0);
      expect(await readdir(join(runtime.path, "project"))).toEqual([]);
    },
  );
});

describe("Ghidra existing project symlink overlap", () => {
  it.skipIf(process.platform === "win32")(
    "rejects a project path whose symbolic link hides a runtime overlap before copying",
    async () => {
      const parent = await createTestTempDirectory("rea-launcher-test-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const hidden = join(runtime.path, "link-target");
      await mkdir(hidden, { recursive: true });
      await writeFile(join(hidden, "rea-project.gpr"), "", {
        encoding: "utf8",
      });
      await mkdir(join(hidden, "rea-project.rep"), { recursive: true });
      const alias = join(parent, "alias");
      await symlink(hidden, alias);
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const launched = await launchExistingProject(
        runtime.path,
        parent,
        alias,
        { spawned },
      );
      if (launched.ok) throw new Error("launch unexpectedly succeeded");
      expect(String(launched.error.cause)).toMatch(
        /overlaps the REA runtime directory/u,
      );
      expect(spawned).toHaveLength(0);
      expect(await readdir(join(runtime.path, "project"))).toEqual([]);
    },
  );
});

describe("Ghidra expanded project admission", () => {
  it.each([
    { label: "archive plus unrelated project", marker: false, data: false },
    { label: "marker without data", marker: true, data: false },
    { label: "data without marker", marker: false, data: true },
  ])("rejects $label before starting Ghidra", async ({ marker, data }) => {
    const parent = await createTestTempDirectory("rea-launcher-test-");
    const runtime = await createGhidraTestRuntime(parent);
    runtimes.push(runtime);
    const sourceProject = join(parent, "user-project");
    await mkdir(sourceProject);
    await writeFile(join(sourceProject, "rea-project.grez"), "saved archive");
    await writeFile(join(sourceProject, "other-project.gpr"), "other marker");
    await mkdir(join(sourceProject, "other-project.rep"));
    if (marker)
      await writeFile(join(sourceProject, "rea-project.gpr"), "marker");
    if (data) await mkdir(join(sourceProject, "rea-project.rep"));
    const spawned: OwnedProviderProcessSpawnOptions[] = [];
    const launched = await launchExistingProject(
      runtime.path,
      parent,
      sourceProject,
      { spawned },
    );
    if (launched.ok) throw new Error("launch unexpectedly succeeded");
    expect(String(launched.error.cause)).toMatch(
      /restore saved \.grez archives/u,
    );
    expect(spawned).toHaveLength(0);
    expect(await readdir(join(runtime.path, "project"))).toEqual([]);
  });
});

describe("Ghidra Windows launcher", () => {
  it("keeps analysis repair outside Windows P0 authority", () => {
    const args = ghidraHeadlessArguments({
      platform: "win32",
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
    });
    expect(args).not.toContain("/package/bridge/ReaGhidraNoReturnFix.java");
    expect(args).toContain("/package/bridge/ReaGhidraBridge.java");
  });
});

describe("Ghidra Windows batch command construction", () => {
  it("wraps the Windows batch launcher without enabling a Node shell", () => {
    const command = ghidraHeadlessCommand({
      environment: {},
      platform: "win32",
      analyzeHeadlessPath:
        "C:\\Program Files\\Ghidra 12.1.4\\support\\analyzeHeadless.bat",
      arguments: [
        "C:\\REA Runtime\\project",
        "rea-project",
        "-import",
        "C:\\REA Runtime\\target.exe",
      ],
      comSpec: "C:\\Windows\\System32\\cmd.exe",
    });

    expect(command).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      arguments: [
        "/d",
        "/e:on",
        "/v:off",
        "/s",
        "/c",
        '""C:\\Program Files\\Ghidra 12.1.4\\support\\analyzeHeadless.bat" "C:\\REA Runtime\\project" "rea-project" "-import" "C:\\REA Runtime\\target.exe""',
      ],
    });
  });

  it("quotes an ampersand in a Windows import path", () => {
    const command = ghidraHeadlessCommand({
      environment: {},
      platform: "win32",
      analyzeHeadlessPath: "C:\\Ghidra\\support\\analyzeHeadless.bat",
      arguments: ["-import", "C:\\targets\\fixture & calc.exe"],
      comSpec: "C:\\Windows\\System32\\cmd.exe",
    });
    expect(command.arguments.at(-1)).toContain(
      '"C:\\targets\\fixture & calc.exe"',
    );
  });

  it("passes the quoted disabled analyzer file path tuple in the Windows batch command", () => {
    const arguments_ = ghidraHeadlessArguments({
      platform: "win32",
      projectRoot: "C:\\REA Runtime\\project",
      targetPath: "C:\\REA Runtime\\target.exe",
      bridgeScriptPath: "C:\\package\\bridge\\ReaGhidraBridge.java",
      descriptorPath: "C:\\REA Runtime\\session.json",
      ghidraLogPath: "C:\\REA Runtime\\ghidra.log",
      scriptLogPath: "C:\\REA Runtime\\script.log",
      disabledAnalyzersPath: "C:\\REA Runtime\\disabled-analyzers.txt",
    });
    const script = "C:\\package\\bridge\\ReaGhidraAnalysisOptions.java";
    const options = arguments_.indexOf(script);
    expect(arguments_.slice(options - 1, options + 2)).toEqual([
      "-preScript",
      script,
      "C:\\REA Runtime\\disabled-analyzers.txt",
    ]);

    const command = ghidraHeadlessCommand({
      environment: {},
      platform: "win32",
      analyzeHeadlessPath:
        "C:\\Program Files\\Ghidra 12.2\\support\\analyzeHeadless.bat",
      arguments: arguments_,
      comSpec: "C:\\Windows\\System32\\cmd.exe",
    });

    expect(command.arguments[5]).toContain(
      '"-preScript" "C:\\package\\bridge\\ReaGhidraAnalysisOptions.java" "C:\\REA Runtime\\disabled-analyzers.txt"',
    );
  });

  it.each(["C:\\targets\\%TEMP%\\fixture.exe", 'C:\\targets\\fixture".exe'])(
    "rejects a Windows command-interpreter path: %s",
    (targetPath) => {
      expect(() =>
        ghidraHeadlessCommand({
          environment: {},
          platform: "win32",
          analyzeHeadlessPath: "C:\\Ghidra\\support\\analyzeHeadless.bat",
          arguments: ["-import", targetPath],
          comSpec: "C:\\Windows\\System32\\cmd.exe",
        }),
      ).toThrow(/metacharacters/u);
    },
  );
});

describe("Ghidra Windows release configuration", () => {
  it
    .skipIf(process.platform !== "win32")
    .each(["ghidra_12.1.4_PUBLIC", "renamed-install"])(
    "prepares the %s release directory through the Windows runtime",
    async (release) => {
      const parent = await createTestTempDirectory("rea-launch-config-");
      const installRoot = join(parent, "renamed-install");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const spawnProcess = vi.fn(async () => {
        throw new Error("fixture stops before process creation");
      });
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "win32",
        configurationDirectoryName: release,
        analyzeHeadlessPath: join(
          installRoot,
          "support",
          "analyzeHeadless.bat",
        ),
        javaHome: "C:\\Java\\jdk-21",
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async () => ({
          command: "C:\\Java\\jdk-21\\bin\\java.exe",
          arguments: [],
          environment: {},
        }),
        spawnProcess,
      });
      const launched = await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "fixture-token",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: join(parent, "fixture.exe"),
          targetSha256: "b".repeat(64),
          providerVersion: "12.1.4",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(launched.ok).toBe(false);
      expect(spawnProcess).toHaveBeenCalledOnce();
      expect(
        (
          await stat(join(runtime.path, "config", "ghidra", release))
        ).isDirectory(),
      ).toBe(true);
    },
  );
});

describe("Ghidra Windows launcher process ownership", () => {
  it.skipIf(process.platform !== "win32")(
    "keeps authority in a private descriptor and isolates Ghidra state through the batch launcher",
    async () => {
      vi.stubEnv("GHIDRA_JAVA_OPTIONS", "-javaagent:/unapproved/agent.jar");
      vi.stubEnv("JAVA_TOOL_OPTIONS", "-Duser.home=/unapproved/home");
      vi.stubEnv("JDK_JAVA_OPTIONS", "-XX:MaxRAMPercentage=99");
      vi.stubEnv("_JAVA_OPTIONS", "-Xmx99G");
      const parent = await createTestTempDirectory("rea-launcher-test-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const runtimeRoot = runtime.path;
      const token = "secret-token-that-must-not-leak";
      const javaHome = "C:\\Java\\jdk-21";
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        analyzeHeadlessPath: fixturePath,
        configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
        platform: "win32",
        javaHome,
        bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
        javaLaunch: async () => ({
          command: `${javaHome}\\bin\\java.exe`,
          arguments: [],
          environment: {},
        }),
      });
      const launched = await launcher.launch(
        {
          runtimeRoot,
          transport: "unix-socket",
          endpointPath: join(runtimeRoot, "bridge.sock"),
          token,
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/fixture",
          targetSha256: "b".repeat(64),
          providerVersion: "12.1.4",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      if (!launched.ok) throw launched.error;
      try {
        const capturePath = join(runtimeRoot, "launch-capture.json");
        await waitFor(() => access(`${capturePath}.ready`));
        const capture = launchCaptureSchema.parse(
          JSON.parse(await readFile(capturePath, "utf8")),
        );
        const encodedArguments = JSON.stringify(capture.arguments);
        const encodedEnvironment = JSON.stringify(capture.environment);
        expect(encodedArguments).not.toContain(token);
        expect(encodedEnvironment).not.toContain(token);
        expect(capture).toMatchObject({
          ...(process.platform === "win32" ? {} : { descriptor_mode: 0o600 }),
          descriptor_has_token: true,
        });
        expectIsolatedEnvironment(capture.environment, runtimeRoot, javaHome);
        expect(capture.environment.GHIDRA_HEADLESS_JAVA_OPTIONS).toBe("");
        if (process.platform !== "win32")
          expect(
            (await stat(join(runtimeRoot, "ownership.json"))).mode & 0o777,
          ).toBe(0o600);
      } finally {
        const cleaned = await launched.value.cleanup?.();
        expect(cleaned).toMatchObject({ cleaned: true });
        await expect(
          access(join(runtimeRoot, "project")),
        ).resolves.toBeUndefined();
      }
    },
  );
});

describe("Ghidra GameCube DOL section file", () => {
  it.skipIf(process.platform === "win32")(
    "writes the canonical section table next to session.json before spawn",
    async () => {
      const parent = await createTestTempDirectory("rea-dol-section-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const sectionFile =
        "plan 2 1 0\nsection text 0 0x100 0x80003100 0x20\nentry 0x80003100\n";
      const spawnProcess = vi.fn(async () => {
        throw new Error("fixture stops before process creation");
      });
      const javaHome = "/opt/fixture-jdk";
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "darwin",
        configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
        analyzeHeadlessPath: fixturePath,
        javaHome,
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async () => ({
          command: join(javaHome, "bin", "java"),
          arguments: [],
          environment: {},
        }),
        spawnProcess,
        gamecubeDol: {
          languageId: "PowerPC:BE:32:default",
          sectionFile,
        },
      });
      await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "token-for-section-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/fixture.dol",
          targetSha256: "c".repeat(64),
          providerVersion: "12.1.4",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(spawnProcess).toHaveBeenCalledOnce();
      const sectionPath = join(runtime.path, "gamecube-dol-sections.txt");
      expect(await readFile(sectionPath, "utf8")).toBe(sectionFile);
    },
  );
});

describe("Ghidra universal Mach-O slice descriptor", () => {
  it.skipIf(process.platform === "win32").each([
    { targetFileOffsetBase: 16384, expected: 16384 },
    { targetFileOffsetBase: undefined, expected: undefined },
  ])(
    "writes slice base $expected to session.json before spawn",
    async ({ targetFileOffsetBase, expected }) => {
      const parent = await createTestTempDirectory("rea-slice-descriptor-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const spawnProcess = vi.fn(async () => {
        throw new Error("fixture stops before process creation");
      });
      const javaHome = "/opt/fixture-jdk";
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "darwin",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        analyzeHeadlessPath: fixturePath,
        javaHome,
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async () => ({
          command: join(javaHome, "bin", "java"),
          arguments: [],
          environment: {},
        }),
        spawnProcess,
      });
      await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "token-for-slice-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/fixture-slice",
          targetSha256: "c".repeat(64),
          ...(targetFileOffsetBase === undefined
            ? {}
            : { targetFileOffsetBase, targetSourceSha256: "d".repeat(64) }),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(spawnProcess).toHaveBeenCalledOnce();
      const descriptor: unknown = JSON.parse(
        await readFile(join(runtime.path, "session.json"), "utf8"),
      );
      expect(descriptor).toMatchObject({ target_sha256: "c".repeat(64) });
      expect(
        (descriptor as { target_file_offset_base?: unknown })
          .target_file_offset_base,
      ).toBe(expected);
      expect(
        (descriptor as { target_source_sha256?: unknown }).target_source_sha256,
      ).toBe(expected === undefined ? undefined : "d".repeat(64));
    },
  );
});

describe("Ghidra raw-binary entry context descriptor", () => {
  it("lets the bridge accept exactly the registers the launcher can commit", async () => {
    const bridge = await readFile(
      fileURLToPath(
        new URL(
          "../../../../bridge/ghidra/ReaGhidraBridge.java",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const declared = /ENTRY_CONTEXT_REGISTERS = Set\.of\(([^)]*)\);/u.exec(
      bridge,
    )?.[1];
    expect(
      [...(declared ?? "").matchAll(/"([^"]+)"/gu)].map((match) => match[1]),
    ).toEqual([
      ...new Set(
        Object.values(GHIDRA_RAW_ENTRY_CONTEXT).map(
          (context) => context.register,
        ),
      ),
    ]);
  });

  it.skipIf(process.platform === "win32").each([
    [undefined, undefined],
    [{ register: "TMode", value: "0x1" }, "TMode"],
  ] as const)(
    "commits entry context %j to the bridge descriptor",
    async (entryContext, register) => {
      const parent = await createTestTempDirectory("rea-raw-context-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const javaHome = "/opt/fixture-jdk";
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "darwin",
        configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
        analyzeHeadlessPath: fixturePath,
        javaHome,
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async () => ({
          command: join(javaHome, "bin", "java"),
          arguments: [],
          environment: {},
        }),
        spawnProcess: vi.fn(async () => {
          throw new Error("fixture stops before process creation");
        }),
        rawBinary: {
          languageId: "ARM:LE:32:Cortex",
          compilerSpecId: "default",
          baseAddr: "0x8000000",
          entryPoint: "0x80001c4",
          ...(entryContext === undefined ? {} : { entryContext }),
        },
      });
      await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "token-for-context-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/flash.bin",
          targetSha256: "c".repeat(64),
          providerVersion: "12.1.4",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      const descriptor = z
        .record(z.string(), z.unknown())
        .parse(
          JSON.parse(
            await readFile(join(runtime.path, "session.json"), "utf8"),
          ),
        );
      expect(descriptor.entry_context_register).toEqual(register);
    },
  );
});

describe("Ghidra checkpoint restore", () => {
  it("skips auto-analysis and the no-return repair when restoring a packed checkpoint", () => {
    const arguments_ = ghidraHeadlessArguments({
      platform: "linux",
      projectRoot: "/tmp/project",
      targetPath: "/tmp/target",
      packedProgramPath: "/tmp/runtime/restored-program.gzf",
      bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
      descriptorPath: "/tmp/session.json",
      ghidraLogPath: "/tmp/ghidra.log",
      scriptLogPath: "/tmp/script.log",
    });
    expect(arguments_).toContain("-noanalysis");
    expect(arguments_).toContain("-import");
    expect(arguments_).toContain("/tmp/runtime/restored-program.gzf");
    expect(arguments_).not.toContain(
      "/package/bridge/ReaGhidraNoReturnFix.java",
    );
    expect(arguments_).toContain("/package/bridge/ReaGhidraBridge.java");
  });

  it.skipIf(process.platform === "win32")(
    "copies and verifies packed checkpoints in one pass and rejects tampered bytes before spawn",
    async () => {
      const parent = await createTestTempDirectory("rea-packed-restore-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const javaHome = await createFakeJavaHome(parent);
      const packedSource = join(parent, "program.gzf");
      const packedBytes = Buffer.alloc(300 * 1024, 0x47);
      packedBytes[packedBytes.length - 1] = 0x5a;
      await writeFile(packedSource, packedBytes);
      const sha256 = createHash("sha256").update(packedBytes).digest("hex");
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        analyzeHeadlessPath: fixturePath,
        platform: "linux",
        configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
        javaHome,
        bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
        spawnProcess: async (options) => {
          spawned.push(options);
          return fakeSpawnedProcess(options.runId);
        },
      });
      const launched = await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "secret-token",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/target",
          targetSha256: "b".repeat(64),
          providerVersion: "12.1.4",
          profileDigest: "a".repeat(64),
          packedProgram: { path: packedSource, sha256 },
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      if (!launched.ok) throw launched.error;
      try {
        const restored = join(runtime.path, "restored-program.gzf");
        expect((await readFile(restored)).equals(packedBytes)).toBe(true);
        expect((await stat(restored)).mode & 0o777).toBe(0o600);
        expect(spawned[0]?.arguments).toContain("-noanalysis");
        expect(spawned[0]?.arguments).not.toContain(
          "/package/bridge/ReaGhidraNoReturnFix.java",
        );
      } finally {
        await launched.value.cleanup?.();
      }

      const tamperedRuntime = await createGhidraTestRuntime(parent);
      runtimes.push(tamperedRuntime);
      packedBytes[0] = (packedBytes[0] ?? 0) ^ 0xff;
      await writeFile(packedSource, packedBytes);
      const tampered = await launcher.launch(
        {
          runtimeRoot: tamperedRuntime.path,
          transport: "unix-socket",
          endpointPath: join(tamperedRuntime.path, "bridge.sock"),
          token: "secret-token",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/target",
          targetSha256: "b".repeat(64),
          providerVersion: "12.1.4",
          profileDigest: "a".repeat(64),
          packedProgram: { path: packedSource, sha256 },
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      if (tampered.ok) throw new Error("the tampered restore launched");
      expect(tampered.error).toMatchObject({ checkpointRestoreFailed: true });
      expect(spawned).toHaveLength(1);
    },
  );
});

describe("Ghidra disabled analyzers file", () => {
  it.skipIf(process.platform === "win32")(
    "writes parenthesized analyzer names to a POSIX runtime file and passes only its path",
    async () => {
      const parent = await createTestTempDirectory("rea-disabled-posix-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const launchedHeadlessArguments: string[][] = [];
      const spawnProcess = vi.fn(async () => {
        throw new Error("fixture stops before process creation");
      });
      const javaHome = "/opt/fixture-jdk";
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "darwin",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        analyzeHeadlessPath: fixturePath,
        javaHome,
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async (launchOptions) => {
          launchedHeadlessArguments.push([...launchOptions.arguments]);
          return {
            command: join(javaHome, "bin", "java"),
            arguments: [],
            environment: {},
          };
        },
        spawnProcess,
        disabledAnalyzers: [
          "Objective-C Message Analyzer",
          "Windows x86 Thread Environment Block (TEB) Analyzer",
        ],
      });
      await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "token-for-disabled-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/fixture.exe",
          targetSha256: "c".repeat(64),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(spawnProcess).toHaveBeenCalledOnce();
      const disabledPath = join(runtime.path, "disabled-analyzers.txt");
      expect(await readFile(disabledPath, "utf8")).toBe(
        "Objective-C Message Analyzer\nWindows x86 Thread Environment Block (TEB) Analyzer\n",
      );
      const args = launchedHeadlessArguments[0] ?? [];
      const scriptIndex = args.indexOf(
        posix.join(parent, "ReaGhidraAnalysisOptions.java"),
      );
      expect(scriptIndex).toBeGreaterThan(0);
      expect(args[scriptIndex + 1]).toBe(disabledPath);
      expect(args.join("\0")).not.toContain(
        "Windows x86 Thread Environment Block (TEB) Analyzer",
      );

      const emptyRuntime = await createGhidraTestRuntime(parent);
      runtimes.push(emptyRuntime);
      const emptyArgs: string[][] = [];
      const emptyLauncher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "darwin",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        analyzeHeadlessPath: fixturePath,
        javaHome,
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async (launchOptions) => {
          emptyArgs.push([...launchOptions.arguments]);
          return {
            command: join(javaHome, "bin", "java"),
            arguments: [],
            environment: {},
          };
        },
        spawnProcess,
        disabledAnalyzers: [],
      });
      await emptyLauncher.launch(
        {
          runtimeRoot: emptyRuntime.path,
          transport: "unix-socket",
          endpointPath: join(emptyRuntime.path, "bridge.sock"),
          token: "token-for-disabled-empty-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/fixture.exe",
          targetSha256: "c".repeat(64),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(spawnProcess).toHaveBeenCalledTimes(2);
      expect(emptyArgs).toHaveLength(1);
      await expect(
        access(join(emptyRuntime.path, "disabled-analyzers.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(emptyArgs[0]).not.toContain(
        posix.join(parent, "ReaGhidraAnalysisOptions.java"),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects an existing-project launch with disabledAnalyzers before writing runtime files or spawning",
    async () => {
      const parent = await createTestTempDirectory("rea-disabled-existing-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const sourceProject = join(parent, "user-project");
      await mkdir(join(sourceProject, "rea-project.rep"), {
        recursive: true,
      });
      await writeFile(join(sourceProject, "rea-project.gpr"), "pre-imported");
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        analyzeHeadlessPath: fixturePath,
        platform: "linux",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        javaHome: await createFakeJavaHome(parent),
        bridgeScriptPath: "/package/bridge/ReaGhidraBridge.java",
        existingProject: {
          projectPath: sourceProject,
          projectName: "rea-project",
          programName: "game.exe",
          sha256: "a".repeat(64),
        },
        disabledAnalyzers: ["Decompiler Parameter ID"],
        spawnProcess: async (options) => {
          spawned.push(options);
          return fakeSpawnedProcess(options.runId);
        },
      });
      const launched = await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "secret-token",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: "/tmp/target",
          targetSha256: "b".repeat(64),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(launched.ok).toBe(false);
      if (launched.ok) throw new Error("launch unexpectedly succeeded");
      expect(launched.error.cause).toMatchObject({
        _tag: "GhidraAdmissionError",
        code: "existing_project_analysis",
      });
      expect(spawned).toHaveLength(0);
      await expect(
        access(join(runtime.path, "disabled-analyzers.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        access(join(runtime.path, "session.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(join(runtime.path, "project"))).rejects.toMatchObject(
        { code: "ENOENT" },
      );
    },
  );

  it.skipIf(process.platform !== "win32")(
    "writes parenthesized analyzer names to a Windows private runtime file without putting parentheses in the batch command",
    async () => {
      const parent = await createTestTempDirectory("rea-disabled-win-");
      const runtime = await createGhidraTestRuntime(parent);
      runtimes.push(runtime);
      const spawned: OwnedProviderProcessSpawnOptions[] = [];
      const spawnProcess = vi.fn(
        async (launchOptions: OwnedProviderProcessSpawnOptions) => {
          spawned.push(launchOptions);
          throw new Error("fixture stops before process creation");
        },
      );
      const launcher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "win32",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        analyzeHeadlessPath: join(
          parent,
          "ghidra_12.2_PUBLIC",
          "support",
          "analyzeHeadless.bat",
        ),
        javaHome: "C:\\Java\\jdk-25",
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async () => ({
          command: "C:\\Java\\jdk-25\\bin\\java.exe",
          arguments: [],
          environment: {},
        }),
        spawnProcess,
        disabledAnalyzers: [
          "Objective-C Message Analyzer",
          "Windows x86 Thread Environment Block (TEB) Analyzer",
        ],
      });
      await launcher.launch(
        {
          runtimeRoot: runtime.path,
          transport: "unix-socket",
          endpointPath: join(runtime.path, "bridge.sock"),
          token: "token-for-disabled-win-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: join(parent, "fixture.exe"),
          targetSha256: "c".repeat(64),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      expect(spawnProcess).toHaveBeenCalledOnce();
      const disabledPath = join(runtime.path, "disabled-analyzers.txt");
      expect(await readFile(disabledPath, "utf8")).toBe(
        "Objective-C Message Analyzer\nWindows x86 Thread Environment Block (TEB) Analyzer\n",
      );
      const commandLine = spawned[0]?.arguments[5] ?? "";
      expect(commandLine).toContain(
        `"-preScript" "${win32.join(parent, "ReaGhidraAnalysisOptions.java")}" "${disabledPath}"`,
      );
      expect(commandLine).not.toContain(
        "Windows x86 Thread Environment Block (TEB) Analyzer",
      );

      const emptyRuntime = await createGhidraTestRuntime(parent);
      runtimes.push(emptyRuntime);
      const emptySpawned: OwnedProviderProcessSpawnOptions[] = [];
      const emptyLauncher = new GhidraHeadlessLauncher({
        environment: process.env,
        platform: "win32",
        configurationDirectoryName: "ghidra_12.2_PUBLIC",
        analyzeHeadlessPath: join(
          parent,
          "ghidra_12.2_PUBLIC",
          "support",
          "analyzeHeadless.bat",
        ),
        javaHome: "C:\\Java\\jdk-25",
        bridgeScriptPath: join(parent, "ReaGhidraBridge.java"),
        javaLaunch: async () => ({
          command: "C:\\Java\\jdk-25\\bin\\java.exe",
          arguments: [],
          environment: {},
        }),
        spawnProcess: async (
          launchOptions: OwnedProviderProcessSpawnOptions,
        ) => {
          emptySpawned.push(launchOptions);
          throw new Error("fixture stops before process creation");
        },
        disabledAnalyzers: [],
      });
      await emptyLauncher.launch(
        {
          runtimeRoot: emptyRuntime.path,
          transport: "unix-socket",
          endpointPath: join(emptyRuntime.path, "bridge.sock"),
          token: "token-for-disabled-win-empty-test",
          runId: "d6fcbb66-e829-4ff6-a535-0035aec63139",
          targetPath: join(parent, "fixture.exe"),
          targetSha256: "c".repeat(64),
          providerVersion: "12.2",
          profileDigest: "a".repeat(64),
        },
        { resourceScope: createTestArtifactResourceScope() },
      );
      await expect(
        access(join(emptyRuntime.path, "disabled-analyzers.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(emptySpawned).toHaveLength(1);
      const emptyBatchArg = emptySpawned[0]?.arguments[5];
      expect(typeof emptyBatchArg).toBe("string");
      expect(emptyBatchArg).toContain("analyzeHeadless.bat");
      expect(emptyBatchArg).not.toContain("ReaGhidraAnalysisOptions.java");
    },
  );
});
