/**
 * Nuitka view caveats are shipped immutable wording; their trigger
 * conditions are covered by the inventory view projections.
 */
import { ARTIFACT_INVENTORY_VIEW_CAVEATS } from "./artifactInventoryViewCaveats.js";
import { expect, it } from "vitest";

it("keeps the Nuitka caveat wording stable and the registry frozen", () => {
  expect(Object.isFrozen(ARTIFACT_INVENTORY_VIEW_CAVEATS)).toBe(true);
  expect(ARTIFACT_INVENTORY_VIEW_CAVEATS.nuitkaModuleListingUnknown).toMatch(
    /module listing is unknown/i,
  );
  expect(
    ARTIFACT_INVENTORY_VIEW_CAVEATS.nuitkaProtectionRestrictsContent,
  ).toMatch(/constant content is withheld/i);
  expect(ARTIFACT_INVENTORY_VIEW_CAVEATS.nuitkaPartialDecode).toMatch(
    /partially decoded or undecoded/i,
  );
});
