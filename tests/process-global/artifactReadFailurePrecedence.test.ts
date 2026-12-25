import { AppleIpsProvider } from "../../src/native/apple/AppleIpsProvider.js";
import { inspectAppleIpsInputSchema } from "../../src/domain/native/appleIps.js";
import { appleIpsBytes } from "../fixtures/binaryDiagnostics/appleIps.js";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { createPackageWithOptions } from "@electron/asar";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { phaseGate } from "../support/lifecycleHarness.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({
  path: "",
  controller: undefined as AbortController | undefined,
  reason: null as unknown,
  failure: undefined as Error | undefined,
  abortAfterRead: false,
  abortAtFinalIdentity: false,
  readFinished: false,
  afterSync: undefined as (() => Promise<void>) | undefined,
  onRead: undefined as (() => Promise<void>) | undefined,
  opened: [] as FileHandle[],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    lstat: async (...args: Parameters<typeof original.lstat>) => {
      const value = await original.lstat(...args);
      if (
        args[0] === fault.path &&
        fault.readFinished &&
        fault.abortAtFinalIdentity
      ) {
        fault.abortAtFinalIdentity = false;
        fault.controller?.abort(fault.reason);
      }
      return value;
    },
    open: async (...args: Parameters<typeof original.open>) => {
      const handle = await original.open(...args);
      if (args[0] !== fault.path) return handle;
      fault.opened.push(handle);
      const afterSync = fault.afterSync;
      if (afterSync !== undefined) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          await afterSync();
        };
      }
      const read = handle.read.bind(handle);
      handle.read = (async (...readArgs: unknown[]) => {
        if (fault.failure !== undefined) {
          fault.controller?.abort(fault.reason);
          throw fault.failure;
        }
        const result = (await Reflect.apply(read, handle, readArgs)) as {
          bytesRead: number;
          buffer: Buffer;
        };
        if (result.bytesRead > 0) await fault.onRead?.();
        if (result.bytesRead === 0) {
          fault.readFinished = true;
          if (fault.abortAfterRead) fault.controller?.abort(fault.reason);
        }
        return result;
      }) as FileHandle["read"];
      return handle;
    },
  };
});

import { AsarArtifactReader } from "../../src/artifacts/AsarArtifactReader.js";
import { SafeOutputTree } from "../../src/resources/SafeOutputTree.js";
import { ArtifactReaderFailure } from "../../src/resources/ArtifactReader.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const trees: SafeOutputTree[] = [];
beforeEach(() => {
  fault.path = "";
  fault.controller = undefined;
  fault.reason = null;
  fault.failure = undefined;
  fault.abortAfterRead = false;
  fault.abortAtFinalIdentity = false;
  fault.readFinished = false;
  fault.onRead = undefined;
  fault.afterSync = undefined;
  fault.opened = [];
});
afterEach(async () => {
  fault.path = "";
  await Promise.all(trees.splice(0).map((tree) => tree.rollback()));
});

