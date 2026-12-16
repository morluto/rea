import { withPyInstallerReader } from "../../../tests/fixtures/pyinstallerReader.js";
import { awaitAcknowledgement } from "../../../tests/fixtures/lifecycleAcknowledgement.js";
import { dirname } from "node:path";
import { getEventListeners, once } from "node:events";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { observeOutcome } from "../../../tests/support/lifecycleHarness.js";
import { randomBytes } from "node:crypto";
import { sha256 as hash } from "../../../tests/support/sha256.js";
import { rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { deflateSync, Inflate } from "node:zlib";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { PyInstallerArtifactReader } from "../PyInstallerArtifactReader.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";
import { hashReadable } from "../ArtifactHash.js";
import { translateArtifactFailure } from "../../resources/index.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { marshalCode } from "../../python/PythonPyc.fixture.js";
import * as artifactPaths from "../../resources/ArtifactPaths.js";
import { PyInstallerPyzStore } from "./PyInstallerPyzStore.js";
import { pyInstallerMemberStream } from "./PyInstallerMemberStream.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
} from "../../resources/ArtifactReader.js";
import {
  cArchiveExecutable,
  pyzArchive,
  storedPyzMember,
  PYTHON_39_MAGIC,
} from "./CArchive.fixture.js";

const archive = (body: Buffer) =>
  cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [{ name: "data", typeCode: "x", payload: body, compress: false }],
  });
const members = async (
  reader: PyInstallerArtifactReader,
  signal?: AbortSignal,
) => {
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries(signal)) entries.push(entry);
  return entries;
};
const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

it.each(
  [false, true].flatMap((compressed) =>
    [
      { stop: "caller-null", reason: null },
      { stop: "caller-object", reason: { stage: "buffered member" } },
      { stop: "reader-close", reason: undefined },
    ].map((test) => ({ compressed, ...test })),
  ),
)(
  "retires completed buffered members ($stop, compressed: $compressed)",
  async ({ compressed, stop, reason }) => {
    const payload = Buffer.from("buffered");
    await withPyInstallerReader(
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 309,
        members: [
          { name: "data", typeCode: "x", payload, compress: compressed },
        ],
      }),
      async (reader) => {
        const controller = new AbortController();
        const entry = (await members(reader))[0]!;
        const stream = await reader.open(entry, controller.signal);
        const retired = finished(stream).catch((cause: unknown) => cause);
        try {
          await awaitAcknowledgement(
            once(stream, "finish").then(() => undefined),
            retired,
            "PyInstaller writable finish",
          );
          // The pipeline's completion callbacks have settled; no consumer has read.
          await setImmediate();
          expect(stream.readableLength).toBe(payload.length);
          expect(stream.closed).toBe(false);
          if (stop === "reader-close") await reader.close();
          else controller.abort(reason);
          await setImmediate();
          expect(stream.destroyed).toBe(true);
          expect(stream.closed).toBe(true);
          expect(stream.errored).toBeInstanceOf(ArtifactReaderFailure);
          expect(stream.errored).toMatchObject({ reason: "cancelled" });
          if (stop !== "reader-close")
            expect(stream.errored?.cause).toBe(reason);
        } finally {
          stream.destroy();
          await retired;
        }
      },
    );
  },
);

it.each(
  [false, true].flatMap((compressed) =>
    (["consume", "cancel"] as const).map((stop) => ({ compressed, stop })),
  ),
)(
  "keeps completion owned until readable retirement ($stop, compressed: $compressed)",
  async ({ compressed, stop }) => {
    const payload = Buffer.from("buffered");
    const stored = compressed ? deflateSync(payload) : payload;
    const controller = new AbortController();
    if (stop === "cancel")
      controller.signal.addEventListener(
        "abort",
        (event) => {
          event.stopImmediatePropagation();
        },
        { once: true },
      );
    const member = pyInstallerMemberStream(
      Readable.from([stored], { objectMode: false }),
      {
        sourceBytes: stored.length,
        compressed,
        header: undefined,
        expectedBytes: payload.length,
        maxBytes: payload.length,
        signal: controller.signal,
      },
    );
    let settled = false;
    void member.completion.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    try {
      await awaitAcknowledgement(
        once(member.output, "finish").then(() => undefined),
        member.completion,
        "member writable finish",
      );
      await setImmediate();
      expect(settled).toBe(false);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(
        stop === "cancel" ? 2 : 1,
      );
      if (stop === "consume") {
        expect((await buffer(member.output)).equals(payload)).toBe(true);
        await member.completion;
      } else {
        const reason = { stage: "after producer completion" };
        controller.abort(reason);
        await expect(member.completion).rejects.toMatchObject({
          reason: "cancelled",
          cause: reason,
        });
        expect(member.output.errored?.cause).toBe(reason);
      }
      expect(settled).toBe(true);
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    } finally {
      member.output.destroy();
      await member.completion.catch(() => undefined);
    }
  },
);

