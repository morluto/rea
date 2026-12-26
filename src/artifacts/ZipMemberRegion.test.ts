import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { ArtifactFileSource } from "../resources/ArtifactFileSource.js";
import type { ArtifactReaderTraversal } from "../resources/ArtifactReader.js";
import { scanReader } from "./inventory/scanReader.js";
import {
  accountZipMemberRegion,
  type ZipLocalRecord,
} from "../domain/zip/zipMemberRegion.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  accountZipTailRegion,
  readZipTailBoundaries,
} from "../domain/zip/zipTailRegion.js";
import { ZipArtifactReader, zipMemberCoverage } from "../resources/index.js";

interface Member {
  readonly name: string;
  readonly data: Buffer;
  readonly listed: boolean;
}

const member = (name: string, listed = true): Member => ({
  name,
  data: Buffer.from(`${name} bytes`),
  listed,
});

const localEntry = ({ name, data }: Member, flags = 0): Buffer => {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt32LE(crc32(data), 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  return Buffer.concat([header, Buffer.from(name), data]);
};

const centralRecord = ({ name, data }: Member, offset: number): Buffer => {
  const record = Buffer.alloc(46);
  record.writeUInt32LE(0x02014b50, 0);
  record.writeUInt16LE(20, 4);
  record.writeUInt16LE(20, 6);
  record.writeUInt32LE(crc32(data), 16);
  record.writeUInt32LE(data.length, 20);
  record.writeUInt32LE(data.length, 24);
  record.writeUInt16LE(Buffer.byteLength(name), 28);
  record.writeUInt32LE(offset, 42);
  return Buffer.concat([record, Buffer.from(name)]);
};

const zip = (
  members: readonly Member[],
  options: {
    prefix?: Buffer;
    gap?: Buffer;
    trailingRecords?: boolean;
    afterDirectory?: Buffer;
    afterEnd?: Buffer;
    comment?: Buffer;
    directorySize?: number;
  } = {},
): Buffer => {
  const prefix = options.prefix ?? Buffer.alloc(0);
  const locals: Buffer[] = [prefix];
  const listed: Buffer[] = [];
  const trailing: Buffer[] = [];
  let offset = prefix.length;
  for (const item of members) {
    const local = localEntry(item);
    if (item.listed) listed.push(centralRecord(item, offset));
    else if (options.trailingRecords === true)
      trailing.push(centralRecord(item, offset));
    locals.push(local);
    offset += local.length;
  }
  if (options.gap !== undefined) {
    locals.push(options.gap);
    offset += options.gap.length;
  }
  const directory = Buffer.concat([...listed, ...trailing]);
  const comment = options.comment ?? Buffer.alloc(0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(listed.length, 8);
  end.writeUInt16LE(listed.length, 10);
  end.writeUInt32LE(options.directorySize ?? directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([
    ...locals,
    directory,
    options.afterDirectory ?? Buffer.alloc(0),
    end,
    comment,
    options.afterEnd ?? Buffer.alloc(0),
  ]);
};

const zip64Tail = (
  bytes: Buffer,
  options: {
    sentinel?: boolean;
    gapBeforeRecord?: Buffer;
    gapBeforeLocator?: Buffer;
    gapBeforeEnd?: Buffer;
    extensionBytes?: number;
  } = {},
): Buffer => {
  const endAt = bytes.length - 22;
  const end = Buffer.from(bytes.subarray(endAt));
  const gap = options.gapBeforeRecord ?? Buffer.alloc(0);
  const extension = options.extensionBytes ?? 0;
  const record = Buffer.alloc(56 + extension);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(BigInt(44 + extension), 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(BigInt(end.readUInt16LE(8)), 24);
  record.writeBigUInt64LE(BigInt(end.readUInt16LE(10)), 32);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(12)), 40);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(16)), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(endAt + gap.length), 8);
  locator.writeUInt32LE(1, 16);
  if (options.sentinel === true) {
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
  }
  return Buffer.concat([
    bytes.subarray(0, endAt),
    gap,
    record,
    options.gapBeforeLocator ?? Buffer.alloc(0),
    locator,
    options.gapBeforeEnd ?? Buffer.alloc(0),
    end,
  ]);
};

const apkSigningBlock = (magic = "APK Sig Block 42"): Buffer => {
  const pairs = Buffer.alloc(12);
  pairs.writeBigUInt64LE(4n, 0);
  const size = BigInt(pairs.length + 8 + 16);
  const leading = Buffer.alloc(8);
  leading.writeBigUInt64LE(size);
  return Buffer.concat([leading, pairs, leading, Buffer.from(magic, "latin1")]);
};

const list = async (
  bytes: Buffer | Uint8Array,
): Promise<{ paths: string[]; coverage: ArtifactReaderTraversal[] }> => {
  const directory = await createTestTempDirectory("rea-zip-member-region-");
  const path = join(directory, "fixture.zip");
  await writeFile(path, bytes);
  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const { entries, coverage } = await collectEntriesWithCoverage(reader);
  return { paths: entries.map(({ path }) => path), coverage };
};

const complete = { status: "complete", limitations: [] };
const unaccounted = (bytes: number, ranges: number, first: number) => ({
  status: "unknown",
  limitations: [
    `ZIP central directory does not account for ${String(bytes)} byte(s) in ${String(ranges)} range(s) before it, first at offset ${String(first)}; local entries it does not list may exist there.`,
  ],
});
const unaccountedAfter = (bytes: number, ranges: number, first: number) => ({
  status: "unknown",
  limitations: [
    `ZIP listing does not account for ${String(bytes)} byte(s) in ${String(ranges)} range(s) after the central directory records, first at offset ${String(first)}; another archive or payload may exist there.`,
  ],
});
const HIDDEN_ENTRY_BYTES = 30 + 10 + 16;
const A_ENTRY_BYTES = 30 + 5 + 11;

