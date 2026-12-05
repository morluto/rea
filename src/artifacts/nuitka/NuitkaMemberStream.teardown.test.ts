/** Ownership regression: closing a KAY per-file member stream early must
 * destroy its native decompressor, not leave it until garbage collection. */
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { nuitkaPerFileFrameMemberStream } from "./NuitkaMemberStream.js";

const { destroySpy } = vi.hoisted(() => ({ destroySpy: vi.fn() }));

vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return {
    ...actual,
    createZstdDecompress: (
      ...args: Parameters<typeof actual.createZstdDecompress>
    ) => {
      const stream = actual.createZstdDecompress(...args);
      const destroy = stream.destroy.bind(stream);
      stream.destroy = ((error?: Error) => {
        destroySpy();
        return destroy(error);
      }) as typeof stream.destroy;
      return stream;
    },
  };
});

const fileOverBytes = async (bytes: Buffer): Promise<string> => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-stream-teardown-"),
    "image",
  );
  await writeFile(path, bytes);
  return path;
};

describe("nuitkaPerFileFrameMemberStream ownership", () => {
  it("destroys the native decompressor when the stream closes early", async () => {
    const content = Buffer.alloc(4 * 1024 * 1024, 0x41);
    const frame = zstdCompressSync(content);
    const path = await fileOverBytes(frame);
    const handle = await open(path, "r");
    try {
      const stream = nuitkaPerFileFrameMemberStream(
        handle,
        0,
        frame.length,
        content.length,
        new AbortController().signal,
        {
          memberBytesLimit: content.length,
          chargeExpanded: () => undefined,
        },
      );
      await new Promise<void>((resolve, reject) => {
        stream.once("data", resolve);
        stream.once("error", reject);
      });
      await new Promise<void>((resolve) => {
        stream.once("close", resolve);
        stream.destroy();
      });

      expect(destroySpy).toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });
});
