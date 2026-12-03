import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DevicetreeProvider } from "../../../src/firmware/devicetree/DevicetreeProvider.js";
import { DevicetreeService } from "../../../src/application/binaryDiagnostics/DevicetreeService.js";
import { devicetreeFixture } from "../../../src/domain/firmware/devicetree.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  expectFileSnapshotFinalization,
  fileSnapshotFinalizationModes,
} from "../../support/expectFileSnapshotFinalization.js";

it.each(fileSnapshotFinalizationModes)(
  "retains completed devicetree acquisition through %s",
  async (mode) => {
    const root = await createTestTempDirectory("rea-dtb-finalization-");
    const path = join(root, "board.dtb");
    const bytes = devicetreeFixture();
    await writeFile(path, bytes);
    await expectFileSnapshotFinalization(
      mode,
      () => new DevicetreeService(new DevicetreeProvider()),
      { path, bytes },
      {
        summary: { model: "Test board" },
      },
    );
  },
);
