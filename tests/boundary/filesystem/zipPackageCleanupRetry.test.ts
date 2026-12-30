import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNugetNupkgService } from "../../../src/composition/nugetNupkg.js";
import { createPythonWheelService } from "../../../src/composition/pythonWheel.js";
import { createSquirrelPackageService } from "../../../src/composition/squirrelPackage.js";
import { createVsixPackageService } from "../../../src/composition/vsixPackage.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { nugetNupkgFixture } from "../../../src/nuget/NugetNupkg.fixture.js";
import { pythonWheelFixture } from "../../../src/python/PythonWheel.fixture.js";
import * as stableArtifact from "../../../src/resources/readStableArtifact.js";
import { squirrelFullPackage } from "../../../src/squirrel/SquirrelPackage.fixture.js";
import { vsixPackageFixture } from "../../../src/vsix/VsixPackage.fixture.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it.each([
  {
    name: "NuGet package",
    file: "Demo.Package.1.0.0.nupkg",
    fixture: nugetNupkgFixture,
    createService: createNugetNupkgService,
  },
  {
    name: "Squirrel package",
    file: "DemoApp-1.2.3-full.nupkg",
    fixture: () => squirrelFullPackage(),
    createService: createSquirrelPackageService,
  },
  {
    name: "Python wheel",
    file: "demo_pkg-1.0-py3-none-any.whl",
    fixture: pythonWheelFixture,
    createService: createPythonWheelService,
  },
  {
    name: "VSIX package",
    file: "demo.hello-1.2.3.vsix",
    fixture: vsixPackageFixture,
    createService: createVsixPackageService,
  },
])(
  "cancels a $name inspection waiting for an earlier package descriptor close",
  async ({ file, fixture, createService }) => {
    const bytes = await fixture();
    const path = await createTestTempFile(
      "rea-zip-package-cleanup-",
      file,
      bytes,
    );
    const service = createService();
    const retry = phaseGate();
    const closeHandle = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockRejectedValueOnce(new Error("package descriptor close failed"))
      .mockImplementationOnce(async function (this: OwnedFileHandle) {
        await retry.hold();
        await closeHandle.call(this);
      });
    const buffered = vi.spyOn(stableArtifact, "readStableArtifact");
    const ranged = vi.spyOn(stableArtifact, "withStableArtifactHandle");
    const readCount = () =>
      buffered.mock.calls.length + ranged.mock.calls.length;
    onTestFinished(async () => {
      close.mockRestore();
      buffered.mockRestore();
      ranged.mockRestore();
      await service.close();
    });

    const first = await service.inspect({ path });
    if (first.ok) throw new Error("Package cleanup failure published success");
    expect(first.error.cleanupResources).toEqual([path]);
    const descriptor = close.mock.contexts[0];
    if (!(descriptor instanceof OwnedFileHandle))
      throw new Error("Missing retained package descriptor");

    const controller = new AbortController();
    const waiting = service.inspect({ path }, { signal: controller.signal });
    try {
      await retry.reached(waiting, "retained package descriptor close retry");
      const reason = new Error("cancel while waiting for package cleanup");
      controller.abort(reason);
      const result = await Promise.race([
        waiting,
        nextTurn("waiting for earlier package cleanup" as const),
      ]);
      if (typeof result === "string") throw new Error(result);
      if (result.ok)
        throw new Error("Cancelled package inspection published success");
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
      });
      expect(result.error.partialObservation).toBeUndefined();
      expect(readCount()).toBe(1);
      expect(close.mock.contexts[1]).toBe(descriptor);
      expect(descriptor.handle.fd).toBeGreaterThanOrEqual(0);
      expect(first.error.cleanupIncomplete).toBe(true);
    } finally {
      retry.release();
      await waiting;
    }

    const recovered = await service.inspect({ path });
    if (!recovered.ok) throw recovered.error;
    expect(recovered.value.normalized_result).toMatchObject({
      artifact: { path, bytes: bytes.length },
      coverage: { status: "complete" },
    });
    expect(readCount()).toBe(2);
    expect(close).toHaveBeenCalledTimes(3);
    expect(descriptor.handle.fd).toBe(-1);
    expect(first.error.cleanupIncomplete).toBe(false);
  },
);
