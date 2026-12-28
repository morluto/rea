import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { satisfiesNodeRange } from "../../../scripts/lib/runtime-admission.mjs";

describe("satisfiesNodeRange", () => {
  it("admits a caret floor and later patches or minors in that major", () => {
    expect(satisfiesNodeRange("^22.23.4", "22.23.4")).toBe(true);
    expect(satisfiesNodeRange("^22.23.4", "22.23.5")).toBe(true);
    expect(satisfiesNodeRange("^22.23.4", "22.24.0")).toBe(true);
    expect(satisfiesNodeRange("^22.23.4", "22.23.3")).toBe(false);
    expect(satisfiesNodeRange("^22.23.4", "22.22.9")).toBe(false);
  });

  it("rejects a higher major under a caret and admits it under a minimum", () => {
    expect(satisfiesNodeRange("^22.23.4", "23.0.0")).toBe(false);
    expect(satisfiesNodeRange(">=22.23.4", "23.0.0")).toBe(true);
    expect(satisfiesNodeRange(">=22.23.4", "22.23.4")).toBe(true);
    expect(satisfiesNodeRange(">=22.23.4", "22.23.3")).toBe(false);
    expect(satisfiesNodeRange(">=22.23.4", "22.22.0")).toBe(false);
  });

  it("admits either clause of a union", () => {
    const range = "^22.23.4 || >=26.12.1";
    expect(satisfiesNodeRange(range, "22.23.4")).toBe(true);
    expect(satisfiesNodeRange(range, "26.12.1")).toBe(true);
    expect(satisfiesNodeRange(range, "27.0.0")).toBe(true);
    expect(satisfiesNodeRange(range, "24.0.0")).toBe(false);
    expect(satisfiesNodeRange(range, "26.12.0")).toBe(false);
  });

  it("rejects prerelease and non-release spellings", () => {
    expect(satisfiesNodeRange("^22.23.4", "22.23.4-rc.1")).toBe(false);
    expect(satisfiesNodeRange(">=22.23.4", "22.23.4-rc.1")).toBe(false);
    expect(satisfiesNodeRange("^22.23.4", "not-a-version")).toBe(false);
    expect(satisfiesNodeRange("^22.23.4", "22.23")).toBe(false);
  });

  it("admits supported releases carrying build metadata", () => {
    expect(satisfiesNodeRange("^24.22.1", "24.22.1+build.5")).toBe(true);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor.1")).toBe(true);
    expect(satisfiesNodeRange(">=26.12.1", "26.12.1+vendor-2")).toBe(true);
    expect(satisfiesNodeRange("^24.22.1", "24.22.0+vendor.1")).toBe(false);
    expect(satisfiesNodeRange("^23.0.0", "24.24.0+vendor.1")).toBe(false);
  });

  it("rejects prereleases and malformed build metadata", () => {
    expect(satisfiesNodeRange("^24.22.1", "24.24.0-rc.1+vendor.1")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+.1")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor..1")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor.")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor_1")).toBe(false);
  });
});

describe("the published engines range", () => {
  it("uses the supported grammar and applies engine floors and gaps with build metadata", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { readonly engines?: { readonly node?: unknown } };
    const range = packageJson.engines?.node;

    if (typeof range !== "string") throw new Error("Expected a Node.js range");
    const clauses = range.split("||").map((clause) => clause.trim());
    expect(clauses.length).toBeGreaterThan(0);
    for (const clause of clauses)
      expect(clause).toMatch(/^(?:>=|\^)\d+\.\d+\.\d+$/u);
    expect(satisfiesNodeRange(range, "22.23.4+vendor.1")).toBe(true);
    expect(satisfiesNodeRange(range, "22.23.3+vendor.1")).toBe(false);
    expect(satisfiesNodeRange(range, "25.0.0+vendor.1")).toBe(false);
  });
});
