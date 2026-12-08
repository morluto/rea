/** Unit tests for the shared zstd output-limit helper. */
import { describe, expect, it } from "vitest";

import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { zstdOutputLimitReached } from "./zstdOutputLimit.js";

describe("zstdOutputLimitReached", () => {
  it("recognizes only the maxOutputLength stop of a synchronous inflate", () => {
    const frame = zstdCompressSync(Buffer.alloc(64 * 1024, 0x41));
    const failure = (() => {
      try {
        zstdDecompressSync(frame, { maxOutputLength: 1024 });
        return undefined;
      } catch (cause) {
        return cause;
      }
    })();

    expect(failure).toBeDefined();
    expect(zstdOutputLimitReached(failure)).toBe(true);
    expect(zstdOutputLimitReached(new Error("KAY frame"))).toBe(false);
    expect(zstdOutputLimitReached(undefined)).toBe(false);
    const corrupt = (() => {
      try {
        zstdDecompressSync(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01]));
        return undefined;
      } catch (cause) {
        return cause;
      }
    })();
    expect(corrupt).toBeDefined();
    expect(zstdOutputLimitReached(corrupt)).toBe(false);
  });
});
