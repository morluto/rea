import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  satisfiesNodeRange,
  unsupportedRuntimeMessage,
} from "../../../scripts/lib/runtime-admission.mjs";
import {
  javaScriptRuntime,
  supportsJavaScriptRuntime,
  SUPPORTED_NODE_VERSION_RANGE,
} from "../../../src/domain/runtimeVersion.js";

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
});

describe("the published engines range", () => {
  /**
   * The admission grammar admits only `^major.minor.patch` and `>=major.minor.patch`
   * clauses. Any other clause is treated as unsatisfied, so a range edit such as
   * `~24.22.1` would refuse every release — including `--version` and `doctor` —
   * before a single command could explain itself. Guard the invariant by reading
   * the range the package actually ships rather than a fixture.
   */
  it("stays inside the grammar the dispatcher can evaluate", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { readonly engines?: { readonly node?: unknown } };
    const range = packageJson.engines?.node;

    expect(typeof range).toBe("string");
    const clauses = (range as string)
      .split("||")
      .map((clause) => clause.trim());
    expect(clauses.length).toBeGreaterThan(0);
    for (const clause of clauses)
      expect(clause).toMatch(/^(?:>=|\^)\d+\.\d+\.\d+$/u);
  });
});

describe("launcher runtime policy", () => {
  it.each([
    "22.23.4",
    "24.22.1",
    "26.3.0",
    "24.18.0",
    "26.0.0-rc.1",
    "invalid",
  ])(
    "uses the domain admission policy for Node and Bun compatibility %s",
    (node) => {
      for (const bun of [undefined, "1.4.4", "99.0.0"]) {
        const runtime = javaScriptRuntime({ node, bun });
        expect(
          unsupportedRuntimeMessage(SUPPORTED_NODE_VERSION_RANGE, node, bun) ===
            undefined,
        ).toBe(supportsJavaScriptRuntime(runtime));
      }
    },
  );
  it("names the refused Bun runtime and its compatibility version", () => {
    expect(
      unsupportedRuntimeMessage(
        SUPPORTED_NODE_VERSION_RANGE,
        "24.18.0",
        "99.0.0",
      ),
    ).toContain("Bun 99.0.0 with Node.js compatibility 24.18.0");
  });
});