it("distinguishes a short compressed source from unused bytes in the declared span", async () => {
  const payload = Buffer.from("member");
  const compressed = deflateSync(payload);
  const signal = new AbortController().signal;
  const open = (
    bytes: Buffer,
    sourceBytes: number,
  ): ReturnType<typeof pyInstallerMemberStream> =>
    pyInstallerMemberStream(Readable.from([bytes]), {
      sourceBytes,
      compressed: true,
      header: undefined,
      expectedBytes: payload.length,
      maxBytes: payload.length,
      signal,
    });
  const short = open(compressed, compressed.length + 4);
  try {
    await expect(buffer(short.output)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  } finally {
    short.output.destroy();
    await short.completion.catch(() => undefined);
  }
  const unused = open(
    Buffer.concat([compressed, Buffer.from("junk")]),
    compressed.length + 4,
  );
  try {
    await expect(buffer(unused.output)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "layout-consistency",
    });
  } finally {
    unused.output.destroy();
    await unused.completion.catch(() => undefined);
  }
});

it.each([false, true])(
  "forwards a queued source failure before cancellation (compressed: %s)",
  async (compressed) => {
    const source = new Readable({ read() {} });
    const controller = new AbortController();
    const io = Object.assign(new Error("queued descriptor EIO"), {
      code: "EIO",
    });
    const member = pyInstallerMemberStream(source, {
      sourceBytes: 8,
      compressed,
      header: undefined,
      expectedBytes: 8,
      maxBytes: 8,
      signal: controller.signal,
    });
    const consumed = buffer(member.output);
    void consumed.catch(() => undefined);
    source.destroy(io);
    // destroyed/errored are already established; the error event has not fired.
    controller.abort({ stage: "before error forwarding" });
    try {
      await expect(consumed).rejects.toMatchObject({ reason: "io", cause: io });
      await expect(member.completion).rejects.toMatchObject({
        reason: "io",
        cause: io,
      });
    } finally {
      member.output.destroy();
      await member.completion.catch(() => undefined);
    }
  },
);

it("forwards an established native inflate failure before cancellation", async () => {
  const controller = new AbortController();
  const nativeDestroy = Inflate.prototype.destroy;
  let compressionFailure: Error | undefined;
  const destroy = vi
    .spyOn(Inflate.prototype, "destroy")
    .mockImplementation(function (this: Inflate, error) {
      const result = nativeDestroy.call(this, error);
      if (error !== undefined && !controller.signal.aborted) {
        compressionFailure = error;
        // Native zlib has failed; its error event has not forwarded the cause.
        controller.abort({ stage: "inflate error forwarding" });
      }
      return result;
    });
  const encoded = Buffer.from("invalid zlib");
  const member = pyInstallerMemberStream(Readable.from([encoded]), {
    sourceBytes: encoded.length,
    compressed: true,
    header: undefined,
    expectedBytes: 8,
    maxBytes: 8,
    signal: controller.signal,
  });
  try {
    await expect(buffer(member.output)).rejects.toMatchObject({
      reason: "malformed",
      cause: { code: "Z_DATA_ERROR" },
    });
    expect(compressionFailure).toBeDefined();
    expect(member.output.errored?.cause).toBe(compressionFailure);
    await expect(member.completion).rejects.toMatchObject({
      reason: "malformed",
      cause: compressionFailure,
    });
  } finally {
    member.output.destroy();
    await member.completion.catch(() => undefined);
    destroy.mockRestore();
  }
});