const descriptorRecord = (
  data: Buffer,
  options: { crc32?: number | undefined; zip64?: true } = {},
) => ({
  offset: 0,
  compressedSize: data.length,
  uncompressedSize: data.length,
  crc32: Object.hasOwn(options, "crc32") ? options.crc32 : crc32(data),
  zip64: options.zip64 === true,
  rawFilename: Buffer.from("a.txt"),
  dataDescriptor: true,
});

const accountFixtureRegion = (
  records: readonly ZipLocalRecord[],
  bytes: Uint8Array,
) =>
  accountZipMemberRegion(records, bytes.length, async (at, length) =>
    bytes.subarray(at, at + length),
  );

describe("ZIP listing coverage against the member region", () => {
  it("counts a missing header's uncovered region only once", async () => {
    const valid = localEntry(member("a.txt"));
    const bytes = Buffer.concat([Buffer.alloc(200), valid]);
    const records = [
      {
        offset: 100,
        compressedSize: 0,
        uncompressedSize: 0,
        crc32: 0,
        zip64: false,
        rawFilename: Buffer.alloc(0),
        dataDescriptor: false,
      },
      {
        offset: 200,
        compressedSize: member("a.txt").data.length,
        uncompressedSize: member("a.txt").data.length,
        crc32: crc32(member("a.txt").data),
        zip64: false,
        rawFilename: Buffer.from("a.txt"),
        dataDescriptor: false,
      },
    ];
    expect(await accountFixtureRegion(records, bytes)).toMatchObject({
      unaccountedBytes: 200,
      unaccountedRanges: 1,
      firstUnaccountedOffset: 0,
      unlocatedHeaders: 1,
    });
  });

  it("accounts for a validated data descriptor before an unlisted entry", async () => {
    const first = member("a.txt");
    const local = localEntry(first, 0x8);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc32(first.data), 4);
    descriptor.writeUInt32LE(first.data.length, 8);
    descriptor.writeUInt32LE(first.data.length, 12);
    const hidden = localEntry(member("hidden.txt", false));
    const bytes = Buffer.concat([local, descriptor, hidden]);
    const records = [descriptorRecord(first.data)];
    expect(await accountFixtureRegion(records, bytes)).toMatchObject({
      unaccountedBytes: hidden.length,
      unaccountedRanges: 1,
      firstUnaccountedOffset: local.length + descriptor.length,
    });
  });

  it("accounts for an unsigned data descriptor whose CRC equals the descriptor signature", async () => {
    const first = member("a.txt");
    const local = localEntry(first, 0x8);
    const descriptor = Buffer.alloc(12);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(first.data.length, 4);
    descriptor.writeUInt32LE(first.data.length, 8);
    const bytes = Buffer.concat([local, descriptor]);
    const records = [descriptorRecord(first.data, { crc32: 0x08074b50 })];
    expect(await accountFixtureRegion(records, bytes)).toMatchObject({
      unaccountedBytes: 0,
      unaccountedRanges: 0,
    });
    const padded = Buffer.concat([bytes, Buffer.alloc(4)]);
    expect(await accountFixtureRegion(records, padded)).toMatchObject({
      unaccountedBytes: 4,
      unaccountedRanges: 1,
      firstUnaccountedOffset: bytes.length,
    });
  });

  it("accounts for a 32-bit data descriptor after a ZIP64 directory record", async () => {
    const first = member("a.txt");
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc32(first.data), 4);
    descriptor.writeUInt32LE(first.data.length, 8);
    descriptor.writeUInt32LE(first.data.length, 12);
    const bytes = Buffer.concat([localEntry(first, 0x8), descriptor]);
    const record = descriptorRecord(first.data, { zip64: true });
    expect(await accountFixtureRegion([record], bytes)).toMatchObject({
      unaccountedBytes: 0,
      unaccountedRanges: 0,
    });
  });

  it("accounts for an AE-2 data descriptor whose directory reports no CRC", async () => {
    const first = member("a.txt");
    const local = localEntry(first, 0x8);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(first.data.length, 8);
    descriptor.writeUInt32LE(first.data.length, 12);
    const bytes = Buffer.concat([local, descriptor]);
    const record = descriptorRecord(first.data, { crc32: undefined });
    const read = async (at: number, length: number) =>
      bytes.subarray(at, at + length);
    expect(
      await accountZipMemberRegion([record], bytes.length, read),
    ).toMatchObject({ unaccountedBytes: 0, unaccountedRanges: 0 });
    expect(
      await accountZipMemberRegion(
        [{ ...record, compressedSize: first.data.length + 1 }],
        bytes.length,
        read,
      ),
    ).toMatchObject({ unaccountedRanges: 1 });
  });
});

