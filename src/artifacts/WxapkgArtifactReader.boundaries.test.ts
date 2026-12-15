import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  artifactPreparationRecoveryCases,
  artifactSourcePreparationBoundaryCases,
  boundedArchiveStreamCases,
} from "../../tests/fixtures/artifactReaderLifecycle.js";
import { once } from "node:events";
import { buffer, text } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { createDeferred } from "../../tests/fixtures/binarySession.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { buildWxapkg } from "../../tests/fixtures/wxapkg.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import { WxapkgArtifactReader } from "./WxapkgArtifactReader.js";
import { ArtifactFileSource } from "../resources/index.js";

const fixture = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-wxapkg-boundary-", "package.wxapkg", bytes);

artifactSourcePreparationBoundaryCases({
  label: "Wxapkg",
  image: () => buildWxapkg([{ path: "a", data: "x" }]),
  createReader: (path, admitted) => new WxapkgArtifactReader(path, admitted),
});

describe("wxapkg allocation and malformed-input boundaries", () => {
  it("admits the encoded table budget before reading it", async () => {
    const bytes = buildWxapkg([{ path: "a", data: "x" }]);
    bytes.writeUInt32BE(17 * 1024 * 1024, 5);
    const file = Buffer.alloc(18 + 17 * 1024 * 1024);
    bytes.copy(file);
    const path = await fixture(file);
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new WxapkgArtifactReader(path, admitted);
    const reads = vi.spyOn(admitted.handle, "read");
    try {
      await expect(collectEntries(reader)).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
        readerLimit: {
          parameter: "artifact_limits.wxapkg.table_bytes",
          effective_value: 16 * 1024 * 1024,
          // The declared index length less its four-byte file count.
          required_value: 17 * 1024 * 1024 - 4,
          can_increase: true,
        },
      });
      expect(reads).toHaveBeenCalledTimes(1); // bounded header only
    } finally {
      await reader.close();
      reads.mockRestore();
      await admitted.handle.close();
    }
  });

  it("reserves row storage before constructing a large member array", async () => {
    // 140k minimal rows fit the encoded table budget but exceed the retained
    // directory representation budget mid-parse.
    const fileCount = 140_000;
    const tableBytes = fileCount * 13;
    const file = Buffer.alloc(18 + tableBytes);
    file[0] = 0xbe;
    file.writeUInt32BE(0, 1);
    file.writeUInt32BE(tableBytes, 5);
    file.writeUInt32BE(0, 9);
    file[13] = 0xed;
    file.writeUInt32BE(fileCount, 14);
    for (let index = 0; index < fileCount; index++) {
      const row = 18 + index * 13;
      file.writeUInt32BE(1, row);
      file[row + 4] = 0x61;
      // Zero-size members at the data start stay admissible so parsing
      // reaches the representation budget.
      file.writeUInt32BE(18 + tableBytes, row + 5);
      file.writeUInt32BE(0, row + 9);
    }
    const reader = new WxapkgArtifactReader(await fixture(file));
    try {
      await expect(collectEntries(reader)).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
        readerLimit: {
          parameter: "artifact_limits.wxapkg.directory_bytes",
          effective_value: 64 * 1024 * 1024,
          unit: "bytes",
        },
      });
    } finally {
      await reader.close();
    }
  });

  it("charges overlapping readable members, not only their unique range", async () => {
    const size = 1024 * 1024;
    const members = Array.from({ length: 600 }, (_, index) => ({
      path: `alias-${String(index)}`,
      data: index === 0 ? Buffer.alloc(size, 0x61) : Buffer.alloc(0),
      size,
    }));
    const reader = new WxapkgArtifactReader(
      await fixture(buildWxapkg(members, { aliasOffsets: true })),
    );
    try {
      await expect(collectEntries(reader)).rejects.toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          // 500 times the encoded package size when no value is selected.
          effective_value: expect.any(Number),
          can_increase: true,
        },
      });
    } finally {
      await reader.close();
    }
  });

  it("types a short later row after an overstated first name consumes its bytes", async () => {
    const bytes = buildWxapkg([
      { path: "a".repeat(40), data: "x" },
      { path: "b", data: "y" },
    ]);
    // The first row's declared name consumes most of the second row. The
    // minimum total table-size check alone cannot establish each later row.
    bytes.writeUInt32BE(50, 18);
    // Keep the first member admissible at the position the parser reads after
    // the inflated name, so the failure must come from the short later row.
    const dataStart = 18 + bytes.readUInt32BE(5);
    bytes.writeUInt32BE(dataStart, 18 + 4 + 50);
    bytes.writeUInt32BE(1, 18 + 4 + 50 + 4);
    const reader = new WxapkgArtifactReader(await fixture(bytes));
    try {
      await expect(collectEntries(reader)).rejects.toMatchObject({
        reason: "truncated",
        message: expect.stringContaining("truncated"),
      });
    } finally {
      await reader.close();
    }
  });
});

