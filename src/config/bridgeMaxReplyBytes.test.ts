import { expect, it } from "vitest";

import { analysisSettingDefinition } from "../domain/analysisSettingDefinitions.js";
import { runWithAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { GHIDRA_OPERATIONS } from "../ghidra/GhidraProviderMetadata.js";
import { HOPPER_OPERATIONS } from "../hopper/HopperProviderMetadata.js";
import {
  BRIDGE_MAX_REPLY_BYTES_SETTING,
  DEFAULT_BRIDGE_MAX_REPLY,
  parseBridgeMaxReplyBytes,
} from "./bridgeMaxReplyBytes.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { parseConfig } from "./parseConfig.js";
import { runtimeAnalysisConfig } from "./runtimeAnalysisSettings.js";

it("advertises the reply ceiling for every operation whose reply it bounds", () => {
  const advertised = new Set(
    analysisSettingDefinition("bridge.max_reply_bytes").operations,
  );
  // The Cutter reply is the authenticated frame body, so this ceiling bounds it
  // exactly as it bounds the Hopper and Ghidra reply lines. Omitting the Cutter
  // calls let a configured reply ceiling silently skip Cutter.
  expect(
    [
      ...HOPPER_OPERATIONS,
      ...GHIDRA_OPERATIONS,
      "list_cutter_sessions",
      "cutter_command",
    ].filter((operation) => !advertised.has(operation)),
  ).toEqual([]);
});

it("names Cutter as a provider whose replies the ceiling bounds", () => {
  expect(
    analysisSettingDefinition("bridge.max_reply_bytes").relatedProviders,
  ).toContain("cutter");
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

it("parses the launch seed a peer without the composed configuration reads", () => {
  // The Cutter bridge is composed from settings alone, so it reads this seed
  // directly. A malformed value must refuse rather than fall back to the
  // default 256 MiB, which is the ceiling that silently ignored the setting.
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
