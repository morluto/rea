import type { Stats } from "node:fs";

import { expect, it, vi } from "vitest";
import { lookupExecutable } from "./ExecutableLookup.js";

it("keeps cancellation visible when every PATH entry exceeds the host limit", async () => {
  const directory = `/${"x".repeat(4096)}`;
  const stat = vi.fn(async () => {
    throw new Error("unexpected stat");
  });
  const lookup = (signal: AbortSignal) =>
    lookupExecutable(
      "tool",
      () => "/",
      { PATH: directory },
      {
        platform: "linux",
        stat,
        signal,
      },
    );
  expect(await lookup(new AbortController().signal)).toMatchObject({
    status: "missing",
  });
  expect(await lookup(AbortSignal.abort())).toEqual({
    status: "interrupted",
    by: "cancellation",
    candidate: `${directory}/tool`,
  });
  expect(stat).not.toHaveBeenCalled();
});

it("searches a Windows PATH with Windows entries and image extensions", async () => {
  const stat = vi.fn(async (path: string) => {
    if (path !== "C:\\tools\\tool.EXE")
      throw Object.assign(new Error(path), { code: "ENOENT" });
    return { isFile: () => true } as Stats;
  });
  const access = vi.fn(async () => {});
  expect(
    await lookupExecutable(
      "tool",
      () => "C:\\work",
      { PATH: "C:\\tools" },
      {
        platform: "win32",
        stat,
        access,
      },
    ),
  ).toEqual({ status: "found", path: "C:\\tools\\tool.EXE" });
});

it("uses the selected Windows image extensions and quoted PATH entries", async () => {
  const stat = vi.fn(async () => ({ isFile: () => true }) as Stats);
  const access = vi.fn(async () => {});
  const found = await lookupExecutable(
    "tool",
    () => "C:\\work",
    { Path: '"C:\\tools;selected";D:\\other', PathExt: ".EXE;.CMD" },
    { platform: "win32", stat, access },
  );
  expect(found).toEqual({
    status: "found",
    path: "C:\\tools;selected\\tool.EXE",
  });
  expect(stat.mock.calls).toEqual([["C:\\tools;selected\\tool.EXE"]]);
});

it("reports an invalid Windows search extension before inspecting candidates", async () => {
  const stat = vi.fn(async () => {
    throw Object.assign(new Error("not found"), { code: "ENOENT" });
  });
  expect(
    await lookupExecutable(
      "tool",
      () => "C:\\work",
      { PATH: "C:\\tools", PATHEXT: "EXE" },
      { platform: "win32", stat },
    ),
  ).toEqual({ status: "invalid-search-extension", extension: "EXE" });
  expect(stat).not.toHaveBeenCalled();
});
