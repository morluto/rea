import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  MAX_MEMBER_RANGE_WINDOW_BYTES,
  openDirectoryMemberRangeReader,
  openMemberStreamRangeReader,
  sameArtifactMemberIdentity,
  type ArtifactMemberRangeReader,
} from "./ArtifactMemberRangeReader.js";
import { Budget } from "../domain/budget.js";
import { InternalInvariantError } from "../domain/internalInvariant.js";
import {
  DirectoryArtifactReader,
  type ArtifactEntry,
} from "../resources/index.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

const streamEntry = (content: Buffer, path = "payload.bin"): ArtifactEntry => ({
  path,
  kind: "file",
  declaredSize: content.length,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: null,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [],
  adapterKey: path,
});

const streamReader = (content: Buffer) => ({
  open: async (): Promise<Readable> => Readable.from([content]),
});

const budgets = (metadataMaximum = 1 << 20, expandedMaximum = 1 << 20) => ({
  metadataReadBytes: new Budget(metadataMaximum),
  expandedBytes: new Budget(expandedMaximum),
});

const expectRead = async (
  member: ArtifactMemberRangeReader,
  offset: number,
  length: number,
  expected: string,
): Promise<void> => {
  const bytes = Buffer.from(await member.read(offset, length));
  expect(bytes.equals(Buffer.from(expected))).toBe(true);
};

describe("ArtifactMemberRangeReader directory members", () => {
  const fixture = async () => {
    const root = await createTestTempDirectory("rea-member-range-dir-");
    await writeFile(join(root, "sample.bin"), "hello nested world");
    const reader = new DirectoryArtifactReader(root);
    let entry: ArtifactEntry | undefined;
    for await (const candidate of reader.entries()) {
      if (candidate.path === "sample.bin") entry = candidate;
    }
    if (entry === undefined) throw new Error("Fixture omitted sample.bin");
    return { root, reader, entry };
  };

  it("reads bounded windows at requested offsets", async () => {
    const { reader, entry } = await fixture();
    try {
      const member = openDirectoryMemberRangeReader(entry, reader, budgets());
      try {
        expect(member.length).toBe(18);
        await expectRead(member, 0, 5, "hello");
        await expectRead(member, 6, 6, "nested");
        await expectRead(member, 13, 5, "world");
      } finally {
        expect(await member.close()).toEqual({ kind: "released" });
      }
    } finally {
      await reader.close();
    }
  });

  it("charges directory reads to metadata_read_bytes only", async () => {
    const { reader, entry } = await fixture();
    try {
      const spent = budgets();
      const member = openDirectoryMemberRangeReader(entry, reader, spent);
      try {
        await member.read(0, 5);
        expect(spent.metadataReadBytes.used).toBe(5);
        expect(spent.expandedBytes.used).toBe(0);
      } finally {
        await member.close();
      }
    } finally {
      await reader.close();
    }
  });

  it("rejects an out-of-bounds read as a caller defect", async () => {
    const { reader, entry } = await fixture();
    try {
      const member = openDirectoryMemberRangeReader(entry, reader, budgets());
      try {
        await expect(member.read(16, 3)).rejects.toBeInstanceOf(
          InternalInvariantError,
        );
        await expect(member.read(18, 0)).rejects.toBeInstanceOf(
          InternalInvariantError,
        );
      } finally {
        await member.close();
      }
    } finally {
      await reader.close();
    }
  });

  it("reports an exhausted metadata budget as limit, not absence", async () => {
    const { reader, entry } = await fixture();
    try {
      const spent = budgets(4);
      const member = openDirectoryMemberRangeReader(entry, reader, spent);
      try {
        await expect(member.read(0, 5)).rejects.toMatchObject({
          reason: "limit",
        });
        expect(spent.metadataReadBytes.used).toBe(0);
      } finally {
        await member.close();
      }
    } finally {
      await reader.close();
    }
  });

  it("refuses a window beyond the remaining allowance before it is allocated or read", async () => {
    const { reader, entry } = await fixture();
    try {
      const spent = budgets(4);
      const member = openDirectoryMemberRangeReader(entry, reader, spent);
      try {
        const inspect = vi.spyOn(reader, "inspectFile");
        await expect(member.read(0, 5)).rejects.toMatchObject({
          reason: "limit",
        });
        // The refusal precedes the allocation and the positional read.
        expect(inspect).not.toHaveBeenCalled();
        expect(spent.metadataReadBytes.used).toBe(0);
      } finally {
        await member.close();
      }
    } finally {
      await reader.close();
    }
  });

  it("gives a failed read's reservation back", async () => {
    const { root, reader, entry } = await fixture();
    try {
      const spent = budgets();
      const member = openDirectoryMemberRangeReader(entry, reader, spent);
      try {
        const renamed = `${join(root, "sample.bin")}.original`;
        await rename(join(root, "sample.bin"), renamed);
        await writeFile(join(root, "sample.bin"), "replacement bytes!");
        await expect(member.read(0, 5)).rejects.toMatchObject({
          reason: "integrity",
        });
        // The reservation is refunded: the failed read retained nothing.
        expect(spent.metadataReadBytes.used).toBe(0);
      } finally {
        await member.close();
      }
    } finally {
      await reader.close();
    }
  });

  it("exposes the captured identity and detects replacement", async () => {
    const { root, reader, entry } = await fixture();
    try {
      const member = openDirectoryMemberRangeReader(entry, reader, budgets());
      try {
        const before = await member.identity();
        expect(before).toMatchObject({ kind: "directory-file", size: 18n });
        expect(sameArtifactMemberIdentity(before, before)).toBe(true);
        const renamed = `${join(root, "sample.bin")}.original`;
        await rename(join(root, "sample.bin"), renamed);
        await writeFile(join(root, "sample.bin"), "replacement bytes!");
        await expect(member.read(0, 5)).rejects.toMatchObject({
          reason: "integrity",
        });
      } finally {
        await member.close();
      }
    } finally {
      await reader.close();
    }
  });
});

