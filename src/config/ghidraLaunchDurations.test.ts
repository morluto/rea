import { describe, expect, it } from "vitest";

import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  ghidraCancelGraceFacts,
  parseGhidraCancelGrace,
} from "./ghidraCancelGrace.js";
import {
  ghidraCheckpointSaveWaitLimit,
  ghidraCheckpointSaveWaitRecovery,
  parseGhidraCheckpointSaveWait,
} from "./ghidraCheckpointSaveWait.js";
import { parseConfig } from "./parseConfig.js";

const CANCEL_GRACE = "REA_GHIDRA_CANCEL_GRACE_MS";
const CHECKPOINT_SAVE_WAIT = "REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS";

describe.each([
  {
    setting: CANCEL_GRACE,
    property: "ghidraCancelGrace",
    field: "graceMs",
    parse: parseGhidraCancelGrace,
    defaultMs: 2_000,
    minimum: 100,
    maximum: 60_000,
    sample: 750,
    formattedValues: ["1e3", "2_000", "2s"],
  },
  {
    setting: CHECKPOINT_SAVE_WAIT,
    property: "ghidraCheckpointSaveWait",
    field: "waitMs",
    parse: parseGhidraCheckpointSaveWait,
    defaultMs: 30_000,
    minimum: 50,
    maximum: 600_000,
    sample: 1_200,
    formattedValues: ["1e4", "30_000", "30s"],
  },
] as const)(
  "$setting",
  ({
    setting,
    property,
    field,
    parse,
    defaultMs,
    minimum,
    maximum,
    sample,
    formattedValues,
  }) => {
    it("uses the default when the launch environment omits the control", () => {
      const expected = {
        ok: true,
        value: { [field]: defaultMs, source: "default" },
      };
      expect(parse(undefined)).toEqual(expected);
      const config = parseConfig({});
      expect(config.ok && config.value[property]).toEqual(expected);
    });

    it.each([minimum, sample, maximum])(
      "admits a launch value of %d ms",
      (ms) => {
        const expected = {
          ok: true,
          value: { [field]: ms, source: "setting" },
        };
        expect(parse(String(ms))).toEqual(expected);
        const config = parseConfig({ [setting]: String(ms) });
        expect(config.ok && config.value[property]).toEqual(expected);
      },
    );

    it.each([
      String(minimum - 1),
      String(maximum + 1),
      "99999999999999999999",
      "0",
      "",
      "-1",
      "0500",
      ...formattedValues,
      "1500.5",
      " 1500",
    ])("refuses %j without using the default", (raw) => {
      const parsed = parse(raw);
      if (parsed.ok) throw new Error(`accepted ${JSON.stringify(raw)}`);
      expect(parsed.error).toBeInstanceOf(ConfigurationError);
      expect(parsed.error.settings).toHaveLength(1);
      expect(parsed.error.settings[0]?.setting).toBe(setting);
      expect(parsed.error.settings[0]?.constraint).toContain(
        `from ${minimum} to ${maximum}`,
      );
      expect(parsed.error.remediationAction).toContain(
        "environment that starts REA",
      );
      if (raw.trim().length > 2)
        expect(parsed.error.settings[0]?.constraint).not.toContain(raw);
    });
  },
);

it("states the control, effective value, source and range", () => {
  expect(ghidraCancelGraceFacts({ graceMs: 750, source: "setting" })).toBe(
    `${CANCEL_GRACE} is 750 ms (source launch environment; default 2000, floor 100, maximum 60000)`,
  );
  expect(ghidraCancelGraceFacts({ graceMs: 2_000, source: "default" })).toBe(
    `${CANCEL_GRACE} is 2000 ms (source default; default 2000, floor 100, maximum 60000)`,
  );
});

it("reports the control, effective value, source and range of an exhausted wait", () => {
  expect(
    ghidraCheckpointSaveWaitLimit({ waitMs: 1_200, source: "setting" }),
  ).toEqual({
    control_kind: "environment",
    environment: CHECKPOINT_SAVE_WAIT,
    effective_value: 1_200,
    unit: "ms",
    minimum: 50,
    maximum: 600_000,
    default_value: 30_000,
    applies_at: "next_startup",
  });
  const raised = ghidraCheckpointSaveWaitRecovery({
    waitMs: 1_200,
    source: "setting",
  });
  expect(raised).toContain(
    `${CHECKPOINT_SAVE_WAIT} is 1200 ms (source launch environment`,
  );
  expect(raised).toContain("floor 50, maximum 600000");
  expect(raised).toContain("restart REA");
  expect(raised).toContain("update_analysis_settings does not change it");
  // The client's deadline is independent, so a longer wait is no promise.
  expect(raised).toContain(
    "cannot make an MCP client wait longer: that client's own request deadline is separate and unknown to REA",
  );
  const unset = ghidraCheckpointSaveWaitRecovery({
    waitMs: 30_000,
    source: "default",
  });
  expect(unset).toContain(
    `${CHECKPOINT_SAVE_WAIT} is 30000 ms (source default`,
  );
  expect(
    ghidraCheckpointSaveWaitRecovery({ waitMs: 600_000, source: "setting" }),
  ).toContain("already at its maximum");
});
