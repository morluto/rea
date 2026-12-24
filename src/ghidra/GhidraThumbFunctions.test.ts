import { expect, it } from "vitest";

import { ARCHITECTURE_VARIANT_NAMES } from "../domain/architectureVariant.js";
import {
  ghidraThumbFunctionDiscovery,
  ghidraThumbReferencedFunctionFailure,
  ghidraThumbReferencedFunctionLimitations,
} from "./GhidraThumbFunctions.js";

const report = {
  policy: "thumb-referenced-code-v1" as const,
  shared_returns: "contiguous-functions" as const,
  added: 143,
  switch_targets: 4,
  finished: true,
};

it.each(ARCHITECTURE_VARIANT_NAMES)(
  "looks for functions in %s code, with long jumps as calls where it has them",
  (variant) => {
    expect(ghidraThumbFunctionDiscovery(variant)).toEqual({
      policy: "thumb-referenced-code-v1",
      shared_returns:
        variant === "armv6-m" ? "ghidra-default" : "contiguous-functions",
    });
  },
);

it("leaves a raw load without a variant to Ghidra", () => {
  expect(ghidraThumbFunctionDiscovery(undefined)).toBeUndefined();
  expect(ghidraThumbReferencedFunctionLimitations(undefined)).toEqual([]);
});

it("refuses a session whose report and profile disagree", () => {
  const discovery = ghidraThumbFunctionDiscovery("armv7e-m");
  expect(
    ghidraThumbReferencedFunctionFailure(undefined, undefined, false),
  ).toBeUndefined();
  expect(
    ghidraThumbReferencedFunctionFailure(discovery, report, false),
  ).toBeUndefined();
  expect(
    ghidraThumbReferencedFunctionFailure(discovery, undefined, true),
  ).toMatch(/did not report the committed Thumb function step/u);
  expect(ghidraThumbReferencedFunctionFailure(undefined, report, true)).toMatch(
    /the profile did not commit/u,
  );
  const changed = { ...report, shared_returns: "ghidra-default" as const };
  expect(
    ghidraThumbReferencedFunctionFailure(discovery, changed, false),
  ).toMatch(/as ghidra-default, not as the committed contiguous-functions/u);
  expect(
    ghidraThumbReferencedFunctionFailure(discovery, changed, true),
  ).toBeUndefined();
  expect(
    ghidraThumbReferencedFunctionLimitations(discovery, changed),
  ).toHaveLength(1);
});

it("says what the step added and left out", () => {
  const split = expect.stringContaining("two functions") as unknown;
  const thumb2 = ghidraThumbFunctionDiscovery("armv7e-m");
  const thumb1 = ghidraThumbFunctionDiscovery("armv6-m");
  expect(ghidraThumbReferencedFunctionLimitations(thumb2)).toEqual([split]);
  expect(ghidraThumbReferencedFunctionLimitations(thumb1)).toEqual([]);
  expect(ghidraThumbReferencedFunctionLimitations(thumb2, report)).toEqual([
    split,
    expect.stringMatching(
      /It added 143, .* switch cases, .* \(4 here\).*still be missing.*compressed data\.$/u,
    ),
  ]);
  const untouched = { ...report, shared_returns: "ghidra-default" as const };
  expect(
    ghidraThumbReferencedFunctionLimitations(thumb1, {
      ...untouched,
      switch_targets: 0,
    }),
  ).toEqual([expect.not.stringContaining("0 here")]);
  expect(
    ghidraThumbReferencedFunctionLimitations(thumb1, {
      ...untouched,
      finished: false,
    }),
  ).toEqual([expect.stringContaining("stopped before")]);
});
