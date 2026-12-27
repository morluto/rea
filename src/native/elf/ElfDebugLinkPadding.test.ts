import { expect, it } from "vitest";

import {
  elfDebugLinkSchema,
  inspectElfDebugLinkInputSchema,
} from "../../domain/native/elfDebugLink.js";
import { parseElfDebugLinkFromHandle } from "./ElfDebugLink.js";
import { elfDebugLinkFixture } from "./ElfDebugLink.fixture.js";
import { elfFixtureByteSource } from "./ElfByteSource.fixture.js";

const artifactPath = "/artifacts/prog";
const digest = "ab".repeat(32);

const parse = async (debuglink: Buffer) => {
  const bytes = elfDebugLinkFixture({ debuglink });
  return elfDebugLinkSchema.parse(
    await parseElfDebugLinkFromHandle(
      elfFixtureByteSource(bytes),
      { path: artifactPath, sha256: digest, bytes: bytes.length },
      inspectElfDebugLinkInputSchema.parse({ path: artifactPath }),
    ),
  );
};

it("keeps the filename and CRC when the debuglink name padding is nonzero", async () => {
  const encoded = Buffer.from("prog.debug\0", "latin1");
  const crcOffset = (encoded.length + 3) & ~3;
  expect(crcOffset - encoded.length).toBeGreaterThan(0);
  const debuglink = Buffer.alloc(crcOffset + 4);
  encoded.copy(debuglink, 0);
  debuglink[crcOffset - 1] = 0x41;
  debuglink.writeUInt32LE(0x12345678, crcOffset);
  const report = await parse(debuglink);
  expect(report.debuglink).toMatchObject({
    status: "present",
    reason: null,
    filename: { text: "prog.debug" },
    crc32_hex: "12345678",
  });
});

it.each([
  ["truncated padding", Buffer.from("a\0\0", "latin1")],
  ["truncated CRC", Buffer.from("abc\0\0\0", "latin1")],
])("keeps %s malformed", async (_label, debuglink) => {
  expect((await parse(debuglink)).debuglink).toMatchObject({
    status: "malformed",
    reason: "debuglink_truncated",
    filename: null,
    crc32_hex: null,
  });
});

it("keeps zero padding and an already aligned name present", async () => {
  const aligned = Buffer.from("abc\0", "latin1");
  expect(aligned.length % 4).toBe(0);
  const alignedLink = Buffer.alloc(aligned.length + 4);
  aligned.copy(alignedLink, 0);
  alignedLink.writeUInt32LE(0x12345678, aligned.length);
  expect((await parse(alignedLink)).debuglink).toMatchObject({
    status: "present",
    reason: null,
    filename: { text: "abc" },
  });

  const padded = Buffer.from("prog.debug\0", "latin1");
  const offset = (padded.length + 3) & ~3;
  const zeroLink = Buffer.alloc(offset + 4);
  padded.copy(zeroLink, 0);
  zeroLink.writeUInt32LE(0x12345678, offset);
  expect((await parse(zeroLink)).debuglink).toMatchObject({
    status: "present",
    reason: null,
  });
});
