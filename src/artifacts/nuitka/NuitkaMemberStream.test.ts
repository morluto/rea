/** Unit tests for Nuitka member content streams: KAX direct ranges, KAY
 * per-file exact frame consumption, KAY global frames read and inflated
 * once and then sliced per member, declared-size validation, cancellation,
 * and the member/expanded budgets.
 */
import { open, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { crc32, zstdCompressSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { ArtifactReaderFailure } from "../../resources/index.js";
import {
  inflateKayGlobalFrame,
  nuitkaKaxMemberStream,
  nuitkaKayGlobalMemberStream,
  nuitkaPerFileFrameMemberStream,
  readKayGlobalFrame,
  type NuitkaMemberStreamLimits,
} from "./NuitkaMemberStream.js";

const NO_CHARGE = (): undefined => undefined;

const fileOverBytes = async (bytes: Buffer): Promise<FileHandle> => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-stream-"),
    "image",
  );
  await writeFile(path, bytes);
  return open(path, "r");
};

const buffer = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

describe("nuitkaKaxMemberStream", () => {
  it("yields exactly the declared plaintext range", async () => {
    const handle = await fileOverBytes(Buffer.from("hello world", "latin1"));
    try {
      const stream = nuitkaKaxMemberStream(
        handle,
        2,
        5,
        new AbortController().signal,
        {
          memberBytesLimit: 512,
          chargeExpanded: NO_CHARGE,
        },
      );
      expect((await buffer(stream)).toString("latin1")).toBe("llo w");
    } finally {
      await handle.close();
    }
  });

  it("fails typed when the file ends inside the declared range", async () => {
    const handle = await fileOverBytes(Buffer.from("abc", "latin1"));
    try {
      const stream = nuitkaKaxMemberStream(
        handle,
        1,
        8,
        new AbortController().signal,
        {
          memberBytesLimit: 512,
          chargeExpanded: NO_CHARGE,
        },
      );
      await expect(buffer(stream)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "truncated",
        parseFailure: { kind: "truncated", format: "nuitka" },
      });
    } finally {
      await handle.close();
    }
  });

  it("refuses a member beyond the member_bytes budget before reading", async () => {
    const handle = await fileOverBytes(Buffer.from("abc", "latin1"));
    try {
      expect(() =>
        nuitkaKaxMemberStream(handle, 0, 2, new AbortController().signal, {
          memberBytesLimit: 1,
          chargeExpanded: NO_CHARGE,
        }),
      ).toThrowError(
        expect.objectContaining({
          name: "ArtifactReaderFailure",
          reason: "limit",
          boundary: "file-size",
        }),
      );
    } finally {
      await handle.close();
    }
  });

  it("stops with a cancelled failure when the caller aborts", async () => {
    const handle = await fileOverBytes(Buffer.alloc(64, 0x41));
    try {
      const controller = new AbortController();
      const stream = nuitkaKaxMemberStream(handle, 0, 64, controller.signal, {
        memberBytesLimit: 512,
        chargeExpanded: NO_CHARGE,
      });
      controller.abort();
      await expect(buffer(stream)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "cancelled",
      });
    } finally {
      await handle.close();
    }
  });
});

describe("nuitkaPerFileFrameMemberStream", () => {
  const limits = {
    memberBytesLimit: 512,
    chargeExpanded: NO_CHARGE,
  };

  it("decompresses an independent frame exactly once", async () => {
    const frame = zstdCompressSync(Buffer.from("payload", "latin1"));
    const handle = await fileOverBytes(Buffer.concat([Buffer.alloc(3), frame]));
    try {
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        3,
        frame.length,
        7,
        new AbortController().signal,
        limits,
      );
      expect((await buffer(stream)).toString("latin1")).toBe("payload");
    } finally {
      await handle.close();
    }
  });

  it("fails declared-size when the frame decompresses to another length", async () => {
    const frame = zstdCompressSync(Buffer.from("abc", "latin1"));
    const handle = await fileOverBytes(frame);
    try {
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        0,
        frame.length,
        4,
        new AbortController().signal,
        limits,
      );
      await expect(buffer(stream)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "integrity",
        integrityCheck: "declared-size",
      });
    } finally {
      await handle.close();
    }
  });

  it("fails read-coverage when the declared frame length exceeds the consumed bytes", async () => {
    const frame = zstdCompressSync(Buffer.from("abc", "latin1"));
    const handle = await fileOverBytes(Buffer.concat([frame, Buffer.alloc(4)]));
    try {
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        0,
        frame.length + 4,
        3,
        new AbortController().signal,
        limits,
      );
      await expect(buffer(stream)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "integrity",
        integrityCheck: "read-coverage",
      });
    } finally {
      await handle.close();
    }
  });

  it("accepts a member exactly at the member_bytes budget edge", async () => {
    const frame = zstdCompressSync(Buffer.from("abc", "latin1"));
    const handle = await fileOverBytes(frame);
    try {
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        0,
        frame.length,
        3,
        new AbortController().signal,
        { ...limits, memberBytesLimit: 3 },
      );
      expect((await buffer(stream)).toString("latin1")).toBe("abc");
    } finally {
      await handle.close();
    }
  });

  it("fails malformed for a corrupt frame", async () => {
    const handle = await fileOverBytes(
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]),
    );
    try {
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        0,
        7,
        3,
        new AbortController().signal,
        limits,
      );
      await expect(buffer(stream)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "malformed",
        parseFailure: { kind: "malformed", format: "nuitka" },
      });
    } finally {
      await handle.close();
    }
  });
});