describe("wxapkg pending read cancellation", () => {
  it("retains final source verification failure during cancellation", async () => {
    const reader = new WxapkgArtifactReader(
      await fixture(buildWxapkg([{ path: "x", data: "bytes" }])),
    );
    const [entry] = await collectEntries(reader);
    const reached = createDeferred<void>();
    const release = createDeferred<void>();
    const failure = new Error("final source verification failed");
    const controller = new AbortController();
    const read = ArtifactFileSource.prototype.read;
    let count = 0;
    const observer = vi
      .spyOn(ArtifactFileSource.prototype, "read")
      .mockImplementation(async function (this: ArtifactFileSource, signal) {
        if (++count === 2) {
          reached.resolve();
          await release.promise;
          throw failure;
        }
        return read.call(this, signal);
      });
    let consumed: Promise<Buffer> | undefined;
    try {
      consumed = buffer(await reader.open(entry!, controller.signal));
      await awaitAcknowledgement(
        reached.promise,
        consumed,
        "final verification",
      );
      controller.abort(new Error("caller cancelled"));
      release.resolve();
      await expect(consumed).rejects.toBe(failure);
    } finally {
      release.resolve();
      await consumed?.catch(() => undefined);
      observer.mockRestore();
      await reader.close();
    }
  });

  it("retains the member cancellation outcome after a pending read succeeds", async () => {
    const path = await fixture(buildWxapkg([{ path: "x", data: "bytes" }]));
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new WxapkgArtifactReader(path, admitted);
    const reached = createDeferred<void>();
    const release = createDeferred<void>();
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const nativeRead = admitted.handle.read.bind(admitted.handle);
    const [entry] = await collectEntries(reader);
    const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
      ...args: unknown[]
    ) => {
      reached.resolve();
      await release.promise;
      return Reflect.apply(nativeRead, admitted.handle, args);
    }) as typeof admitted.handle.read);
    let consumed: Promise<Buffer> | undefined;
    try {
      consumed = buffer(await reader.open(entry!, controller.signal));
      await awaitAcknowledgement(reached.promise, consumed, "member read");
      controller.abort(reason);
      release.resolve();
      await expect(consumed).rejects.toMatchObject({
        reason: "cancelled",
        message: "wxapkg member read cancelled",
        cause: reason,
      });
    } finally {
      release.resolve();
      await consumed?.catch(() => undefined);
      reads.mockRestore();
      await reader.close();
      await admitted.handle.close();
    }
  });
});

describe("wxapkg stream ownership", () => {
  it("joins an outstanding positional read before close completes", async () => {
    const path = await fixture(buildWxapkg([{ path: "x", data: "bytes" }]));
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new WxapkgArtifactReader(path, admitted);
    const reached = createDeferred<void>(),
      release = createDeferred<void>();
    const nativeRead = admitted.handle.read.bind(admitted.handle);
    const [entry] = await collectEntries(reader);
    const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
      ...args: unknown[]
    ) => {
      reached.resolve();
      await release.promise;
      return Reflect.apply(nativeRead, admitted.handle, args);
    }) as typeof admitted.handle.read);
    try {
      const stream = await reader.open(entry!);
      stream.read(0);
      await awaitAcknowledgement(
        reached.promise,
        once(stream, "close"),
        "positional member read",
      );
      let closed = false;
      const closing = reader.close().then(() => {
        closed = true;
      });
      await setImmediate();
      expect(closed).toBe(false);
      release.resolve();
      await closing;
      expect(stream.closed).toBe(true);
    } finally {
      release.resolve();
      await reader.close();
      reads.mockRestore();
      await admitted.handle.close();
    }
  });

  it("preserves cancellation inside a member read", async () => {
    const data = Buffer.alloc(256 * 1024, 0x61);
    const path = await fixture(buildWxapkg([{ path: "x", data }]));
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new WxapkgArtifactReader(path, admitted);
    const controller = new AbortController();
    const reason = new Error("cancel during member read");
    const nativeRead = admitted.handle.read.bind(admitted.handle);
    const [entry] = await collectEntries(reader);
    const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
      ...args: unknown[]
    ) => {
      const result = await Reflect.apply(nativeRead, admitted.handle, args);
      globalThis.setImmediate(() => {
        controller.abort(reason);
      });
      return result;
    }) as typeof admitted.handle.read);
    try {
      await expect(
        buffer(await reader.open(entry!, controller.signal)),
      ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    } finally {
      await reader.close();
      reads.mockRestore();
      await admitted.handle.close();
    }
  });
});

describe("wxapkg stream capacity and freshness", () => {
  it.each([
    { path: "x", data: "b" },
    { path: "empty.wxss", data: "" },
  ])("bounds repeated I/O operations for $path", async (member) => {
    const reader = new WxapkgArtifactReader(
      await fixture(buildWxapkg([member])),
    );
    try {
      const [entry] = await collectEntries(reader);
      await expect(
        (async () => {
          for (let index = 0; index < 5000; index++)
            await buffer(await reader.open(entry!));
        })(),
      ).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
        fixedAllowance: {
          name: "The wxapkg directory-and-chunk I/O work allowance",
          kind: "parser",
          // A one-member package admits the small-reader floor: 4 * 1024.
          limit: 4096,
          unit: "operations",
        },
      });
    } finally {
      await reader.close();
    }
  });
});

artifactPreparationRecoveryCases({
  image: () => buildWxapkg([{ path: "a", data: "x" }]),
  createReader: (path, admitted) => new WxapkgArtifactReader(path, admitted),
});

boundedArchiveStreamCases(
  buildWxapkg,
  (path, admitted) => new WxapkgArtifactReader(path, admitted),
);

it("reclaims idle member capacity when an earlier listener stops abort propagation", async () => {
  const reader = new WxapkgArtifactReader(
    await fixture(buildWxapkg([{ path: "x", data: "bytes" }])),
  );
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  try {
    const [entry] = await collectEntries(reader);
    const streams = [];
    for (let i = 0; i < 4; i++)
      streams.push(await reader.open(entry!, controller.signal));
    await expect(reader.open(entry!)).rejects.toMatchObject({
      boundary: "capacity",
    });
    const closed = streams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          stream.once("close", resolve);
        }),
    );
    controller.abort(new Error("caller stopped"));
    await Promise.all(closed);
    await expect(
      reader.open(entry!).then((stream) => text(stream)),
    ).resolves.toBe("bytes");
    for (const stream of streams)
      expect(stream.errored).toMatchObject({
        reason: "cancelled",
        cause: controller.signal.reason,
      });
  } finally {
    await reader.close();
  }
});
