import { windowedReads } from "../../../tests/fixtures/binaryDiagnostics/windowedReads.js";
import { fileIdentity } from "../../../tests/fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import {
  open,
  stat,
  rename,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi, onTestFinished } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../tests/fixtures/temporaryDirectory.js";
import {
  byteEntropySchema,
  byteEntropyWindowLimit,
} from "../../domain/native/byteEntropy.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ByteEntropyService } from "./ByteEntropyService.js";

const zeroFilledFile = (purpose: string, size: number) =>
  createTestTempFile(`rea-entropy-${purpose}-`, "bytes", Buffer.alloc(size));

it.each([256, 4096, 65536])(
  "keeps %i-byte blocks relative to an unaligned window across short physical reads",
  async (blockSize) => {
    const bytes = Buffer.alloc(3 * 65536 + 256);
    const selectedOffset = 3;
    const fullBlockBytes = 2 * 65536;
    const values = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
    bytes.fill(values, selectedOffset, selectedOffset + fullBlockBytes);
    const path = await createTestTempFile(
      "rea-entropy-short-reads-",
      "bytes",
      bytes,
    );
    const reads = windowedReads(3571);
    const service = closedAfterTest(new ByteEntropyService(reads.files));
    const result = await service.inspect({
      path,
      offset: selectedOffset,
      length: fullBlockBytes + 1,
      block_size: blockSize,
    });
    if (!result.ok) throw result.error;
    const report = byteEntropySchema.parse(result.value.normalized_result);
    const fullBlocks = fullBlockBytes / blockSize;
    expect(report.blocks).toEqual([
      ...Array.from({ length: fullBlocks }, (_, i) => ({
        offset: selectedOffset + i * blockSize,
        length: blockSize,
        entropy: 8,
      })),
      { offset: selectedOffset + fullBlockBytes, length: 1, entropy: 0 },
    ]);
    expect(report.runs).toEqual([
      {
        offset: selectedOffset,
        length: fullBlockBytes,
        classification: "high",
      },
      {
        offset: selectedOffset + fullBlockBytes,
        length: 1,
        classification: "low",
      },
    ]);
    expect(report.file_entropy).toBe(6.2236);
    expect(report.limitations).not.toContainEqual(
      expect.stringContaining("reports a size of 0"),
    );
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(report.artifact).toEqual({ path, bytes: bytes.length, sha256 });
    expect(fileIdentity(result.value.subject).sha256).toBe(sha256);
    expect(result.value.confidence).toBe("observed");
    expect(reads.hadShortRead()).toBe(true);
    expect(reads.requests.length).toBeLessThan(100);
  },
);

it("batches reads on both sides of a one-byte entropy window", async () => {
  const offset = 5 * 65_536;
  const bytes = Buffer.alloc(2 * offset + 1, 0x61);
  const path = await createTestTempFile(
    "rea-entropy-read-size-",
    "bytes",
    bytes,
  );
  const reads = windowedReads();
  const service = closedAfterTest(new ByteEntropyService(reads.files));
  const result = await service.inspect({ path, offset, length: 1 });
  if (!result.ok) throw result.error;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  expect(fileIdentity(result.value.subject).sha256).toBe(sha256);
  const requestedAt = (start: number) =>
    reads.requests.find(({ position }) => position === start)?.length;
  expect(requestedAt(0)).toBeGreaterThan(65_536);
  expect(requestedAt(offset)).toBe(1);
  expect(requestedAt(offset + 1)).toBeGreaterThan(65_536);
});

