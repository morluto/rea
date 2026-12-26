import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { espNvsReportSchema } from "./espNvs.js";
import { computeNvsItemHeaderCrc, espIdfCrc32 } from "./espNvsItemDecoder.js";
import { hasEspNvsHeader, parseEspNvsPartition } from "./espNvsParser.js";

const initActivePage = (seqNo: number, versionByte = 0xfe): Buffer => {
  const page = Buffer.alloc(4096, 0xff);
  page.writeUInt32LE(0xffff_fffe, 0); // ACTIVE
  page.writeUInt32LE(seqNo, 4);
  page[8] = versionByte;
  const hdrCrc = espIdfCrc32(page.subarray(4, 28));
  page.writeUInt32LE(hdrCrc, 28);
  return page;
};

const setBitmapWritten = (page: Buffer, slot: number, span = 1): void => {
  for (let i = 0; i < span; i += 1) {
    const idx = slot + i;
    const byteIdx = 32 + (idx >>> 2);
    const shift = (idx & 3) * 2;
    page[byteIdx] = page[byteIdx]! & ~(1 << shift);
  }
};

const writeKey = (slot32: Buffer, key: string): void => {
  slot32.fill(0, 8, 24);
  Buffer.from(key, "utf8").copy(slot32, 8, 0, 15);
};

const writeNamespaceSlot = (
  page: Buffer,
  slotIdx: number,
  name: string,
  nsId: number,
): void => {
  const off = 64 + slotIdx * 32;
  const s = page.subarray(off, off + 32);
  s.fill(0xff);
  s[0] = 0;
  s[1] = 0x01;
  s[2] = 1;
  s[3] = 0xff;
  writeKey(s, name);
  s[24] = nsId;
  s.writeUInt32LE(computeNvsItemHeaderCrc(s), 4);
  setBitmapWritten(page, slotIdx, 1);
};

const writeU32Slot = (options: {
  readonly page: Buffer;
  readonly slotIdx: number;
  readonly nsId: number;
  readonly key: string;
  readonly val: number;
}): void => {
  const { page, slotIdx, nsId, key, val } = options;
  const off = 64 + slotIdx * 32;
  const s = page.subarray(off, off + 32);
  s.fill(0xff);
  s[0] = nsId;
  s[1] = 0x04;
  s[2] = 1;
  s[3] = 0xff;
  writeKey(s, key);
  s.writeUInt32LE(val >>> 0, 24);
  s.writeUInt32LE(computeNvsItemHeaderCrc(s), 4);
  setBitmapWritten(page, slotIdx, 1);
};

const writeVarSlot = (options: {
  readonly page: Buffer;
  readonly slotIdx: number;
  readonly nsId: number;
  readonly typeCode: number;
  readonly chunkIndex: number;
  readonly key: string;
  readonly payload: Buffer;
}): number => {
  const { page, slotIdx, nsId, typeCode, chunkIndex, key, payload } = options;
  const dataSlots = Math.max(1, Math.ceil(payload.length / 32));
  const span = 1 + dataSlots;
  const off = 64 + slotIdx * 32;
  const s = page.subarray(off, off + 32);
  s.fill(0xff);
  s[0] = nsId;
  s[1] = typeCode;
  s[2] = span;
  s[3] = chunkIndex;
  writeKey(s, key);
  s.writeUInt16LE(payload.length, 24);
  s.writeUInt16LE(0xffff, 26);
  s.writeUInt32LE(espIdfCrc32(payload), 28);
  s.writeUInt32LE(computeNvsItemHeaderCrc(s), 4);
  payload.copy(page, off + 32);
  setBitmapWritten(page, slotIdx, span);
  return span;
};

