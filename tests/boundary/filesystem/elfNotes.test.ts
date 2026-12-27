import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createElfNotesService } from "../../../src/composition/binaryDiagnostics/elfNotes.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { elfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("ELF note stable filesystem boundary", () => {
  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-elf-notes-budget-");
    const path = join(root, "program");
    const bytes = elfNoteFixture();
    await writeFile(path, bytes);
    const service = createElfNotesService();
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error._tag).toBe("AnalysisResourceConstraintError");
    expect(projectAnalysisError(tooSmall.error).details).toMatchObject({
      reported_limits: {
        boundary: "max_file_bytes",
        maximum: 64,
        required: String(bytes.length),
      },
      limit: {
        required_value: bytes.length,
        control_kind: "parameter",
        parameter: "max_file_bytes",
        effective_value: 64,
        unit: "bytes",
        minimum: 64,
        maximum: 536870912,
        default_value: 67108864,
        applies_at: "next_call",
      },
    });
    const fewEntries = await service.inspect({ path, max_entries: 1 });
    if (fewEntries.ok) throw new Error("Expected note entry budget failure");
    expect(projectAnalysisError(fewEntries.error).details).toMatchObject({
      limit: {
        control_kind: "parameter",
        parameter: "max_entries",
        effective_value: 1,
        unit: "count",
        minimum: 1,
        maximum: 256,
        default_value: 128,
        applies_at: "next_call",
      },
    });
    expect((await service.inspect({ path, max_entries: 256 })).ok).toBe(true);
  });
});