it("rejects missing files, non-files and windows beyond EOF, but accepts empty windows", async () => {
  const root = await createTestTempDirectory("rea-entropy-input-");
  const path = join(root, "empty");
  await writeFile(path, "");
  const service = new ByteEntropyService();
  for (const input of [
    { path: join(root, "missing") },
    { path: root },
    { path, offset: 1 },
    { path, length: 1 },
    { path: "relative" },
  ]) {
    const result = await service.inspect(input);
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError" },
    });
  }
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    blocks: [],
    runs: [],
    file_entropy: 0,
    window: { offset: 0, length: 0 },
  });
  expect(
    byteEntropySchema.parse(result.value.normalized_result).limitations,
  ).toContainEqual(expect.stringContaining("reports a size of 0"));
});

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "projects real path-resolution failures as actionable input errors",
  async () => {
    const root = await createTestTempDirectory("rea-entropy-path-resolution-");
    const loop = join(root, "loop");
    await symlink("loop", loop);
    const overlong = join(root, "x".repeat(256));
    const cases = [
      [loop, "ELOOP"],
      [overlong, "ENAMETOOLONG"],
    ] as const;
    const service = closedAfterTest(new ByteEntropyService());
    for (const [path, code] of cases) {
      const result = await service.inspect({ path });
      if (result.ok) throw new Error(`Expected ${code} path failure`);
      expect(result.error).toMatchObject({
        _tag: "AnalysisInputError",
        cause: { code },
        issues: [
          {
            path: ["path"],
            reason: "invalid_value",
          },
        ],
      });
      const projected = projectAnalysisError(result.error);
      expect(projected.recovery).toBeUndefined();
      expect(projected).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(code),
        remediation: {
          action:
            "Select an existing, readable regular file as path, then retry.",
        },
        details: {
          operation: "inspect_byte_entropy",
          issues: [
            {
              path: ["path"],
              reason: "invalid_value",
              message: expect.stringContaining(code),
            },
          ],
        },
      });
      expect(JSON.stringify(projected.details)).toContain(path);
    }
  },
);

it.each([
  [{ offset: 2048 }, "offset"],
  [{ offset: 2048, length: 0 }, "offset"],
  [{ offset: 512, length: 1024 }, "length"],
])("names the selector that puts %o past EOF", async (window, field) => {
  const path = await zeroFilledFile("window", 1024);
  const result = await new ByteEntropyService().inspect({ path, ...window });
  if (result.ok) throw new Error("Expected an out-of-file window to fail");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: [field], reason: "invalid_value" }] },
  });
});

it.skipIf(process.platform !== "linux")(
  "marks a generated /proc file that reports size 0 as not shown empty",
  async () => {
    const result = await new ByteEntropyService().inspect({
      path: "/proc/version",
    });
    if (!result.ok) throw result.error;
    const report = byteEntropySchema.parse(result.value.normalized_result);
    expect(report.artifact.bytes).toBe(0);
    expect(report.limitations).toContainEqual(
      expect.stringContaining("Linux /proc entries"),
    );
  },
);

it.each([
  ["before admission", { stats: 0, opens: 0, reads: 0, closes: 0 }],
  ["during stat", { stats: 1, opens: 0, reads: 0, closes: 0 }],
  ["during open", { stats: 1, opens: 1, reads: 0, closes: 1 }],
  ["during streaming", { stats: 1, opens: 1, reads: 1, closes: 1 }],
] as const)(
  "honors cancellation %s and closes any admitted descriptor",
  async (stage, { stats, opens, reads, closes }) => {
    const path = await zeroFilledFile("cancel", 2 * 65_536);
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
    const service = closedAfterTest(
      new ByteEntropyService({
        stat: inspectStat as typeof stat,
        open: inspectOpen,
      }),
    );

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
  },
);

it.each([false, true])(
  "retains completed Evidence when final close is cancelled (close fails: %s)",
  async (closeFails) => {
    const path = await zeroFilledFile("finalizer-cancel", 512);
    const controller = new AbortController();
    const reason = new Error("cancelled during close");
    const closeFailure = new Error("injected close failure");
    let failClose = closeFails;
    let closes = 0;
    const service = new ByteEntropyService({
      stat,
      open: async (...args) => {
        const file = await open(...args);
        const close = file.close.bind(file);
        vi.spyOn(file, "close").mockImplementation(async () => {
          closes += 1;
          controller.abort(reason);
          if (failClose) throw closeFailure;
          await close();
        });
        return file;
      },
    });

    onTestFinished(async () => {
      failClose = false;
      await service.close();
    });
    const result = await service.inspect(
      { path, block_size: 256 },
      { signal: controller.signal },
    );

    if (result.ok) throw new Error("Expected cancellation during finalization");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cleanupIncomplete: closeFails,
    });
    expect(result.error.cause).toBe(reason);
    const evidence = result.error.partialObservation;
    expect(evidence).toMatchObject({
      operation: "inspect_byte_entropy",
      confidence: "observed",
      normalized_result: {
        artifact: {
          path,
          bytes: 512,
          sha256: createHash("sha256").update(Buffer.alloc(512)).digest("hex"),
        },
        window: { offset: 0, length: 512 },
        file_entropy: 0,
        blocks: [
          { offset: 0, length: 256, entropy: 0 },
          { offset: 256, length: 256, entropy: 0 },
        ],
      },
    });
    expect(closes).toBe(1);
    if (closeFails) {
      expect(result.error.secondaryFailures).toMatchObject([
        { _tag: "AnalysisOutputError", cleanupIncomplete: true },
      ]);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cleanup_incomplete",
        retryable: false,
        details: { cleanup: "incomplete", execution_failure: "cancelled" },
      });
    } else {
      expect(result.error.secondaryFailures).toEqual([]);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cancelled",
      });
    }
    failClose = false;
    await service.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toBe(evidence);
    expect(closes).toBe(closeFails ? 2 : 1);
  },
);

