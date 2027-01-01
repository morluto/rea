import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { expect, it } from "vitest";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { parseEnvironment } from "./environment.js";
import { runtimeNativeMatchingAllowance } from "./runtimeAnalysisSettings.js";
import {
  NATIVE_MATCHING_ALLOWANCE_SETTING,
  parseNativeMatchingAllowance,
} from "./nativeMatchingAllowance.js";
import { launchAnalysisSetting } from "./analysisSettings.js";
import { explicitSetupRegistrationEnvironment } from "../application/SetupRegistrationEnvironment.js";
import { DEFAULT_NATIVE_MATCHING_REPRESENTATION_BYTES } from "../domain/analysisResourceLimits.js";

const id = "native.matching_representation_bytes";
const seed = (value: string) => ({
  [NATIVE_MATCHING_ALLOWANCE_SETTING]: value,
});

it.each([undefined, 1, 268_435_456, 1024 * 1024 * 1024])(
  "resolves native matching bytes for %j",
  (bytes) => {
    const environment = bytes === undefined ? {} : seed(String(bytes));
    const source = bytes === undefined ? "default" : "setting";
    const value = bytes ?? 96 * 1024 * 1024;
    expect(launchAnalysisSetting(id, environment)).toEqual({
      ok: true,
      value: { value, source },
    });
    expect(runtimeNativeMatchingAllowance(environment)()).toEqual({
      ok: true,
      value: { maximumBytes: value, source },
    });
  },
);

it("forwards only the selected allowance during setup", () => {
  expect(
    explicitSetupRegistrationEnvironment({
      [NATIVE_MATCHING_ALLOWANCE_SETTING]: "268435456",
      UNRELATED: "x",
    }),
  ).toEqual({ [NATIVE_MATCHING_ALLOWANCE_SETTING]: "268435456" });
});

it("refuses invalid launch values instead of falling back to the default", () => {
  for (const value of ["0", "-1", "01", "1.5", "96MiB", "", "1073741825"]) {
    const environment = seed(value);
    const parsed = parseNativeMatchingAllowance(environment);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) continue;
    expect(parsed.error).toBeInstanceOf(ConfigurationError);
    expect(parsed.error.message).toContain(NATIVE_MATCHING_ALLOWANCE_SETTING);
    expect(parsed.error.message).toMatch(/positive decimal integer/i);
    expect(parsed.error.message).toContain("1073741824");
    expect(parsed.error.message).toContain(
      String(DEFAULT_NATIVE_MATCHING_REPRESENTATION_BYTES),
    );
    expect(parsed.error.message).toMatch(/bytes/i);
    expect(parsed.error.settings).toEqual([
      {
        setting: NATIVE_MATCHING_ALLOWANCE_SETTING,
        constraint: parsed.error.message,
      },
    ]);
    expect(launchAnalysisSetting(id, environment).ok).toBe(false);
    expect(parseEnvironment(environment).ok).toBe(true);
    expect(runtimeNativeMatchingAllowance(environment)().ok).toBe(false);
  }
});

it("preserves the launch error and supports repair in the current session", () => {
  const environment = seed("0");
  const parsed = parseNativeMatchingAllowance(environment);
  const snapshot = launchAnalysisSetting(id, environment);
  if (parsed.ok || snapshot.ok) throw new Error("Invalid seed was accepted");
  expect(
    runtimeNativeMatchingAllowance(environment, () => ({
      revision: 1,
      overrides: { [id]: 4096 },
    }))(),
  ).toEqual({ ok: true, value: { maximumBytes: 4096, source: "runtime" } });
  const projection = projectAnalysisError(parsed.error);
  expect(projectAnalysisError(snapshot.error)).toEqual(projection);
  expect(projection.code).toBe("configuration_invalid");
  expect(projection.remediation.action).toContain("update_analysis_settings");
  expect(projection.remediation.action).toContain(
    "native.matching_representation_bytes",
  );
  expect(projection.remediation.action).toContain(
    NATIVE_MATCHING_ALLOWANCE_SETTING,
  );
});
