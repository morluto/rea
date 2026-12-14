import { resolve } from "node:path";
import { expect, it } from "vitest";

import type { CoverageStatus } from "../domain/coverage.js";
import { inspectSquirrelPackageInputSchema } from "../domain/squirrel/squirrelPackage.js";
import { squirrelSetupCoverage } from "./SquirrelPackageParser.js";

it("folds a large admitted bundle without spreading packages into function arguments", () => {
  // 131,072 outer members plus one entry per package fit max_entries=262,144.
  expect(
    inspectSquirrelPackageInputSchema.parse({
      path: resolve("Setup.exe"),
      max_entries: 262_144,
    }).max_entries,
  ).toBe(262_144);
  const packages: { coverage: CoverageStatus }[] = Array.from(
    { length: 131_072 },
    () => ({ coverage: "complete" }),
  );
  expect(squirrelSetupCoverage("complete", packages, null, false)).toBe(
    "complete",
  );
  packages[packages.length - 1]!.coverage = "partial";
  expect(squirrelSetupCoverage("complete", packages, null, false)).toBe(
    "partial",
  );
  packages[packages.length - 2]!.coverage = "unknown";
  expect(squirrelSetupCoverage("complete", packages, null, false)).toBe(
    "unknown",
  );
});

it("retains listing, missing-package, release and unread-member coverage facts", () => {
  const complete = [{ coverage: "complete" }] as const;
  const malformedReleases = {
    source: "RELEASES",
    entries: [],
    malformed_lines: [1],
  };
  expect(squirrelSetupCoverage("partial", complete, null, false)).toBe(
    "partial",
  );
  expect(squirrelSetupCoverage("unknown", complete, null, false)).toBe(
    "unknown",
  );
  expect(squirrelSetupCoverage("complete", [], null, false)).toBe("unknown");
  expect(
    squirrelSetupCoverage("complete", complete, malformedReleases, false),
  ).toBe("partial");
  expect(squirrelSetupCoverage("complete", complete, null, true)).toBe(
    "partial",
  );
  expect(
    squirrelSetupCoverage("unknown", complete, malformedReleases, true),
  ).toBe("unknown");
});
