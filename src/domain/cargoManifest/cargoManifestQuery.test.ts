import { expect, it } from "vitest";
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
