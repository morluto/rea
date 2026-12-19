import { expect, it } from "vitest";

import { buildManagedPeFixture } from "../../../scripts/fixtures/managed/pe.mjs";
import { readManagedPeLayout } from "./managedPeReader.js";

it("refuses a SuperH PE machine instead of treating it as a managed architecture", () => {
  expect(() =>
    readManagedPeLayout(buildManagedPeFixture({ machine: 0x01a6 })),
  ).toThrow("Unsupported PE machine 0x01a6");
});
