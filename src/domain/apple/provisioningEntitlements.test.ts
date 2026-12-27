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

it.each([
  "com.apple.security.app-sandbox",
  "com.apple.security.files.bookmarks.app-scope",
  "com.apple.security.hypervisor",
  "com.apple.security.smartcard",
  "com.apple.security.temporary-exception.mach-lookup.global-name",
  "com.apple.security.virtualization",
])("treats %s as free only on macOS", (key) => {
  expect(claim(true, undefined, key)?.result).toBe("unrestricted");
  expect(claim(true, undefined, key, "other")?.result).toBe("not-in-allowlist");
});

it.each([
  "com.apple.developer.driverkit",
  "com.apple.securityd.example",
  "com.apple.vm.networking",
  "keychain-access-groups",
])("needs the profile to allow %s on macOS", (key) => {
  expect(claim(true, undefined, key)?.result).toBe("not-in-allowlist");
});

it("lists allowlist entries the signature does not claim", () => {
  expect(compareEntitlements({ a: 1 }, { a: 1, b: 2 }, "other").unused).toEqual(
    ["b"],
  );
});
