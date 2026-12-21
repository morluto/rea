import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { createElfUnwindRangesService } from "../../../src/composition/binaryDiagnostics/elfUnwindRanges.js";
import { MAX_ELF_UNWIND_SYMBOL_TEXT_BYTES } from "../../../src/domain/native/elfUnwindRanges.js";
import { elfUnwindFixture } from "../../../src/native/elf/ElfUnwindTables.fixture.js";
import { compressedElfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectFileSelectionErrors } from "../../support/expectFileSelectionErrors.js";

describe("ELF unwind range stable filesystem boundary", () => {
  it("reports non-file and missing selections as caller input errors", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-files-");
    const path = join(root, "program");
    const alias = join(root, "alias");
    await writeFile(path, elfUnwindFixture());
    await symlink(path, alias);
    const service = createElfUnwindRangesService();
    try {
      await expectFileSelectionErrors(service, "inspect_elf_unwind_ranges", {
        root,
        alias,
        path,
      });
    } finally {
      await service.close();
    }
  });

  it("accepts a header whose search table is omitted, as GNU ld writes it", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-omit-");
    const path = join(root, "program");
    await writeFile(
      path,
      elfUnwindFixture({ header: "match", headerCount: "omit" }),
    );
    const service = createElfUnwindRangesService();
    try {
      const result = await service.inspect({ path });
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject({
        eh_frame_hdr: { status: "present", fde_count: null, table_entries: 0 },
        coverage: { status: "complete", eh_frame_hdr_agreement: "unavailable" },
      });
    } finally {
      await service.close();
    }
  });

  it("returns an ELF32 range whose end wraps at the address width", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-wrap-");
    const path = join(root, "program");
    await writeFile(
      path,
      elfUnwindFixture({
        bits: 32,
        header: "match",
        unsignedPcrel: { size: 0xffffff00 },
      }),
    );
    const service = createElfUnwindRangesService();
    try {
      const result = await service.inspect({ path });
      if (!result.ok) throw result.error;
      const report = result.value.normalized_result as {
        ranges: { start: string; end: string; size: string }[];
      };
      const first = report.ranges[0];
      if (first === undefined) throw new Error("Expected a range");
      expect(first.size).toBe(String(0xffffff00));
      expect(BigInt(first.end)).toBe(
        BigInt.asUintN(32, BigInt(first.start) + 0xffffff00n),
      );
    } finally {
      await service.close();
    }
  });
});

