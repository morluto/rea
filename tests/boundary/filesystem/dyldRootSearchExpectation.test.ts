import { expect, it } from "vitest";

import { expectsRootSearch } from "../../../scripts/verify/apple/dyld-root-search.mjs";

it.each([
  ["DYLD_FALLBACK_LIBRARY_PATH=", 15, true],
  ["DYLD_FALLBACK_LIBRARY_PATH=", 26, true],
  ["DYLD_FALLBACK_LIBRARY_PATH=", 27, false],
  ["DYLD_FRAMEWORK_PATH=", 27, false],
  ["DYLD_FALLBACK_LIBRARY_PATH=:", 15, true],
  ["DYLD_FALLBACK_LIBRARY_PATH=:", 27, true],
  ["DYLD_LIBRARY_PATH=:", 27, true],
  ["DYLD_FRAMEWORK_PATH=:", 28, true],
] as const)(
  "expects dyld to search the root for empty entries of %s on macOS %i: %s",
  (setting, macosMajor, expected) => {
    expect(expectsRootSearch(setting, true, macosMajor)).toBe(expected);
  },
);

it.each([15, 27])(
  "never expects a root search where empty entries add none on macOS %i",
  (macosMajor) => {
    for (const setting of [
      "DYLD_VERSIONED_LIBRARY_PATH=",
      "DYLD_VERSIONED_LIBRARY_PATH=:",
      "DYLD_IMAGE_SUFFIX=:_debug:",
    ])
      expect(expectsRootSearch(setting, false, macosMajor)).toBe(false);
  },
);
