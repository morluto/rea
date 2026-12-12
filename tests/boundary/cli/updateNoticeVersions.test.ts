import { describe, expect, it } from "vitest";

import { isNewerVersion } from "../../../src/cli/updateNotice.js";

/**
 * The terminal update notice appears only when the cached npm `latest` has
 * higher Semantic Versioning 2.0.0 precedence than the running version. The
 * notice tests elsewhere cache an obviously newer `999.x` release; these cases
 * pin the precedence rules that decide every ordinary release, prerelease and
 * malformed registry answer.
 */
describe("update notice version precedence", () => {
  // Semantic Versioning 2.0.0, item 11: each entry precedes the next.
  const SPECIFICATION_ORDER = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "2.0.0",
    "2.1.0",
    "2.1.1",
  ] as const;

  it("orders every pair of the specification's precedence example", () => {
    for (const [lowerIndex, lower] of SPECIFICATION_ORDER.entries()) {
      for (const [higherIndex, higher] of SPECIFICATION_ORDER.entries()) {
        expect(
          isNewerVersion(higher, lower),
          `${higher} newer than ${lower}`,
        ).toBe(higherIndex > lowerIndex);
      }
    }
  });

  it("compares each core field numerically before the next", () => {
    expect(isNewerVersion("7.0.10", "7.0.9")).toBe(true);
    expect(isNewerVersion("7.10.0", "7.9.99")).toBe(true);
    expect(isNewerVersion("10.0.0", "9.99.99")).toBe(true);
    expect(isNewerVersion("7.0.9", "7.0.10")).toBe(false);
    expect(isNewerVersion("6.99.99", "7.0.0")).toBe(false);
  });

  it("keeps core fields exact beyond the largest safe JavaScript integer", () => {
    // Both round to 9007199254740992 as a JavaScript number.
    const above = "9007199254740993";
    const limit = "9007199254740992";
    expect(isNewerVersion(`${above}.0.0`, `${limit}.0.0`)).toBe(true);
    expect(isNewerVersion(`${limit}.0.0`, `${above}.0.0`)).toBe(false);
    expect(isNewerVersion(`1.0.${above}`, `1.0.${limit}`)).toBe(true);
    expect(isNewerVersion(`1.0.0-${above}`, `1.0.0-${limit}`)).toBe(true);
    expect(isNewerVersion(`1.0.0-${limit}`, `1.0.0-${above}`)).toBe(false);
  });

  it("ranks numeric prerelease identifiers below alphanumeric ones", () => {
    expect(isNewerVersion("1.0.0-rc", "1.0.0-1")).toBe(true);
    expect(isNewerVersion("1.0.0-1", "1.0.0-rc")).toBe(false);
    expect(isNewerVersion("1.0.0-alpha.x", "1.0.0-alpha.99")).toBe(true);
  });

  it("compares alphanumeric prerelease identifiers in ASCII order", () => {
    // Lexical, so rc10 sorts before rc9 and uppercase before lowercase.
    expect(isNewerVersion("1.0.0-rc9", "1.0.0-rc10")).toBe(true);
    expect(isNewerVersion("1.0.0-rc10", "1.0.0-rc9")).toBe(false);
    expect(isNewerVersion("1.0.0-beta", "1.0.0-Beta")).toBe(true);
    expect(isNewerVersion("1.0.0-a-b", "1.0.0-a")).toBe(true);
  });

  it("offers a stable release over the running prerelease of that version", () => {
    expect(isNewerVersion("7.1.0", "7.1.0-rc.3")).toBe(true);
    expect(isNewerVersion("7.1.0-rc.3", "7.1.0")).toBe(false);
    expect(isNewerVersion("7.1.0-rc.1", "7.0.5")).toBe(true);
  });

  it("does not offer an equal version, ignoring build metadata", () => {
    for (const [candidate, current] of [
      ["7.0.0", "7.0.0"],
      ["7.0.0-rc.1", "7.0.0-rc.1"],
      ["7.0.0+build.2", "7.0.0+build.1"],
      ["7.0.0+build.1", "7.0.0+build.2"],
      ["7.0.0-rc.1+sha.b", "7.0.0-rc.1+sha.a"],
      ["7.0.0+build", "7.0.0"],
    ] as const)
      expect(isNewerVersion(candidate, current), candidate).toBe(false);
    expect(isNewerVersion("7.0.1+build.1", "7.0.0+build.9")).toBe(true);
  });

  it("offers nothing when either version is not a semantic version", () => {
    for (const invalid of [
      "",
      "latest",
      "7",
      "7.1",
      "7.1.0.1",
      "v7.1.0",
      "=7.1.0",
      " 7.1.0",
      "7.1.0 ",
      "07.1.0",
      "7.01.0",
      "7.1.00",
      "7.1.0-",
      "7.1.0-rc..1",
      "7.1.0-rc.01",
      "7.1.0-rc_1",
      "7.1.0+",
      "7.1.0+build..1",
      "-7.1.0",
    ]) {
      expect(isNewerVersion(invalid, "1.0.0"), `candidate ${invalid}`).toBe(
        false,
      );
      expect(isNewerVersion("999.0.0", invalid), `current ${invalid}`).toBe(
        false,
      );
    }
  });

  it("accepts a zero numeric identifier and leading zeros inside alphanumerics", () => {
    expect(isNewerVersion("1.0.0-0.1", "1.0.0-0")).toBe(true);
    expect(isNewerVersion("1.0.0-01a", "1.0.0-0")).toBe(true);
    expect(isNewerVersion("0.0.1", "0.0.0")).toBe(true);
  });
});
