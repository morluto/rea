import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { createElfDependenciesService } from "../../composition/binaryDiagnostics/elfDependencies.js";
import { createElfNotesService } from "../../composition/binaryDiagnostics/elfNotes.js";
import { readElfTableDeclarations } from "../../domain/elfDeclaredRanges.js";
import { elfDependencyFixture } from "./ElfDependencies.fixture.js";
import { elfNoteFixture } from "./ElfNotes.fixture.js";

const tools = [
  {
    operation: "inspect_elf_dependencies",
    foreignFormat: "native-binary",
    service: createElfDependenciesService,
    image: (bits: 32 | 64) => elfDependencyFixture({ bits }),
  },
  {
    operation: "inspect_elf_notes",
    foreignFormat: "elf",
    service: createElfNotesService,
    image: (bits: 32 | 64) => elfNoteFixture({ bits }),
  },
] as const;

const inspect = async (
  tool: (typeof tools)[number],
  bytes: Buffer,
): Promise<Awaited<ReturnType<ReturnType<typeof tool.service>["inspect"]>>> => {
  const root = await createTestTempDirectory("rea-elf-short-header-");
  const path = join(root, "program");
  await writeFile(path, bytes);
  const service = tool.service();
  try {
    return await service.inspect({ path });
  } finally {
    await service.close();
  }
};

describe.each(tools)("$operation on a short ELF file", (tool) => {
  it("keeps the tool-specific format for a foreign short input", async () => {
    const result = await inspect(tool, Buffer.from([0x7f, 0x45, 0x58]));
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        failure: {
          kind: "unrecognized",
          format: tool.foreignFormat,
        },
      },
    });
  });

  it.each([
    [32, 3],
    [32, 15],
    [64, 4],
    [64, 15],
  ] as const)(
    "reports an ELF%i file of %i bytes as a truncated identification",
    async (bits, availableBytes) => {
      const result = await inspect(
        tool,
        tool.image(bits).subarray(0, availableBytes),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: tool.operation,
        failure: {
          kind: "truncated",
          format: "elf",
          offset: 0,
          field: "identification",
          extent: { availableBytes, requiredBytes: 16 },
        },
      });
    },
  );

  it.each([
    [32, 52],
    [64, 64],
  ] as const)(
    "reports an ELF%i file one byte short of its %i-byte header as truncated",
    async (bits, requiredBytes) => {
      const availableBytes = requiredBytes - 1;
      const result = await inspect(
        tool,
        tool.image(bits).subarray(0, availableBytes),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: tool.operation,
        failure: {
          kind: "truncated",
          format: "elf",
          offset: 0,
          field: "header",
          extent: { availableBytes, requiredBytes },
        },
      });
    },
  );

  it.each([32, 64] as const)(
    "still reads the complete ELF%i image",
    async (bits) => {
      const result = await inspect(tool, tool.image(bits));
      expect(result.ok).toBe(true);
    },
  );
});

it("retains a structured short-header failure through ELF table declarations", () => {
  const prefix = elfDependencyFixture({ bits: 64 }).subarray(0, 20);
  expect(readElfTableDeclarations(prefix, 64).next()).toMatchObject({
    done: true,
    value: {
      ok: false,
      error: {
        failure: {
          kind: "truncated",
          format: "elf",
          field: "header",
          offset: 0,
          extent: { availableBytes: 20, requiredBytes: 64 },
        },
      },
    },
  });
});