describe("ZIP local member extents", () => {
  it.each([false, true])(
    "corroborates a Zip64 local compressed size (uncompressed sentinel: %s)",
    async (uncompressedSentinel) => {
      const data = Buffer.from("payload");
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50);
      header.writeUInt32LE(0xffffffff, 18);
      header.writeUInt32LE(uncompressedSentinel ? 0xffffffff : data.length, 22);
      const extra = Buffer.alloc(uncompressedSentinel ? 20 : 12);
      extra.writeUInt16LE(1);
      extra.writeUInt16LE(extra.length - 4, 2);
      if (uncompressedSentinel) extra.writeBigUInt64LE(BigInt(data.length), 4);
      const compressedAt = uncompressedSentinel ? 12 : 4;
      extra.writeBigUInt64LE(BigInt(data.length), compressedAt);
      header.writeUInt16LE(extra.length, 28);
      const record = {
        offset: 0,
        compressedSize: data.length,
        uncompressedSize: data.length,
        crc32: 0,
        zip64: false,
        rawFilename: Buffer.alloc(0),
        dataDescriptor: false,
      };
      const account = async () => {
        const bytes = Buffer.concat([header, extra, data]);
        return accountFixtureRegion([record], bytes);
      };
      expect(await account()).toMatchObject({
        unaccountedBytes: 0,
        unaccountedRanges: 0,
      });
      extra.writeBigUInt64LE(BigInt(data.length + 1), compressedAt);
      expect(await account()).toMatchObject({
        unaccountedBytes: header.length + extra.length + data.length,
        unverifiedExtents: 1,
      });
      extra.writeUInt16LE(0, 2);
      expect(await account()).toMatchObject({
        unaccountedBytes: header.length + extra.length + data.length,
        unverifiedExtents: 1,
      });
    },
  );

  it.each(["name", "extra", "payload"] as const)(
    "does not account a %s extent beyond the directory or read outside it",
    async (field) => {
      const first = member("a.txt");
      const bytes = localEntry(first);
      if (field === "name") bytes.writeUInt16LE(0xffff, 26);
      if (field === "extra") bytes.writeUInt16LE(0xffff, 28);
      const record = {
        offset: 0,
        compressedSize: field === "payload" ? bytes.length : first.data.length,
        uncompressedSize: first.data.length,
        crc32: crc32(first.data),
        zip64: false,
        rawFilename: Buffer.from("a.txt"),
        dataDescriptor: false,
      };
      const result = await accountZipMemberRegion(
        [record],
        bytes.length,
        async (at, length) => {
          expect(at).toBeGreaterThanOrEqual(0);
          expect(at + length).toBeLessThanOrEqual(bytes.length);
          return bytes.subarray(at, at + length);
        },
      );
      expect(result).toMatchObject({
        unaccountedBytes: bytes.length,
        unverifiedExtents: 1,
      });
    },
  );

  it("does not treat a central descriptor flag as permission to ignore a known local size", async () => {
    const first = member("a.txt");
    const bytes = localEntry(first);
    const result = await accountFixtureRegion(
      [descriptorRecord(first.data)],
      bytes,
    );
    expect(result).toMatchObject({
      unaccountedBytes: bytes.length,
      unverifiedExtents: 1,
    });
  });
});

describe("ZIP deferred member extents", () => {
  it.each([false, true])(
    "checks contained deferred records without multiplying window reads (descriptor present: %s)",
    async (present) => {
      const bytes = Buffer.alloc(70_000);
      bytes.writeUInt32LE(0x04034b50);
      bytes.writeUInt32LE(bytes.length - 30, 18);
      bytes.writeUInt32LE(bytes.length - 30, 22);
      bytes.writeUInt32LE(0x04034b50, 40);
      bytes.writeUInt16LE(0x8, 46);
      const payloadEnd = 69_000;
      const size = payloadEnd - 40 - 30;
      if (present) {
        bytes.writeUInt32LE(0x08074b50, payloadEnd);
        bytes.writeUInt32LE(size, payloadEnd + 8);
        bytes.writeUInt32LE(size, payloadEnd + 12);
      }
      const records = [
        {
          offset: 0,
          compressedSize: bytes.length - 30,
          uncompressedSize: bytes.length - 30,
          crc32: 0,
          zip64: false,
          rawFilename: Buffer.alloc(0),
          dataDescriptor: false,
        },
        ...Array.from({ length: 64 }, () => ({
          offset: 40,
          compressedSize: size,
          uncompressedSize: size,
          crc32: 0,
          zip64: false,
          rawFilename: Buffer.alloc(0),
          dataDescriptor: true,
        })),
      ];
      let readBytes = 0;
      const account = await accountZipMemberRegion(
        records,
        bytes.length,
        async (at, length) => {
          readBytes += length;
          return bytes.subarray(at, at + length);
        },
      );
      expect(zipMemberCoverage(account).status).toBe(
        present ? "complete" : "unknown",
      );
      expect(readBytes).toBeLessThanOrEqual(bytes.length + records.length * 64);
    },
  );

  it("requires a descriptor even when its claimed payload ends at the directory", async () => {
    const first = member("a.txt");
    const bytes = localEntry(first, 0x8);
    const account = await accountFixtureRegion(
      [descriptorRecord(first.data)],
      bytes,
    );
    expect(zipMemberCoverage(account).status).toBe("unknown");
  });

  it("does not lose an unverified descriptor when an overlapping claim extends the covered interval", async () => {
    const bytes = Buffer.alloc(95);
    bytes.writeUInt32LE(0x04034b50);
    bytes.writeUInt16LE(0x8, 6);
    bytes.writeUInt32LE(0x04034b50, 64);
    bytes.writeUInt32LE(1, 64 + 18);
    bytes.writeUInt32LE(1, 64 + 22);
    bytes[94] = 1;
    const account = await accountFixtureRegion(
      [
        {
          offset: 0,
          compressedSize: 64,
          uncompressedSize: 0,
          crc32: 0,
          zip64: false,
          rawFilename: Buffer.alloc(0),
          dataDescriptor: true,
        },
        {
          offset: 64,
          compressedSize: 1,
          uncompressedSize: 1,
          crc32: 0,
          zip64: false,
          rawFilename: Buffer.alloc(0),
          dataDescriptor: false,
        },
      ],
      bytes,
    );
    expect(zipMemberCoverage(account).status).toBe("unknown");
  });
});