it.each(["success", "io", "caller cancellation", "reader close"] as const)(
  "joins the pending descriptor read after a module prefix stop (%s)",
  async (outcome) => {
    const payload = marshalCode("py38", {
      bytecode: randomBytes(256 * 1024),
    });
    const compressedBytes = deflateSync(payload).length;
    expect(compressedBytes).toBeGreaterThan(128 * 1024);
    await withPyInstallerReader(
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 309,
        members: [
          { name: "module", typeCode: "m", payload, compress: true },
          storedPyzMember({ magic: PYTHON_39_MAGIC, modules: [] }),
        ],
      }),
      async (reader, handle) => {
        const entered = deferred(),
          prefixStopped = deferred(),
          release = deferred();
        const caller = new AbortController();
        const cancelled = new Error("caller leaves during prefix drain");
        const io = Object.assign(new Error("late module prefix read EIO"), {
          code: "EIO",
        });
        const memberSource = PyInstallerPyzStore.prototype.memberSource;
        let prefixSignal: AbortSignal | undefined;
        const source = vi
          .spyOn(PyInstallerPyzStore.prototype, "memberSource")
          .mockImplementation(function (this: PyInstallerPyzStore, ...args) {
            prefixSignal = args[2];
            prefixSignal.addEventListener("abort", prefixStopped.resolve, {
              once: true,
            });
            return memberSource.apply(this, args);
          });
        const read = handle.read.bind(handle);
        let memberReads = 0;
        let requestedMemberBytes = 0;
        const descriptor = vi
          .spyOn(handle, "read")
          .mockImplementation(async (...args: unknown[]) => {
            if (prefixSignal !== undefined) {
              memberReads++;
              // Inflate can deliver this prefix while the next native read is pending.
              if (memberReads === 1) args[2] = 64;
              requestedMemberBytes += Number(args[2]);
              if (memberReads === 2) {
                entered.resolve();
                await release.promise;
                if (outcome === "io") throw io;
              }
            }
            return Reflect.apply(read, handle, args);
          });
        let settled = false;
        const listing = members(reader, caller.signal).finally(() => {
          settled = true;
        });
        void listing.catch(() => undefined);
        let closing: Promise<void> | undefined;
        try {
          await Promise.all([entered.promise, prefixStopped.promise]);
          expect(prefixSignal?.aborted).toBe(true);
          expect(caller.signal.aborted).toBe(false);
          expect(memberReads).toBe(2);
          expect(settled).toBe(false);
          if (outcome === "caller cancellation") {
            caller.abort(cancelled);
            await setImmediate();
          }
          if (outcome === "reader close") {
            let closed = false;
            closing = reader.close().then(() => {
              closed = true;
            });
            await setImmediate();
            expect(closed).toBe(false);
            expect(handle.fd).toBeGreaterThanOrEqual(0);
          }
          expect(settled).toBe(false);
          release.resolve();
          if (outcome === "success") {
            const module = (await listing).find(
              (entry) => entry.path === "module",
            );
            expect(module).toMatchObject({
              formatMetadata: { bytecode_header: "derived" },
            });
          } else {
            const failure: unknown = await listing.catch(
              (cause: unknown) => cause,
            );
            expect(failure).toBeInstanceOf(ArtifactReaderFailure);
            if (!(failure instanceof ArtifactReaderFailure))
              throw new Error("Expected module prefix failure");
            expect(failure.reason).toBe(outcome === "io" ? "io" : "cancelled");
            if (outcome !== "reader close")
              expect(failure.cause).toBe(outcome === "io" ? io : cancelled);
            else
              expect(failure.cause).toMatchObject({
                reason: "unavailable",
                message: "PyInstaller reader closed",
              });
          }
          await closing;
          expect(memberReads).toBe(2);
          expect(requestedMemberBytes).toBeLessThan(compressedBytes);
        } finally {
          release.resolve();
          await Promise.allSettled([
            listing,
            ...(closing === undefined ? [] : [closing]),
          ]);
          descriptor.mockRestore();
          source.mockRestore();
        }
      },
    );
  },
);

it.each([false, true])(
  "settles independent private and carrier closes and retries only failed owners (carrier failure: %s)",
  async (failCarrier) => {
    const path = await createTestTempFile(
      "rea-pyi-cleanup-",
      "app",
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 309,
        members: ["one", "two"].map((name) => ({
          name: `${name}.pyz`,
          typeCode: "z",
          compress: true,
          payload: pyzArchive({
            magic: PYTHON_39_MAGIC,
            modules: [{ name: "app", typeCode: 0, body: Buffer.from(name) }],
          }),
        })),
      }),
    );
    const reader = new PyInstallerArtifactReader(path);
    const entries = (await members(reader)).filter((entry) =>
      entry.path.endsWith("app.pyc"),
    );
    expect(entries).toHaveLength(2);
    const nativeClose = OwnedFileHandle.prototype.close;
    const privateOwners = new Set<OwnedFileHandle>();
    const attempts: OwnedFileHandle[] = [];
    let collecting = true;
    let failing = true;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        attempts.push(this);
        if (collecting) privateOwners.add(this);
        if (failing && (privateOwners.has(this) || failCarrier))
          throw new Error(
            privateOwners.has(this) ? "private close EIO" : "carrier close EIO",
          );
        await nativeClose.call(this);
      });
    try {
      for (const entry of entries)
        await expect(buffer(await reader.open(entry))).rejects.toMatchObject({
          cleanup: { reason: "private close EIO" },
        });
      expect(privateOwners.size).toBe(2);
      collecting = false;
      attempts.length = 0;
      const failure = await reader.close().then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(attempts).toHaveLength(3);
      expect(new Set(attempts).size).toBe(3);
      expect(failure).toMatchObject({
        cleanup: {
          resources: expect.arrayContaining(failCarrier ? [path] : []),
        },
      });
      expect(
        (failure as ArtifactReaderFailure).cleanup?.resources,
      ).toHaveLength(failCarrier ? 3 : 2);
      expect((failure as ArtifactReaderFailure).cleanup?.reason).toContain(
        "private close EIO",
      );
      if (failCarrier)
        expect((failure as ArtifactReaderFailure).cleanup?.reason).toContain(
          "carrier close EIO",
        );
      const carrier = attempts.find((owner) => !privateOwners.has(owner))!;
      expect(carrier.handle.fd >= 0).toBe(failCarrier);
      for (const owner of privateOwners)
        expect(owner.handle.fd).toBeGreaterThanOrEqual(0);
      failing = false;
      attempts.length = 0;
      await reader.close();
      expect(attempts).toHaveLength(failCarrier ? 3 : 2);
      for (const owner of [...privateOwners, carrier])
        expect(owner.handle.fd).toBe(-1);
      attempts.length = 0;
      await reader.close();
      expect(attempts).toEqual([]);
    } finally {
      close.mockRestore();
      await reader.close();
    }
  },
);