const KAY_GLOBAL_LIMITS: NuitkaMemberStreamLimits = {
  memberBytesLimit: 512,
  chargeExpanded: NO_CHARGE,
};

const KAY_GLOBAL_PLAIN = Buffer.concat([
  Buffer.from("AAAA", "latin1"),
  Buffer.from("BB", "latin1"),
  Buffer.from("C", "latin1"),
]);
const KAY_GLOBAL_FRAME = zstdCompressSync(KAY_GLOBAL_PLAIN);

/** Opens a temp file over the frame, hands stat facts to the case, closes. */
const withFrame = async (
  frame: Buffer,
  run: (handle: FileHandle, frameLength: number) => Promise<void>,
): Promise<void> => {
  const handle = await fileOverBytes(frame);
  try {
    await run(handle, (await handle.stat()).size);
  } finally {
    await handle.close();
  }
};

const globalMember = (
  plain: Buffer,
  offset: number,
  size: number,
  limits: NuitkaMemberStreamLimits = KAY_GLOBAL_LIMITS,
  signal: AbortSignal = new AbortController().signal,
): Readable => nuitkaKayGlobalMemberStream(plain, offset, size, signal, limits);

describe("KAY global frame retention", () => {
  it("reads the whole stored frame and inflates it once to the member plaintext", async () => {
    await withFrame(KAY_GLOBAL_FRAME, async (handle, frameLength) => {
      const plain = inflateKayGlobalFrame(
        await readKayGlobalFrame(
          handle,
          0,
          frameLength,
          new AbortController().signal,
        ),
      );
      expect(plain.equals(KAY_GLOBAL_PLAIN)).toBe(true);
    });
  });

  it("fails limit when the frame inflates beyond the fixed allowance", () => {
    // The ceiling binds the inflate itself: the frame is refused before its
    // output exists instead of after it was materialized.
    expect(() => inflateKayGlobalFrame(KAY_GLOBAL_FRAME, 6)).toThrowError(
      expect.objectContaining({
        name: "ArtifactReaderFailure",
        reason: "limit",
      }),
    );
    expect(inflateKayGlobalFrame(KAY_GLOBAL_FRAME, 7).length).toBe(7);
  });

  it("fails typed when the carrier ends inside the declared frame", async () => {
    await withFrame(KAY_GLOBAL_FRAME, async (handle, frameLength) => {
      await expect(
        readKayGlobalFrame(
          handle,
          0,
          frameLength + 1,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "truncated",
      });
    });
  });
});

describe("nuitkaKayGlobalMemberStream", () => {
  it("yields the first member from the retained plaintext", async () => {
    expect(
      (await buffer(globalMember(KAY_GLOBAL_PLAIN, 0, 4))).toString("latin1"),
    ).toBe("AAAA");
  });

  it("serves a later member without leaking earlier bytes", async () => {
    expect(
      (await buffer(globalMember(KAY_GLOBAL_PLAIN, 4, 2))).toString("latin1"),
    ).toBe("BB");
  });

  it("serves an earlier member after a later one from the same plaintext", async () => {
    expect(
      (await buffer(globalMember(KAY_GLOBAL_PLAIN, 6, 1))).toString("latin1"),
    ).toBe("C");
    expect(
      (await buffer(globalMember(KAY_GLOBAL_PLAIN, 4, 2))).toString("latin1"),
    ).toBe("BB");
  });

  it("fails declared-size when the retained frame ends inside the member", () => {
    expect(() =>
      globalMember(Buffer.from("AAAA", "latin1"), 2, 4),
    ).toThrowError(
      expect.objectContaining({
        name: "ArtifactReaderFailure",
        reason: "integrity",
        integrityCheck: "declared-size",
      }),
    );
  });

  it("charges nothing: the retained plaintext was charged once by the reader", async () => {
    const charged: number[] = [];
    await buffer(
      globalMember(KAY_GLOBAL_PLAIN, 4, 2, {
        ...KAY_GLOBAL_LIMITS,
        chargeExpanded: (bytes: number) => charged.push(bytes),
      }),
    );
    expect(charged).toEqual([]);
  });

  it("fails limit with file-size boundary when the member exceeds member_bytes", () => {
    expect(() =>
      globalMember(KAY_GLOBAL_PLAIN, 0, 4, {
        ...KAY_GLOBAL_LIMITS,
        memberBytesLimit: 3,
      }),
    ).toThrowError(
      expect.objectContaining({
        name: "ArtifactReaderFailure",
        reason: "limit",
        boundary: "file-size",
      }),
    );
  });

  it("maps a pre-aborted signal to a cancelled failure before slicing", () => {
    const controller = new AbortController();
    controller.abort();
    expect(() =>
      globalMember(
        KAY_GLOBAL_PLAIN,
        0,
        4,
        KAY_GLOBAL_LIMITS,
        controller.signal,
      ),
    ).toThrowError(
      expect.objectContaining({
        name: "ArtifactReaderFailure",
        reason: "cancelled",
      }),
    );
  });
});

