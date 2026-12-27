import { expect, it } from "vitest";
import { createGoBinaryFixture } from "../../tests/fixtures/go/image.js";
import {
  elfFixture,
  peGpuFixture,
} from "../../tests/fixtures/gpu/codeObjects.js";
import { dxbcFixture } from "../domain/dxbc.fixture.js";
import { spirvFixture } from "../domain/spirv.fixture.js";
import { GpuInventory } from "./GpuInventory.js";
import { CONTAINER_SCAN_CHUNK_BYTES, GpuBufferSource } from "./GpuSource.js";

const inspect = async (
  bytes: Buffer,
  limits: { max_work_bytes?: number; max_parser_visits?: number } = {},
) => {
  const inventory = new GpuInventory({
    path: "/fixture",
    analysis: "inventory",
    ...limits,
  });
  const format = await inventory.inspect(new GpuBufferSource(bytes, null));
  return { inventory, format };
};

it("finds unaligned and split headers in PE read-only data and rejects invalid lookalikes", async () => {
  const badSpirv = spirvFixture(),
    badDxbc = dxbcFixture();
  badSpirv.writeUInt32LE(0, 12);
  badDxbc.writeUInt32LE(0xffffffff, 28);
  const shortDxbc = dxbcFixture().subarray(0, 32);
  const start = CONTAINER_SCAN_CHUNK_BYTES - 3;
  const bytes = peGpuFixture(
    Buffer.concat([
      Buffer.alloc(start),
      dxbcFixture(),
      spirvFixture("big"),
      badSpirv,
      badDxbc,
      shortDxbc,
    ]),
  );
  const section = 64 + 24 + 240;
  bytes.write(".rdata\0\0", section);
  bytes.writeUInt32LE(0x40000040, section + 36);
  const { inventory } = await inspect(bytes);
  expect(inventory.discovery).toBe("complete");
  expect(inventory.objects).toMatchObject([
    {
      kind: "dxbc-candidate",
      location: {
        section_name: ".rdata",
        section_index: 0,
        offset: 512 + start,
        size: 512,
      },
      metadata_location: { size: 32 },
    },
    {
      kind: "spirv-candidate",
      location: { section_name: ".rdata", offset: 1024 + start, size: 20 },
      decoded_size: null,
    },
  ]);
  expect(
    (await inspect(bytes, { max_work_bytes: 1024 })).inventory.discovery,
  ).toBe("partial");
  bytes.writeUInt32LE(0xc0000040, section + 36);
  expect((await inspect(bytes)).inventory.objects).toEqual([]);
});
it("charges rejected shader headers against the visit budget", async () => {
  const invalid = spirvFixture();
  invalid.writeUInt32LE(0, 4);
  const bytes = elfFixture(62, [
    {
      name: ".rodata",
      flags: 2n,
      bytes: Buffer.concat([invalid, spirvFixture()]),
    },
  ]);
  const { inventory } = await inspect(bytes, { max_parser_visits: 1 });
  expect(inventory.discovery).toBe("partial");
  expect(inventory.objects).toEqual([]);
  expect(inventory.limitations.at(-1)).toContain("max_parser_visits");
  expect(
    (await inspect(bytes, { max_parser_visits: 2 })).inventory.objects,
  ).toHaveLength(1);
});
it("scans ELF allocated read-only data and skips writable or executable sections", async () => {
  const bytes = elfFixture(62, [
    { name: ".rodata", flags: 2n, bytes: spirvFixture() },
    { name: ".data", flags: 3n, bytes: dxbcFixture() },
    { name: ".text", flags: 6n, bytes: dxbcFixture() },
  ]);
  const { inventory } = await inspect(bytes);
  expect(inventory.objects).toMatchObject([
    {
      kind: "spirv-candidate",
      location: {
        section_name: ".rodata",
        offset: bytes.indexOf(spirvFixture()),
      },
    },
  ]);
});
it("uses the thin Mach-O segment protections and section range", async () => {
  const { bytes, headerOffset } = createGoBinaryFixture({ format: "macho" });
  bytes.writeUInt32LE(1, 92);
  bytes.write("__const\0", 104);
  dxbcFixture().copy(bytes, headerOffset);
  const { inventory, format } = await inspect(bytes);
  expect(format).toBe("macho");
  expect(inventory.objects).toMatchObject([
    {
      kind: "dxbc-candidate",
      location: { section_name: "__const", offset: headerOffset },
    },
  ]);
  bytes.writeUInt32LE(3, 92);
  expect((await inspect(bytes)).inventory.objects).toEqual([]);
});
