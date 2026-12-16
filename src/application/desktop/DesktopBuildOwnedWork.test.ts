import { expect, it } from "vitest";
import { DesktopBuildOwnedWork } from "./DesktopBuildOwnedWork.js";
import { ok } from "../../domain/result.js";

it("retains the failed helper and disposes siblings before retry", async () => {
  const owner = new DesktopBuildOwnedWork();
  const failure = new Error("stop failed");
  const disposed: string[] = [];
  let attempts = 0;
  owner.retain({
    stop: async () => {
      if (++attempts === 1) throw failure;
      return { status: "terminated" };
    },
    dispose: () => {
      disposed.push("first");
    },
  });
  owner.retain({
    stop: async () => ({ status: "already-exited" }),
    dispose: () => {
      disposed.push("second");
    },
  });
  expect(await owner.close()).toEqual([failure]);
  expect(disposed).toEqual(["second"]);
  expect(await owner.close()).toEqual([]);
  expect(disposed).toEqual(["second", "first"]);
});

it("publishes admitted work before it can call close", async () => {
  const owner = new DesktopBuildOwnedWork();
  let closing: Promise<Error[]> | undefined;
  let stopped = false;
  await owner.run("measure", new AbortController().signal, async (signal) => {
    closing = owner.close();
    stopped = signal.aborted;
    return ok(1);
  });
  await closing;
  expect(stopped).toBe(true);
});
