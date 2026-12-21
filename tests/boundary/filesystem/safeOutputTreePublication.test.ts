import { createHash } from "node:crypto";
import { access, chmod, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  observeOutcome,
  phaseGate,
  settledCause,
} from "../../support/lifecycleHarness.js";

const observation = vi.hoisted(() => ({
  synced: [] as string[],
  refuseSync: undefined as string | undefined,
  gatedSync: undefined as
    | { path: string; hold: () => Promise<void> }
    | undefined,
  forbiddenDirectories: new Set<string>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    open: async (...args: Parameters<typeof filesystem.open>) => {
      const path = String(args[0]);
      if (observation.forbiddenDirectories.has(path))
        throw new Error(
          "Directory descriptor operations are unavailable on Windows",
        );
      const handle = await filesystem.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const gate = observation.gatedSync;
        if (gate?.path === path) {
          observation.gatedSync = undefined;
          await gate.hold();
        }
        if (path === observation.refuseSync)
          throw new Error("controlled nested directory sync failure");
        await sync();
        observation.synced.push(path);
      };
      return handle;
    },
  };
});
import { SafeOutputTree } from "../../../src/resources/SafeOutputTree.js";

it.skipIf(process.platform === "win32")(
  "syncs nested directory entries before their parents and refuses publication when one cannot sync",
  async () => {
    const root = await createTestTempDirectory("rea-tree-directory-sync-");
    const bytes = Buffer.from("published bytes");
    for (const fail of [false, true]) {
      const output = join(root, fail ? "failed" : "success");
      const tree = await SafeOutputTree.create(output);
      try {
        await tree.write("a/b/payload.txt", Readable.from([bytes]), {
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        observation.synced.length = 0;
        observation.refuseSync = fail ? join(output, "a") : undefined;
        if (fail) {
          await expect(tree.commit()).rejects.toMatchObject({
            message: "Could not durably sync extraction output",
            cause: { message: "controlled nested directory sync failure" },
          });
          expect(tree.published).toBe(false);
          expect(observation.synced).toEqual([join(output, "a", "b")]);
          observation.refuseSync = undefined;
          expect(await tree.rollback()).toEqual({
            status: "complete",
            residualPaths: [],
          });
          await expect(access(output)).rejects.toMatchObject({
            code: "ENOENT",
          });
        } else {
          const payload = join(output, "a", "b", "payload.txt");
          expect((await readFile(payload)).equals(bytes)).toBe(true);
          await tree.commit();
          expect(tree.published).toBe(true);
          expect(observation.synced).toEqual([
            join(output, "a", "b"),
            join(output, "a"),
            output,
            dirname(output),
          ]);
          expect(await tree.rollback()).toEqual({ status: "not-required" });
          expect((await readFile(payload)).equals(bytes)).toBe(true);
        }
      } finally {
        observation.refuseSync = undefined;
        await tree.closeHandles();
      }
    }
  },
);

it("keeps Windows output visible and sealed without opening directories", async () => {
  const parent = await createTestTempDirectory("rea-windows-output-");
  const output = join(parent, "published");
  const nested = join(output, "nested");
  const payload = join(nested, "payload.txt");
  for (const directory of [parent, output, nested])
    observation.forbiddenDirectories.add(directory);
  onTestFinished(() => observation.forbiddenDirectories.clear());

  const tree = await SafeOutputTree.create(output, "win32");
  onTestFinished(() => tree.closeHandles());
  const bytes = Buffer.from("Windows output");
  await tree.write("nested/payload.txt", Readable.from([bytes]), {
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect((await readFile(payload)).equals(bytes)).toBe(true);
  await tree.commit();
  expect(await tree.rollback()).toEqual({ status: "not-required" });
  expect((await readFile(payload)).equals(bytes)).toBe(true);
});

it
  .skipIf(process.platform === "win32" || process.getuid?.() === 0)
  .each([false, true])(
  "resumes rollback after root removal denial without readmitting a closed file (failed write: %s)",
  async (failedWrite) => {
    const root = await createTestTempDirectory("rea-tree-removal-retry-");
    const output = join(root, "output");
    const tree = await SafeOutputTree.create(output);
    const bytes = Buffer.from("x");
    try {
      const write = tree.write("partial.txt", Readable.from([bytes]), {
        bytes: failedWrite ? 2 : 1,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      if (failedWrite)
        await expect(write).rejects.toMatchObject({ reason: "integrity" });
      else await write;
      await chmod(root, 0o500);
      await expect(tree.rollback()).rejects.toMatchObject({
        cause: { code: "EACCES", syscall: "rmdir" },
      });
      expect(await readdir(output)).toEqual([]);
      await chmod(root, 0o700);
      expect(await tree.rollback()).toEqual({
        status: "complete",
        residualPaths: [],
      });
      await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await chmod(root, 0o700);
      await tree.closeHandles();
      await rm(root, { recursive: true, force: true });
    }
  },
);

const gatedWrite = (
  tree: SafeOutputTree,
  relativePath: string,
  bytes: number,
) => {
  const gate = phaseGate();
  const source = Readable.from(
    (async function* () {
      yield Buffer.from("partial-");
      await gate.hold(undefined);
      yield Buffer.from("rest");
    })(),
  );
  const pending = tree.write(relativePath, source, { bytes });
  return {
    reached: () => gate.reached(pending, "extraction write streaming"),
    release: () => gate.release(undefined),
    outcome: settledCause(pending),
  };
};

it("refuses to commit a partial file from a failed write and rolls it back", async () => {
  const root = await createTestTempDirectory("rea-tree-failed-write-");
  const output = join(root, "output");
  const tree = await SafeOutputTree.create(output);
  try {
    await expect(
      tree.write("x.bin", Readable.from([Buffer.from("abc")]), {
        bytes: 999,
      }),
    ).rejects.toMatchObject({ reason: "integrity" });
    await expect(tree.commit()).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "output-lifecycle",
      message: "Extraction tree contains a file whose write did not complete",
      cause: {
        message: "Extracted content size disagrees with inventory: x.bin",
      },
    });
    expect(tree.published).toBe(false);
    expect(await tree.rollback()).toEqual({
      status: "complete",
      residualPaths: [],
    });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await tree.closeHandles();
  }
});

it("refuses to commit while a write is in flight, then commits after it completes", async () => {
  const root = await createTestTempDirectory("rea-tree-inflight-write-");
  const output = join(root, "output");
  const tree = await SafeOutputTree.create(output);
  const gated = gatedWrite(tree, "evidence.bin", 12);
  try {
    await gated.reached();
    await expect(tree.commit()).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "output-lifecycle",
      message: "Extraction tree has writes still in flight",
    });
    expect(tree.published).toBe(false);
    gated.release();
    expect(await gated.outcome).toBeUndefined();
    await tree.commit();
    expect(tree.published).toBe(true);
    expect(await readFile(join(output, "evidence.bin"), "utf8")).toBe(
      "partial-rest",
    );
    expect(await tree.rollback()).toEqual({ status: "not-required" });
  } finally {
    gated.release();
    await gated.outcome;
    await tree.closeHandles();
  }
});

it("waits for an in-flight write to settle before rollback removes the tree", async () => {
  const root = await createTestTempDirectory("rea-tree-rollback-write-");
  const output = join(root, "output");
  const tree = await SafeOutputTree.create(output);
  const gated = gatedWrite(tree, "evidence.bin", 999);
  let rollback: Promise<unknown> | undefined;
  try {
    await gated.reached();
    const cleanup = observeOutcome(tree.rollback());
    rollback = cleanup;
    await expect(tree.commit()).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "output-lifecycle",
      message: "Extraction tree cleanup has already started",
    });
    expect(await readdir(output)).toEqual(["evidence.bin"]);
    gated.release();
    expect(await gated.outcome).toMatchObject({
      reason: "integrity",
      message: "Extracted content size disagrees with inventory: evidence.bin",
    });
    expect(await cleanup).toEqual({
      ok: true,
      value: { status: "complete", residualPaths: [] },
    });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    gated.release();
    await Promise.allSettled([gated.outcome, rollback]);
    await tree.closeHandles();
  }
});

