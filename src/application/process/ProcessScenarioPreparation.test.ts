import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as filesystemSnapshot from "../../process/capture/FilesystemSnapshot.js";

import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { processScenarioSchema } from "../../domain/process/processScenario.js";
import { err, ok } from "../../domain/result.js";
import { ProcessCaptureError } from "../../process/capture/ProcessCaptureError.js";
import { prepareProcessScenarioPlan } from "./ProcessScenarioPreparation.js";

afterEach(() => vi.restoreAllMocks());

const capturePlatform = "linux";

it.skipIf(process.platform === "win32")(
  "rejects observation roots that capture admission rejects",
  async () => {
    const root = await createTestTempDirectory("rea-process-plan-");
    const file = join(root, "selected");
    await writeFile(file, "not a directory");
    const scenario = processScenarioSchema.parse({
      executable: process.execPath,
      working_directory: root,
      filesystem_observation_paths: [join(file, "child")],
    });

    const prepared = await prepareProcessScenarioPlan(
      scenario,
      {},
      process.platform,
    );

    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.error).toMatchObject({
      _tag: "ProcessCaptureError",
      userMessage: "filesystem observation admission failed",
    });
  },
);

it("reports cancellation normalized inside admission as planning cancellation", async () => {
  const scenario = processScenarioSchema.parse({
    executable: process.execPath,
    working_directory: ".",
  });
  const controller = new AbortController();
  vi.spyOn(
    filesystemSnapshot,
    "admitFilesystemObservationRoots",
  ).mockImplementationOnce(() => {
    controller.abort("caller stopped during admission");
    return Promise.resolve(
      err(
        new ProcessCaptureError("filesystem observation admission failed", {
          cause: controller.signal.reason,
        }),
      ),
    );
  });
  const prepared = await prepareProcessScenarioPlan(
    scenario,
    {},
    capturePlatform,
    controller.signal,
  );

  expect(prepared.ok).toBe(false);
  if (prepared.ok) return;
  expect(prepared.error._tag).toBe("AnalysisCancelledError");
  expect(prepared.error).toMatchObject({
    cause: "caller stopped during admission",
  });
});

it("reports cancellation after the last awaited admission step", async () => {
  const scenario = processScenarioSchema.parse({
    executable: process.execPath,
    working_directory: ".",
  });
  const controller = new AbortController();
  const admission = phaseGate();
  let admissionCalls = 0;

  vi.spyOn(
    filesystemSnapshot,
    "admitFilesystemObservationRoots",
  ).mockImplementationOnce(async () => {
    admissionCalls += 1;
    await admission.hold();
    return ok(undefined);
  });
  const planning = prepareProcessScenarioPlan(
    scenario,
    {},
    capturePlatform,
    controller.signal,
  );

  try {
    await admission.reached(planning, "root admission");
    expect(admissionCalls).toBe(1);
    expect(controller.signal.aborted).toBe(false);
    controller.abort("caller stopped after admission");
  } finally {
    admission.release();
    await planning;
  }

  const prepared = await planning;
  expect(admissionCalls).toBe(1);
  expect(prepared.ok).toBe(false);
  if (prepared.ok) return;
  expect(prepared.error._tag).toBe("AnalysisCancelledError");
  expect(prepared.error).toMatchObject({
    cause: "caller stopped after admission",
  });
});
