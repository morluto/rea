import { expect, it } from "vitest";

import { analysisSettingDefinition } from "../domain/analysisSettingDefinitions.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { runWithAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { GHIDRA_OPERATIONS } from "../ghidra/GhidraProviderMetadata.js";
import { HOPPER_OPERATIONS } from "../hopper/HopperProviderMetadata.js";
import {
  bridgeReplyOversizeError,
  BRIDGE_MAX_REPLY_BYTES_SETTING,
  DEFAULT_BRIDGE_MAX_REPLY,
  parseBridgeMaxReplyBytes,
} from "./bridgeMaxReplyBytes.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { parseConfig } from "./parseConfig.js";
import { runtimeAnalysisConfig } from "./runtimeAnalysisSettings.js";

it("advertises the reply ceiling for Hopper, Ghidra and Cutter operations", () => {
  const advertised = new Set(
    analysisSettingDefinition("bridge.max_reply_bytes").operations,
  );
  expect(
    [
      ...HOPPER_OPERATIONS,
      ...GHIDRA_OPERATIONS,
      "list_cutter_sessions",
      "cutter_command",
    ].filter((operation) => !advertised.has(operation)),
  ).toEqual([]);
});

it("resolves the default, a launch seed, and a runtime override", () => {
  const unset = parseConfig({});
  if (!unset.ok) throw unset.error;
  expect(unset.value.bridgeMaxReplyBytes).toEqual(DEFAULT_BRIDGE_MAX_REPLY);

  const seeded = parseConfig({ [BRIDGE_MAX_REPLY_BYTES_SETTING]: "2097152" });
  if (!seeded.ok) throw seeded.error;
  expect(seeded.value.bridgeMaxReplyBytes).toEqual({
    maximumBytes: 2_097_152,
    source: "setting",
  });

  const runtime = runtimeAnalysisConfig(seeded.value);
  runWithAnalysisOperationSnapshot(
    { revision: 1, overrides: { "bridge.max_reply_bytes": 4_194_304 } },
    () => {
      expect({ ...runtime.bridgeMaxReplyBytes }).toEqual({
        maximumBytes: 4_194_304,
        source: "runtime",
      });
    },
  );
});

it("rejects a launch seed below the floor when the ceiling is read", () => {
  const parsed = parseConfig({ [BRIDGE_MAX_REPLY_BYTES_SETTING]: "1024" });
  if (!parsed.ok) throw parsed.error;
  const runtime = runtimeAnalysisConfig(parsed.value);
  expect(() => runtime.bridgeMaxReplyBytes.maximumBytes).toThrow(
    ConfigurationError,
  );
});

it.each(["Ghidra", "Hopper"] as const)(
  "preserves %s reply recovery after the connection is discarded",
  (peer) => {
    const ceiling = 2_097_152;
    const refusal = bridgeReplyOversizeError(
      peer,
      { maximumBytes: ceiling, source: "runtime" },
      ceiling + 1,
    );
    const continuing = projectAnalysisError(refusal);
    expect(continuing.details).toMatchObject({
      limit: { setting: "bridge.max_reply_bytes", effective_value: ceiling },
      reported_limits: {
        max_reply_bytes: ceiling,
        observed_bytes: ceiling + 1,
      },
    });
    expect(continuing.remediation.action).toContain("update_analysis_settings");
    expect(continuing.remediation.action).toContain("Request a smaller page");
    expect(continuing.remediation.action).toContain(
      "Start a new provider session",
    );
    const invocation = projectAnalysisError(refusal, "invocation");
    expect(invocation.remediation.action).toContain(
      "REA_BRIDGE_MAX_REPLY_BYTES",
    );
    expect(invocation.remediation.action).toContain(
      "Start a new provider session",
    );
  },
);

it("parses the launch seed a peer without the composed configuration reads", () => {
  expect(parseBridgeMaxReplyBytes(undefined)).toEqual({
    ok: true,
    value: DEFAULT_BRIDGE_MAX_REPLY,
  });
  expect(parseBridgeMaxReplyBytes("2097152")).toEqual({
    ok: true,
    value: { maximumBytes: 2_097_152, source: "setting" },
  });
  const malformed = parseBridgeMaxReplyBytes("1024");
  expect(malformed.ok).toBe(false);
});