describe("ArtifactMemberRangeReader compressed members", () => {
  const content = Buffer.from("AAAA-BBBBBB-CCCCCC-dddd");

  it("replays once, skips to the offset, and keeps only the window", async () => {
    const spent = budgets();
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content),
      spent,
    );
    try {
      expect(member.length).toBe(content.length);
      await expectRead(member, 5, 6, "BBBBBB");
      // Skipping "AAAA-" plus keeping "BBBBBB".
      expect(spent.expandedBytes.used).toBe(11);
      expect(spent.metadataReadBytes.used).toBe(6);
    } finally {
      expect(await member.close()).toEqual({ kind: "released" });
    }
  });

  it("advances across sequential reads without reopening the stream", async () => {
    const spent = budgets();
    let opens = 0;
    const reader = {
      open: async (): Promise<Readable> => {
        opens += 1;
        return Readable.from([content]);
      },
    };
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      reader,
      spent,
    );
    try {
      await expectRead(member, 0, 4, "AAAA");
      await expectRead(member, 12, 6, "CCCCCC");
      expect(opens).toBe(1);
      expect(spent.expandedBytes.used).toBe(18);
    } finally {
      await member.close();
    }
  });

  it("fails a backwards read as a caller defect instead of replaying again", async () => {
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content),
      budgets(),
    );
    try {
      await member.read(6, 2);
      await expect(member.read(2, 2)).rejects.toBeInstanceOf(
        InternalInvariantError,
      );
    } finally {
      await member.close();
    }
  });

  it("fails as a declared-size contradiction when the stream ends early", async () => {
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content.slice(0, 8)),
      budgets(),
    );
    try {
      await expect(member.read(10, 4)).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "declared-size",
      });
    } finally {
      await member.close();
    }
  });

  it("charges replay decoding to expanded_bytes and keeps identity facts", async () => {
    const spent = budgets();
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content),
      spent,
    );
    try {
      await member.read(5, 6);
      const identity = await member.identity();
      expect(identity).toEqual({
        kind: "member-stream",
        consumedBytes: 11,
        declaredSize: content.length,
      });
      expect(sameArtifactMemberIdentity(identity, identity)).toBe(true);
      expect(
        sameArtifactMemberIdentity(identity, {
          kind: "member-stream",
          consumedBytes: 12,
          declaredSize: content.length,
        }),
      ).toBe(false);
    } finally {
      await member.close();
    }
  });

  it("reports an exhausted expanded budget as limit", async () => {
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content),
      budgets(1 << 20, 4),
    );
    try {
      await expect(member.read(5, 6)).rejects.toMatchObject({
        reason: "limit",
      });
    } finally {
      await member.close();
    }
  });

  it("rejects oversized windows as limit and out-of-bounds ones as a caller defect", async () => {
    const member = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content),
      budgets(),
    );
    try {
      await expect(
        member.read(0, MAX_MEMBER_RANGE_WINDOW_BYTES + 1),
      ).rejects.toMatchObject({ reason: "limit" });
      await expect(member.read(content.length - 1, 2)).rejects.toBeInstanceOf(
        InternalInvariantError,
      );
    } finally {
      await member.close();
    }
  });

  it("fails reads after close as unavailable", async () => {
    const member: ArtifactMemberRangeReader = openMemberStreamRangeReader(
      streamEntry(content),
      streamReader(content),
      budgets(),
    );
    expect(await member.close()).toEqual({ kind: "released" });
    await expect(member.read(0, 4)).rejects.toMatchObject({
      reason: "unavailable",
    });
  });
});