it("reports a changed artifact when its parent directory moves during streaming", async () => {
  const root = await createTestTempDirectory("rea-entropy-moved-");
  const path = join(root, "bytes");
  await writeFile(path, Buffer.alloc(512));
  let moved = false;
  const service = new ByteEntropyService({
    stat,
    open: async (...args) => {
      const file = await open(...args);
      const read = file.read.bind(file);
      vi.spyOn(file, "read").mockImplementation(async (...readArgs) => {
        const result = await read(...readArgs);
        if (!moved) {
          moved = true;
          await rename(root, `${root}-moved`);
        }
        return result;
      });
      return file;
    },
  });
  try {
    expect(await service.inspect({ path, block_size: 256 })).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisArtifactChangedError" },
    });
  } finally {
    if (moved) await rename(`${root}-moved`, root);
  }
});

it("refuses a block series above the output-row limit before scanning", async () => {
  const path = await zeroFilledFile("block-limit", 0);
  await truncate(path, 32_768 * 256 + 1);
  const reads = windowedReads();
  const service = closedAfterTest(new ByteEntropyService(reads.files));

  const result = await service.inspect({ path, block_size: 256 });

  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      resource: "capacity",
      reportedLimits: {
        max_blocks: 32_768,
        requested_blocks: 32_769,
      },
    },
  });
  if (result.ok) throw new Error("Expected a capacity refusal");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "block_size",
        effective_value: 256,
        unit: "bytes",
        minimum: 256,
        maximum: 65536,
        default_value: 4096,
        applies_at: "next_call",
        required_value: 512,
      },
    },
    remediation: {
      action: expect.stringContaining(
        "Pass a larger block_size on the next inspect_byte_entropy call (at least 512 bytes",
      ),
    },
  });
  expect(reads.requests).toHaveLength(0);
});

it("names length when no block_size admits the window", () => {
  expect(
    byteEntropyWindowLimit(65536, 32_768 * 65536 + 1, 32_768 * 65536 + 1),
  ).toEqual({
    control_kind: "parameter",
    parameter: "length",
    effective_value: 32_768 * 65536 + 1,
    unit: "bytes",
    minimum: 0,
    maximum: 32_768 * 65536,
    default_value: 32_768 * 65536 + 1,
    applies_at: "next_call",
  });
  expect(
    byteEntropyWindowLimit(4096, 3 * 1024 ** 3, 3 * 1024 ** 3).maximum,
  ).toBe(32_768 * 4096);
});

it("retains a failed descriptor close and retries it before opening another file", async () => {
  const path = await zeroFilledFile("close-retry", 512);
  let failClose = true;
  let opens = 0;
  const service = new ByteEntropyService({
    stat,
    open: async (...args) => {
      opens += 1;
      const file = await open(...args);
      const close = file.close.bind(file);
      vi.spyOn(file, "close").mockImplementation(async () => {
        if (failClose) throw new Error("injected close failure");
        await close();
      });
      return file;
    },
  });

  onTestFinished(async () => {
    failClose = false;
    await service.close();
  });
  const first = await service.inspect({ path, block_size: 256 });
  if (first.ok) throw new Error("Expected the first close to fail");
  expect(first.error).toMatchObject({
    _tag: "AnalysisOutputError",
    cleanupIncomplete: true,
  });
  const observation = first.error.partialObservation;
  expect(observation).toMatchObject({
    operation: "inspect_byte_entropy",
    normalized_result: { artifact: { path, bytes: 512 }, file_entropy: 0 },
  });
  expect(opens).toBe(1);

  const retryDenied = await service.inspect({ path, block_size: 256 });
  expect(retryDenied).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError", cleanupIncomplete: true },
  });
  expect(opens).toBe(1);

  failClose = false;
  const recovered = await service.inspect({ path, block_size: 256 });
  expect(recovered.ok).toBe(true);
  expect(first.error.cleanupIncomplete).toBe(false);
  expect(first.error.partialObservation).toBe(observation);
  expect(opens).toBe(2);
});

