import { expect, it } from "vitest";

import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  ghidraCancelGraceFacts,
  parseGhidraCancelGrace,
} from "./ghidraCancelGrace.js";
import { parseConfig } from "./parseConfig.js";

const SETTING = "REA_GHIDRA_CANCEL_GRACE_MS";

it("allows two seconds when the launch environment does not set the control", () => {
  const expected = { ok: true, value: { graceMs: 2_000, source: "default" } };
  expect(parseGhidraCancelGrace(undefined)).toEqual(expected);
  const config = parseConfig({});
  expect(config.ok && config.value.ghidraCancelGrace).toEqual(expected);
});

it.each([100, 750, 60_000])("admits a launch value of %d ms", (graceMs) => {
  const expected = { ok: true, value: { graceMs, source: "setting" } };
  expect(parseGhidraCancelGrace(String(graceMs))).toEqual(expected);
  const config = parseConfig({ [SETTING]: String(graceMs) });
  expect(config.ok && config.value.ghidraCancelGrace).toEqual(expected);
});

it.each([
  ["below the floor", "99"],
  ["above the one-minute maximum", "60001"],
  ["far above the maximum", "99999999999999999999"],
  ["zero", "0"],
  ["empty", ""],
  ["negative", "-1"],
  ["leading zero", "0500"],
  ["exponent", "1e3"],
  ["separator", "2_000"],
  ["fraction", "1500.5"],
  ["padded", " 1500"],
  ["unit suffix", "2s"],
])("refuses a value %s without using the default", (_case, raw) => {
  const parsed = parseGhidraCancelGrace(raw);
  if (parsed.ok) throw new Error(`accepted ${JSON.stringify(raw)}`);
  expect(parsed.error).toBeInstanceOf(ConfigurationError);
  expect(parsed.error.settings).toHaveLength(1);
  expect(parsed.error.settings[0]?.setting).toBe(SETTING);
  expect(parsed.error.settings[0]?.constraint).toContain("from 100 to 60000");
  expect(parsed.error.remediationAction).toContain(
    "environment that starts REA",
  );
  // The rejected text is never echoed.
  if (raw.trim().length > 2)
    expect(parsed.error.settings[0]?.constraint).not.toContain(raw);
});

it("states the control, effective value, source and range", () => {
  expect(ghidraCancelGraceFacts({ graceMs: 750, source: "setting" })).toBe(
    `${SETTING} is 750 ms (source launch environment; default 2000, floor 100, maximum 60000)`,
  );
  expect(ghidraCancelGraceFacts({ graceMs: 2_000, source: "default" })).toBe(
    `${SETTING} is 2000 ms (source default; default 2000, floor 100, maximum 60000)`,
  );
});
