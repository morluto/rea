import type { Stats } from "node:fs";

import { expect, it, vi } from "vitest";
import { lookupExecutable } from "./ExecutableLookup.js";

it("keeps cancellation visible when every PATH entry exceeds the host limit", async () => {
  const directory = `/${"x".repeat(4096)}`;
  const stat = vi.fn(async () => {
    throw new Error("unexpected stat");
  });
  const lookup = (signal: AbortSignal) =>
    lookupExecutable("tool", () => "/", directory, {
      platform: "linux",
      stat,
      signal,
    });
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
    await lookupExecutable("tool", () => "C:\\work", "C:\\tools", {
      platform: "win32",
      stat,
      access,
    }),
  ).toEqual({ status: "found", path: "C:\\tools\\tool.EXE" });
});
