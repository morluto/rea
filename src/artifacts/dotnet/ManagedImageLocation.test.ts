import { expect, it } from "vitest";
import {
  buildManagedPeFixture,
  buildNativePeFixture,
} from "../../dotnet/ManagedPe.fixture.js";
import { locateManagedImage } from "./ManagedImageLocation.js";

const locate = (bytes: Buffer) =>
  locateManagedImage(
    async (offset, length) =>
      bytes.subarray(offset, Math.min(bytes.length, offset + length)),
    bytes.length,
  );

/** The fixture's CLI header: size 72, runtime 2.5, metadata at RVA 0x2100. */
const cliHeader = (bytes: Buffer): number =>
  bytes.indexOf(Buffer.of(72, 0, 0, 0, 2, 0, 5, 0, 0, 0x21, 0, 0));

it("locates the metadata and the Resources directory from the headers", async () => {
  const data = Buffer.from("embedded-bytes");
  const bytes = buildManagedPeFixture({ resourceData: data });
  const result = await locate(bytes);
  if (result.state !== "located") throw new Error(result.state);
  const { metadata, resources } = result.location;
  expect(bytes.toString("latin1", metadata.offset, metadata.offset + 4)).toBe(
    "BSJB",
  );
  expect(resources?.size).toBe(4 + data.length);
  expect(bytes.readUInt32LE(resources!.offset)).toBe(data.length);
  expect(
    bytes
      .subarray(resources!.offset + 4, resources!.offset + 4 + data.length)
      .equals(data),
  ).toBe(true);
});

it("reports no Resources directory when the CLI header declares none", async () => {
  const bytes = buildManagedPeFixture();
  const cli = cliHeader(bytes);
  bytes.writeUInt32LE(0, cli + 24);
  bytes.writeUInt32LE(0, cli + 28);
  expect(await locate(bytes)).toMatchObject({
    state: "located",
    location: { resources: null },
  });
});

it("treats native PEs and other bytes as absent", async () => {
  expect(await locate(buildNativePeFixture())).toEqual({ state: "absent" });
  expect(await locate(Buffer.alloc(256))).toEqual({ state: "absent" });
  expect(await locate(Buffer.from("MZ"))).toEqual({ state: "absent" });
});

it("rejects a Resources directory that maps outside the image", async () => {
  const bytes = buildManagedPeFixture();
  bytes.writeUInt32LE(0x7fff_0000, cliHeader(bytes) + 24);
  expect(await locate(bytes)).toEqual({
    state: "malformed",
    reason: "The CLI Resources directory cannot be mapped",
  });
});

it("rejects an unmappable metadata directory", async () => {
  const bytes = buildManagedPeFixture();
  bytes.writeUInt32LE(0x7fff_0000, cliHeader(bytes) + 8);
  expect(await locate(bytes)).toMatchObject({ state: "malformed" });
});

it("rejects a Resources directory past the end of the file", async () => {
  const bytes = buildManagedPeFixture();
  const located = await locate(bytes);
  if (located.state !== "located") throw new Error(located.state);
  const end = located.location.resources!.offset + 2;
  expect(await locate(bytes.subarray(0, end))).toEqual({
    state: "malformed",
    reason: "The CLI Resources directory cannot be mapped",
  });
});

it("rejects a CLI header that declares or holds fewer than 72 bytes", async () => {
  const short = buildManagedPeFixture();
  short.writeUInt32LE(48, cliHeader(short));
  expect(await locate(short)).toEqual({
    state: "malformed",
    reason: "The CLI header is truncated",
  });
  const bytes = buildManagedPeFixture();
  const cut = bytes.subarray(0, cliHeader(bytes) + 40);
  expect(await locate(cut)).toMatchObject({ state: "malformed" });
});

it("requires the header's whole declared size inside the file", async () => {
  const bytes = buildManagedPeFixture();
  const cli = cliHeader(bytes);
  // PE32 data directory 14 (CLI header) holds its RVA and size.
  const directory = bytes.readUInt32LE(0x3c) + 24 + 96 + 14 * 8;
  bytes.writeUInt32LE(96, directory + 4);
  bytes.writeUInt32LE(96, cli);
  expect(await locate(bytes)).toMatchObject({ state: "located" });
  expect(await locate(bytes.subarray(0, cli + 80))).toEqual({
    state: "malformed",
    reason: "The CLI header is truncated",
  });
});