it.skipIf(process.platform === "win32").each([false, true])(
  "settles a commit that was already admitted before rollback (sync fails: %s)",
  async (fails) => {
    const root = await createTestTempDirectory("rea-tree-rollback-commit-");
    const output = join(root, "output");
    const tree = await SafeOutputTree.create(output);
    const gate = phaseGate();
    const launched: Promise<unknown>[] = [];
    try {
      await tree.write("evidence.bin", Readable.from([Buffer.from("one")]), {
        bytes: 3,
      });
      observation.gatedSync = {
        path: output,
        hold: () => gate.hold(undefined),
      };
      const commit = tree.commit();
      const original = observeOutcome(commit);
      const retry = observeOutcome(commit.catch(() => tree.commit()));
      launched.push(original, retry);
      await gate.reached(commit, "output directory sync");
      const cleanup = observeOutcome(tree.rollback());
      launched.push(cleanup);
      if (fails) {
        gate.reject(new Error("controlled output directory sync failure"));
        expect(await original).toMatchObject({
          ok: false,
          cause: {
            message: "Could not durably sync extraction output",
            cause: { message: "controlled output directory sync failure" },
          },
        });
        expect(await retry).toMatchObject({
          ok: false,
          cause: {
            integrityCheck: "output-lifecycle",
            message: "Extraction tree cleanup has already started",
          },
        });
        expect(await cleanup).toEqual({
          ok: true,
          value: { status: "complete", residualPaths: [] },
        });
        expect(tree.published).toBe(false);
        await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        gate.release(undefined);
        expect(await original).toEqual({ ok: true, value: undefined });
        expect(await retry).toEqual({ ok: true, value: undefined });
        expect(await cleanup).toEqual({
          ok: true,
          value: { status: "not-required" },
        });
        expect(tree.published).toBe(true);
        expect(await readFile(join(output, "evidence.bin"), "utf8")).toBe(
          "one",
        );
      }
    } finally {
      gate.release(undefined);
      await Promise.allSettled(launched);
      observation.gatedSync = undefined;
      await tree.closeHandles();
    }
  },
);

it("does not poison the tree when a refused write never created a file", async () => {
  const root = await createTestTempDirectory("rea-tree-refused-write-");
  const output = join(root, "output");
  const tree = await SafeOutputTree.create(output);
  try {
    await tree.write("payload.txt", Readable.from([Buffer.from("one")]), {
      bytes: 3,
    });
    await expect(
      tree.write("payload.txt", Readable.from([Buffer.from("two")]), {
        bytes: 3,
      }),
    ).rejects.toMatchObject({
      message: "Could not exclusively create extraction path: payload.txt",
    });
    await tree.write("fallback.txt", Readable.from([Buffer.from("two")]), {
      bytes: 3,
    });
    await tree.commit();
    expect(tree.published).toBe(true);
    expect(await readFile(join(output, "payload.txt"), "utf8")).toBe("one");
    expect(await readFile(join(output, "fallback.txt"), "utf8")).toBe("two");
  } finally {
    await tree.closeHandles();
  }
});
