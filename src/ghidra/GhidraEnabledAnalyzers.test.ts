import { describe, expect, it } from "vitest";

import { parseConfig } from "../config/parseConfig.js";
import {
  ghidraEnabledAnalyzerFailure,
  ghidraEnabledAnalyzerLimitations,
  ghidraEnabledAnalyzerReportSchema,
} from "./GhidraDisabledAnalyzers.js";
import {
  ghidraProfileEnabledAnalyzers,
  sameGhidraDisabledAnalyzers,
} from "./GhidraAnalysisProfile.js";

const INSTALL = "/opt/ghidra_12.1.4_PUBLIC";
const parse = (env: Record<string, string>) =>
  parseConfig({ GHIDRA_INSTALL_DIR: INSTALL, ...env });

describe("REA_GHIDRA_ENABLED_ANALYZERS", () => {
  it("parses the variadic override name and trims fields", () => {
    const config = parse({
      REA_GHIDRA_ENABLED_ANALYZERS:
        " Variadic Function Signature Override, ,Decompiler Switch Analysis ",
    });
    if (!config.ok) throw config.error;
    expect(config.value.ghidraEnabledAnalyzers).toEqual([
      "Variadic Function Signature Override",
      "Decompiler Switch Analysis",
    ]);
  });

  it("leaves empty settings unset and rejects unsafe names", () => {
    const empty = parse({ REA_GHIDRA_ENABLED_ANALYZERS: " , " });
    if (!empty.ok) throw empty.error;
    expect(empty.value.ghidraEnabledAnalyzers).toBeUndefined();
    expect(
      parse({ REA_GHIDRA_ENABLED_ANALYZERS: "Analyzer&calc" }),
    ).toMatchObject({
      ok: true,
      value: {
        ghidraConfigurationFailure: {
          settings: [
            expect.objectContaining({
              setting: "REA_GHIDRA_ENABLED_ANALYZERS",
            }),
          ],
        },
      },
    });
  });

  it("rejects an analyzer listed as both enabled and disabled", () => {
    expect(
      parse({
        REA_GHIDRA_ENABLED_ANALYZERS: "Decompiler Switch Analysis",
        REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Switch Analysis",
      }),
    ).toMatchObject({
      ok: true,
      value: {
        ghidraConfigurationFailure: {
          settings: [
            expect.objectContaining({
              setting: "REA_GHIDRA_ENABLED_ANALYZERS",
              constraint: expect.stringContaining(
                "cannot also list Decompiler Switch Analysis",
              ),
            }),
          ],
        },
      },
    });
  });

  it("reads committed enabled analyzers from profile parameters", () => {
    const parameters = {
      analysis_options: {
        enabled_analyzers: ["Variadic Function Signature Override"],
      },
    };
    expect(ghidraProfileEnabledAnalyzers(parameters)).toEqual([
      "Variadic Function Signature Override",
    ]);
    expect(
      sameGhidraDisabledAnalyzers(ghidraProfileEnabledAnalyzers(parameters), [
        "Variadic Function Signature Override",
      ]),
    ).toBe(true);
    expect(sameGhidraDisabledAnalyzers(undefined, ["X"])).toBe(false);
  });

  it("validates the session report and fails on a missing outcome", () => {
    const report = ghidraEnabledAnalyzerReportSchema.parse({
      format: "rea-ghidra-enabled-analyzers-v1",
      analyzers: [
        { name: "Variadic Function Signature Override", status: "enabled" },
        { name: "Objective-C Message Analyzer", status: "not_applicable" },
      ],
    });
    expect(
      ghidraEnabledAnalyzerFailure(
        [
          "Variadic Function Signature Override",
          "Objective-C Message Analyzer",
        ],
        report,
        "list_procedures",
      ),
    ).toBeUndefined();
    expect(
      ghidraEnabledAnalyzerFailure(
        ["Variadic Function Signature Override"],
        undefined,
        "list_procedures",
      ),
    ).toBeDefined();
    expect(ghidraEnabledAnalyzerLimitations(report)[0]).toContain(
      "ghidra-default+enabled:Variadic Function Signature Override,Objective-C Message Analyzer(n/a)",
    );
  });
});
