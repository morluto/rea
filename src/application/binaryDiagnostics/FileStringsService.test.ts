import { fileIdentity } from "../../../tests/fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import { open, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../tests/fixtures/temporaryDirectory.js";
import { fileStringsSchema } from "../../domain/native/fileStrings.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { FileStringsService } from "./FileStringsService.js";

it("decodes strings that span short physical reads at their file offsets", async () => {
  const root = await createTestTempDirectory("rea-file-strings-short-reads-");
  const path = join(root, "bytes");
  // Each string straddles a 7-byte read boundary somewhere, and the
  // multi-byte UTF-8 and UTF-16 units are split across reads.
  const bytes = Buffer.concat([
    Buffer.from([0xff, 0xfe, 0x00]),
    Buffer.from("prefix-€-text", "utf8"),
    Buffer.from([0x00, 0x00, 0x01]),
    Buffer.from("wide string", "utf16le"),
    Buffer.from([0x00, 0x00]),
  ]);
  await writeFile(path, bytes);
  let shortReads = 0;
  const service = new FileStringsService({
    stat,
    open: async (...args) => {
      const file = await open(...args);
      const read = file.read.bind(file);
      Object.defineProperty(file, "read", {
        value: async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await read(
            buffer,
            offset,
            Math.min(length, 7),
            position,
          );
          if (result.bytesRead > 0 && result.bytesRead < length)
            shortReads += 1;
          return result;
        },
      });
      return file;
    },
  });
  try {
    const result = await service.inspect({ path, offset: 1 });
    if (!result.ok) throw result.error;
    const report = fileStringsSchema.parse(result.value.normalized_result);
    expect(report.window).toEqual({ offset: 1, length: bytes.length - 1 });
    expect(report.strings).toEqual([
      {
        offset: 3,
        byte_length: 15,
        encoding: "utf-8",
        length: 13,
        value: "prefix-€-text",
      },
      {
        offset: 21,
        byte_length: 22,
        encoding: "utf-16le",
        length: 11,
        value: "wide string",
      },
    ]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(report.artifact).toEqual({ path, bytes: bytes.length, sha256 });
    expect(fileIdentity(result.value.subject).sha256).toBe(sha256);
    expect(shortReads).toBeGreaterThan(0);
  } finally {
    await service.close();
  }
});

it.each([
  ["before admission", 0, 0, 0, 0],
  ["during stat", 1, 0, 0, 0],
  ["during open", 1, 1, 0, 1],
  ["during streaming", 1, 1, 1, 1],
] as const)(
  "honors cancellation %s and closes any admitted descriptor",
  async (stage, stats, opens, reads, closes) => {
    const path = await createTestTempFile(
      "rea-file-strings-cancel-",
      "bytes",
      Buffer.from("text\0".repeat(30_000), "latin1"),
    );
    const controller = new AbortController();
    const reason = { request: "opaque cancellation" };
    const inspectStat = vi.fn(async (...args: Parameters<typeof stat>) => {
      const result = await stat(...args);
      if (stage === "during stat") controller.abort(reason);
      return result;
    });
    let readCount = 0;
    let closeCount = 0;
    const inspectOpen = vi.fn(async (...args: Parameters<typeof open>) => {
      const file = await open(...args);
      const read = file.read.bind(file);
      const close = file.close.bind(file);
      vi.spyOn(file, "read").mockImplementation(async (...readArgs) => {
        const result = await read(...readArgs);
        readCount += 1;
        if (stage === "during streaming") controller.abort(reason);
        return result;
      });
      vi.spyOn(file, "close").mockImplementation(async () => {
        closeCount += 1;
        await close();
      });
      if (stage === "during open") controller.abort(reason);
      return file;
    });
    const service = new FileStringsService({
      stat: inspectStat as typeof stat,
      open: inspectOpen,
    });
    try {
      if (stage === "before admission") controller.abort(reason);
      const result = await service.inspect(
        { path },
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error.cause).toBe(reason);
      expect(result.error.partialObservation).toBeUndefined();
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cancelled",
      });
      expect(inspectStat).toHaveBeenCalledTimes(stats);
      expect(inspectOpen).toHaveBeenCalledTimes(opens);
      expect(readCount).toBe(reads);
      expect(closeCount).toBe(closes);
    } finally {
      await service.close();
    }
  },
);