describe("member CRC32 observation", () => {
  const observe =
    (seen: number[]) =>
    (value: number): void => {
      seen.push(value);
    };

  it("reports the KAX member CRC32 over the delivered range", async () => {
    const handle = await fileOverBytes(Buffer.from("hello world", "latin1"));
    try {
      const seen: number[] = [];
      const stream = nuitkaKaxMemberStream(
        handle,
        2,
        5,
        new AbortController().signal,
        {
          memberBytesLimit: 512,
          chargeExpanded: NO_CHARGE,
          verifyMemberCrc32: observe(seen),
        },
      );
      expect((await buffer(stream)).toString("latin1")).toBe("llo w");
      expect(seen).toEqual([crc32(Buffer.from("llo w", "latin1"))]);
    } finally {
      await handle.close();
    }
  });

  it("reports the per-file frame CRC32 over the decompressed bytes", async () => {
    const frame = zstdCompressSync(Buffer.from("payload", "latin1"));
    const handle = await fileOverBytes(Buffer.concat([Buffer.alloc(3), frame]));
    try {
      const seen: number[] = [];
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        3,
        frame.length,
        7,
        new AbortController().signal,
        {
          memberBytesLimit: 512,
          chargeExpanded: NO_CHARGE,
          verifyMemberCrc32: observe(seen),
        },
      );
      expect((await buffer(stream)).toString("latin1")).toBe("payload");
      expect(seen).toEqual([crc32(Buffer.from("payload", "latin1"))]);
    } finally {
      await handle.close();
    }
  });

  it("fails typed when the CRC verifier rejects the computed value", async () => {
    const handle = await fileOverBytes(Buffer.from("hello world", "latin1"));
    try {
      const stream = nuitkaKaxMemberStream(
        handle,
        0,
        5,
        new AbortController().signal,
        {
          memberBytesLimit: 512,
          chargeExpanded: NO_CHARGE,
          verifyMemberCrc32: () => {
            throw new ArtifactReaderFailure(
              "integrity",
              "declared CRC32 mismatch",
              { integrityCheck: "declared-digest" },
            );
          },
        },
      );
      await expect(buffer(stream)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "integrity",
        integrityCheck: "declared-digest",
      });
    } finally {
      await handle.close();
    }
  });
});

describe("nuitkaKayGlobalMemberStream CRC", () => {
  it("computes the CRC32 over the member window only", async () => {
    const seen: number[] = [];
    const stream = globalMember(KAY_GLOBAL_PLAIN, 4, 2, {
      ...KAY_GLOBAL_LIMITS,
      verifyMemberCrc32: (value) => {
        seen.push(value);
      },
    });
    expect((await buffer(stream)).toString("latin1")).toBe("BB");
    expect(seen).toEqual([crc32(Buffer.from("BB", "latin1"))]);
  });
});

describe("shared stream behavior", () => {
  it("maps a pre-aborted signal to a cancelled failure before reading", async () => {
    const handle = await fileOverBytes(Buffer.from("abc", "latin1"));
    try {
      const controller = new AbortController();
      controller.abort();
      expect(() =>
        nuitkaKaxMemberStream(handle, 0, 2, controller.signal, {
          memberBytesLimit: 512,
          chargeExpanded: NO_CHARGE,
        }),
      ).toThrowError(
        expect.objectContaining({
          name: "ArtifactReaderFailure",
          reason: "cancelled",
        }),
      );
    } finally {
      await handle.close();
    }
  });
});
