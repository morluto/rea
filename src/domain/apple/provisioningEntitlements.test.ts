import { expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { compareEntitlements } from "./provisioningEntitlements.js";

const claim = (
  claimed: JsonValue,
  allowed: JsonValue | undefined,
  key = "example",
  platform: "macos" | "other" = "macos",
) =>
  compareEntitlements(
    { [key]: claimed },
    allowed === undefined ? {} : { [key]: allowed },
    platform,
  ).claims[0];

it.each([
  ["equal scalars", "a", "a", { result: "exact" }],
  ["equal booleans", true, true, { result: "exact" }],
  ["a listed subset", ["b"], ["a", "b"], { result: "exact" }],
  [
    "a trailing wildcard",
    "T.app",
    "T.*",
    { result: "wildcard", patterns: ["T.*"] },
  ],
  [
    "a lone wildcard for a list",
    ["x"],
    "*",
    { result: "wildcard", patterns: ["*"] },
  ],
  [
    "one listed and one wildcard value",
    ["x", "T.y"],
    ["x", "T.*"],
    { result: "wildcard", patterns: ["T.*"] },
  ],
  [
    "a value outside the wildcard",
    ["T.y", "U.z"],
    ["T.*"],
    {
      result: "value-not-allowed",
      patterns: ["T.*"],
      values_not_allowed: ["U.z"],
    },
  ],
  [
    "a wildcard in the middle",
    "a.x.b",
    "a.*.b",
    { result: "value-not-allowed", values_not_allowed: ["a.x.b"] },
  ],
  [
    "a different boolean",
    true,
    false,
    { result: "value-not-allowed", values_not_allowed: [true] },
  ],
  ["a missing key", "a", undefined, { result: "not-in-allowlist" }],
] as const)("compares %s", (_name, claimed, allowed, expected) => {
  expect(claim(claimed as JsonValue, allowed as JsonValue | undefined)).toEqual(
    { key: "example", ...expected },
  );
});

it("treats documented unrestricted entitlements as free only on macOS", () => {
  const key = "com.apple.security.app-sandbox";
  expect(claim(true, undefined, key)?.result).toBe("unrestricted");
  expect(claim(true, undefined, key, "other")?.result).toBe("not-in-allowlist");
  expect(claim(true, undefined, "com.apple.security.smartcard")?.result).toBe(
    "not-in-allowlist",
  );
});

it("lists allowlist entries the signature does not claim", () => {
  expect(compareEntitlements({ a: 1 }, { a: 1, b: 2 }, "other").unused).toEqual(
    ["b"],
  );
});
