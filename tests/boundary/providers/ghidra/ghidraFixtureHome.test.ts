import { stat } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ghidraFixtureHome } from "../../../../scripts/lib/ghidra-fixture-home.mjs";
import { jvmEnvironmentArguments } from "../../../../src/ghidra/GhidraJavaOptions.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

afterEach(() => vi.unstubAllEnvs());

const fixtureRoot = async () =>
  join(
    await createTestTempDirectory("rea-ghidra-fixture-home-"),
    process.platform === "win32" ? "user's home" : `user's "home"`,
  );

const rootOptions = (root: string) => [
  `-Duser.home=${root}`,
  `-Djava.io.tmpdir=${join(root, "tmp")}`,
];

describe("Ghidra fixture home", () => {
  it("returns only overrides that keep Ghidra's user files below the root", async () => {
    const root = await fixtureRoot();
    const { JDK_JAVA_OPTIONS, ...directories } = await ghidraFixtureHome(root, {
      PATH: "/selected/bin",
      HOME: "/home/u",
    });
    expect(directories).toEqual({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
    });
    expect(jvmEnvironmentArguments(JDK_JAVA_OPTIONS)).toEqual(
      rootOptions(root),
    );
  });

  it("creates the private folders it names", async () => {
    const root = await fixtureRoot();
    await ghidraFixtureHome(root, {});
    for (const folder of ["config", "cache", "data", "tmp"]) {
      const entry = await stat(join(root, folder));
      expect(entry.isDirectory()).toBe(true);
      expect(entry.mode & 0o777).toBe(0o700);
    }
  });

  it.each([
    ["no caller options", undefined, []],
    ["blank caller options", "  ", []],
    [
      "caller options",
      " -Xmx64m -Dcaller.flag=yes ",
      ["-Xmx64m", "-Dcaller.flag=yes"],
    ],
  ] as const)(
    "adds the root's JVM options after %s",
    async (_, caller, kept) => {
      const root = await fixtureRoot();
      const { JDK_JAVA_OPTIONS } = await ghidraFixtureHome(
        root,
        caller === undefined ? {} : { JDK_JAVA_OPTIONS: caller },
      );
      expect(jvmEnvironmentArguments(JDK_JAVA_OPTIONS)).toEqual([
        ...kept,
        ...rootOptions(root),
      ]);
    },
  );

  it("reads the caller's JVM options from the process environment by default", async () => {
    vi.stubEnv("JDK_JAVA_OPTIONS", "-Xss2m");
    const root = await fixtureRoot();
    const { JDK_JAVA_OPTIONS } = await ghidraFixtureHome(root);
    expect(jvmEnvironmentArguments(JDK_JAVA_OPTIONS)).toEqual([
      "-Xss2m",
      ...rootOptions(root),
    ]);
  });
});
