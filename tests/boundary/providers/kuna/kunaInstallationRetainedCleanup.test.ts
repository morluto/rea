import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it } from "vitest";

import { RegularFileOperationCancelled } from "../../../../src/filesystem/RegularFile.js";
import {
  createKunaResourceScope,
  inspectKunaInstallation,
} from "../../../../src/kuna/KunaInstallation.js";
import { HOST_PLATFORM } from "../../../../src/platform/HostPlatform.js";
import { ArtifactResourceScope } from "../../../../src/resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";
import { writeFakeKuna } from "./fakeKuna.js";

it.skipIf(process.platform === "win32")(
  "cancels installation inspection waiting for retained cleanup",
  async () => {
    const root = await createTestTempDirectory("rea-kuna-installation-cancel-");
    const executable = await writeFakeKuna(root);
    const resources = new ArtifactResourceScope();
    const gate = phaseGate();
    const kunaResources = createKunaResourceScope(resources.forCloseOwners());
    kunaResources.owner.retain(
      { close: () => gate.hold() },
      "kuna installation command",
    );
    const controller = new AbortController();
    try {
      const inspection = inspectKunaInstallation(
        { REA_KUNA_COMMAND: executable },
        {
          platform: HOST_PLATFORM.platform,
          resourceScope: kunaResources.owner,
          signal: controller.signal,
        },
      );
      const outcome = inspection.then(
        (value) => ({ ok: true as const, value }),
        (cause: unknown) => ({ ok: false as const, cause }),
      );
      await gate.reached(outcome, "retained installation cleanup");
      const reason = new Error(
        "Cancelled while installation cleanup is retained",
      );
      controller.abort(reason);
      const settled = await Promise.race([
        outcome,
        nextTurn("waiting for retained cleanup" as const),
      ]);
      if (typeof settled === "string") throw new Error(settled);
      if (settled.ok) throw new Error("Expected cancellation");
      expect(settled.cause).toBeInstanceOf(RegularFileOperationCancelled);
      expect(settled.cause).toMatchObject({ reason });
      expect(resources.hasPending).toBe(true);
    } finally {
      gate.release();
      await resources.close();
    }
  },
);
