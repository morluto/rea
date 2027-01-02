import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseConfig } from "../config/parseConfig.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { silentLogger } from "../logger.js";
import {
  ghidraProfileInstallationHost as host,
  simulatedInstallDirectory,
} from "./GhidraInstallation.fixture.js";
import { GhidraProvider } from "./GhidraProvider.js";

const INSTALL = "/opt/ghidra_12.2_PUBLIC";
const parseSetting = (setting: string, extra: Record<string, string> = {}) =>
  parseConfig({
    GHIDRA_INSTALL_DIR: INSTALL,
    REA_GHIDRA_ANALYZER_OPTIONS: setting,
    ...extra,
  });

const configured = (setting: string) => {
  const config = parseSetting(setting);
  if (!config.ok) throw config.error;
  return config.value.ghidraAnalyzerOptions;
};

describe("REA_GHIDRA_ANALYZER_OPTIONS", () => {
  it("leaves an object without options unset", () => {
    for (const setting of ["{}", '{"Decompiler Switch Analysis":{}}'])
      expect(configured(setting)).toBeUndefined();
  });

  it("commits exact names and JSON values sorted by analyzer, then option", () => {
    expect(
      configured(
        JSON.stringify({
          "Non-Returning Functions - Discovered": {
            "Repair Flow Damage": false,
          },
          "Decompiler Switch Analysis": {
            "Analysis Decompiler Timeout (sec)": 30,
          },
          "Create Address Tables": {
            "Minimum Pointer Address": "9007199254740993",
            "Maxmimum Pointer Distance": 16777215,
          },
          "Function ID": { "Instruction Count Threshold": 14.6 },
          "ASCII Strings": { "Minimum String Length": "LEN_8" },
        }),
      ),
    ).toEqual([
      {
        analyzer: "ASCII Strings",
        option: "Minimum String Length",
        value: "LEN_8",
      },
      {
        analyzer: "Create Address Tables",
        option: "Maxmimum Pointer Distance",
        value: 16777215,
      },
      {
        analyzer: "Create Address Tables",
        option: "Minimum Pointer Address",
        value: "9007199254740993",
      },
      {
        analyzer: "Decompiler Switch Analysis",
        option: "Analysis Decompiler Timeout (sec)",
        value: 30,
      },
      {
        analyzer: "Function ID",
        option: "Instruction Count Threshold",
        value: 14.6,
      },
      {
        analyzer: "Non-Returning Functions - Discovered",
        option: "Repair Flow Damage",
        value: false,
      },
    ]);
  });

  const atLimit = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [
      `Analyzer ${String(index)}`,
      { ["O".repeat(120)]: true },
    ]),
  );
  it("accepts 32 options and 120-character names", () => {
    expect(configured(JSON.stringify(atLimit))).toHaveLength(32);
  });

  it.each([
    ["text that is not JSON", "{bad"],
    ["a JSON array", "[]"],
    ["an analyzer without an option object", '{"Stack":true}'],
    ["a null value", '{"Stack":{"Create Local Variables":null}}'],
    ["an object value", '{"Stack":{"Create Local Variables":{}}}'],
    [
      "an integer that JSON numbers cannot keep exact",
      '{"Create Address Tables":{"Minimum Pointer Address":9007199254740993}}',
    ],
    ["a name with surrounding whitespace", '{" Stack":{"Create":true}}'],
    ["a name with a control character", '{"Stack":{"Create\\tLocal":true}}'],
    ["a 121-character name", JSON.stringify({ ["A".repeat(121)]: { X: 1 } })],
    [
      "33 options",
      JSON.stringify({ ...atLimit, "Analyzer 32": { Extra: true } }),
    ],
  ])("rejects %s", (_label, setting) => {
    expect(parseSetting(setting)).toMatchObject({
      ok: true,
      value: {
        ghidraConfigurationFailure: {
          settings: [
            expect.objectContaining({ setting: "REA_GHIDRA_ANALYZER_OPTIONS" }),
          ],
        },
      },
    });
  });

  it("refuses an existing project, whose analysis is already stored", () => {
    expect(
      parseSetting('{"Stack":{"Create Local Variables":false}}', {
        REA_GHIDRA_PROJECT_PATH: "/tmp/selected.gpr",
      }),
    ).toMatchObject({
      ok: true,
      value: {
        ghidraConfigurationFailure: {
          settings: [
            expect.objectContaining({ setting: "REA_GHIDRA_ANALYZER_OPTIONS" }),
          ],
        },
      },
    });
  });

  it("keeps analyzer option overrides out of stock checkpoint mode", async () => {
    const base = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL });
    if (!base.ok) throw base.error;
    const analyzerOptions = configured(
      '{"Stack":{"Create Local Variables":false}}',
    );
    if (analyzerOptions === undefined)
      throw new Error("expected analyzer options");
    const checkpointDir = join(
      await simulatedInstallDirectory("rea-ghidra-analyzer-options-cp-"),
      "checkpoints",
    );
    const target: BinaryTarget = {
      path: "/fixtures/sample.elf",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "elf",
      architecture: "x86_64",
      availableArchitectures: ["x86_64"],
    };
    const checkpoints = new GhidraProvider(
      {
        ...base.value,
        ghidraCheckpointDirectory: checkpointDir,
        ghidraAnalyzerOptions: analyzerOptions,
      },
      silentLogger,
      {},
      host,
    );
    const stock = new GhidraProvider(
      {
        ...base.value,
        ghidraCheckpointDirectory: checkpointDir,
      },
      silentLogger,
      {},
      host,
    );
    try {
      expect(await checkpoints.resolveAnalysisProfile(target)).toMatchObject({
        ok: false,
        error: {
          _tag: "ConfigurationError",
          settings: [{ setting: "REA_GHIDRA_CHECKPOINT_DIR" }],
        },
      });
      const resolved = await stock.resolveAnalysisProfile(target);
      if (!resolved.ok) throw resolved.error;
      expect(resolved.value.profile?.parameters).toHaveProperty(
        "owned_checkpoint",
      );
    } finally {
      await checkpoints.closeOwnedResources();
      await stock.closeOwnedResources();
    }
  });
});