it("preserves a primary read failure through failed close and resolves it on retry", async () => {
  const path = await zeroFilledFile("primary-close", 512);
  const readFailure = new Error("injected read failure");
  let failClose = true;
  let failRead = true;
  const service = new ByteEntropyService({
    stat,
    open: async (...args) => {
      const file = await open(...args);
      const read = file.read.bind(file);
      const close = file.close.bind(file);
      vi.spyOn(file, "read").mockImplementation(async (...readArgs) => {
        if (failRead) throw readFailure;
        return await read(...readArgs);
      });
      vi.spyOn(file, "close").mockImplementation(async () => {
        if (failClose) throw new Error("injected close failure");
        await close();
      });
      return file;
    },
  });

  onTestFinished(async () => {
    failClose = false;
    await service.close();
  });
  const first = await service.inspect({ path, block_size: 256 });
  if (first.ok) throw new Error("Expected the read and close to fail");
  expect(first.error).toMatchObject({
    cleanupIncomplete: true,
    cleanupPrimary: { _tag: "AnalysisOutputError" },
  });
  expect(first.error.cleanupPrimary?.cause).toBe(readFailure);
  expect(first.error.cause).toBeDefined();

  failClose = false;
  failRead = false;
  const recovered = await service.inspect({ path, block_size: 256 });
  expect(recovered.ok).toBe(true);
  expect(first.error.cleanupIncomplete).toBe(false);
});

it.each(["stat", "open"] as const)(
  "preserves %s access failure when the signal aborts before rejection is consumed",
  async (stage) => {
    const path = await zeroFilledFile("physical-failure", 512);
    const controller = new AbortController();
    const failure = Object.assign(new Error("access denied"), {
      code: "EACCES",
    });
    const reject = async () => {
      controller.abort({ request: "late cancellation" });
      throw failure;
    };
    const service = new ByteEntropyService({
      stat: stage === "stat" ? reject : stat,
      open: stage === "open" ? reject : open,
    });
    const result = await service.inspect(
      { path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected access failure");
    expect(result.error).toMatchObject({ _tag: "AnalysisAccessDeniedError" });
    expect(result.error.cause).toBe(failure);
    expect(result.error.partialObservation).toBeUndefined();
    await service.close();
  },
);

it.each([false, true])(
  "preserves read access failure through late cancellation (close fails: %s)",
  async (closeFails) => {
    const path = await zeroFilledFile("read-access", 512);
    const controller = new AbortController();
    const failure = Object.assign(new Error("read access denied"), {
      code: "EACCES",
    });
    let failClose = closeFails;
    const service = new ByteEntropyService({
      stat,
      open: async (...args) => {
        const file = await open(...args);
        const close = file.close.bind(file);
        vi.spyOn(file, "read").mockImplementation(async () => {
          controller.abort({ request: "late cancellation" });
          throw failure;
        });
        vi.spyOn(file, "close").mockImplementation(async () => {
          if (failClose) throw new Error("close denied");
          await close();
        });
        return file;
      },
    });
    onTestFinished(async () => {
      failClose = false;
      await service.close();
    });
    const result = await service.inspect(
      { path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected read failure");
    const primary = result.error.cleanupPrimary ?? result.error;
    expect(primary).toMatchObject({ _tag: "AnalysisAccessDeniedError" });
    expect(primary.cause).toBe(failure);
    expect(result.error.cleanupIncomplete).toBe(closeFails);
    expect(result.error.partialObservation).toBeUndefined();
    failClose = false;
    await service.close();
    expect(result.error.cleanupIncomplete).toBe(false);
  },
);

it("reads an admitted file even when Windows casing lookup is unavailable", async () => {
  const root = await createTestTempDirectory("rea-entropy-casing-unavailable-");
  const path = join(root, "readable.bin");
  await writeFile(path, Buffer.from([1, 2, 3, 4]));
  const selected = join(root, "share-selection.bin");
  const service = closedAfterTest(
    new ByteEntropyService(
      {
        stat: ((...args: Parameters<typeof stat>) =>
          stat(path, args[1])) as typeof stat,
        open: async () => open(path, "r"),
      },
      undefined,
      "win32",
    ),
  );
  const result = await service.inspect({ path: selected });
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    artifact: { bytes: 4 },
  });
  expect(result.value.caller_input_path).toBe(selected);
});
