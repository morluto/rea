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

const untouchedAnalyzers = { disabled: undefined, options: undefined };

it("refuses a session whose report and profile disagree", () => {
  const discovery = ghidraThumbFunctionDiscovery("armv7e-m");
  const failure = (
    committed: Parameters<typeof ghidraThumbReferencedFunctionFailure>[0],
    reported: Parameters<typeof ghidraThumbReferencedFunctionFailure>[1],
  ) =>
    ghidraThumbReferencedFunctionFailure(
      committed,
      reported,
      untouchedAnalyzers,
    );
  expect(failure(undefined, undefined)).toBeUndefined();
  expect(failure(discovery, report)).toBeUndefined();
  expect(failure(discovery, undefined)).toMatch(
    /did not report the committed Thumb function step/u,
  );
  expect(failure(undefined, report)).toMatch(/the profile did not commit/u);
});

const contiguous = (value: boolean) => ({
  disabled: undefined,
  options: [
    {
      analyzer: "Shared Return Calls",
      option: "Assume Contiguous Functions Only",
      value,
    },
  ],
});

it.each([
  ["no setting", untouchedAnalyzers, "contiguous-functions"],
  [
    "an unrelated analyzer off",
    { disabled: ["Embedded Media"], options: undefined },
    "contiguous-functions",
  ],
  [
    "the analyzer off",
    { disabled: ["Shared Return Calls"], options: undefined },
    "ghidra-default",
  ],
  ["the option off", contiguous(false), "ghidra-default"],
  ["the option on", contiguous(true), "contiguous-functions"],
] as const)(
  "holds the session to the caller's jump handling: %s",
  (_label, analyzers, expected) => {
    const discovery = ghidraThumbFunctionDiscovery("armv7e-m");
    for (const handling of [
      "contiguous-functions",
      "ghidra-default",
    ] as const) {
      const failure = ghidraThumbReferencedFunctionFailure(
        discovery,
        { ...report, shared_returns: handling },
        analyzers,
      );
      if (handling === expected) expect(failure).toBeUndefined();
      else expect(failure).toContain(`not as the committed ${expected}`);
    }
  },
);

it("says what the step added and left out", () => {
  const changed = { ...report, shared_returns: "ghidra-default" as const };
  expect(
    ghidraThumbReferencedFunctionLimitations(
      ghidraThumbFunctionDiscovery("armv7e-m"),
      changed,
    ),
  ).toHaveLength(1);
  const split = expect.stringContaining("two functions") as unknown;
  const thumb2 = ghidraThumbFunctionDiscovery("armv7e-m");
  const thumb1 = ghidraThumbFunctionDiscovery("armv6-m");
  expect(ghidraThumbReferencedFunctionLimitations(thumb2)).toEqual([split]);
  expect(ghidraThumbReferencedFunctionLimitations(thumb1)).toEqual([]);
  expect(ghidraThumbReferencedFunctionLimitations(thumb2, report)).toEqual([
    split,
    expect.stringMatching(
      /It added 143, .* switch cases it recognizes, .* \(4 here\).*still be missing.*compressed data\.$/u,
    ),
  ]);
  const untouched = { ...report, shared_returns: "ghidra-default" as const };
  expect(
    ghidraThumbReferencedFunctionLimitations(thumb1, {
      ...untouched,
      switch_targets: 0,
    }),
  ).toEqual([expect.not.stringContaining("0 here")]);
});

it.each([
  ["rounds", 16, /ran its 16 rounds.*REA_GHIDRA_SEED_FILE/u],
  ["code-addresses", 65536, /65536 addresses.*REA_GHIDRA_SEED_FILE/u],
  ["switch-tables", 1024, /1024 switch tables.*REA_GHIDRA_SEED_FILE/u],
  [
    "switch-seconds",
    60,
    /longer than 60 seconds.*Timeout \(sec\).*REA_GHIDRA_ANALYZER_OPTIONS/u,
  ],
] as const)("names the limit %s and what helps", (limit, value, text) => {
  expect(
    ghidraThumbReferencedFunctionLimitations(
      ghidraThumbFunctionDiscovery("armv6-m"),
      {
        ...report,
        shared_returns: "ghidra-default",
        stopped_at: { limit, value },
      },
    ),
  ).toEqual([expect.stringMatching(text)]);
});
