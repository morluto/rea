import { stat } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ghidraFixtureHome } from "../../../../scripts/lib/ghidra-fixture-home.mjs";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

afterEach(() => vi.unstubAllEnvs());

// A space in the root shows that each JVM option stays one argument: Java
// splits JDK_JAVA_OPTIONS on whitespace outside quotes.
const fixtureRoot = async () =>
  join(await createTestTempDirectory("rea-ghidra-fixture-home-"), "home dir");

const rootOptions = (root: string) =>
  `"-Duser.home=${root}" "-Djava.io.tmpdir=${join(root, "tmp")}"`;

describe("Ghidra fixture home", () => {
  it("returns only overrides that keep Ghidra's user files below the root", async () => {
    const root = await fixtureRoot();
    expect(
      await ghidraFixtureHome(root, { PATH: "/selected/bin", HOME: "/home/u" }),
    ).toEqual({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
      JDK_JAVA_OPTIONS: rootOptions(root),
    });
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
    ["no caller options", undefined, ""],
    ["blank caller options", "  ", ""],
    [
      "caller options",
      " -Xmx64m -Dcaller.flag=yes ",
      "-Xmx64m -Dcaller.flag=yes ",
    ],
  ])("adds the root's JVM options after %s", async (_, caller, kept) => {
    const root = await fixtureRoot();
    const { JDK_JAVA_OPTIONS } = await ghidraFixtureHome(
      root,
      caller === undefined ? {} : { JDK_JAVA_OPTIONS: caller },
    );
    expect(JDK_JAVA_OPTIONS).toBe(`${kept}${rootOptions(root)}`);
  });

  it("reads the caller's JVM options from the process environment by default", async () => {
    vi.stubEnv("JDK_JAVA_OPTIONS", "-Xss2m");
    const root = await fixtureRoot();
    expect((await ghidraFixtureHome(root)).JDK_JAVA_OPTIONS).toBe(
      `-Xss2m ${rootOptions(root)}`,
    );
  });
});
