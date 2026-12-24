import { expect, it } from "vitest";

import { ARCHITECTURE_VARIANT_NAMES } from "../domain/architectureVariant.js";
import {
  ghidraThumbFunctionDiscovery,
  ghidraThumbReferencedFunctionFailure,
  ghidraThumbReferencedFunctionLimitations,
} from "./GhidraThumbFunctions.js";

const report = {
  policy: "thumb-referenced-code-v1" as const,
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
    ghidraThumbReferencedFunctionFailure(undefined, undefined),
  ).toBeUndefined();
  expect(
    ghidraThumbReferencedFunctionFailure(discovery, report),
  ).toBeUndefined();
  expect(ghidraThumbReferencedFunctionFailure(discovery, undefined)).toMatch(
    /did not report the committed Thumb function step/u,
  );
  expect(ghidraThumbReferencedFunctionFailure(undefined, report)).toMatch(
    /the profile did not commit/u,
  );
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
  expect(
    ghidraThumbReferencedFunctionLimitations(thumb1, {
      ...report,
      switch_targets: 0,
    }),
  ).toEqual([expect.not.stringContaining("0 here")]);
  expect(
    ghidraThumbReferencedFunctionLimitations(thumb1, {
      ...report,
      finished: false,
    }),
  ).toEqual([expect.stringContaining("stopped looking")]);
});
