import { describe, expect, it } from "vitest";
import { computeNvsItemHeaderCrc, espIdfCrc32 } from "./espNvsItemDecoder.js";
import { parseEspNvsPartition } from "./espNvsParser.js";
const initActivePage = (seqNo: number): Buffer => {
  const page = Buffer.alloc(4096, 0xff);
  page.writeUInt32LE(0xffff_fffe, 0);
  page.writeUInt32LE(seqNo, 4);
  page[8] = 0xfe;
  page.writeUInt32LE(espIdfCrc32(page.subarray(4, 28)), 28);
  return page;
};
const writeNamespaceSlot = (page: Buffer, name: string, nsId: number): void => {
  const slot = page.subarray(64, 96);
  slot.fill(0xff);
  slot[0] = 0;
  slot[1] = 0x01;
  slot[2] = 1;
  slot[3] = 0xff;
  Buffer.from(name, "utf8").copy(slot, 8, 0, 15);
  slot[24] = nsId;
  slot.writeUInt32LE(computeNvsItemHeaderCrc(slot), 4);
  page[32] = page[32]! & ~3;
};
describe("parseEspNvsPartition header reserved bytes", () => {
  it("does not decode an active page whose reserved header byte is not erased", async () => {
    const first = initActivePage(1);
    const second = initActivePage(2);
    second[12] = 0;
    writeNamespaceSlot(second, "hidden", 1);
    second.writeUInt32LE(espIdfCrc32(second.subarray(4, 28)), 28);
    const image = Buffer.concat([first, second]);
    const result = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/nvs-reserved-header.bin",
        sha256: "a".repeat(64),
        bytes: image.length,
      },
      partitionOffset: 0,
      sliceBytes: image,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.pages[1]).toMatchObject({ entries_decoded: false });
    expect(result.value.namespaces).toEqual([]);
    expect(result.value.undecoded_page_count).toBe(1);
    expect(result.value.coverage.status).toBe("partial");
    expect(result.value.anomalies.join("\n")).toContain(
      "reserved header byte at offset 12 is 0x00 instead of 0xff",
    );
  });
});