it("binds materialization to the inventoried digest and checks cached carrier freshness", async () => {
  const bytes = archive(Buffer.from("first"));
  await withPyInstallerReader(bytes, async (reader, _handle, path) => {
    await expect(reader.prepareContainer("0".repeat(64))).rejects.toMatchObject(
      { reason: "integrity" },
    );
    await reader.prepareContainer(hash(bytes));
    await reader.prepareContainer(hash(bytes));
    // A same-length rewrite can keep the previous timestamp, which the
    // cached carrier treats as unchanged. The replacement has to change size.
    await writeFile(path, archive(Buffer.from("other-content")));
    await expect(reader.prepareContainer(hash(bytes))).rejects.toMatchObject({
      reason: "integrity",
    });
  });
});

it("names whether an opened PyInstaller entry is foreign or differs from inventory", async () => {
  const bytes = archive(Buffer.from("first"));
  await withPyInstallerReader(bytes, async (reader) => {
    await reader.prepareContainer(hash(bytes));
    const [entry] = await members(reader);
    if (entry === undefined) throw new Error("Missing member");
    await expect(
      reader.open({ ...entry, adapterKey: "not-inventoried" }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "foreign-entry",
    });
    await expect(
      reader.open({ ...entry, declaredSize: (entry.declaredSize ?? 0) + 1 }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "entry-metadata",
    });
  });
});

it.each(["ENOENT", "ENOTDIR"] as const)(
  "retains changed-source evidence when an admitted carrier becomes unaddressable (%s)",
  async (code) => {
    const body = Buffer.from("observed before the source moved");
    const bytes = archive(body);
    await withPyInstallerReader(bytes, async (reader, handle, path) => {
      await reader.prepareContainer(hash(bytes));
      const [entry] = await members(reader);
      if (entry === undefined) throw new Error("Missing original member");
      const observed = await hashReadable(await reader.open(entry));
      expect(observed).toMatchObject({
        sha256: hash(body),
        bytes: body.length,
      });
      const moved = code === "ENOENT" ? path : dirname(path);
      await rename(moved, `${moved}.moved`);
      if (code === "ENOTDIR") await writeFile(moved, "replaced ancestor");
      try {
        const attempts = [
          () => reader.prepareContainer(hash(bytes)),
          () => members(reader),
          () => reader.open(entry),
        ];
        for (const attempt of attempts) {
          const cause = await attempt().then(
            () => undefined,
            (failure: unknown) => failure,
          );
          expect(cause).toMatchObject({
            reason: "integrity",
            message: expect.stringContaining(path),
          });
          expect(
            projectAnalysisError(
              translateArtifactFailure(
                "extract_artifact",
                "/selected/artifact",
                cause,
              ),
            ),
          ).toMatchObject({
            category: "integrity_mismatch",
            details: {
              reason: "integrity",
              detail: expect.stringContaining(path),
            },
          });
        }
        expect(handle.fd).toBeGreaterThanOrEqual(0);
      } finally {
        if (code === "ENOTDIR") await unlink(moved);
        await rename(`${moved}.moved`, moved);
      }
    });
  },
);

it("bounds descriptor reads while hashing a selected stored member", async () => {
  const payload = Buffer.alloc(2 * 1024 * 1024, 0x61);
  await withPyInstallerReader(archive(payload), async (reader, handle) => {
    const entry = (await members(reader))[0]!;
    const read = handle.read.bind(handle);
    let maximum = 0;
    const spy = vi
      .spyOn(handle, "read")
      .mockImplementation((...args: unknown[]) => {
        if (typeof args[2] === "number") maximum = Math.max(maximum, args[2]);
        return Reflect.apply(read, handle, args);
      });
    try {
      const observed = await hashReadable(await reader.open(entry));
      expect(observed.sha256).toBe(hash(payload));
      expect(observed.bytes).toBe(payload.length);
      expect(maximum).toBeGreaterThan(0);
      expect(maximum).toBeLessThanOrEqual(64 * 1024);
    } finally {
      spy.mockRestore();
    }
  });
});

it.each([false, true])(
  "joins pending native reads during cancellation/close (I/O failure: %s)",
  async (fail) => {
    await withPyInstallerReader(
      archive(Buffer.alloc(256 * 1024, 0x61)),
      async (reader, handle) => {
        const entry = (await members(reader))[0]!;
        const entered = deferred(),
          release = deferred();
        const read = handle.read.bind(handle);
        const io = Object.assign(new Error("native read failed"), {
          code: "EIO",
        });
        const caller = new Error("caller stopped reading");
        const controller = new AbortController();
        let held = false;
        const spy = vi
          .spyOn(handle, "read")
          .mockImplementation(async (...args: unknown[]) => {
            if (!held) {
              held = true;
              entered.resolve();
              await release.promise;
              if (fail) throw io;
            }
            return Reflect.apply(read, handle, args);
          });
        const consumed = reader
          .open(entry, controller.signal)
          .then((stream) => buffer(stream));
        void consumed.catch(() => undefined);
        let closing: Promise<void> | undefined;
        try {
          await awaitAcknowledgement(
            entered.promise,
            consumed,
            "PyInstaller operation",
          );
          controller.abort(caller);
          let closed = false;
          closing = reader.close().then(() => {
            closed = true;
          });
          await setImmediate();
          expect(closed).toBe(false);
          expect(handle.fd).toBeGreaterThanOrEqual(0);
          release.resolve();
          await expect(consumed).rejects.toMatchObject({
            reason: fail ? "io" : "cancelled",
            cause: fail ? io : caller,
          });
          await closing;
          expect(handle.fd).toBeGreaterThanOrEqual(0);
        } finally {
          release.resolve();
          await Promise.allSettled([
            consumed,
            ...(closing === undefined ? [] : [closing]),
          ]);
          spy.mockRestore();
        }
      },
    );
  },
);

