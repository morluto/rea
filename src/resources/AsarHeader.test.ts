import type { FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { expect, it, vi } from "vitest";

import { asarHeaderBytes } from "../../tests/fixtures/asarHeader.js";
import {
  admitAsarHeader,
  readAsarHeader,
  createAsarHeaderSignatureProbe,
} from "./AsarHeader.js";

const makeArchive = (): Buffer => asarHeaderBytes(' \t\r\n{"files":{}} ');

const positionalHeader = (archive: Buffer, maxRead = archive.length) => {
  const read = vi.fn(
    async (
      target: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      const bytesRead = Math.min(maxRead, length, archive.length - position);
      archive.copy(target, offset, position, position + bytesRead);
      return { bytesRead, buffer: target };
    },
  );
  return {
    read,
    handle: {
      read: read as unknown as FileHandle["read"],
      stat: async () => ({ isFile: () => true, size: archive.length }) as Stats,
    },
  };
};

it("recognizes JSON whitespace before the object token and finalizes file extents", () => {
  const archive = makeArchive();
  const probe = createAsarHeaderSignatureProbe();
  probe.write(archive.subarray(0, 7));
  expect(probe.observation.state).toBe("pending");
  probe.write(archive.subarray(7, 21));
  expect(probe.observation.state).toBe("matched");
  const result = probe.finish(archive.length);
  expect(result).toMatchObject({
    state: "matched",
    extents: {
      archiveBytes: archive.length,
      headerBytes: archive.readUInt32LE(4),
      jsonBytes: archive.readUInt32LE(12),
    },
    signatureOffset: 20,
  });
});

it("reports a matched signature with an incomplete header as truncated", () => {
  const archive = makeArchive();
  const bytes = archive.subarray(0, archive.length - 1);
  const probe = createAsarHeaderSignatureProbe();
  expect(probe.write(bytes)).toMatchObject({ state: "matched" });
  expect(probe.finish(bytes.length)).toMatchObject({
    state: "truncated",
    extents: { archiveBytes: bytes.length },
  });
});

it("rejects a declared header that exceeds an archive before the object token is seen", () => {
  const archive = makeArchive();
  const probe = createAsarHeaderSignatureProbe();
  probe.write(archive.subarray(0, 16));
  expect(probe.finish(archive.length - 1)).toMatchObject({
    state: "rejected",
    reason: "archive-too-short",
  });
});

it("refuses a header that declares one member name twice", async () => {
  const archive = asarHeaderBytes(
    '{"files":{"a.js":{"size":10,"offset":"0"},"a.js":{"size":5,"offset":"10"}}}',
  );
  const { handle } = positionalHeader(archive);
  const extents = await admitAsarHeader(handle);
  await expect(readAsarHeader(handle, extents)).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringContaining('"a.js"'),
  });
});

it("keeps binary padding out of JSON decoding across short reads", async () => {
  const archive = asarHeaderBytes('{"files":{"�":{}}}', {
    padding: Buffer.from([0xff]),
  });
  const { handle, read } = positionalHeader(archive, 3);
  const extents = await admitAsarHeader(handle);
  expect(extents).toEqual({
    archiveBytes: archive.length,
    headerBytes: archive.readUInt32LE(4),
    jsonBytes: archive.readUInt32LE(12),
  });
  expect(
    read.mock.calls.map(([, offset, length, position]) => [
      offset,
      length,
      position,
    ]),
  ).toEqual([
    [0, 16, 0],
    [3, 13, 3],
    [6, 10, 6],
    [9, 7, 9],
    [12, 4, 12],
    [15, 1, 15],
  ]);
  await expect(readAsarHeader(handle, extents)).resolves.toEqual({
    header: { files: { "�": {} } },
    firstNonzeroPadding: undefined,
  });
  await expect(
    readAsarHeader(
      {
        read: (async (target: Buffer) => ({
          bytesRead: 0,
          buffer: target,
        })) as FileHandle["read"],
      },
      extents,
    ),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});

it("does not read packed bytes as padding when the declared header ends at the JSON", async () => {
  const bytes = asarHeaderBytes('{"files":{}} ');
  const length = bytes.readUInt32LE(12);
  bytes.writeUInt32LE(length + 8, 4);
  bytes.writeUInt32LE(length + 4, 8);
  bytes[16 + length] = 0xff;
  const { handle } = positionalHeader(bytes);
  const extents = await admitAsarHeader(handle);
  expect(
    (await readAsarHeader(handle, extents)).firstNonzeroPadding,
  ).toBeUndefined();
});
