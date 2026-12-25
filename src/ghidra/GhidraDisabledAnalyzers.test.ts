import { describe, expect, it } from "vitest";

import { parseConfig } from "../config/parseConfig.js";

const INSTALL = "/opt/ghidra_12.1.4_PUBLIC";
const parseSetting = (setting?: string) =>
  parseConfig({
    GHIDRA_INSTALL_DIR: INSTALL,
    ...(setting === undefined
      ? {}
      : { REA_GHIDRA_DISABLED_ANALYZERS: setting }),
  });

const configured = (setting?: string) => {
  const config = parseSetting(setting);
  if (!config.ok) throw config.error;
  return config.value.ghidraDisabledAnalyzers;
};

describe("REA_GHIDRA_DISABLED_ANALYZERS", () => {
  it("leaves absent, empty, and whitespace-only settings unset", () => {
    for (const setting of [undefined, "", " , "])
      expect(configured(setting)).toBeUndefined();
  });

  it("trims analyzer names and drops empty fields in order", () => {
    expect(
      configured(" Objective-C Message Analyzer, ,Decompiler Switch Analysis "),
    ).toEqual(["Objective-C Message Analyzer", "Decompiler Switch Analysis"]);
  });

  it("accepts registered Ghidra analyzer names with parentheses", () => {
    expect(
      configured(
        "Objective-C Message Analyzer, Windows x86 Thread Environment Block (TEB) Analyzer",
      ),
    ).toEqual([
      "Objective-C Message Analyzer",
      "Windows x86 Thread Environment Block (TEB) Analyzer",
    ]);
  });

  const namesAtLimit = [
    ...Array.from({ length: 31 }, (_, index) => `Analyzer ${index}`),
    "A".repeat(120),
  ];
  it("accepts 32 analyzers and a 120-character name", () => {
    expect(configured(namesAtLimit.join(","))).toEqual(namesAtLimit);
  });

  it.each([
    ["a leading flag name", "-Decompiler Switch Analysis"],
    ["a leading opening parenthesis", "(TEB) Analyzer"],
    ["a name with command metacharacters", "Analyzer(&calc)"],
    ["a name with an ampersand", "Analyzer&calc"],
    ["a name with double quotes", 'Analyzer"quote'],
    ["a name with percent expansion", "Analyzer%PATH%"],
    ["a name with a caret", "Analyzer^caret"],
    ["a name with delayed expansion", "Analyzer!bang"],
    ["a name with a pipe", "Analyzer|pipe"],
    ["a name with input redirection", "Analyzer<out"],
    ["a name with output redirection", "Analyzer>out"],
    ["a name with a newline", "Analyzer\nNext"],
    ["a name with a carriage return", "Analyzer\rNext"],
    ["a name with a NUL byte", "Analyzer\0Next"],
    ["a non-ASCII name", "分析器"],
    ["a 121-character name", "A".repeat(121)],
    ["33 analyzer names", [...namesAtLimit, "Extra Analyzer"].join(",")],
  ])("rejects %s", (_label, setting) => {
    expect(parseSetting(setting)).toMatchObject({
      ok: true,
      value: {
        ghidraConfigurationFailure: {
          settings: [
            expect.objectContaining({
              setting: "REA_GHIDRA_DISABLED_ANALYZERS",
            }),
          ],
        },
      },
    });
  });

  it("reports allowed characters including parentheses in validation errors", () => {
    expect(parseSetting("Analyzer&calc")).toMatchObject({
      ok: true,
      value: {
        ghidraConfigurationFailure: {
          settings: [
            expect.objectContaining({
              setting: "REA_GHIDRA_DISABLED_ANALYZERS",
              constraint: expect.stringContaining(
                "must be Ghidra analyzer names starting with a letter or digit and containing only letters, digits, spaces, periods, underscores, hyphens, and parentheses",
              ),
            }),
          ],
        },
      },
    });
  });
});
