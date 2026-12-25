import { createHash } from "node:crypto";
import { setImmediate } from "node:timers";
import { describe, expect, it } from "vitest";
import { inspectWindowsMinidumpInputSchema } from "../../domain/native/windowsMinidump.js";
import { parseWindowsMinidump } from "./WindowsMinidumpParser.js";
import {
  separateStackMinidumpFixture,
  windowsMinidumpFixture,
} from "./WindowsMinidump.fixture.js";

const PATH = "/fixtures/recorded.dmp";
const parse = (bytes: Buffer, signal?: AbortSignal, maxEntries?: number) =>
  parseWindowsMinidump(
    bytes,
    {
      path: PATH,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    inspectWindowsMinidumpInputSchema.parse({
      path: PATH,
      max_entries: maxEntries,
    }),
    signal,
  );

const singleStreamDump = (
  type: number,
  body: Buffer,
  tail = Buffer.alloc(0),
) => {
  const directoryRva = 32;
  const bodyRva = directoryRva + 12;
  const bytes = Buffer.concat([Buffer.alloc(bodyRva), body, tail]);
  bytes.writeUInt32LE(0x504d444d, 0);
  bytes.writeUInt32LE(0xa793, 4);
  bytes.writeUInt32LE(1, 8);
  bytes.writeUInt32LE(directoryRva, 12);
  bytes.writeUInt32LE(type, directoryRva);
  bytes.writeUInt32LE(body.length, directoryRva + 4);
  bytes.writeUInt32LE(bodyRva, directoryRva + 8);
  return { bytes, tailRva: bodyRva + body.length };
};

describe("minidump review regressions", () => {
  it("caps cumulative module-name decoding before allocating strings", async () => {
    const count = 300;
    const nameBytes = 65534;
    const body = Buffer.alloc(4 + count * 108);
    body.writeUInt32LE(count, 0);
    const name = Buffer.alloc(4 + nameBytes, 0x41);
    name.writeUInt32LE(nameBytes, 0);
    const { bytes, tailRva } = singleStreamDump(4, body, name);
    for (let index = 0; index < count; index++)
      bytes.writeUInt32LE(tailRva, 32 + 12 + 4 + index * 108 + 20);
    await expect(parse(bytes)).rejects.toMatchObject({
      kind: "limit",
      message: expect.stringMatching(/decoding budget/),
    });
  });

  it("rejects a thread stack that partially overlaps listed memory", async () => {
    const { bytes, streams, stackRva } = windowsMinidumpFixture();
    bytes.writeUInt32LE(stackRva + 2, streams.get(3)!.offset + 4 + 36);
    await expect(parse(bytes)).rejects.toMatchObject({
      kind: "malformed",
      message: expect.stringMatching(/Overlapping .*stack/),
    });
  });

  it("locates a stack without a file offset inside the memory range that holds it", async () => {
    const { bytes, memory64Rva } = separateStackMinidumpFixture(0x10003n, 10);
    const result = await parse(bytes);
    expect(result.threads[0]!.stack).toEqual({
      start_address: "0x10003",
      declared_bytes: 10,
      location: { offset: memory64Rva + 3, bytes: 10 },
    });
    expect(result.limitations).toContain(
      "1 thread stack(s) record no file offset; their locations are derived from the recorded memory ranges that hold their addresses.",
    );
  });

  it("locates stacks listed in any address order, from the first byte of a range", async () => {
    const { bytes, directoryRva, stackRva, memory64Rva } =
      windowsMinidumpFixture();
    const list = Buffer.alloc(4 + 2 * 48);
    list.writeUInt32LE(2, 0);
    for (const [index, address] of [0x7ffe0000n, 0x10000n].entries()) {
      list.writeBigUInt64LE(address, 4 + index * 48 + 24);
      list.writeUInt32LE(8, 4 + index * 48 + 32);
    }
    const threadEntry = directoryRva + 12;
    bytes.writeUInt32LE(list.length, threadEntry + 4);
    bytes.writeUInt32LE(bytes.length, threadEntry + 8);
    const result = await parse(Buffer.concat([bytes, list]));
    expect(result.threads.map(({ stack }) => stack.location)).toEqual([
      { offset: stackRva, bytes: 8 },
      { offset: memory64Rva, bytes: 8 },
    ]);
  });

  it("keeps an empty stack without a file offset at its recorded location", async () => {
    const result = await parse(separateStackMinidumpFixture(0x10003n, 0).bytes);
    expect(result.threads[0]!.stack.location).toEqual({ offset: 0, bytes: 0 });
    expect(result.limitations.join(" ")).not.toContain("no file offset");
  });

  it("uses the only range that covers the entire stack when ranges overlap", async () => {
    const { bytes, stackRva } = separateStackMinidumpFixture(
      0x7ffe0004n,
      16,
      0x7ffe0002n,
    );
    const result = await parse(bytes);
    expect(result.threads[0]!.stack.location).toEqual({
      offset: stackRva + 4,
      bytes: 16,
    });
  });

  it.each([0x7ffe0000n, 0x7ffe0002n])(
    "leaves conflicting stack file locations unknown",
    async (memory64Address) => {
      const { bytes } = separateStackMinidumpFixture(
        0x7ffe0004n,
        8,
        memory64Address,
      );
      const result = await parse(bytes);
      expect(result.threads[0]!.stack).toEqual({
        start_address: "0x7ffe0004",
        declared_bytes: 8,
        location: null,
      });
      expect(result.limitations).toContain(
        "1 thread stack(s) record no file offset, and the covering memory ranges disagree about their file location; their location is null.",
      );
    },
  );

  it("locates a separate stack when both memory lists identify the same bytes", async () => {
    const { bytes, streams, stackRva } = separateStackMinidumpFixture(
      0x7ffe0004n,
      8,
      0x7ffe0000n,
    );
    const memory64 = streams.get(9)!.offset;
    bytes.writeBigUInt64LE(BigInt(stackRva), memory64 + 8);
    const stackBytes = bytes.readUInt32LE(streams.get(5)!.offset + 12);
    bytes.writeBigUInt64LE(BigInt(stackBytes), memory64 + 24);
    const result = await parse(bytes);
    expect(result.threads[0]!.stack).toEqual({
      start_address: "0x7ffe0004",
      declared_bytes: 8,
      location: { offset: stackRva + 4, bytes: 8 },
    });
  });

  it.each([
    ["starts before every range", 0xffffn, 4],
    ["ends one byte after its range", 0x10003n, 11],
    ["is larger than the file", 0x10003n, 0x7fffffff],
  ])(
    "leaves a stack without a file offset unlocated when it %s",
    async (_case, startAddress, stackBytes) => {
      const result = await parse(
        separateStackMinidumpFixture(startAddress, stackBytes).bytes,
      );
      expect(result.threads[0]!.stack).toEqual({
        start_address: "0x" + startAddress.toString(16),
        declared_bytes: stackBytes,
        location: null,
      });
      expect(result.limitations).toContain(
        "1 thread stack(s) record no file offset, and no single recorded memory range holds all of their bytes; their location is null.",
      );
    },
  );

  it("keeps two stacks without file offsets from counting as overlapping", async () => {
    const thread = Buffer.alloc(48);
    thread.writeBigUInt64LE(0x5000n, 24);
    thread.writeUInt32LE(16, 32);
    const count = Buffer.alloc(4);
    count.writeUInt32LE(2, 0);
    const { bytes } = singleStreamDump(
      3,
      Buffer.concat([count, thread, thread]),
    );
    const result = await parse(bytes);
    expect(result.threads.map(({ stack }) => stack.location)).toEqual([
      null,
      null,
    ]);
    expect(result.limitations.join(" ")).toMatch(/^.*2 thread stack\(s\)/);
  });

  it("still accepts a stack identical to its memory-list alias", async () => {
    const { bytes } = windowsMinidumpFixture();
    expect((await parse(bytes)).coverage.status).toBe("complete");
  });

  it("rejects exception records declaring more than 15 parameters", async () => {
    const { bytes, streams } = windowsMinidumpFixture();
    bytes.writeUInt32LE(16, streams.get(6)!.offset + 32);
    await expect(parse(bytes)).rejects.toMatchObject({
      kind: "malformed",
      message: expect.stringMatching(/at most 15/),
    });
  });

  it("counts decoded context register rows against the inventory budget", async () => {
    const { bytes } = windowsMinidumpFixture();
    await expect(parse(bytes, undefined, 16)).rejects.toMatchObject({
      kind: "limit",
      failure: { limit: { name: "max_entries" } },
    });
  });

  it("observes cancellation while walking a large descriptor list", async () => {
    const count = 3000;
    const body = Buffer.alloc(4 + count * 16);
    body.writeUInt32LE(count, 0);
    const { bytes } = singleStreamDump(5, body);
    const controller = new AbortController();
    const reason = new Error("cancelled while parsing the inventory");
    setImmediate(() => setImmediate(() => controller.abort(reason)));
    await expect(parse(bytes, controller.signal)).rejects.toBe(reason);
  });
});