describe("parseEspNvsPartition", () => {
  it("skips entries with non-erased reserved header bytes and retains healthy pages", async () => {
    const first = initActivePage(1);
    const second = initActivePage(2);
    const third = initActivePage(3);
    first.writeUInt32LE(0xffff_fffc, 0);
    second.writeUInt32LE(0xffff_fffc, 0);
    writeNamespaceSlot(first, 0, "first", 1);
    writeNamespaceSlot(second, 0, "middle", 2);
    writeNamespaceSlot(third, 0, "last", 3);
    const inspect = async () => {
      const sliceBytes = Buffer.concat([first, second, third]);
      const result = await parseEspNvsPartition({
        artifact: {
          path: "/tmp/nvs-reserved-header.bin",
          sha256: "a".repeat(64),
          bytes: sliceBytes.length,
        },
        partitionOffset: 0,
        sliceBytes,
      });
      if (!result.ok) throw result.error;
      return result.value;
    };

    const clean = await inspect();
    expect(clean.namespaces.map(({ name }) => name)).toEqual([
      "first",
      "middle",
      "last",
    ]);
    expect(clean.coverage.status).toBe("complete");

    second[12] = 0;
    second.writeUInt32LE(espIdfCrc32(second.subarray(4, 28)), 28);
    const changed = await inspect();
    expect(changed.namespaces.map(({ name }) => name)).toEqual([
      "first",
      "last",
    ]);
    expect(changed.pages[1]).toMatchObject({
      seq_no: 2,
      header_crc_valid: true,
      written_slot_count: 1,
      entries_decoded: false,
    });
    expect(changed.undecoded_page_count).toBe(1);
    expect(changed.coverage.status).toBe("partial");
    expect(changed.anomalies.join("\n")).toContain(
      "reserved header byte at offset 12 is 0x00 instead of 0xff",
    );
  });

  it("decodes namespaces, primitives, UTF-8 strings, and multi-chunk v2 blobs across pages", async () => {
    const p0 = initActivePage(1, 0xfe);
    writeNamespaceSlot(p0, 0, "wifi", 1);
    writeU32Slot({ page: p0, slotIdx: 1, nsId: 1, key: "channel", val: 6 });
    const ssidPayload = Buffer.from("factory-ap\0", "utf8");
    const used = writeVarSlot({
      page: p0,
      slotIdx: 2,
      nsId: 1,
      typeCode: 0x21,
      chunkIndex: 0xff,
      key: "ssid",
      payload: ssidPayload,
    });
    const chunk0 = Buffer.from("0123456789abcdef", "utf8");
    writeVarSlot({
      page: p0,
      slotIdx: 2 + used,
      nsId: 1,
      typeCode: 0x42,
      chunkIndex: 0,
      key: "cert_der",
      payload: chunk0,
    });

    const p1 = initActivePage(2, 0xfe);
    const chunk1 = Buffer.from("fedcba9876543210", "utf8");
    const c1Span = writeVarSlot({
      page: p1,
      slotIdx: 0,
      nsId: 1,
      typeCode: 0x42,
      chunkIndex: 1,
      key: "cert_der",
      payload: chunk1,
    });
    const idxOff = 64 + c1Span * 32;
    const idxSlot = p1.subarray(idxOff, idxOff + 32);
    idxSlot.fill(0xff);
    idxSlot[0] = 1;
    idxSlot[1] = 0x48;
    idxSlot[2] = 1;
    idxSlot[3] = 0xff;
    writeKey(idxSlot, "cert_der");
    idxSlot.writeUInt32LE(chunk0.length + chunk1.length, 24);
    idxSlot[28] = 2;
    idxSlot[29] = 0;
    idxSlot.writeUInt32LE(computeNvsItemHeaderCrc(idxSlot), 4);
    setBitmapWritten(p1, c1Span, 1);

    const p2 = Buffer.alloc(4096, 0xff); // EMPTY page
    const image = Buffer.concat([p0, p1, p2]);

    const res = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/nvs.bin",
        sha256: "a".repeat(64),
        bytes: image.length,
      },
      partitionOffset: 0,
      sliceBytes: image,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(espNvsReportSchema.safeParse(res.value).success).toBe(true);
    expect(res.value.coverage.status).toBe("complete");
    expect(res.value.namespaces).toEqual([
      { namespace_id: 1, name: "wifi", page_index: 0, entry_index: 0 },
    ]);
    expect(res.value.entries).toHaveLength(3);
    expect(res.value.entries[0]).toMatchObject({
      namespace: "wifi",
      key: "channel",
      data_type: "u32",
      value_integer: "6",
      crc_valid: true,
    });
    expect(res.value.entries[1]).toMatchObject({
      namespace: "wifi",
      key: "ssid",
      data_type: "sz",
      value_text: "factory-ap",
      crc_valid: true,
    });
    expect(res.value.entries[2]).toMatchObject({
      namespace: "wifi",
      key: "cert_der",
      data_type: "blob_v2",
      blob_size: 32,
      blob_preview_hex: Buffer.concat([chunk0, chunk1]).toString("hex"),
      completeness: "complete",
      crc_valid: true,
    });
  });

  it("does not decode a page whose header fails CRC32, as whole-flash encryption produces", async () => {
    const encrypted = Buffer.alloc(4096);
    for (let i = 0; i < encrypted.length; i += 1) {
      encrypted[i] = (i * 73 + 19) & 0xff;
    }
    const res = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/enc_nvs.bin",
        sha256: "b".repeat(64),
        bytes: 4096,
      },
      partitionOffset: 0,
      sliceBytes: encrypted,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.pages[0]).toMatchObject({
      state: "unknown",
      header_crc_valid: false,
      entries_decoded: false,
    });
    expect(res.value.undecoded_page_count).toBe(1);
    expect(res.value.coverage.status).toBe("partial");
  });

  it("recovers intact keys following an item header whose span byte was corrupted", async () => {
    const page = initActivePage(1, 0xfe);
    writeNamespaceSlot(page, 0, "wifi", 1);
    const used = writeVarSlot({
      page,
      slotIdx: 1,
      nsId: 1,
      typeCode: 0x21,
      chunkIndex: 0xff,
      key: "ssid",
      payload: Buffer.from("HelloWorld\0", "utf8"),
    });
    expect(used).toBe(2);
    writeU32Slot({ page, slotIdx: 3, nsId: 1, key: "channel", val: 11 });

    const damagedHeaderOffset = 64 + 1 * 32;
    page[damagedHeaderOffset + 2] = 66;

    const res = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/damaged_span.bin",
        sha256: "d".repeat(64),
        bytes: page.length,
      },
      partitionOffset: 0,
      sliceBytes: page,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(espNvsReportSchema.safeParse(res.value).success).toBe(true);
    expect(res.value.entries).toEqual([
      expect.objectContaining({
        namespace: "wifi",
        key: "channel",
        data_type: "u32",
        entry_index: 3,
        value_integer: "11",
        crc_valid: true,
      }),
    ]);
    expect(res.value.corrupt_entry_count).toBe(2);
    expect(res.value.anomalies).toHaveLength(2);
    expect(res.value.coverage.status).toBe("partial");
  });

  it("reassembles thousands of BLOB_IDX records declaring chunkCount = 255 in linear time", async () => {
    const pages: Buffer[] = [];
    const p0 = initActivePage(1, 0xfe);
    writeNamespaceSlot(p0, 0, "blobns", 1);
    let slotCursor = 1;
    let currentPage = p0;
    let seq = 1;
    for (let c = 0; c < 40; c += 1) {
      if (slotCursor + 2 > 126) {
        pages.push(currentPage);
        seq += 1;
        currentPage = initActivePage(seq, 0xfe);
        slotCursor = 0;
      }
      slotCursor += writeVarSlot({
        page: currentPage,
        slotIdx: slotCursor,
        nsId: 1,
        typeCode: 0x42,
        chunkIndex: c,
        key: `k${String(c % 4)}`,
        payload: Buffer.alloc(16, c),
      });
    }
    pages.push(currentPage);

    for (let p = 0; p < 62; p += 1) {
      seq += 1;
      const idxPage = initActivePage(seq, 0xfe);
      for (let slot = 0; slot < 126; slot += 1) {
        const off = 64 + slot * 32;
        const s = idxPage.subarray(off, off + 32);
        s.fill(0xff);
        s[0] = 1;
        s[1] = 0x48;
        s[2] = 1;
        s[3] = 0xff;
        writeKey(s, `k${String(slot % 8)}`);
        s.writeUInt32LE(4080, 24);
        s[28] = 255;
        s[29] = 0;
        s.writeUInt32LE(computeNvsItemHeaderCrc(s), 4);
      }
      setBitmapWritten(idxPage, 0, 126);
      pages.push(idxPage);
    }

    const image = Buffer.concat(pages);
    const started = performance.now();
    const res = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/crafted_blobs.bin",
        sha256: "e".repeat(64),
        bytes: image.length,
      },
      partitionOffset: 0,
      sliceBytes: image,
    });
    const elapsedMs = performance.now() - started;

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.entries).toHaveLength(62 * 126);
    expect(res.value.coverage.status).toBe("partial");
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("reports first-page truncation only when the available header supports it", async () => {
    const original = initActivePage(1);
    const parse = (
      sliceBytes: Buffer,
      bytes = sliceBytes.length,
      partitionBytes?: number,
    ) =>
      parseEspNvsPartition({
        artifact: {
          path: "short-nvs-page.bin",
          sha256: "a".repeat(64),
          bytes,
        },
        partitionOffset: 0,
        ...(partitionBytes === undefined ? {} : { partitionBytes }),
        sliceBytes,
      });
    for (const [availableBytes, requiredBytes, field] of [
      [20, 32, "page_header"],
      [31, 32, "page_header"],
      [64, 4096, "page"],
    ] as const) {
      const head = original.subarray(0, availableBytes);
      expect(hasEspNvsHeader(head, head.length)).toBe(false);
      const result = await parse(head);
      expect(result.ok ? null : result.error.failure).toMatchObject({
        kind: "truncated",
        format: "esp-nvs",
        offset: 0,
        field,
        extent: { availableBytes, requiredBytes },
      });
    }
    const invalid = Buffer.from(original.subarray(0, 64));
    invalid[28] = invalid[28]! ^ 1;
    for (const head of [Buffer.alloc(64), invalid, invalid.subarray(0, 31)]) {
      const result = await parse(head);
      expect(result.ok ? null : result.error.kind).toBe("malformed");
    }
    const bounded = await parse(original.subarray(0, 64), original.length);
    expect(bounded.ok ? null : bounded.error.kind).toBe("malformed");
    const selected = await parse(original.subarray(0, 64), 64, 4096);
    expect(selected.ok ? null : selected.error.failure).toMatchObject({
      kind: "malformed",
      detail: expect.stringContaining("Requested partition_bytes"),
    });
  });

  it("rejects an explicit partitionBytes selection that extends past the provided slice", async () => {
    const image = Buffer.concat([initActivePage(1), initActivePage(2)]);
    const res = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/short_nvs.bin",
        sha256: "f".repeat(64),
        bytes: image.length,
      },
      partitionOffset: 0,
      partitionBytes: 3 * 4096,
      sliceBytes: image,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("malformed");
    expect(res.error.message).toContain("partition_bytes (12288)");
  });

  const parse = async (image: Buffer) => {
    const res = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/nvs.bin",
        sha256: "c".repeat(64),
        bytes: image.length,
      },
      partitionOffset: 0,
      sliceBytes: image,
    });
    if (!res.ok) throw new Error(res.error.message);
    expect(espNvsReportSchema.safeParse(res.value).success).toBe(true);
    return res.value;
  };

  const blobIndex = (totalSize: number, chunkCount: number) => {
    const data = Buffer.alloc(8, 0xff);
    data.writeUInt32LE(totalSize, 0);
    data[4] = chunkCount;
    data[5] = 0;
    return data;
  };

  const writeRawSlot = (
    page: Buffer,
    slotIdx: number,
    fields: {
      readonly nsId: number;
      readonly typeCode: number;
      readonly span?: number;
      readonly chunkIndex?: number;
      readonly key: string;
      readonly data: Buffer;
    },
  ): void => {
    const off = 64 + slotIdx * 32;
    const s = page.subarray(off, off + 32);
    s.fill(0xff);
    s[0] = fields.nsId;
    s[1] = fields.typeCode;
    s[2] = fields.span ?? 1;
    s[3] = fields.chunkIndex ?? 0xff;
    writeKey(s, fields.key);
    fields.data.copy(s, 24, 0, 8);
    s.writeUInt32LE(computeNvsItemHeaderCrc(s), 4);
    setBitmapWritten(page, slotIdx, fields.span ?? 1);
  };

  it("decodes float and double items, which ESP-IDF stores as 0x24 and 0x28", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "cal", 1);
    const f = Buffer.alloc(8, 0xff);
    f.writeFloatLE(1.5, 0);
    writeRawSlot(page, 1, { nsId: 1, typeCode: 0x24, key: "gain", data: f });
    const d = Buffer.alloc(8);
    d.writeDoubleLE(-0.1, 0);
    writeRawSlot(page, 2, { nsId: 1, typeCode: 0x28, key: "offset", data: d });
    const u64 = Buffer.alloc(8);
    u64.writeBigUInt64LE(0xfedc_ba98_7654_3210n, 0);
    writeRawSlot(page, 3, {
      nsId: 1,
      typeCode: 0x08,
      key: "serial",
      data: u64,
    });
    const i64 = Buffer.alloc(8);
    i64.writeBigInt64LE(-9_007_199_254_740_993n, 0);
    writeRawSlot(page, 4, { nsId: 1, typeCode: 0x18, key: "delta", data: i64 });
    const report = await parse(page);
    expect(report.entries).toEqual([
      expect.objectContaining({
        key: "gain",
        data_type: "float",
        value_float: "1.5",
        value_integer: null,
      }),
      expect.objectContaining({
        key: "offset",
        data_type: "double",
        value_float: "-0.1",
      }),
      expect.objectContaining({
        key: "serial",
        data_type: "u64",
        value_integer: String(0xfedc_ba98_7654_3210n),
      }),
      expect.objectContaining({
        key: "delta",
        data_type: "i64",
        value_integer: "-9007199254740993",
      }),
    ]);
    expect(report.coverage.status).toBe("complete");
  });

  it("distinguishes ESP-IDF page states and does not decode a page firmware marked CORRUPT", async () => {
    const corrupt = initActivePage(3);
    writeNamespaceSlot(corrupt, 0, "wifi", 1);
    corrupt.writeUInt32LE(0xffff_fff0, 0);
    const freeing = initActivePage(4);
    freeing.writeUInt32LE(0xffff_fff8, 0);
    const report = await parse(Buffer.concat([corrupt, freeing]));
    expect(
      report.pages.map((page) => [page.state, page.entries_decoded]),
    ).toEqual([
      ["corrupt", false],
      ["freeing", true],
    ]);
    expect(report.namespaces).toEqual([]);
    expect(report.undecoded_page_count).toBe(1);
    expect(report.anomalies.join("\n")).toContain("firmware marked it CORRUPT");
  });

  it("reports a valid page whose every item header is unreadable as consistent with NVS encryption", async () => {
    const page = initActivePage(1);
    for (let i = 64; i < 64 + 3 * 32; i += 1) page[i] = (i * 151 + 7) & 0xff;
    setBitmapWritten(page, 0, 3);
    const report = await parse(page);
    expect(report.pages[0]).toMatchObject({
      state: "active",
      header_crc_valid: true,
      entries_decoded: true,
      inconsistent_item_count: 3,
    });
    expect(report.entries).toEqual([]);
    expect(report.anomalies.at(-1)).toContain(
      "consistent with an encrypted NVS partition",
    );
    expect(report.coverage.status).toBe("partial");
  });

  it("does not trust a CRC-valid header that breaks ESP-IDF's consistency rules", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "app", 1);
    const data = Buffer.alloc(8, 0xff);
    data.writeUInt16LE(10, 0);
    writeRawSlot(page, 1, {
      nsId: 1,
      typeCode: 0x21,
      span: 5,
      key: "name",
      data,
    });
    writeU32Slot({ page, slotIdx: 2, nsId: 1, key: "after", val: 7 });
    writeRawSlot(page, 6, {
      nsId: 1,
      typeCode: 0x99,
      key: "odd",
      data: Buffer.alloc(8),
    });
    const report = await parse(page);
    expect(report.entries.map((entry) => entry.key)).toEqual(["after"]);
    expect(report.pages[0]?.inconsistent_item_count).toBe(5);
    expect(report.anomalies.join("\n")).toMatch(
      /declares span 5 for 10 data bytes \(expected 2\)/u,
    );
    expect(report.anomalies.join("\n")).toContain(
      "unrecognized item type 0x99",
    );
  });

  it("marks older copies of a key superseded by a newer page or a later slot", async () => {
    const older = initActivePage(7);
    older.writeUInt32LE(0xffff_fff8, 0);
    writeNamespaceSlot(older, 0, "wifi", 1);
    writeU32Slot({ page: older, slotIdx: 1, nsId: 1, key: "channel", val: 1 });
    const newer = initActivePage(8);
    writeU32Slot({ page: newer, slotIdx: 0, nsId: 1, key: "channel", val: 6 });
    writeU32Slot({ page: newer, slotIdx: 1, nsId: 1, key: "power", val: 10 });
    writeU32Slot({ page: newer, slotIdx: 2, nsId: 1, key: "power", val: 20 });
    const report = await parse(Buffer.concat([older, newer]));
    expect(
      report.entries.map((entry) => [
        entry.key,
        entry.value_integer,
        entry.superseded,
      ]),
    ).toEqual([
      ["channel", "1", true],
      ["channel", "6", false],
      ["power", "10", true],
      ["power", "20", false],
    ]);
  });

  it("resolves namespace definitions by page sequence number and entry index rather than physical page order", async () => {
    const wrappedNewer = initActivePage(2);
    wrappedNewer.writeUInt32LE(0xffff_fffc, 0);
    writeNamespaceSlot(wrappedNewer, 0, "newer_ns", 1);
    writeU32Slot({
      page: wrappedNewer,
      slotIdx: 1,
      nsId: 1,
      key: "on_newer",
      val: 2,
    });
    const wrappedOlder = initActivePage(1);
    wrappedOlder.writeUInt32LE(0xffff_fff8, 0);
    writeNamespaceSlot(wrappedOlder, 0, "older_ns", 1);
    writeU32Slot({
      page: wrappedOlder,
      slotIdx: 1,
      nsId: 1,
      key: "on_older",
      val: 1,
    });
    const wrappedReport = await parse(
      Buffer.concat([wrappedNewer, wrappedOlder]),
    );
    expect(wrappedReport.namespaces).toEqual([
      { namespace_id: 1, name: "newer_ns", page_index: 0, entry_index: 0 },
    ]);
    expect(
      wrappedReport.entries.map((entry) => [
        entry.page_index,
        entry.key,
        entry.namespace,
      ]),
    ).toEqual([
      [0, "on_newer", "newer_ns"],
      [1, "on_older", "newer_ns"],
    ]);

    const sameSeqPage = initActivePage(5);
    writeNamespaceSlot(sameSeqPage, 0, "first_ns", 1);
    writeNamespaceSlot(sameSeqPage, 1, "second_ns", 1);
    writeU32Slot({
      page: sameSeqPage,
      slotIdx: 2,
      nsId: 1,
      key: "item",
      val: 3,
    });
    const sameSeqReport = await parse(sameSeqPage);
    expect(sameSeqReport.namespaces).toEqual([
      { namespace_id: 1, name: "second_ns", page_index: 0, entry_index: 1 },
    ]);
    expect(sameSeqReport.entries[0]?.namespace).toBe("second_ns");

    const ascOlder = initActivePage(0);
    ascOlder.writeUInt32LE(0xffff_fffc, 0);
    writeNamespaceSlot(ascOlder, 0, "zero_ns", 1);
    const ascNewer = initActivePage(1);
    writeNamespaceSlot(ascNewer, 0, "one_ns", 1);
    writeU32Slot({
      page: ascNewer,
      slotIdx: 1,
      nsId: 1,
      key: "item",
      val: 4,
    });
    const ascReport = await parse(Buffer.concat([ascOlder, ascNewer]));
    expect(ascReport.namespaces).toEqual([
      { namespace_id: 1, name: "one_ns", page_index: 1, entry_index: 0 },
    ]);
    expect(ascReport.entries[0]?.namespace).toBe("one_ns");

    const zeroHigherPhys = await parse(Buffer.concat([ascNewer, ascOlder]));
    expect(zeroHigherPhys.namespaces).toEqual([
      { namespace_id: 1, name: "one_ns", page_index: 0, entry_index: 0 },
    ]);

    const crossPageSameSeqA = initActivePage(5);
    crossPageSameSeqA.writeUInt32LE(0xffff_fffc, 0);
    writeNamespaceSlot(crossPageSameSeqA, 1, "p0_s1", 1);
    const crossPageSameSeqB = initActivePage(5);
    writeNamespaceSlot(crossPageSameSeqB, 0, "p1_s0", 1);
    const crossPageSameSeqReport = await parse(
      Buffer.concat([crossPageSameSeqA, crossPageSameSeqB]),
    );
    expect(crossPageSameSeqReport.namespaces).toEqual([
      { namespace_id: 1, name: "p0_s1", page_index: 0, entry_index: 1 },
    ]);

    const crossPageTieA = initActivePage(5);
    crossPageTieA.writeUInt32LE(0xffff_fffc, 0);
    writeNamespaceSlot(crossPageTieA, 0, "p0_tie", 1);
    const crossPageTieB = initActivePage(5);
    writeNamespaceSlot(crossPageTieB, 0, "p1_tie", 1);
    const crossPageTieReport = await parse(
      Buffer.concat([crossPageTieA, crossPageTieB]),
    );
    expect(crossPageTieReport.namespaces).toEqual([
      { namespace_id: 1, name: "p0_tie", page_index: 0, entry_index: 0 },
    ]);

    const unsortedNs = initActivePage(1);
    writeNamespaceSlot(unsortedNs, 0, "ns_two", 2);
    writeNamespaceSlot(unsortedNs, 1, "ns_one", 1);
    const unsortedReport = await parse(unsortedNs);
    expect(unsortedReport.namespaces.map((ns) => ns.namespace_id)).toEqual([
      1, 2,
    ]);
  });

  it.each([
    ["sz", 0x21, Buffer.from([0xc3, 0x28, 0x00])],
    ["blob_v1", 0x41, Buffer.from([0x41, 0x00, 0x42])],
  ] as const)(
    "keeps the complete payload bytes for %s",
    async (dataType, typeCode, payload) => {
      const page = initActivePage(1);
      writeNamespaceSlot(page, 0, "raw", 1);
      writeVarSlot({
        page,
        slotIdx: 1,
        nsId: 1,
        typeCode,
        chunkIndex: 0xff,
        key: "bin",
        payload,
      });
      const report = await parse(page);
      expect(report.entries[0]).toMatchObject({
        data_type: dataType,
        value_text: null,
        blob_size: 3,
        blob_preview_hex: payload.toString("hex"),
        blob_sha256: createHash("sha256").update(payload).digest("hex"),
      });
      expect(report.anomalies.join("\n").includes("not valid UTF-8")).toBe(
        dataType === "sz",
      );
    },
  );

  it("keeps UTF-8 and Latin-1 keys with identical display text separate in superseding and v2 blob reassembly", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "i18n", 1);

    const writeKeyBytesSlot = (
      slotIdx: number,
      fields: {
        readonly typeCode: number;
        readonly span: number;
        readonly chunkIndex: number;
        readonly keyBytes: readonly number[];
        readonly data8: Buffer;
        readonly payload?: Buffer;
      },
    ): void => {
      const off = 64 + slotIdx * 32;
      const s = page.subarray(off, off + 32);
      s.fill(0xff);
      s[0] = 1;
      s[1] = fields.typeCode;
      s[2] = fields.span;
      s[3] = fields.chunkIndex;
      s.fill(0, 8, 24);
      Buffer.from(fields.keyBytes).copy(s, 8);
      fields.data8.copy(s, 24, 0, 8);
      s.writeUInt32LE(computeNvsItemHeaderCrc(s), 4);
      if (fields.payload !== undefined) fields.payload.copy(page, off + 32);
      setBitmapWritten(page, slotIdx, fields.span);
    };

    const utf8Key = [0xc3, 0xa9, 0x00];
    const latin1Key = [0xe9, 0x00];

    const u32A = Buffer.alloc(8, 0xff);
    u32A.writeUInt32LE(100, 0);
    writeKeyBytesSlot(1, {
      typeCode: 0x04,
      span: 1,
      chunkIndex: 0xff,
      keyBytes: utf8Key,
      data8: u32A,
    });
    const u32B = Buffer.alloc(8, 0xff);
    u32B.writeUInt32LE(200, 0);
    writeKeyBytesSlot(2, {
      typeCode: 0x04,
      span: 1,
      chunkIndex: 0xff,
      keyBytes: latin1Key,
      data8: u32B,
    });

    const utf8Chunk = Buffer.from("utf8-blob", "utf8");
    const utf8ChunkData8 = Buffer.alloc(8, 0xff);
    utf8ChunkData8.writeUInt16LE(utf8Chunk.length, 0);
    utf8ChunkData8.writeUInt32LE(espIdfCrc32(utf8Chunk), 4);
    writeKeyBytesSlot(3, {
      typeCode: 0x42,
      span: 2,
      chunkIndex: 0,
      keyBytes: utf8Key,
      data8: utf8ChunkData8,
      payload: utf8Chunk,
    });

    const latin1Chunk = Buffer.from("latin1-blob", "utf8");
    const latin1ChunkData8 = Buffer.alloc(8, 0xff);
    latin1ChunkData8.writeUInt16LE(latin1Chunk.length, 0);
    latin1ChunkData8.writeUInt32LE(espIdfCrc32(latin1Chunk), 4);
    writeKeyBytesSlot(5, {
      typeCode: 0x42,
      span: 2,
      chunkIndex: 0,
      keyBytes: latin1Key,
      data8: latin1ChunkData8,
      payload: latin1Chunk,
    });

    writeKeyBytesSlot(7, {
      typeCode: 0x48,
      span: 1,
      chunkIndex: 0xff,
      keyBytes: utf8Key,
      data8: blobIndex(utf8Chunk.length, 1),
    });

    writeKeyBytesSlot(8, {
      typeCode: 0x48,
      span: 1,
      chunkIndex: 0xff,
      keyBytes: latin1Key,
      data8: blobIndex(latin1Chunk.length, 1),
    });

    const report = await parse(page);
    expect(report.entries).toEqual([
      expect.objectContaining({
        entry_index: 1,
        key: "é",
        data_type: "u32",
        value_integer: "100",
        superseded: false,
      }),
      expect.objectContaining({
        entry_index: 2,
        key: "é",
        data_type: "u32",
        value_integer: "200",
        superseded: false,
      }),
      expect.objectContaining({
        entry_index: 7,
        key: "é",
        data_type: "blob_v2",
        blob_preview_hex: utf8Chunk.toString("hex"),
        completeness: "complete",
        superseded: false,
      }),
      expect.objectContaining({
        entry_index: 8,
        key: "é",
        data_type: "blob_v2",
        blob_preview_hex: latin1Chunk.toString("hex"),
        completeness: "complete",
        superseded: false,
      }),
    ]);
  });

  it("rejects a multi-slot item whose continuation slot is not marked written and recovers later slots", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "wifi", 1);
    const payload = Buffer.from(`${"A".repeat(40)}\0`, "utf8");
    const span = writeVarSlot({
      page,
      slotIdx: 1,
      nsId: 1,
      typeCode: 0x21,
      chunkIndex: 0xff,
      key: "unfinished",
      payload,
    });
    expect(span).toBe(3);

    const slot2Byte = 32 + (2 >>> 2);
    const slot2Shift = (2 & 3) * 2;
    page[slot2Byte] = page[slot2Byte]! | (3 << slot2Shift);
    writeU32Slot({ page, slotIdx: 3, nsId: 1, key: "intact", val: 42 });

    const report = await parse(page);
    expect(report.entries).toEqual([
      expect.objectContaining({
        namespace: "wifi",
        key: "intact",
        entry_index: 3,
        data_type: "u32",
        value_integer: "42",
      }),
    ]);
    expect(report.corrupt_entry_count).toBe(1);
    expect(report.coverage.status).toBe("partial");
    expect(report.anomalies.join("\n")).toContain(
      "continuation slot 2 has bitmap state empty instead of written",
    );
  });

  it.each([
    [0, 0, "complete", "complete"],
    [0, 1, "missing_chunks", "partial"],
    [16, 0, "missing_chunks", "partial"],
    [16, 1, "missing_chunks", "partial"],
  ] as const)(
    "classifies a v2 blob with no data and an index declaring %i bytes in %i chunks",
    async (totalSize, chunkCount, expectedCompleteness, expectedCoverage) => {
      const page = initActivePage(1);
      writeNamespaceSlot(page, 0, "cfg", 1);
      writeRawSlot(page, 1, {
        nsId: 1,
        typeCode: 0x48,
        key: "empty_blob",
        data: blobIndex(totalSize, chunkCount),
      });
      const report = await parse(page);
      expect(report.entries).toMatchObject([
        {
          namespace: "cfg",
          key: "empty_blob",
          data_type: "blob_v2",
          blob_size: 0,
          blob_preview_hex: "",
          blob_sha256: createHash("sha256").digest("hex"),
          crc_valid: true,
          completeness: expectedCompleteness,
        },
      ]);
      expect(report.coverage.status).toBe(expectedCoverage);
    },
  );

  it("marks coverage partial when a bitmap slot is illegal", async () => {
    const illegalSlotPage = initActivePage(1);
    writeNamespaceSlot(illegalSlotPage, 0, "cfg", 1);
    writeU32Slot({
      page: illegalSlotPage,
      slotIdx: 1,
      nsId: 1,
      key: "ok",
      val: 1,
    });
    const shift = (2 & 3) * 2;
    illegalSlotPage[32] = illegalSlotPage[32]! & ~(2 << shift);
    const illegalReport = await parse(illegalSlotPage);
    expect(illegalReport.pages[0]?.illegal_slot_count).toBe(1);
    expect(illegalReport.coverage.status).toBe("partial");
  });

  it("reports an uninitialized page that still holds data", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "wifi", 1);
    const erased = Buffer.alloc(4096, 0xff);
    const clean = await parse(Buffer.concat([page, erased]));
    expect(clean.anomalies).toEqual([]);
    expect(clean.coverage.status).toBe("complete");

    const residue = Buffer.from(erased);
    residue.write("ssid", 64 + 32 + 8);
    const stale = await parse(Buffer.concat([page, residue]));
    expect(stale.pages[1]).toMatchObject({
      state: "empty",
      empty_slot_count: 126,
    });
    expect(stale.anomalies).toEqual([
      "Page 1 at offset 0x1000 is uninitialized but not erased: the first byte other than 0xff is at offset 0x1068, and its entry-state bitmap marks 0 slot(s) used.",
    ]);
    expect(stale.coverage.status).toBe("partial");

    const header = Buffer.from(erased);
    header[8] = 0xfe;
    expect((await parse(Buffer.concat([page, header]))).anomalies).toEqual([
      "Page 1 at offset 0x1000 is uninitialized but not erased: the first byte other than 0xff is at offset 0x1008, and its entry-state bitmap marks 0 slot(s) used.",
    ]);

    const marked = Buffer.from(erased);
    setBitmapWritten(marked, 0, 2);
    const dirty = await parse(Buffer.concat([page, marked]));
    expect(dirty.anomalies).toEqual([
      "Page 1 at offset 0x1000 is uninitialized but not erased: the first byte other than 0xff is at offset 0x1020, and its entry-state bitmap marks 2 slot(s) used.",
    ]);
    expect(dirty.coverage.status).toBe("partial");
  });

  it("reports data in slots marked empty but not in slots marked erased", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "wifi", 1);
    writeU32Slot({ page, slotIdx: 1, nsId: 1, key: "old", val: 7 });
    page[32] = page[32]! & ~(3 << 2);
    const erasedSlot = await parse(page);
    expect(erasedSlot.pages[0]?.erased_slot_count).toBe(1);
    expect(erasedSlot.anomalies).toEqual([]);
    expect(erasedSlot.coverage.status).toBe("complete");

    page[64 + 5 * 32 + 31] = 0;
    page.fill(0, 64 + 125 * 32);
    const interrupted = await parse(
      Buffer.concat([Buffer.alloc(4096, 0xff), page]),
    );
    expect(interrupted.anomalies).toEqual([
      "Page 1 at offset 0x1000 holds data in 2 slot(s) that its entry-state bitmap marks empty, the first at offset 0x10ff; those slots were not decoded.",
    ]);
    expect(interrupted.entries).toEqual([]);
    expect(interrupted.coverage.status).toBe("partial");
  });

  it("counts every unmarked data slot of a string whose write was interrupted", async () => {
    const page = initActivePage(1);
    writeNamespaceSlot(page, 0, "wifi", 1);
    const span = writeVarSlot({
      page,
      slotIdx: 1,
      nsId: 1,
      typeCode: 0x21,
      chunkIndex: 0xff,
      key: "note",
      payload: Buffer.from("A".repeat(80)),
    });
    expect(span).toBe(4);
    page[32] = page[32]! | 0xf0;
    page[33] = 0xff;

    const report = await parse(page);
    expect(report.pages[0]).toMatchObject({ empty_slot_count: 124 });
    expect(report.anomalies).toHaveLength(2);
    expect(report.anomalies[0]).toContain("continuation slot 2");
    expect(report.anomalies[1]).toBe(
      "Page 0 at offset 0x0 holds data in 3 slot(s) that its entry-state bitmap marks empty, the first at offset 0x80; those slots were not decoded.",
    );
    expect(report.coverage.status).toBe("partial");
  });

  it("yields cooperatively between page batches so scheduled cancellation aborts mid-decode", async () => {
    const pages = Array.from({ length: 48 }, (_, idx) =>
      initActivePage(idx + 1),
    );
    const image = Buffer.concat(pages);
    let aborted = false;
    let checkpoints = 0;
    void yieldTurn().then(() => {
      aborted = true;
    });

    await expect(
      parseEspNvsPartition({
        artifact: {
          path: "/tmp/large_nvs.bin",
          sha256: "9".repeat(64),
          bytes: image.length,
        },
        partitionOffset: 0,
        sliceBytes: image,
        onCheckpoint: () => {
          checkpoints += 1;
          if (aborted) throw new Error("cancelled-mid-decode");
        },
      }),
    ).rejects.toThrow("cancelled-mid-decode");
    expect(checkpoints).toBeGreaterThan(16);
    expect(checkpoints).toBeLessThan(48);
  });

  it("recognizes only page-aligned partitions with a valid ESP-IDF NVS page header", () => {
    const valid = initActivePage(1, 0xfe);
    expect(hasEspNvsHeader(valid, valid.length)).toBe(true);
    expect(hasEspNvsHeader(valid, valid.length + 16)).toBe(false);
    expect(hasEspNvsHeader(Buffer.alloc(4096, 0xff), 4096)).toBe(false);
    const badReserved = Buffer.from(valid);
    badReserved[12] = 0;
    badReserved.writeUInt32LE(espIdfCrc32(badReserved.subarray(4, 28)), 28);
    expect(hasEspNvsHeader(badReserved, 4096)).toBe(false);
  });

  it("keeps intact earlier settings active when a newer rewrite is damaged, skips unsupported page versions, handles copied BLOB_DATA chunks, and preserves -0 floats", async () => {
    const p0 = initActivePage(1, 0xfe);
    writeNamespaceSlot(p0, 0, "cfg", 1);
    const spanGood = writeVarSlot({
      page: p0,
      slotIdx: 1,
      nsId: 1,
      typeCode: 0x21,
      chunkIndex: 0xff,
      key: "host",
      payload: Buffer.from("good\0", "utf8"),
    });
    const fNegSlotOff = 64 + (1 + spanGood) * 32;
    const fNeg = p0.subarray(fNegSlotOff, fNegSlotOff + 32);
    fNeg.fill(0xff);
    fNeg[0] = 1;
    fNeg[1] = 0x24; // FLOAT
    fNeg[2] = 1;
    fNeg[3] = 0xff;
    writeKey(fNeg, "f_neg_zero");
    fNeg.writeFloatLE(-0, 24);
    fNeg.writeUInt32LE(computeNvsItemHeaderCrc(fNeg), 4);
    setBitmapWritten(p0, 1 + spanGood, 1);

    const dNegSlotOff = fNegSlotOff + 32;
    const dNeg = p0.subarray(dNegSlotOff, dNegSlotOff + 32);
    dNeg.fill(0xff);
    dNeg[0] = 1;
    dNeg[1] = 0x28; // DOUBLE
    dNeg[2] = 1;
    dNeg[3] = 0xff;
    writeKey(dNeg, "d_neg_zero");
    dNeg.writeDoubleLE(-0, 24);
    dNeg.writeUInt32LE(computeNvsItemHeaderCrc(dNeg), 4);
    setBitmapWritten(p0, 2 + spanGood, 1);

    const blobChunkPayload = Buffer.from("copied-chunk-bytes", "utf8");
    writeVarSlot({
      page: p0,
      slotIdx: 3 + spanGood,
      nsId: 1,
      typeCode: 0x42, // BLOB_DATA (older page-move copy)
      chunkIndex: 0,
      key: "moved_blob",
      payload: blobChunkPayload,
    });

    const p1 = initActivePage(2, 0xfe);
    const cSpan = writeVarSlot({
      page: p1,
      slotIdx: 0,
      nsId: 1,
      typeCode: 0x42,
      chunkIndex: 0,
      key: "moved_blob",
      payload: blobChunkPayload,
    });
    const idxOff = 64 + cSpan * 32;
    const idxSlot = p1.subarray(idxOff, idxOff + 32);
    idxSlot.fill(0xff);
    idxSlot[0] = 1;
    idxSlot[1] = 0x48; // BLOB_IDX
    idxSlot[2] = 1;
    idxSlot[3] = 0xff;
    writeKey(idxSlot, "moved_blob");
    idxSlot.writeUInt32LE(blobChunkPayload.length, 24);
    idxSlot[28] = 1;
    idxSlot[29] = 0;
    idxSlot.writeUInt32LE(computeNvsItemHeaderCrc(idxSlot), 4);
    setBitmapWritten(p1, cSpan, 1);

    const cleanMove = await parseEspNvsPartition({
      artifact: { path: "/tmp/move.bin", sha256: "a".repeat(64), bytes: 8192 },
      partitionOffset: 0,
      sliceBytes: Buffer.concat([p0, p1]),
    });
    expect(cleanMove.ok).toBe(true);
    if (!cleanMove.ok) return;
    expect(cleanMove.value.coverage.status).toBe("complete");
    expect(
      cleanMove.value.entries.filter((e) => e.data_type === "blob_data_orphan"),
    ).toHaveLength(0);
    expect(
      cleanMove.value.entries.find((e) => e.key === "f_neg_zero")?.value_float,
    ).toBe("-0");
    expect(
      cleanMove.value.entries.find((e) => e.key === "d_neg_zero")?.value_float,
    ).toBe("-0");

    const p2 = initActivePage(3, 0xfe);
    writeVarSlot({
      page: p2,
      slotIdx: 0,
      nsId: 1,
      typeCode: 0x21,
      chunkIndex: 0xff,
      key: "host",
      payload: Buffer.from("corrupt\0", "utf8"),
    });
    p2[64 + 32] = p2[64 + 32]! ^ 0xff;

    const p3 = initActivePage(4, 0xfd);

    const full = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/mixed.bin",
        sha256: "b".repeat(64),
        bytes: 16384,
      },
      partitionOffset: 0,
      sliceBytes: Buffer.concat([p0, p1, p2, p3]),
    });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(espNvsReportSchema.safeParse(full.value).success).toBe(true);
    expect(full.value.coverage.status).toBe("partial");
    expect(full.value.pages[3]?.format_version).toBe("unknown");
    expect(full.value.pages[3]?.entries_decoded).toBe(false);
    expect(full.value.undecoded_page_count).toBe(1);

    const hostEntries = full.value.entries.filter((e) => e.key === "host");
    expect(hostEntries).toHaveLength(2);
    expect(hostEntries[0]).toMatchObject({
      value_text: "good",
      completeness: "complete",
      superseded: false,
    });
    expect(hostEntries[1]).toMatchObject({
      completeness: "crc_mismatch",
      superseded: false,
    });
  });

  it("reports an older copy of a used blob chunk as a superseded copy", async () => {
    const chunk = Buffer.from("0123456789abcdef");
    const writeChunk = (page: Buffer, slot: number) =>
      writeVarSlot({
        page,
        slotIdx: slot,
        nsId: 1,
        typeCode: 0x42,
        chunkIndex: 0,
        key: "cert",
        payload: chunk,
      });
    const older = initActivePage(5);
    older.writeUInt32LE(0xffff_fff8, 0);
    writeNamespaceSlot(older, 0, "tls", 1);
    writeChunk(older, 1);
    const newer = initActivePage(6);
    writeChunk(newer, 0);
    writeRawSlot(newer, 2, {
      nsId: 1,
      typeCode: 0x48,
      key: "cert",
      data: blobIndex(chunk.length, 1),
    });
    const report = await parse(Buffer.concat([older, newer]));
    expect(
      report.entries.map((entry) => [
        entry.data_type,
        entry.page_index,
        entry.completeness,
        entry.superseded,
      ]),
    ).toEqual([
      ["blob_data_copy", 0, "complete", true],
      ["blob_v2", 1, "complete", false],
    ]);
    expect(report.coverage.status).toBe("complete");
  });

  it("keeps an intact older blob chunk unsuperseded when the newer chunk copy fails CRC", async () => {
    const chunk = Buffer.from("0123456789abcdef");
    const older = initActivePage(5);
    older.writeUInt32LE(0xffff_fff8, 0);
    writeNamespaceSlot(older, 0, "tls", 1);
    writeVarSlot({
      page: older,
      slotIdx: 1,
      nsId: 1,
      typeCode: 0x42,
      chunkIndex: 0,
      key: "cert",
      payload: chunk,
    });
    const newer = initActivePage(6);
    writeVarSlot({
      page: newer,
      slotIdx: 0,
      nsId: 1,
      typeCode: 0x42,
      chunkIndex: 0,
      key: "cert",
      payload: chunk,
    });
    newer[64 + 32] = newer[64 + 32]! ^ 0xff;
    writeRawSlot(newer, 2, {
      nsId: 1,
      typeCode: 0x48,
      key: "cert",
      data: blobIndex(chunk.length, 1),
    });
    const report = await parse(Buffer.concat([older, newer]));
    expect(
      report.entries.map((entry) => [
        entry.data_type,
        entry.page_index,
        entry.completeness,
        entry.superseded,
      ]),
    ).toEqual([
      ["blob_data_copy", 0, "complete", false],
      ["blob_v2", 1, "crc_mismatch", false],
    ]);
    expect(report.coverage.status).toBe("partial");
  });

  it("refuses dense NVS representations before unchecked entry or anomaly growth exceeds max_decoded_bytes", async () => {
    const dense = initActivePage(1, 0xfe);
    writeNamespaceSlot(dense, 0, "cfg", 1);
    for (let slot = 1; slot < 64; slot += 1) {
      writeU32Slot({
        page: dense,
        slotIdx: slot,
        nsId: 1,
        key: `k_${String(slot)}`,
        val: slot,
      });
    }
    const refused = await parseEspNvsPartition({
      artifact: {
        path: "/tmp/dense.bin",
        sha256: "e".repeat(64),
        bytes: dense.length,
      },
      partitionOffset: 0,
      sliceBytes: dense,
      maxDecodedBytes: 4096,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.failure.kind === "limit") {
      expect(refused.error.failure.limit).toEqual({
        name: "max_decoded_bytes",
        maximum: 4096,
      });
    }
  });
});