it.each([
  ["padded", "\ufefflibpython.so"],
  ["full", "\ufeff" + "a".repeat(61)],
  ["empty", undefined],
] as const)(
  "preserves BOM characters in UTF-8 names with a %s library field",
  async (_kind, pythonLibrary) => {
    const bytes = cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 309,
      ...(pythonLibrary === undefined ? {} : { pythonLibrary }),
      members: [
        {
          name: "\ufeffasset",
          typeCode: "x",
          payload: Buffer.from("data"),
          compress: false,
        },
        storedPyzMember({
          magic: PYTHON_39_MAGIC,
          modules: [
            { name: "\ufeffmodule", typeCode: 0, body: Buffer.from("module") },
          ],
        }),
      ],
    });
    await withPyInstallerReader(bytes, async (reader) => {
      const entries = await members(reader);
      expect(reader.formatMetadata()).toMatchObject({
        python_library: pythonLibrary ?? null,
      });
      expect(entries.map((entry) => entry.path)).toContain("\ufeffasset");
      expect(
        entries.find((entry) => entry.path === "\ufeffasset")?.formatMetadata,
      ).toMatchObject({ source_name: "\ufeffasset" });
      expect(
        entries.find((entry) => entry.path === "PYZ.pyz/\ufeffmodule.pyc")
          ?.formatMetadata,
      ).toMatchObject({ source_name: "\ufeffmodule" });
    });
  },
);

it("keeps runtime options as declarations with literal names and distinct source indices", async () => {
  const option = "pyi-runtime-tmpdir /tmp/../chosen";
  await withPyInstallerReader(
    cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 309,
      members: [
        {
          name: option,
          typeCode: "o",
          payload: Buffer.alloc(0),
          compress: false,
        },
        {
          name: option,
          typeCode: "o",
          payload: Buffer.alloc(0),
          compress: false,
        },
        {
          name: "data",
          typeCode: "x",
          payload: Buffer.from("data"),
          compress: false,
        },
      ],
    }),
    async (reader) => {
      const entries = await members(reader);
      const options = entries.filter((entry) => entry.kind === "metadata");
      expect(options.map((entry) => entry.path)).toEqual([
        "__pyinstaller__/runtime-options/0",
        "__pyinstaller__/runtime-options/1",
      ]);
      expect(options.map((entry) => entry.formatMetadata)).toMatchObject([
        { source_name: option, index: 0 },
        { source_name: option, index: 1 },
      ]);
      expect(reader.formatMetadata()).toMatchObject({
        runtime_option_count: 2,
        entry_count: 3,
      });
      await expect(reader.open(options[0]!)).rejects.toMatchObject({
        reason: "path",
      });
    },
  );
});

it("rejects metadata expansion before retaining every repeated long container path", async () => {
  const image = pyzArchive({
    magic: PYTHON_39_MAGIC,
    modules: Array.from({ length: 3000 }, (_, index) => ({
      name: `module${String(index)}`,
      typeCode: 0,
      body: Buffer.from("x"),
    })),
  });
  await withPyInstallerReader(
    cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 309,
      members: [
        {
          name: "a".repeat(40000),
          typeCode: "z",
          payload: image,
          compress: false,
        },
      ],
    }),
    async (reader) => {
      let failure: unknown;
      try {
        for await (const entry of reader.entries()) {
          void entry;
        }
      } catch (cause: unknown) {
        failure = cause;
      }
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      expect(failure).toMatchObject({ reason: "limit", boundary: "memory" });
    },
  );
});

it("reports a truncated compressed member when reading its stream", async () => {
  const payload = Buffer.from("complete module payload");
  const encoded = deflateSync(payload);
  const bytes = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [{ name: "data", typeCode: "x", payload, compress: true }],
  });
  bytes.writeUInt32BE(encoded.length - 2, 64 + encoded.length + 8);
  await withPyInstallerReader(bytes, async (reader) => {
    const entry = (await members(reader))[0]!;
    await expect(buffer(await reader.open(entry))).rejects.toMatchObject({
      reason: "malformed",
    });
  });
});