describe("ZIP64 local metadata work", () => {
  it("does not rescan a repeated local Zip64 extra field for every directory occurrence", async () => {
    const extra = Buffer.alloc(420);
    extra.writeUInt16LE(1, 400);
    extra.writeUInt16LE(16, 402);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt32LE(0xffffffff, 18);
    header.writeUInt32LE(0xffffffff, 22);
    header.writeUInt16LE(extra.length, 28);
    const bytes = Buffer.concat([header, extra]);
    const records = Array.from({ length: 64 }, () => ({
      offset: 0,
      compressedSize: 0,
      uncompressedSize: 0,
      crc32: 0,
      zip64: true,
      rawFilename: Buffer.alloc(0),
      dataDescriptor: false,
    }));
    const fields = vi.spyOn(BinaryReader.prototype, "u16");
    try {
      const account = await accountFixtureRegion(records, bytes);
      expect(account).toMatchObject({
        unaccountedBytes: 0,
        unaccountedRanges: 0,
      });
      expect(zipMemberCoverage(account).status).toBe("complete");
      expect(fields.mock.calls.length).toBeLessThanOrEqual(
        4 * (bytes.length + records.length),
      );
    } finally {
      fields.mockRestore();
    }
  });

  it("leaves overlapping Zip64 metadata unknown once its field-walk work exceeds source bytes", async () => {
    const step = 4 + 0x0403;
    const count = 16;
    const bytes = Buffer.alloc(count * step + 20);
    const records = Array.from({ length: count }, (_, index) => {
      const offset = index * step;
      bytes.writeUInt32LE(0x04034b50, offset);
      bytes.writeUInt32LE(0xffffffff, offset + 18);
      bytes.writeUInt32LE(0xffffffff, offset + 22);
      bytes.writeUInt16LE(bytes.length - offset - 30, offset + 28);
      bytes.writeUInt16LE(0x9999, offset + 30);
      bytes.writeUInt16LE(1, offset + 32);
      return {
        offset,
        compressedSize: 0,
        uncompressedSize: 0,
        crc32: 0,
        zip64: true,
        rawFilename: Buffer.alloc(0),
        dataDescriptor: false,
      };
    });
    bytes.writeUInt16LE(1, count * step);
    bytes.writeUInt16LE(16, count * step + 2);
    const account = await accountFixtureRegion(records, bytes);
    expect(zipMemberCoverage(account).status).toBe("unknown");
  });
});

it.each(["else.txt", "safe"])(
  "keeps the central listing but reports a conflicting local name (%s)",
  async (localName) => {
    const bytes = zip([member("safe.txt"), member("other.txt")]);
    bytes.write(localName, 30);
    // Keep the payload in place when the local name is shorter.
    bytes.writeUInt16LE(localName.length, 26);
    bytes.writeUInt16LE("safe.txt".length - localName.length, 28);
    const { paths, coverage } = await list(bytes);
    expect(paths).toEqual(["safe.txt", "other.txt"]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringContaining("conflicting local and central file names"),
        ],
      },
    ]);
  },
);

describe("ZIP listing coverage from the central directory", () => {
  it("declares complete coverage when directory records cover every byte", async () => {
    expect(await list(zip([member("a.txt"), member("b.txt")]))).toEqual({
      paths: ["a.txt", "b.txt"],
      coverage: [complete],
    });
  });

  it("declares complete coverage for writer-produced data descriptors", async () => {
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      dataDescriptor: true,
      dataDescriptorSignature: true,
    });
    await writer.add("a.txt", new TextReader("a".repeat(500)));
    await writer.add("b.txt", new TextReader("b"));
    expect((await list(await writer.close())).coverage).toEqual([complete]);
  });

  it("declares complete coverage for MSIX-style 64-bit data descriptors without ZIP64 fields", async () => {
    const empty = { ...member("Assets/empty.txt"), data: Buffer.alloc(0) };
    const last = { ...empty, name: "last.txt" };
    const members = [member("AppxManifest.xml"), empty, member("a.png"), last];
    const locals: Buffer[] = [];
    const records: Buffer[] = [];
    let offset = 0;
    for (const item of members) {
      const local = localEntry(item);
      local.writeUInt16LE(0x0008, 6);
      local.fill(0, 14, 26);
      const descriptor = Buffer.alloc(24);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc32(item.data), 4);
      descriptor.writeBigUInt64LE(BigInt(item.data.length), 8);
      descriptor.writeBigUInt64LE(BigInt(item.data.length), 16);
      const record = centralRecord(item, offset);
      record.writeUInt16LE(0x0008, 8);
      locals.push(local, descriptor);
      records.push(record);
      offset += local.length + descriptor.length;
    }
    const directory = Buffer.concat(records);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(records.length, 8);
    end.writeUInt16LE(records.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    expect(await list(Buffer.concat([...locals, directory, end]))).toEqual({
      paths: members.map(({ name }) => name),
      coverage: [complete],
    });
  });

  it.each([
    [
      "before the first listed member",
      [member("hidden.txt", false), member("a.txt")],
      0,
    ],
    [
      "after the last listed member",
      [member("a.txt"), member("hidden.txt", false)],
      A_ENTRY_BYTES,
    ],
  ] as const)(
    "reports a local entry the central directory omits %s as unknown",
    async (_placement, members, first) => {
      const { paths, coverage } = await list(zip(members));
      expect(paths).toEqual(["a.txt"]);
      expect(coverage).toEqual([unaccounted(HIDDEN_ENTRY_BYTES, 1, first)]);
    },
  );

  it("reports a directory record past the end record's declared count as unknown", async () => {
    const { paths, coverage } = await list(
      zip([member("a.txt"), member("hidden.txt", false)], {
        trailingRecords: true,
      }),
    );
    expect(paths).toEqual(["a.txt"]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          ...unaccounted(HIDDEN_ENTRY_BYTES, 1, A_ENTRY_BYTES).limitations,
          ...unaccountedAfter(56, 1, A_ENTRY_BYTES + HIDDEN_ENTRY_BYTES + 51)
            .limitations,
        ],
      },
    ]);
  });

  it("reports bytes prepended before the first member as unknown", async () => {
    const prefix = Buffer.from("#!/bin/sh\nexit 0\n");
    expect((await list(zip([member("a.txt")], { prefix }))).coverage).toEqual([
      unaccounted(prefix.length, 1, 0),
    ]);
  });

  it("accounts for a well-formed APK signing block before the directory", async () => {
    expect(
      (await list(zip([member("a.txt")], { gap: apkSigningBlock() }))).coverage,
    ).toEqual([complete]);
  });

  it("does not account for a block whose footer magic differs", async () => {
    const gap = apkSigningBlock("APK Sig Block 41");
    expect((await list(zip([member("a.txt")], { gap }))).coverage).toEqual([
      unaccounted(gap.length, 1, A_ENTRY_BYTES),
    ]);
  });

  it("does not hide an unlisted local entry inside malformed signing-block framing", async () => {
    const hidden = localEntry(member("hidden.txt", false));
    const size = BigInt(hidden.length + 24);
    const framing = Buffer.alloc(8);
    framing.writeBigUInt64LE(size);
    const block = Buffer.concat([
      framing,
      hidden,
      framing,
      Buffer.from("APK Sig Block 42"),
    ]);
    expect(
      (await list(zip([member("a.txt")], { gap: block }))).coverage,
    ).toEqual([unaccounted(block.length, 1, A_ENTRY_BYTES)]);
  });

  it("keeps an omitted local entry between listed members unknown in the artifact inventory", async () => {
    const directory = await createTestTempDirectory("rea-zip-member-region-");
    const path = join(directory, "fixture.zip");
    await writeFile(
      path,
      zip([member("a.txt"), member("hidden.txt", false), member("b.txt")]),
    );
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    const result = await scanReader(reader, [reader]);
    expect(result.occurrences.map((item) => item.logical_path)).toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(result.traversal).toEqual(
      unaccounted(HIDDEN_ENTRY_BYTES, 1, A_ENTRY_BYTES),
    );
  });
});

