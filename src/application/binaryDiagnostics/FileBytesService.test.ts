import { createHash } from "node:crypto";
import { open, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../tests/fixtures/temporaryDirectory.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  FILE_BYTES_CONTINUATION,
  fileBytesSchema,
  inspectFileBytesInputSchema,
  MAX_FILE_BYTES_WINDOW,
} from "../../domain/native/fileBytes.js";
import { FileBytesService } from "./FileBytesService.js";

const bytes = Buffer.from(
  Array.from({ length: 300_000 }, (_, index) => (index * 7) % 256),
);
const sha256 = createHash("sha256").update(bytes).digest("hex");

const withFile = async (
  run: (path: string, service: FileBytesService) => Promise<void>,
  shortReads = false,
) => {
  const root = await createTestTempDirectory("rea-file-bytes-");
  const path = join(root, "bytes");
  await writeFile(path, bytes);
  const service = new FileBytesService({
    stat,
    open: async (...args) => {
      const file = await open(...args);
      if (shortReads) {
        const read = file.read.bind(file);
        Object.defineProperty(file, "read", {
          value: (b: Buffer, o: number, l: number, p: number) =>
            read(b, o, Math.min(l, 7), p),
        });
      }
      return file;
    },
  });
  try {
    await run(path, service);
  } finally {
    await service.close();
  }
};

const issueMessage = (error: unknown): string =>
  JSON.stringify((error as { issues?: unknown }).issues);

const readReport = async (
  service: FileBytesService,
  input: Record<string, unknown>,
) => {
  const result = await service.inspect(input);
  if (!result.ok) throw result.error;
  return fileBytesSchema.parse(result.value.normalized_result);
};

it("renders hex, ascii and the whole-file hash for a window spanning short reads", () =>
  withFile(async (path, service) => {
    const offset = 65_530;
    const report = await readReport(service, { path, offset, length: 20 });
    const window = bytes.subarray(offset, offset + 20);
    expect(report.hex).toBe(window.toString("hex"));
    expect(report.ascii).toBe(
      Array.from(window, (b) =>
        b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".",
      ).join(""),
    );
    expect(report.artifact).toEqual({ path, bytes: bytes.length, sha256 });
    expect(report.window).toEqual({ offset, length: 20 });
    expect(report.next_offset).toBe(offset + 20);
  }, true));

it("reports no next offset when the window ends at the end of the file", () =>
  withFile(async (path, service) => {
    const report = await readReport(service, {
      path,
      offset: bytes.length - 4,
      length: 4,
    });
    expect(report.next_offset).toBeNull();
    expect(report.hex).toBe(bytes.subarray(-4).toString("hex"));
  }));

it("accepts an uppercase expected_sha256 and rejects a stale one without bytes", () =>
  withFile(async (path, service) => {
    const ok = await readReport(service, {
      path,
      length: 8,
      expected_sha256: sha256.toUpperCase(),
    });
    expect(ok.artifact.sha256).toBe(sha256);
    const stale = "0".repeat(64);
    const result = await service.inspect({
      path,
      length: 8,
      expected_sha256: stale,
    });
    if (result.ok) throw new Error("Expected a mismatch");
    expect(result.error._tag).toBe("AnalysisArtifactChangedError");
    expect(result.error.message).toContain(stale);
    expect(result.error.message).toContain(sha256);
  }));

it.each([0, MAX_FILE_BYTES_WINDOW + 1])(
  "rejects length %i at the schema",
  (length) => {
    expect(
      inspectFileBytesInputSchema.safeParse({ path: "/x", length }).success,
    ).toBe(false);
  },
);

it("explains the over-limit length as consecutive calls", () => {
  const parsed = inspectFileBytesInputSchema.safeParse({
    path: "/x",
    length: MAX_FILE_BYTES_WINDOW + 1,
  });
  if (parsed.success) throw new Error("Expected rejection");
  expect(parsed.error.issues.map((issue) => issue.message)).toContain(
    FILE_BYTES_CONTINUATION,
  );
});

it("names the file size and remaining bytes for a window past the end", () =>
  withFile(async (path, service) => {
    const past = await service.inspect({
      path,
      offset: bytes.length - 10,
      length: 11,
    });
    if (past.ok) throw new Error("Expected rejection");
    expect(issueMessage(past.error)).toContain(`${String(bytes.length)} bytes`);
    expect(issueMessage(past.error)).toContain("10 bytes are available");
    const beyond = await service.inspect({
      path,
      offset: bytes.length + 1,
      length: 1,
    });
    if (beyond.ok) throw new Error("Expected rejection");
    expect(issueMessage(beyond.error)).toContain("starts beyond the end");
    expect(issueMessage(beyond.error)).toContain(
      `${String(bytes.length)} bytes`,
    );
  }));

it("closes the descriptor when cancelled during streaming", async () => {
  const path = await createTestTempFile(
    "rea-file-bytes-cancel-",
    "bytes",
    bytes,
  );
  const controller = new AbortController();
  const reason = { request: "opaque cancellation" };
  let closeCount = 0;
  const service = new FileBytesService({
    stat,
    open: async (...args) => {
      const file = await open(...args);
      const read = file.read.bind(file);
      const close = file.close.bind(file);
      vi.spyOn(file, "read").mockImplementation(async (...readArgs) => {
        const result = await read(...readArgs);
        controller.abort(reason);
        return result;
      });
      vi.spyOn(file, "close").mockImplementation(async () => {
        closeCount += 1;
        await close();
      });
      return file;
    },
  });
  try {
    const result = await service.inspect(
      { path, length: 16 },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cancelled",
    });
    expect(closeCount).toBe(1);
  } finally {
    await service.close();
  }
});
