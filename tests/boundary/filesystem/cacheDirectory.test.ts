import { expect, it } from "vitest";

import {
  defaultKunaCacheDirectory,
  ghidraBridgeBundleCacheDirectory,
  reaCacheDirectory,
  reaCacheLocationSettings,
} from "../../../src/filesystem/cacheDirectory.js";

it("accepts POSIX absolute XDG_CACHE_HOME on linux and ignores Windows or relative values", () => {
  expect(
    reaCacheDirectory(
      { HOME: "/home/alice", XDG_CACHE_HOME: "/srv/cache" },
      "linux",
      "kuna",
    ),
  ).toBe("/srv/cache/rea/kuna");
  expect(
    reaCacheLocationSettings(
      { HOME: "/home/alice", XDG_CACHE_HOME: "/srv/cache" },
      "linux",
    ),
  ).toEqual(["XDG_CACHE_HOME"]);

  for (const invalid of ["C:\\cache", "cache", ""]) {
    const environment = { HOME: "/home/alice", XDG_CACHE_HOME: invalid };
    expect(reaCacheDirectory(environment, "linux", "kuna")).toBe(
      "/home/alice/.cache/rea/kuna",
    );
    expect(reaCacheLocationSettings(environment, "linux")).toEqual([
      "XDG_CACHE_HOME",
      "HOME",
    ]);
  }
});

it("accepts qualified Windows XDG_CACHE_HOME paths on win32 regardless of host platform", () => {
  expect(
    defaultKunaCacheDirectory(
      { USERPROFILE: "C:\\Users\\alice", XDG_CACHE_HOME: "D:\\cache" },
      "win32",
    ),
  ).toBe("D:\\cache\\rea\\kuna");
  expect(
    reaCacheLocationSettings(
      { USERPROFILE: "C:\\Users\\alice", XDG_CACHE_HOME: "D:\\cache" },
      "win32",
    ),
  ).toEqual(["XDG_CACHE_HOME"]);

  expect(
    ghidraBridgeBundleCacheDirectory(
      {
        USERPROFILE: "C:\\Users\\alice",
        XDG_CACHE_HOME: "\\\\server\\share\\cache",
      },
      "win32",
    ),
  ).toBe("\\\\server\\share\\cache\\rea\\ghidra-bridge");
  expect(
    reaCacheLocationSettings(
      {
        USERPROFILE: "C:\\Users\\alice",
        XDG_CACHE_HOME: "\\\\server\\share\\cache",
      },
      "win32",
    ),
  ).toEqual(["XDG_CACHE_HOME"]);
});

it("rejects drive-relative and unqualified XDG_CACHE_HOME values on win32", () => {
  for (const invalid of ["/cache", "\\cache", "C:cache", "cache", ""]) {
    const environment = {
      USERPROFILE: "C:\\Users\\alice",
      XDG_CACHE_HOME: invalid,
    };
    expect(reaCacheDirectory(environment, "win32", "kuna")).toBe(
      "C:\\Users\\alice\\.cache\\rea\\kuna",
    );
    expect(reaCacheLocationSettings(environment, "win32")).toEqual([
      "XDG_CACHE_HOME",
      "USERPROFILE",
    ]);
  }
});

it("ignores XDG_CACHE_HOME on darwin and uses Library/Caches under home", () => {
  const environment = { HOME: "/Users/alice", XDG_CACHE_HOME: "/srv/cache" };
  expect(defaultKunaCacheDirectory(environment, "darwin")).toBe(
    "/Users/alice/Library/Caches/rea/kuna",
  );
  expect(ghidraBridgeBundleCacheDirectory(environment, "darwin")).toBe(
    "/Users/alice/Library/Caches/rea/ghidra-bridge",
  );
  expect(reaCacheLocationSettings(environment, "darwin")).toEqual(["HOME"]);
});