describe("ZIP listing coverage of APK signing block alignment padding", () => {
  it.each([
    ["all-zero padding to a 4 KiB boundary", 0, "complete"],
    ["a non-zero byte in the padding", 1, "unknown"],
  ] as const)(
    "accounts for %s before an APK signing block only when it is zero",
    async (_case, marker, status) => {
      const pad = Buffer.alloc(4096 - A_ENTRY_BYTES);
      pad[pad.length - 1] = marker;
      const { coverage } = await list(
        zip([member("a.txt")], {
          gap: Buffer.concat([pad, apkSigningBlock()]),
        }),
      );
      expect(coverage).toEqual([
        status === "complete"
          ? complete
          : unaccounted(pad.length, 1, A_ENTRY_BYTES),
      ]);
    },
  );

  it.each([
    ["a signing block off the 4 KiB boundary", 4095 - A_ENTRY_BYTES, ""],
    ["a zero run with no signing block after it", 4096 - A_ENTRY_BYTES, "none"],
  ] as const)(
    "keeps zero bytes before %s unaccounted",
    async (_case, padding, block) => {
      const pad = Buffer.alloc(padding);
      const { coverage } = await list(
        zip([member("a.txt")], {
          gap: Buffer.concat([
            pad,
            block === "none" ? Buffer.alloc(0) : apkSigningBlock(),
          ]),
        }),
      );
      expect(coverage).toEqual([unaccounted(pad.length, 1, A_ENTRY_BYTES)]);
    },
  );

  it("accounts for padding after an empty member's 64-bit data descriptor", async () => {
    const first = { ...member("a.txt"), data: Buffer.alloc(4004, 0x61) };
    const firstLocal = localEntry(first);
    const empty = { ...member("empty.txt"), data: Buffer.alloc(0) };
    const local = localEntry(empty, 0x0008);
    local.fill(0, 14, 26);
    const descriptor = Buffer.alloc(24);
    descriptor.writeUInt32LE(0x08074b50, 0);
    const record = centralRecord(empty, firstLocal.length);
    record.writeUInt16LE(0x0008, 8);
    const records = Buffer.concat([centralRecord(first, 0), record]);
    const used = firstLocal.length + local.length + descriptor.length;
    expect(used).toBe(4102);
    const pad = Buffer.alloc(8192 - used);
    const block = apkSigningBlock();
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(2, 8);
    end.writeUInt16LE(2, 10);
    end.writeUInt32LE(records.length, 12);
    end.writeUInt32LE(8192 + block.length, 16);
    expect(
      (
        await list(
          Buffer.concat([
            firstLocal,
            local,
            descriptor,
            pad,
            block,
            records,
            end,
          ]),
        )
      ).coverage,
    ).toEqual([complete]);
  });
});

