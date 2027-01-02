import { expect, it } from "vitest";
import {
  CARGO_MANIFEST_BUDGETS,
  CARGO_MANIFEST_FACT_BYTES,
  CARGO_MANIFEST_MAX_FILE_BYTES,
} from "./cargoManifest.js";
import { inspectCargoManifestInputSchema } from "./cargoManifestQuery.js";

it.each([
  ["a bare file name", "Cargo.toml"],
  ["a dot-relative path", "./Cargo.toml"],
  ["a parent-relative path", "../crate/Cargo.toml"],
])("refuses %s at the advertised schema", (_label, path) => {
  expect(inspectCargoManifestInputSchema.safeParse({ path }).success).toBe(
    false,
  );
});

it("accepts an absolute manifest path", () => {
  expect(
    inspectCargoManifestInputSchema.safeParse({ path: "/tmp/Cargo.toml" })
      .success,
  ).toBe(true);
});

it("defaults and bounds max_file_bytes and max_fact_bytes", () => {
  const defaults = inspectCargoManifestInputSchema.parse({
    path: "/tmp/Cargo.toml",
  });
  expect(defaults.max_file_bytes).toBe(CARGO_MANIFEST_MAX_FILE_BYTES);
  expect(defaults.max_fact_bytes).toBe(CARGO_MANIFEST_FACT_BYTES);

  for (const field of ["max_file_bytes", "max_fact_bytes"] as const) {
    const budget = CARGO_MANIFEST_BUDGETS[field];
    expect(
      inspectCargoManifestInputSchema.safeParse({
        path: "/tmp/Cargo.toml",
        [field]: budget.minimum,
      }).success,
    ).toBe(true);
    expect(
      inspectCargoManifestInputSchema.safeParse({
        path: "/tmp/Cargo.toml",
        [field]: budget.maximum,
      }).success,
    ).toBe(true);
    for (const invalid of [0, 1.5, budget.maximum + 1]) {
      expect(
        inspectCargoManifestInputSchema.safeParse({
          path: "/tmp/Cargo.toml",
          [field]: invalid,
        }).success,
      ).toBe(false);
    }
  }
});