it("joins a late private-file close and retries its failed owner after cancellation", async () => {
  const bytes = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [
      {
        name: "PYZ.pyz",
        typeCode: "z",
        payload: pyzArchive({ magic: PYTHON_39_MAGIC, modules: [] }),
        compress: true,
      },
    ],
  });
  await withPyInstallerReader(bytes, async (reader, borrowed) => {
    const entered = deferred(),
      release = deferred();
    const nativeClose = OwnedFileHandle.prototype.close;
    const failure = new Error("private final close failed");
    let owner: OwnedFileHandle | undefined;
    let attempts = 0;
    const spy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (owner === undefined) {
          owner = this;
          entered.resolve();
          await release.promise;
          throw failure;
        }
        if (this === owner) attempts += 1;
        await nativeClose.call(this);
      });
    const signal = new AbortController();
    const listing = reader
      .entries(signal.signal)
      [Symbol.asyncIterator]()
      .next()
      .catch((cause: unknown) => cause);
    try {
      await awaitAcknowledgement(
        entered.promise,
        listing,
        "PyInstaller operation",
      );
      let settled = false;
      const closing = reader.close().then(() => {
        settled = true;
      });
      signal.abort(new Error("cancel during final cleanup"));
      await setImmediate();
      expect(settled).toBe(false);
      expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
      release.resolve();
      expect(await listing).toBe(failure);
      await closing;
      expect(attempts).toBe(1);
      expect(owner?.handle.fd).toBe(-1);
      expect(borrowed.fd).toBeGreaterThanOrEqual(0);
    } finally {
      release.resolve();
      spy.mockRestore();
      await listing;
      await reader.close();
    }
  });
});

for (const cancel of [false, true]) {
  it.each([false, true])(
    `awaits private member close before completion (cancel: ${cancel}, close failure: %s)`,
    async (failClose) => {
      const bytes = cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 309,
        members: [
          {
            name: "PYZ.pyz",
            typeCode: "z",
            compress: true,
            payload: pyzArchive({
              magic: PYTHON_39_MAGIC,
              modules: [
                { name: "app", typeCode: 0, body: Buffer.from("body") },
              ],
            }),
          },
        ],
      });
      await withPyInstallerReader(bytes, async (reader, borrowed) => {
        const entry = (await members(reader)).find((item) =>
          item.path.endsWith("app.pyc"),
        )!;
        const entered = deferred(),
          release = deferred();
        const signal = new AbortController();
        const failure = new Error("private member final close failed");
        const nativeClose = OwnedFileHandle.prototype.close;
        let owner: OwnedFileHandle | undefined;
        let attempts = 0;
        const spy = vi
          .spyOn(OwnedFileHandle.prototype, "close")
          .mockImplementation(async function (this: OwnedFileHandle) {
            if (owner === undefined) {
              owner = this;
              attempts += 1;
              entered.resolve();
              await release.promise;
              if (failClose) throw failure;
            } else if (this === owner) attempts += 1;
            await nativeClose.call(this);
          });
        const output = await reader.open(entry, signal.signal);
        const reading = observeOutcome(buffer(output));
        try {
          await awaitAcknowledgement(
            entered.promise,
            reading,
            "PyInstaller operation",
          );
          expect(output.readableEnded).toBe(false);
          expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
          if (cancel) {
            signal.abort(new Error("cancel during member cleanup"));
            await setImmediate();
            expect(output.destroyed).toBe(false);
          }
          release.resolve();
          const result = await reading;
          if (failClose || cancel) {
            if (result.ok) throw new Error("Expected read failure");
            expect(result.cause).toMatchObject(
              failClose
                ? { reason: "io", message: failure.message }
                : { reason: "cancelled" },
            );
            if (failClose) expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
          } else {
            if (!result.ok) throw result.cause;
            expect(
              Buffer.compare(result.value.subarray(16), Buffer.from("body")),
            ).toBe(0);
          }
          await reader.close();
          expect(attempts).toBe(failClose ? 2 : 1);
          expect(owner?.handle.fd).toBe(-1);
          expect(borrowed.fd).toBeGreaterThanOrEqual(0);
        } finally {
          release.resolve();
          await reading;
          spy.mockRestore();
          await reader.close();
        }
      });
    },
  );
}

it("preserves a private-image read failure when its descriptor close also fails", async () => {
  const bytes = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [
      {
        name: "PYZ.pyz",
        typeCode: "z",
        payload: pyzArchive({
          magic: PYTHON_39_MAGIC,
          modules: [{ name: "app", typeCode: 0, body: Buffer.from("body") }],
        }),
        compress: true,
      },
    ],
  });
  await withPyInstallerReader(bytes, async (reader, borrowed) => {
    const entry = (await members(reader)).find((item) =>
      item.path.endsWith("app.pyc"),
    )!;
    const nativeClose = OwnedFileHandle.prototype.close;
    const nativeRead = borrowed.read;
    const io = Object.assign(new Error("private read EIO"), { code: "EIO" });
    let failedOwner: OwnedFileHandle | undefined;
    const read = vi
      .spyOn(Object.getPrototypeOf(borrowed), "read")
      .mockImplementation(function (this: FileHandle, ...args: unknown[]) {
        return this === borrowed
          ? Reflect.apply(nativeRead, this, args)
          : Promise.reject(io);
      });
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (this.handle !== borrowed) {
          failedOwner = this;
          throw new Error("private close EIO");
        }
        await nativeClose.call(this);
      });
    try {
      await expect(buffer(await reader.open(entry))).rejects.toMatchObject({
        reason: "io",
        cause: io,
      });
      await expect(reader.close()).rejects.toMatchObject({
        cleanup: { reason: "private close EIO" },
      });
      expect(failedOwner?.handle.fd).toBeGreaterThanOrEqual(0);
    } finally {
      read.mockRestore();
      close.mockRestore();
      await reader.close();
    }
    expect(failedOwner?.handle.fd).toBe(-1);
    expect(borrowed.fd).toBeGreaterThanOrEqual(0);
  });
});