describe("ZIP listing coverage after the central directory", () => {
  it("stops reading coverage after cancellation during a range read", async () => {
    const directory = await createTestTempDirectory("rea-zip-cancel-coverage-");
    const path = join(directory, "fixture.zip");
    await writeFile(path, zip([member("a.txt"), member("b.txt")]));
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    const abort = new AbortController();
    const reason = new Error("cancel coverage");
    const onCoverage = vi.fn();
    const traversal = reader
      .entries(abort.signal, { onCoverage })
      [Symbol.asyncIterator]();
    for (const path of ["a.txt", "b.txt"])
      await expect(traversal.next()).resolves.toMatchObject({
        done: false,
        value: { path },
      });
    const read = ArtifactFileSource.prototype.read;
    let checks = 0;
    const reads = vi
      .spyOn(ArtifactFileSource.prototype, "read")
      .mockImplementation(async function (
        this: ArtifactFileSource,
        signal?: AbortSignal,
      ) {
        const result = await read.call(this, signal);
        if (++checks === 2) abort.abort(reason);
        return result;
      });
    try {
      await expect(traversal.next()).rejects.toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
      });
      expect(reads).toHaveBeenCalledTimes(2);
      expect(onCoverage).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  const directoryEnd = A_ENTRY_BYTES + 51;
  const hidden = Buffer.alloc(64, 0xaa);

  it("reports bytes between the directory and the EOCD as unknown", async () => {
    const bytes = zip([member("a.txt")], { afterDirectory: hidden });
    expect(await list(bytes)).toEqual({
      paths: ["a.txt"],
      coverage: [unaccountedAfter(64, 1, directoryEnd)],
    });
  });

  it("reports bytes after the EOCD as unknown", async () => {
    const bytes = zip([member("a.txt")], { afterEnd: hidden });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd + 22),
    ]);
  });

  it("reports gaps on both sides of the EOCD as two ranges", async () => {
    const bytes = zip([member("a.txt")], {
      afterDirectory: hidden,
      afterEnd: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(128, 2, directoryEnd),
    ]);
  });

  it("does not claim complete coverage for two concatenated archives", async () => {
    const second = zip([member("b.txt")]);
    const bytes = zip([member("a.txt")], { afterEnd: second });
    expect(await list(bytes)).toEqual({
      paths: ["b.txt"],
      coverage: [unaccounted(directoryEnd + 22, 1, 0)],
    });
  });

  it("reports gap bytes inside the declared directory size as unknown", async () => {
    const bytes = zip([member("a.txt")], {
      afterDirectory: hidden,
      directorySize: 51 + hidden.length,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd),
    ]);
  });

  it("accounts for the archive comment, but not bytes after it", async () => {
    const comment = Buffer.from("archive comment");
    expect((await list(zip([member("a.txt")], { comment }))).coverage).toEqual([
      complete,
    ]);
    expect(
      (await list(zip([member("a.txt")], { comment, afterEnd: hidden })))
        .coverage,
    ).toEqual([unaccountedAfter(64, 1, directoryEnd + 22 + comment.length)]);
  });

  it("accounts for a comment holding an EOCD signature", async () => {
    const fake = Buffer.alloc(22);
    fake.writeUInt32LE(0x06054b50, 0);
    fake.writeUInt16LE(1, 20);
    const comment = Buffer.concat([fake, Buffer.from("y")]);
    expect((await list(zip([member("a.txt")], { comment }))).coverage).toEqual([
      complete,
    ]);
  });

  it.each([false, true])(
    "accounts for a digital signature record (inside declared size: %s)",
    async (inside) => {
      const signature = Buffer.alloc(10);
      signature.writeUInt32LE(0x05054b50, 0);
      signature.writeUInt16LE(4, 4);
      const bytes = zip([member("a.txt")], {
        afterDirectory: signature,
        ...(inside ? { directorySize: 51 + signature.length } : {}),
      });
      expect((await list(bytes)).coverage).toEqual([complete]);
    },
  );

  it.each([
    ["optional ZIP64 tail", {}],
    ["required ZIP64 tail", { sentinel: true }],
    ["ZIP64 extensible sector", { sentinel: true, extensionBytes: 6 }],
  ] as const)("accounts for an %s", async (_case, options) => {
    const bytes = zip64Tail(zip([member("a.txt")]), options);
    expect((await list(bytes)).coverage).toEqual([complete]);
  });

  it("reports bytes between the directory and the ZIP64 record as unknown", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]), {
      sentinel: true,
      gapBeforeRecord: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd),
    ]);
  });

  it("reports bytes between the ZIP64 locator and the EOCD as unknown", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]), {
      gapBeforeEnd: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd + 76),
    ]);
  });

  it("reports bytes after a ZIP64 archive's EOCD as unknown", async () => {
    const archive = zip64Tail(zip([member("a.txt")]), { sentinel: true });
    expect((await list(Buffer.concat([archive, hidden]))).coverage).toEqual([
      unaccountedAfter(64, 1, archive.length),
    ]);
  });

  it("accounts for an empty archive, but not bytes after its EOCD", async () => {
    expect((await list(zip([]))).coverage).toEqual([complete]);
    expect((await list(zip([], { afterEnd: hidden }))).coverage).toEqual([
      unaccountedAfter(64, 1, 22),
    ]);
  });

  it("reports bytes between the ZIP64 record and locator as unknown", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]), {
      gapBeforeLocator: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd + 56),
    ]);
  });

  it("does not account for an inconsistent optional ZIP64 tail", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]));
    bytes.writeBigUInt64LE(52n, directoryEnd + 40);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(76, 1, directoryEnd),
    ]);
  });

  it("does not credit a second digital signature record", async () => {
    const signature = Buffer.alloc(6);
    signature.writeUInt32LE(0x05054b50, 0);
    const bytes = zip([member("a.txt")], {
      afterDirectory: Buffer.concat([signature, signature]),
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(6, 1, directoryEnd + 6),
    ]);
  });

  it("does not credit a ZIP64 record without its locator", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]));
    const withoutLocator = Buffer.concat([
      bytes.subarray(0, directoryEnd + 56),
      bytes.subarray(directoryEnd + 76),
    ]);
    expect((await list(withoutLocator)).coverage).toEqual([
      unaccountedAfter(56, 1, directoryEnd),
    ]);
  });

  it("does not credit a second ZIP64 locator", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]));
    const locator = bytes.subarray(directoryEnd + 56, directoryEnd + 76);
    const doubled = Buffer.concat([
      bytes.subarray(0, bytes.length - 22),
      locator,
      bytes.subarray(bytes.length - 22),
    ]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(20, 1, directoryEnd + 56),
    ]);
  });

  it("accounts against the end record the listing selected", async () => {
    const bytes = zip([member("a.txt")]);
    const doubled = Buffer.concat([bytes, bytes.subarray(directoryEnd)]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(22, 1, directoryEnd),
    ]);
  });

  it.each([false, true])(
    "reports gaps on both sides of the ZIP64 record (required: %s)",
    async (sentinel) => {
      const bytes = zip64Tail(zip([member("a.txt")]), {
        sentinel,
        gapBeforeRecord: hidden,
        gapBeforeLocator: hidden,
      });
      expect((await list(bytes)).coverage).toEqual([
        unaccountedAfter(128, 2, directoryEnd),
      ]);
    },
  );

  it("keeps exact accounting when the declared directory size is short", async () => {
    const bytes = zip([member("a.txt")], {
      directorySize: 50,
      afterEnd: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd + 22),
    ]);
  });

  it("accounts for a classic archive at the entry-count limit", async () => {
    const members = Array.from({ length: 0xffff }, () => member("a.txt"));
    const bytes = zip(members);
    expect((await list(bytes)).coverage).toEqual([complete]);
    expect(
      (await list(Buffer.concat([bytes, Buffer.alloc(7, 0xaa)]))).coverage,
    ).toEqual([unaccountedAfter(7, 1, bytes.length)]);
  });

  it("does not credit a signature record overlapping the ZIP64 pair", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]), { sentinel: true });
    const pair = Buffer.from(bytes.subarray(directoryEnd, directoryEnd + 76));
    pair.writeBigUInt64LE(BigInt(directoryEnd + 70), 56 + 8);
    const signature = Buffer.alloc(6);
    signature.writeUInt32LE(0x05054b50, 0);
    signature.writeUInt16LE(hidden.length + pair.length, 4);
    const overlapping = Buffer.concat([
      bytes.subarray(0, directoryEnd),
      signature,
      hidden,
      pair,
      bytes.subarray(directoryEnd + 76),
    ]);
    expect((await list(overlapping)).coverage).toEqual([
      unaccountedAfter(70, 1, directoryEnd),
    ]);
  });

  it("accounts against the selected end record with a suffix", async () => {
    const bytes = zip([member("a.txt")]);
    const doubled = Buffer.concat([
      bytes,
      bytes.subarray(directoryEnd),
      Buffer.from([0xaa]),
    ]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(23, 2, directoryEnd),
    ]);
  });

  it("reports gaps around a displaced ZIP64 locator as two ranges", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]), {
      gapBeforeLocator: hidden,
      gapBeforeEnd: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(128, 2, directoryEnd + 56),
    ]);
  });

  it("keeps exact accounting when the declared directory size is long", async () => {
    const bytes = zip([member("a.txt")], {
      directorySize: 52,
      afterEnd: hidden,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, directoryEnd + 22),
    ]);
  });

  it.each([false, true])(
    "keeps a selected per-disk sentinel unresolved even with an earlier end record (%s)",
    async (earlier) => {
      const bytes = zip([member("a.txt")]);
      const selected = Buffer.from(bytes.subarray(directoryEnd));
      selected.writeUInt16LE(0xffff, 8);
      const archive = Buffer.concat([
        earlier ? bytes : bytes.subarray(0, directoryEnd),
        selected,
      ]);
      expect((await list(archive)).coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            "ZIP end of central directory structures could not be established; bytes after the central directory records were not accounted for.",
          ],
        },
      ]);
    },
  );

  it("distinguishes equal-size archives with identical classic directory facts", async () => {
    const file = {
      ...member("directory/entry.txt"),
      data: Buffer.alloc(33, 0x61),
    };
    const classic = zip([file], { afterDirectory: Buffer.alloc(93, 0xaa) });
    const wide = zip64Tail(zip([file]), {
      gapBeforeRecord: Buffer.alloc(17, 0xaa),
    });
    expect(classic.length).toBe(262);
    expect(wide.length).toBe(classic.length);
    expect(wide.subarray(-22).equals(classic.subarray(-22))).toBe(true);
    for (const [bytes, gap] of [
      [classic, 93],
      [wide, 17],
    ] as const)
      expect(await list(bytes)).toEqual({
        paths: [file.name],
        coverage: [unaccountedAfter(gap, 1, 147)],
      });
  });

  it("ignores an appended end record the listing cannot reach", async () => {
    const bytes = zip([member("a.txt")]);
    const copy = Buffer.from(bytes.subarray(directoryEnd));
    copy.writeUInt32LE(0, 16);
    const doubled = Buffer.concat([bytes, copy, Buffer.from([0xaa])]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(23, 1, directoryEnd + 22),
    ]);
  });

  it("credits a signature record holding ZIP64-shaped payload", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]));
    const pair = Buffer.from(bytes.subarray(directoryEnd, directoryEnd + 76));
    pair.writeBigUInt64LE(BigInt(directoryEnd + 6), 56 + 8);
    const signature = Buffer.alloc(6);
    signature.writeUInt32LE(0x05054b50, 0);
    signature.writeUInt16LE(pair.length, 4);
    const signed = Buffer.concat([
      bytes.subarray(0, directoryEnd),
      signature,
      pair,
      bytes.subarray(directoryEnd + 76),
    ]);
    signed.writeUInt32LE(51, signed.length - 22 + 12);
    expect((await list(signed)).coverage).toEqual([complete]);
  });

  it("keeps exact accounting when ZIP64 and classic sizes disagree", async () => {
    const archive = zip64Tail(zip([member("a.txt")]), { sentinel: true });
    archive.writeUInt32LE(52, archive.length - 22 + 12);
    const bytes = Buffer.concat([archive, hidden]);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64, 1, archive.length),
    ]);
  });

  it("ignores an appended end record claiming a ZIP64 count", async () => {
    const bytes = zip([member("a.txt")]);
    const copy = Buffer.from(bytes.subarray(directoryEnd));
    copy.writeUInt16LE(0xffff, 10);
    const doubled = Buffer.concat([bytes, copy, Buffer.from([0xaa])]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(23, 1, directoryEnd + 22),
    ]);
  });

  it("ignores an unreachable end record with a ZIP64 local offset", async () => {
    const bytes = zip([member("a.txt")]);
    const extra = Buffer.alloc(12);
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(8, 2);
    const archive = Buffer.concat([
      bytes.subarray(0, directoryEnd),
      extra,
      bytes.subarray(directoryEnd),
    ]);
    archive.writeUInt16LE(12, A_ENTRY_BYTES + 30);
    archive.writeUInt32LE(0xffffffff, A_ENTRY_BYTES + 42);
    archive.writeUInt32LE(63, archive.length - 22 + 12);
    const copy = Buffer.from(archive.subarray(archive.length - 22));
    copy.writeUInt32LE(0, 16);
    const doubled = Buffer.concat([archive, copy, Buffer.from([0xaa])]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(23, 1, archive.length),
    ]);
  });

  it("uses the ZIP64 directory offset over a stale classic offset", async () => {
    const archive = zip64Tail(zip([member("a.txt")]), { sentinel: true });
    archive.writeUInt32LE(47, archive.length - 22 + 16);
    const bytes = Buffer.concat([archive, Buffer.from([0xaa])]);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(1, 1, archive.length),
    ]);
  });

  it.each(["repeated", "distinct"])(
    "bounds reads for %s displaced ZIP64 record offsets",
    async (shape) => {
      const bytes = zip([member("a.txt")]);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(directoryEnd), 8);
      locator.writeUInt32LE(1, 16);
      const archive = Buffer.concat([
        bytes.subarray(0, directoryEnd),
        ...Array.from({ length: 4000 }, (_, index) => {
          if (shape === "repeated") return locator;
          const distinct = Buffer.from(locator);
          distinct.writeBigUInt64LE(BigInt(directoryEnd + index), 8);
          return distinct;
        }),
        Buffer.alloc(64 * 1024, 0xaa),
        bytes.subarray(directoryEnd),
      ]);
      let requested = 0;
      const boundaries = await readZipTailBoundaries(
        {
          directoryOffset: A_ENTRY_BYTES,
          directoryLength: 51,
          recordCount: 1,
          commentLength: 0,
          fileSize: archive.length,
          recordsEnd: directoryEnd,
          appendedLength: 0,
        },
        (offset, length) => {
          if (offset < directoryEnd) throw new Error("reread listed records");
          requested += length;
          return Promise.resolve(archive.subarray(offset, offset + length));
        },
      );
      expect(boundaries && accountZipTailRegion(boundaries)).toEqual({
        unaccountedBytes: archive.length - directoryEnd - 22,
        unaccountedRanges: 1,
        firstUnaccountedOffset: directoryEnd,
      });
      expect(requested).toBeLessThan(512 * 1024);
    },
  );

  it("ignores a ZIP64-count end copy after an optional ZIP64 pair", async () => {
    const archive = zip64Tail(zip([member("a.txt")]));
    const copy = Buffer.from(archive.subarray(archive.length - 22));
    copy.writeUInt16LE(0xffff, 10);
    const doubled = Buffer.concat([archive, copy, Buffer.from([0xaa])]);
    expect((await list(doubled)).coverage).toEqual([
      unaccountedAfter(23, 1, archive.length),
    ]);
  });

  it("keeps exact accounting for a recovered classic directory offset", async () => {
    const archive = zip([member("a.txt")]);
    archive.writeUInt32LE(47, archive.length - 22 + 16);
    const bytes = Buffer.concat([archive, Buffer.from([0xaa])]);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(1, 1, archive.length),
    ]);
  });

  it("does not let an invalid locator hide a displaced valid pair", async () => {
    const bytes = zip64Tail(zip([member("a.txt")]), {
      gapBeforeLocator: hidden,
      gapBeforeEnd: hidden,
    });
    const invalid = Buffer.from(
      bytes.subarray(
        directoryEnd + 56 + hidden.length,
        directoryEnd + 76 + hidden.length,
      ),
    );
    invalid.writeUInt32LE(2, 16);
    invalid.copy(bytes, directoryEnd + 76 + hidden.length + 20);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(128, 2, directoryEnd + 56),
    ]);
  });

  it("finds a displaced locator split across scan chunks", async () => {
    const pad = Buffer.alloc(65526, 0xaa);
    const bytes = zip64Tail(zip([member("a.txt")]), {
      gapBeforeLocator: hidden,
      gapBeforeEnd: pad,
    });
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(64 + pad.length, 2, directoryEnd + 56),
    ]);
  });

  it("accounts against a recovered end record after an earlier one", async () => {
    const archive = zip([member("a.txt")]);
    const second = Buffer.from(archive.subarray(directoryEnd));
    second.writeUInt32LE(73, 12);
    second.writeUInt32LE(47, 16);
    const bytes = Buffer.concat([archive, second, Buffer.from([0xaa])]);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(23, 2, directoryEnd),
    ]);
  });

  it("bounds reads across repeated rejected ZIP64 candidates", async () => {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(1n, 24);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(1, 16);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
    const archive = Buffer.concat([
      record,
      Buffer.alloc(64 * 1024, 0xaa),
      ...Array.from({ length: 300 }, () => Buffer.concat([locator, end])),
    ]);
    let requested = 0;
    let largest = 0;
    const boundaries = await readZipTailBoundaries(
      {
        directoryOffset: 0,
        directoryLength: 0,
        recordCount: 0,
        commentLength: 0,
        fileSize: archive.length,
        recordsEnd: 0,
        appendedLength: 0,
      },
      (offset, length) => {
        requested += length;
        largest = Math.max(largest, length);
        return Promise.resolve(archive.subarray(offset, offset + length));
      },
    );
    expect(boundaries).toBeUndefined();
    expect(requested).toBeLessThan(1024 * 1024);
    expect(largest).toBeLessThanOrEqual(64 * 1024);
  });

  it("does not credit a signature header the listing did not accept", async () => {
    const archive = zip([member("a.txt")]);
    const signature = Buffer.alloc(6);
    signature.writeUInt32LE(0x05054b50, 0);
    signature.writeUInt16LE(22, 4);
    const end = Buffer.from(archive.subarray(directoryEnd));
    end.writeUInt32LE(57, 12);
    end.writeUInt32LE(47, 16);
    const bytes = Buffer.concat([
      archive.subarray(0, directoryEnd),
      signature,
      end,
      end,
    ]);
    expect((await list(bytes)).coverage).toEqual([
      unaccountedAfter(28, 2, directoryEnd),
    ]);
  });

  it("bounds reads across dense ZIP64 record signatures", async () => {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(1n, 24);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(1, 16);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
    const archive = Buffer.concat([
      ...Array.from({ length: 1171 }, () => record),
      ...Array.from({ length: 300 }, () => Buffer.concat([locator, end])),
    ]);
    let requested = 0;
    const boundaries = await readZipTailBoundaries(
      {
        directoryOffset: 0,
        directoryLength: 0,
        recordCount: 0,
        commentLength: 0,
        fileSize: archive.length,
        recordsEnd: 0,
        appendedLength: 0,
      },
      (offset, length) => {
        requested += length;
        return Promise.resolve(archive.subarray(offset, offset + length));
      },
    );
    expect(boundaries).toBeUndefined();
    expect(requested).toBeLessThan(1024 * 1024);
  });

  it("reports prefix and appended bytes as separate limitations", async () => {
    const prefix = Buffer.from("#!/bin/sh\n");
    const bytes = zip([member("a.txt")], { prefix, afterEnd: hidden });
    expect((await list(bytes)).coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          ...unaccounted(prefix.length, 1, 0).limitations,
          ...unaccountedAfter(64, 1, prefix.length + directoryEnd + 22)
            .limitations,
        ],
      },
    ]);
  });
});