const fixture = async () => {
  const root = await createTestTempDirectory("rea-artifact-read-precedence-");
  const tree = await SafeOutputTree.create(join(root, "output"));
  trees.push(tree);
  const bytes = Buffer.from("durable readback bytes");
  fault.path = join(tree.outputRoot, "file.bin");
  const controller = new AbortController();
  fault.controller = controller;
  return {
    tree,
    controller,
    bytes,
    write: () =>
      tree.write(
        "file.bin",
        Readable.from(bytes),
        {
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
        controller.signal,
      ),
  };
};

it("verifies the synced output without reopening the file", async () => {
  const { tree, write, bytes } = await fixture();
  const written = await write();
  expect(written).toEqual({
    relativePath: "file.bin",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytesWritten: bytes.length,
  });
  expect(fault.readFinished).toBe(true);
  expect(fault.opened.map((handle) => handle.fd)).toEqual([-1]);
  await tree.commit();
  expect((await readFile(fault.path)).equals(bytes)).toBe(true);
});

it("refuses publication when synced bytes are replaced in place", async () => {
  const { tree, write, bytes } = await fixture();
  fault.afterSync = () =>
    writeFile(fault.path, Buffer.alloc(bytes.length, 0x41));
  await expect(write()).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "output-readback",
  });
  await expect(tree.commit()).rejects.toMatchObject({
    integrityCheck: "output-lifecycle",
  });
  expect(await tree.rollback()).toEqual({
    status: "complete",
    residualPaths: [],
  });
  expect(fault.opened.map((handle) => handle.fd)).toEqual([-1]);
  await expect(access(tree.outputRoot)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("preserves a readback IO failure when cancellation arrives in the same read completion", async () => {
  const { tree, write } = await fixture();
  const failure = Object.assign(new Error("controlled readback IO failure"), {
    code: "EIO",
  });
  fault.failure = failure;
  await expect(write()).rejects.toBe(failure);
  fault.failure = undefined;
  await tree.rollback();
  await expect(access(tree.outputRoot)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each([
  null,
  "caller reason",
  new ArtifactReaderFailure("io", "caller reason"),
])(
  "preserves the exact reason when cancellation is observed at read EOF: %s",
  async (reason) => {
    const { write } = await fixture();
    fault.reason = reason;
    fault.abortAfterRead = true;
    const error = await write().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ArtifactReaderFailure);
    if (!(error instanceof ArtifactReaderFailure))
      throw new Error("Expected typed cancellation");
    expect(error.reason).toBe("cancelled");
    expect(error.cancellation?.reason).toBe(reason);
  },
);

it("observes cancellation during final readback identity validation", async () => {
  const { write } = await fixture();
  fault.abortAtFinalIdentity = true;
  const error = await write().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ArtifactReaderFailure);
  if (error instanceof ArtifactReaderFailure) {
    expect(error.reason).toBe("cancelled");
    expect(error.cancellation?.reason).toBeNull();
  }
});

it.each(["idle", "active", "read-failure"])(
  "preserves unpacked ASAR cancellation and exact descriptor ownership: %s",
  async (stage) => {
    const root = await createTestTempDirectory(
      "rea-asar-unpacked-read-cancel-",
    );
    const input = join(root, "input");
    const archive = join(root, "fixture.asar");
    await mkdir(input);
    await writeFile(join(input, "member.bin"), "unpacked member bytes");
    await createPackageWithOptions(input, archive, { unpack: "*.bin" });
    const reader = new AsarArtifactReader(archive);
    const activeRead = stage === "active" ? phaseGate() : undefined;
    let consuming: Promise<unknown> | undefined;
    if (activeRead !== undefined) fault.onRead = () => activeRead.hold();
    try {
      const entries = [];
      for await (const entry of reader.entries()) entries.push(entry);
      const entry = entries.find((value) => value.path === "member.bin");
      if (entry === undefined || !entry.unpacked)
        throw new Error("Expected unpacked member");
      fault.path = join(`${archive}.unpacked`, "member.bin");
      fault.controller = new AbortController();
      fault.reason = "unpacked cancellation";
      const failure = Object.assign(
        new Error("controlled unpacked read failure"),
        { code: "EIO", errno: -5, syscall: "read" },
      );
      if (stage === "read-failure") fault.failure = failure;
      const source = await reader.open(entry, fault.controller.signal);
      expect(fault.opened).toHaveLength(1);
      let delivered = 0;
      const consume = async () => {
        for await (const chunk of source as AsyncIterable<Buffer>)
          delivered += chunk.length;
      };
      const result =
        stage === "idle"
          ? new Promise<unknown>((resolve) => source.once("error", resolve))
          : (consuming = consume().catch((cause: unknown) => cause));
      if (activeRead !== undefined)
        await activeRead.reached(result, "ASAR descriptor read completion");
      if (stage !== "read-failure") fault.controller.abort(fault.reason);
      if (activeRead !== undefined) {
        await setImmediate();
        expect(source.destroyed).toBe(false);
        expect(fault.opened[0]?.fd).toBeGreaterThanOrEqual(0);
        activeRead.release();
      }
      if (stage === "read-failure")
        await expect(result).resolves.toMatchObject({
          reason: "io",
          cause: failure,
        });
      else
        await expect(result).resolves.toMatchObject({
          reason: "cancelled",
          cancellation: { reason: fault.reason },
        });
      expect(delivered).toBe(0);
      fault.failure = undefined;
      await reader.close();
      expect(fault.opened[0]?.fd).toBe(-1);
    } finally {
      activeRead?.release();
      try {
        await consuming;
      } finally {
        fault.failure = undefined;
        await reader.close();
      }
    }
  },
);

it("preserves the completed IPS and exact caller reason when the join read is cancelled", async () => {
  const root = await createTestTempDirectory("rea-ips-join-cancel-");
  const path = join(root, "report.ips");
  const joinPath = join(root, "join.bin");
  await writeFile(path, appleIpsBytes());
  await writeFile(joinPath, Buffer.alloc(64));
  fault.path = joinPath;
  fault.controller = new AbortController();
  fault.reason = { selected: "join cancellation" };
  fault.abortAtFinalIdentity = true;
  const provider = new AppleIpsProvider();
  try {
    const result = await provider.inspect(
      inspectAppleIpsInputSchema.parse({ path, join_path: joinPath }),
      { signal: fault.controller.signal },
    );
    if (result.ok) throw new Error("Expected join cancellation");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      partialObservation: { artifact: { path } },
    });
    expect(result.error.cause).toBe(fault.reason);
  } finally {
    await provider.close();
  }
});
