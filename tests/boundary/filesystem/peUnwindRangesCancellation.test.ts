import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { inspectPeUnwindRangesInputSchema } from "../../../src/domain/native/peUnwindRanges.js";
import { PeUnwindRangesProvider } from "../../../src/native/pe/PeUnwindRangesProvider.js";
import {
  peUnwindImage,
  unwindInfo,
} from "../../../src/native/pe/PeUnwindRanges.fixture.js";
import { expectDescriptorRetryCancellation } from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels PE unwind inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-pe-unwind-cancel-"),
    "image.exe",
  );
  await writeFile(
    path,
    peUnwindImage({
      entries: [{ begin: 0x1000, end: 0x1100, unwind: 0x2000 }],
      blobs: [{ rva: 0x2000, bytes: unwindInfo(0, 0) }],
    }),
  );
  const recovered = await expectDescriptorRetryCancellation({
    openFile: vi.mocked(open),
    provider: new PeUnwindRangesProvider(),
    input: inspectPeUnwindRangesInputSchema.parse({ path }),
    operation: "inspect_pe_unwind_ranges",
  });
  expect(recovered.entries).toHaveLength(1);
});