it("charges the retained longer namespace name against max_decoded_bytes", async () => {
  const page = initActivePage(1);
  writeNamespaceSlot(page, 0, "a", 1);
  writeNamespaceSlot(page, 1, "newer_namespace", 1);
  const input = {
    artifact: {
      path: "/test/nvs.bin",
      sha256: "e".repeat(64),
      bytes: page.length,
    },
    partitionOffset: 0,
    sliceBytes: page,
  };
  const shortLimit = await parseEspNvsPartition({
    ...input,
    maxDecodedBytes: 386,
  });
  expect(shortLimit).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: { name: "max_decoded_bytes", maximum: 386 },
      },
    },
  });
  const enough = await parseEspNvsPartition({ ...input, maxDecodedBytes: 414 });
  expect(enough).toMatchObject({
    ok: true,
    value: { namespaces: [{ namespace_id: 1, name: "newer_namespace" }] },
  });
});

it("reclaims the previous namespace name's charge when its replacement is shorter", async () => {
  const page = initActivePage(1);
  writeNamespaceSlot(page, 0, "older_namespace", 1);
  writeNamespaceSlot(page, 1, "a", 1);
  writeNamespaceSlot(page, 2, "b", 2);
  await expect(
    parseEspNvsPartition({
      artifact: {
        path: "/test/nvs.bin",
        sha256: "e".repeat(64),
        bytes: page.length,
      },
      partitionOffset: 0,
      sliceBytes: page,
      maxDecodedBytes: 516,
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      namespaces: [
        { namespace_id: 1, name: "a" },
        { namespace_id: 2, name: "b" },
      ],
    },
  });
});
