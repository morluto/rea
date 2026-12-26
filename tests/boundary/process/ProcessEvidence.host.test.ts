import { fileURLToPath } from "node:url";
import { ProcessOwnershipEvidenceOwner } from "../../../src/process/ProcessOwnershipEvidence.js";
import { expect, it } from "vitest";

import { emptyUnverifiedProcessCapture } from "../../../src/domain/process/processCapture.fixture.js";
import { parseProcessCapture } from "../../../src/domain/process/processCaptureParsing.js";
import { processScenarioSchema } from "../../../src/domain/process/processScenario.js";
import { createProcessCaptureEvidence } from "../../../src/application/process/ProcessEvidence.js";
import {
  createRunManifest,
  observeLaunchedExecutable,
  observeSelectedExecutable,
  observeSettlement,
} from "../../../src/process/capture/ProcessCaptureLifecycle.js";

it.each([
  ["win32", "program.exe"],
  ["linux", "directory\\program.exe"],
  ["darwin", "directory\\program.exe"],
] as const)(
  "interprets the executable name using the captured %s host",
  (platform, expectedName) => {
    const scenario = processScenarioSchema.parse({
      executable: "/fixtures/directory\\program.exe",
      working_directory: process.cwd(),
      events: [],
    });
    const base = emptyUnverifiedProcessCapture();
    const capture = parseProcessCapture({
      ...base,
      manifest: { ...base.manifest, platform },
    });
    expect(
      createProcessCaptureEvidence(scenario, capture).parameters
        .executable_name,
    ).toBe(expectedName);
  },
);

it("stamps process Evidence from the capture manifest host", () => {
  const scenario = processScenarioSchema.parse({
    executable: process.execPath,
    working_directory: process.cwd(),
    events: [],
  });
  const base = emptyUnverifiedProcessCapture();
  const capture = parseProcessCapture({
    ...base,
    manifest: {
      ...base.manifest,
      platform: "linux",
      architecture: "arm64",
    },
  });

  expect(
    createProcessCaptureEvidence(scenario, capture).environment,
  ).toMatchObject({
    id: "linux-arm64",
    platform: "linux",
    architecture: "arm64",
  });
});

it("uses one selected host identity for manifest and settlement", async () => {
  const scenario = processScenarioSchema.parse({
    executable: fileURLToPath(import.meta.url),
    working_directory: process.cwd(),
    events: [],
  });
  const selectedHost = {
    platform: "win32",
    architecture: "arm64",
  } as const;
  const selectedExecutable = await observeSelectedExecutable(
    scenario.executable,
  );
  const manifest = await createRunManifest(
    scenario,
    new Date(0),
    new Date(1),
    observeLaunchedExecutable(scenario.executable, selectedExecutable),
    { state: "withheld-by-caller" },
    selectedHost,
  );
  const events: string[] = [];
  const result = await observeSettlement({
    runId: "run",
    processGroupIds: [],
    settleMs: 0,
    recordEvent: (event) => events.push(event),
    platform: selectedHost.platform,
    ownershipEvidence: new ProcessOwnershipEvidenceOwner(),
  });

  expect(manifest).toMatchObject({
    ...selectedHost,
    executable_identity: { state: "path_metadata_unchanged" },
  });
  expect(result).toEqual({ state: "unverifiable", elapsed_ms: 0 });
  expect(events).toEqual(["lifecycle"]);
});
