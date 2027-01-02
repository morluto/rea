import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { inspectElfNotesInputSchema } from "../../../src/domain/native/elfNotes.js";
import { ElfNotesProvider } from "../../../src/native/elf/ElfNotesProvider.js";
import { elfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { expectDescriptorRetryCancellation } from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels ELF note inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-elf-notes-cancel-"),
    "program",
  );
  await writeFile(path, elfNoteFixture());
  const recovered = await expectDescriptorRetryCancellation({
    openFile: vi.mocked(open),
    provider: new ElfNotesProvider(),
    input: inspectElfNotesInputSchema.parse({ path }),
    operation: "inspect_elf_notes",
  });
  expect(recovered.entries.length).toBeGreaterThan(0);
});