describe("ELF unwind range budgets", () => {
  it("names max_structure_bytes when a header table exceeds it", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-structure-");
    const path = join(root, "program");
    await writeFile(path, elfUnwindFixture());
    const service = createElfUnwindRangesService();
    try {
      const refused = await service.inspect({ path, max_structure_bytes: 64 });
      if (refused.ok) throw new Error("Expected a max_structure_bytes refusal");
      expect(refused.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        resource: "memory",
        limit: {
          control_kind: "parameter",
          parameter: "max_structure_bytes",
          effective_value: 64,
          unit: "bytes",
          minimum: 64,
          maximum: 512 * 1024 * 1024,
          default_value: 16 * 1024 * 1024,
          applies_at: "next_call",
        },
      });
      expect(
        (await service.inspect({ path, max_structure_bytes: 65536 })).ok,
      ).toBe(true);
    } finally {
      await service.close();
    }
  });

  it("reports max_text_bytes when symbol-name text on one page exceeds it", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-names-");
    const path = join(root, "program");
    await writeFile(
      path,
      elfUnwindFixture({ header: "absent", suffixNames: 300 }),
    );
    const service = createElfUnwindRangesService();
    try {
      const result = await service.inspect({ path, limit: 300 });
      if (result.ok) throw new Error("Expected symbol-name text failure");
      expect(result.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        retryable: false,
        reportedLimits: {
          limit: 300,
          maximum_bytes: MAX_ELF_UNWIND_SYMBOL_TEXT_BYTES,
        },
        limit: {
          control_kind: "parameter",
          parameter: "max_text_bytes",
          effective_value: MAX_ELF_UNWIND_SYMBOL_TEXT_BYTES,
          default_value: MAX_ELF_UNWIND_SYMBOL_TEXT_BYTES,
          minimum: 1,
          maximum: 256 * 1024 * 1024,
          unit: "bytes",
          applies_at: "next_call",
        },
        cause: {
          failure: {
            kind: "limit",
            format: "elf-unwind-ranges",
            limit: {
              name: "symbol_name_text_bytes",
              maximum: MAX_ELF_UNWIND_SYMBOL_TEXT_BYTES,
            },
          },
        },
      });
      expect(result.error).toHaveProperty("fixedAllowance", undefined);
      expect(result.error).not.toHaveProperty("limit.required_value");
      const projected = projectAnalysisError(result.error);
      expect(projected.message).toContain("smaller limit than 300");
      expect(projected.message).toContain("offset");
      expect(projected.remediation.action).toContain("max_text_bytes");
      expect(projected.remediation.action).not.toContain("max_ranges budget");
      const smaller = await service.inspect({ path, limit: 200 });
      expect(smaller.ok).toBe(true);
      const raised = await service.inspect({
        path,
        limit: 300,
        max_text_bytes: 20 * 1024 * 1024,
      });
      expect(raised.ok).toBe(true);
    } finally {
      await service.close();
    }
  });

  it("refuses a symbol name exceeding a lowered max_text_bytes and succeeds once raised", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-text-low-");
    const path = join(root, "program");
    await writeFile(path, elfUnwindFixture());
    const service = createElfUnwindRangesService();
    try {
      const refused = await service.inspect({ path, max_text_bytes: 1 });
      if (refused.ok) throw new Error("Expected a max_text_bytes refusal");
      expect(refused.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        retryable: false,
        limit: {
          control_kind: "parameter",
          parameter: "max_text_bytes",
          effective_value: 1,
          default_value: MAX_ELF_UNWIND_SYMBOL_TEXT_BYTES,
          minimum: 1,
          maximum: 256 * 1024 * 1024,
          unit: "bytes",
          applies_at: "next_call",
        },
      });
      expect(refused.error).not.toHaveProperty("limit.required_value");
      const raised = await service.inspect({ path, max_text_bytes: 5 });
      if (!raised.ok) throw raised.error;
      expect(raised.value.parameters).toEqual({ path, max_text_bytes: 5 });
      const defaulted = await service.inspect({ path });
      if (!defaulted.ok) throw defaulted.error;
      expect(defaulted.value.parameters).toEqual({ path });
    } finally {
      await service.close();
    }
  });

  it("returns typed resource and cancellation failures", async () => {
    const root = await createTestTempDirectory("rea-elf-unwind-budget-");
    const path = join(root, "program");
    await writeFile(path, elfUnwindFixture());
    const service = createElfUnwindRangesService();
    try {
      const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
      if (tooSmall.ok) throw new Error("Expected resource budget failure");
      expect(tooSmall.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        resource: "file-size",
        reportedLimits: { max_file_bytes: 64 },
      });
      const tooMany = await service.inspect({ path, max_ranges: 1 });
      if (tooMany.ok) throw new Error("Expected range budget failure");
      expect(tooMany.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        resource: "capacity",
        reportedLimits: { max_ranges: 1 },
        limit: { parameter: "max_ranges", effective_value: 1, maximum: 65536 },
        cause: {
          failure: {
            kind: "limit",
            format: "elf-unwind-ranges",
            field: "CIE",
            offset: expect.any(Number),
            limit: { name: "max_ranges", maximum: 1 },
          },
        },
      });
      const cancelled = await service.inspect(
        { path },
        { signal: AbortSignal.abort() },
      );
      if (cancelled.ok) throw new Error("Expected cancellation");
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    } finally {
      await service.close();
    }
  });
});

it("cancels a many-frame compressed section-name table", async () => {
  const root = await createTestTempDirectory("rea-elf-unwind-cancel-");
  const path = join(root, "program");
  const frame = Buffer.from([
    0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x01, 0x09, 0x00, 0x00, 0x61,
  ]);
  const frames = Buffer.alloc(frame.length * 32);
  for (let index = 0; index < 32; index += 1)
    frame.copy(frames, index * frame.length);
  await writeFile(
    path,
    compressedElfNoteFixture(64, true, 2, ".note.gnu.build-id", frames),
  );
  const reason = new Error("stop unwind frames");
  const controller = new AbortController();
  const yieldImpl = scheduler.yield.bind(scheduler);
  let yields = 0;
  const spy = vi.spyOn(scheduler, "yield").mockImplementation(async () => {
    yields += 1;
    await yieldImpl();
    if (yields === 1) controller.abort(reason);
  });
  const service = createElfUnwindRangesService();
  try {
    const result = await service.inspect(
      { path },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "inspect_elf_unwind_ranges",
      cause: reason,
    });
  } finally {
    spy.mockRestore();
    await service.close();
  }
});
