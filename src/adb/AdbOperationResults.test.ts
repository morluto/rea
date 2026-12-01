import { describe, expect, it } from "vitest";

import { listingPageFacts, pageListingItems } from "./AdbOperationResults.js";

describe("pageListingItems", () => {
  it("reports total, returned, and next_offset for a mid-list page", () => {
    const page = pageListingItems(["a", "b", "c", "d"], "packages", {
      offset: 1,
      limit: 2,
    });
    expect(page.items).toEqual(["b", "c"]);
    expect(listingPageFacts(page)).toEqual({
      total: 4,
      returned: 2,
      next_offset: 3,
    });
    expect(page.truncated).toBe(true);
    expect(page.limitations).toEqual([
      "Returned 2 of 4 packages (offset 1, limit 2); adjust offset or limit to read remaining entries.",
    ]);
  });

  it("clears next_offset when the page exhausts the list", () => {
    const page = pageListingItems(["a", "b"], "features", {
      offset: 1,
      limit: 5,
    });
    expect(page.items).toEqual(["b"]);
    expect(listingPageFacts(page)).toEqual({
      total: 2,
      returned: 1,
      next_offset: null,
    });
    expect(page.truncated).toBe(true);
  });

  it("keeps a complete listing without a paging limitation", () => {
    const page = pageListingItems(["only"], "services", {});
    expect(listingPageFacts(page)).toEqual({
      total: 1,
      returned: 1,
      next_offset: null,
    });
    expect(page.truncated).toBe(false);
    expect(page.limitations).toEqual([]);
  });
});