it.each([false, true])(
  "shares owned carrier admission across callers and joins late admission (owner closes: %s)",
  async (ownerCloses) => {
    const bytes = archive(Buffer.from("shared admission"));
    await withPyInstallerReader(
      bytes,
      async (_borrowedReader, borrowed, path) => {
        const reader = new PyInstallerArtifactReader(path);
        const entered = deferred(),
          release = deferred();
        const handles = new Set<FileHandle>();
        const stat = borrowed.stat;
        const prototype: Pick<FileHandle, "stat"> =
          Object.getPrototypeOf(borrowed);
        const spy = vi
          .spyOn(prototype, "stat")
          .mockImplementation(async function (
            this: FileHandle,
            ...args: Parameters<FileHandle["stat"]>
          ) {
            if (this !== borrowed) {
              handles.add(this);
              entered.resolve();
              await release.promise;
            }
            return stat.call(this, ...args);
          });
        const caller = new AbortController(),
          reason = new Error("one admission waiter leaves");
        const first = reader
          .prepareContainer(hash(bytes), caller.signal)
          .catch((cause: unknown) => cause);
        const peer = reader
          .prepareContainer(hash(bytes))
          .catch((cause: unknown) => cause);
        let closing: Promise<void> | undefined;
        try {
          await awaitAcknowledgement(
            entered.promise,
            first,
            "PyInstaller operation",
          );
          await setImmediate();
          expect(handles.size).toBe(1);
          caller.abort(reason);
          if (ownerCloses) {
            let closed = false;
            closing = reader.close().then(() => {
              closed = true;
            });
            await setImmediate();
            expect(closed).toBe(false);
          }
          release.resolve();
          expect(await first).toMatchObject({
            reason: "cancelled",
            cause: reason,
          });
          if (ownerCloses) {
            expect(await peer).toMatchObject({ reason: "cancelled" });
            await closing;
          } else expect(await peer).toBeUndefined();
          await reader.close();
          for (const handle of handles) expect(handle.fd).toBe(-1);
        } finally {
          release.resolve();
          await Promise.allSettled([first, peer]);
          spy.mockRestore();
          await reader.close();
          await closing;
          for (const handle of handles) {
            await handle.close();
          }
        }
      },
    );
  },
);

it.each(
  (["carrier", "private image"] as const).flatMap((stage) =>
    ([false, true] as const).map((peer) => ({ stage, peer })),
  ),
)(
  "isolates cancelled $stage parsing from a fresh inventory (concurrent: $peer)",
  async ({ stage, peer }) => {
    const payload = Buffer.from("body");
    const bytes =
      stage === "carrier"
        ? archive(payload)
        : cArchiveExecutable({
            layout: "2.1",
            pythonVersion: 309,
            members: [
              {
                name: "PYZ.pyz",
                typeCode: "z",
                compress: true,
                payload: pyzArchive({
                  magic: PYTHON_39_MAGIC,
                  modules: [{ name: "app", typeCode: 0, body: payload }],
                }),
              },
            ],
          });
    await withPyInstallerReader(bytes, async (reader, handle) => {
      const entered = deferred(),
        release = deferred();
      const caller = new AbortController();
      const reason = new Error("cancel first archive parse");
      const nativeRead = handle.read.bind(handle);
      const spool = PyInstallerPyzStore.prototype.spool;
      const images: FileHandle[] = [];
      let held = false;
      const pause = async () => {
        if (held) return;
        held = true;
        entered.resolve();
        await release.promise;
      };
      const reads = vi
        .spyOn(handle, "read")
        .mockImplementation(async (...args: unknown[]) => {
          const result = await Reflect.apply(nativeRead, handle, args);
          if (stage === "carrier") await pause();
          return result;
        });
      const spools = vi
        .spyOn(PyInstallerPyzStore.prototype, "spool")
        .mockImplementation(async function (
          this: PyInstallerPyzStore,
          ...args
        ) {
          const result = await spool.apply(this, args);
          images.push(result.handle);
          if (stage === "private image") await pause();
          return result;
        });
      const first = members(reader, caller.signal).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      let second: Promise<ArtifactEntry[]> | undefined;
      try {
        await awaitAcknowledgement(
          entered.promise,
          first,
          "PyInstaller operation",
        );
        expect(reader.formatMetadata()).toBeUndefined();
        if (peer) {
          second = members(reader);
          void second.catch(() => undefined);
        }
        caller.abort(reason);
        release.resolve();
        expect(await first).toMatchObject({
          reason: "cancelled",
          cause: reason,
        });
        const retried = await (second ?? members(reader));
        const selected = retried.find(
          ({ path }) =>
            path === (stage === "carrier" ? "data" : "PYZ.pyz/app.pyc"),
        );
        expect(selected).toBeDefined();
        const content = await buffer(await reader.open(selected!));
        expect(
          content.subarray(stage === "carrier" ? 0 : 16).equals(payload),
        ).toBe(true);
        if (stage === "private image") {
          expect(images).toHaveLength(2);
          expect(images[0]!.fd).toBe(-1);
        }
      } finally {
        release.resolve();
        await first;
        await second?.catch(() => undefined);
        reads.mockRestore();
        spools.mockRestore();
      }
    });
  },
);

