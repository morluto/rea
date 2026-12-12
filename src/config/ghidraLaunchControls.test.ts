import { describe, expect, it } from "vitest";
import { validateRegistrationEnvironment } from "../application/RegistrationEnvironmentValidation.js";
import { explicitSetupRegistrationEnvironment } from "../application/SetupRegistrationEnvironment.js";
import { ANALYSIS_SETTINGS } from "../domain/analysisSettingDefinitions.js";
import {
  inspectNativeAnalysisConfiguration,
  parseConfig,
} from "./parseConfig.js";

describe.each([
  {
    setting: "REA_GHIDRA_CANCEL_GRACE_MS",
    property: "ghidraCancelGrace",
    invalid: "99",
    selected: "750",
  },
  {
    setting: "REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS",
    property: "ghidraCheckpointSaveWait",
    invalid: "49",
    selected: "45000",
  },
] as const)("$setting", ({ setting, property, invalid, selected }) => {
  it("keeps REA starting on an invalid value and reports it to doctor and registration", () => {
    const environment = { [setting]: invalid };
    // Other providers and tools are unaffected; a Ghidra session refuses it.
    const config = parseConfig(environment);
    if (!config.ok) throw config.error;
    expect(config.value[property]?.ok).toBe(false);
    expect(inspectNativeAnalysisConfiguration(environment).issues).toEqual([
      expect.objectContaining({ setting: setting }),
    ]);
    expect(inspectNativeAnalysisConfiguration({}).issues).toEqual([]);
    const registration = validateRegistrationEnvironment(
      environment,
      new Set(),
      "effective",
      "linux",
    );
    if (registration.ok) throw new Error("registration accepted the value");
    expect(registration.error.settings).toEqual([
      expect.objectContaining({ setting: setting }),
    ]);
    // A client expression is not a known value, so it is not judged.
    expect(
      validateRegistrationEnvironment(
        {},
        new Set([setting]),
        "effective",
        "linux",
      ).ok,
    ).toBe(true);
  });

  it("is forwarded by setup when the caller selected it", () => {
    expect(
      explicitSetupRegistrationEnvironment({
        [setting]: selected,
        REA_UNRELATED: "1",
      }),
    ).toEqual({ [setting]: selected });
  });

  it("stays a launch-only control outside the runtime setting registry", () => {
    const seeds: (string | undefined)[] = Object.values(ANALYSIS_SETTINGS).map(
      (definition) =>
        "environment" in definition ? definition.environment : undefined,
    );
    expect(seeds).toContain("REA_GHIDRA_STARTUP_TIMEOUT_MS");
    expect(seeds).not.toContain(setting);
  });
});