it("does not charge a cancelled namespace projection against the next parse", async () => {
  const name = "a/".repeat(2000) + "x";
  const names = [
    name,
    ...Array.from({ length: 256 }, (_, index) => `sibling-${index}`),
  ];
  const bytes = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: names.map((name) => ({
      name,
      typeCode: "x",
      payload: Buffer.alloc(0),
      compress: false,
    })),
  });
  await withPyInstallerReader(bytes, async (reader) => {
    const caller = new AbortController();
    const reason = new Error("cancel after namespace reservation");
    let scheduled = false;
    const normalize = artifactPaths.normalizeArtifactPath;
    const paths = vi
      .spyOn(artifactPaths, "normalizeArtifactPath")
      .mockImplementation((path) => {
        const result = normalize(path);
        // The projection yields at its next batch after reserving this deep path.
        if (path === name && !scheduled) {
          scheduled = true;
          globalThis.setImmediate(() => caller.abort(reason));
        }
        return result;
      });
    try {
      await expect(members(reader, caller.signal)).rejects.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
      expect(reader.formatMetadata()).toBeUndefined();
      const retried = await members(reader);
      expect(retried.map(({ path }) => path)).toEqual(names);
      expect(await buffer(await reader.open(retried[0]!))).toHaveLength(0);
    } finally {
      paths.mockRestore();
    }
  });
});

it("keeps a physical parse failure primary despite simultaneous caller cancellation", async () => {
  await withPyInstallerReader(
    archive(Buffer.from("body")),
    async (reader, handle) => {
      const entered = deferred(),
        release = deferred();
      const caller = new AbortController();
      const io = new Error("carrier read EIO");
      const reads = vi.spyOn(handle, "read").mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        caller.abort(new Error("caller also leaves"));
        throw io;
      });
      const first = members(reader, caller.signal).catch(
        (cause: unknown) => cause,
      );
      let second: Promise<unknown> | undefined;
      try {
        await awaitAcknowledgement(
          entered.promise,
          first,
          "PyInstaller operation",
        );
        second = members(reader).catch((cause: unknown) => cause);
        release.resolve();
        const original = await first;
        expect(original).toMatchObject({ reason: "io", cause: io });
        expect(await second).toBe(original);
        reads.mockRestore();
        await expect(members(reader)).rejects.toBe(original);
        expect(reader.formatMetadata()).toBeUndefined();
      } finally {
        release.resolve();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
        reads.mockRestore();
      }
    },
  );
});

it("retains failed cancelled-attempt cleanup and retries its exact private owner on close", async () => {
  const bytes = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [
      {
        name: "PYZ.pyz",
        typeCode: "z",
        compress: true,
        payload: pyzArchive({ magic: PYTHON_39_MAGIC, modules: [] }),
      },
    ],
  });
  await withPyInstallerReader(bytes, async (reader) => {
    const caller = new AbortController();
    const reason = new Error("cancel private parse");
    const cleanupFailure = new Error("private cancelled close denied");
    const spool = PyInstallerPyzStore.prototype.spool;
    const nativeClose = OwnedFileHandle.prototype.close;
    let retained: FileHandle | undefined;
    let attempts = 0;
    const spools = vi
      .spyOn(PyInstallerPyzStore.prototype, "spool")
      .mockImplementation(async function (this: PyInstallerPyzStore, ...args) {
        const result = await spool.apply(this, args);
        retained = result.handle;
        caller.abort(reason);
        return result;
      });
    const closes = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (this.handle === retained && ++attempts === 1) throw cleanupFailure;
        await nativeClose.call(this);
      });
    try {
      const failure = await members(reader, caller.signal).catch(
        (cause: unknown) => cause,
      );
      expect(failure).toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
        cleanup: { reason: expect.stringContaining(cleanupFailure.message) },
      });
      expect(retained?.fd).toBeGreaterThanOrEqual(0);
      await expect(members(reader)).rejects.toBe(failure);
      expect(spools).toHaveBeenCalledTimes(1);
      await reader.close();
      expect(attempts).toBe(2);
      expect(retained?.fd).toBe(-1);
    } finally {
      spools.mockRestore();
      closes.mockRestore();
    }
  });
});
