import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import {
  systemDoctorHost,
  type DoctorHost,
} from "../../../src/application/Doctor.js";
import { createPeResourcesService } from "../../../src/composition/binaryDiagnostics/peResources.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import type { DoctorCheck } from "../../../src/ports/DoctorProviderInspection.js";
import { withWindowsFilesHeld } from "../../support/process/windowsFileHolder.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const busy = vi.hoisted(() => ({ path: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    open: async (...args: Parameters<typeof filesystem.open>) => {
      if (busy.path !== "" && args[0] === busy.path)
        throw Object.assign(
          new Error(`EBUSY: resource busy or locked, open '${busy.path}'`),
          { code: "EBUSY", errno: -4082, syscall: "open", path: busy.path },
        );
      return filesystem.open(...args);
    },
  };
});

const expectRetryableBusyTarget = (
  error: Parameters<typeof projectAnalysisError>[0],
  path: string,
) => {
  expect(error).toMatchObject({
    _tag: "BinaryTargetError",
    path,
    constraint: "target_in_use",
  });
  expect(projectAnalysisError(error)).toMatchObject({
    code: "target_unavailable",
    category: "unavailable",
    retryable: true,
    message: expect.stringContaining("busy"),
    remediation: {
      action:
        "Wait for the file to become available or select a readable copy, then retry.",
    },
    details: { path, constraint: "target_in_use" },
  });
};

const inspectDoctorTarget = (host: DoctorHost, path: string) => {
  if (host.inspectTarget === undefined)
    throw new Error("The system doctor host must inspect targets");
  return host.inspectTarget(path);
};

const expectBusyDoctorTarget = (check: DoctorCheck, path: string) =>
  expect(check).toMatchObject({
    name: "target",
    ok: false,
    classification: "runtime_failure",
    detail: path,
    details: { constraint: "target_in_use" },
    remediation:
      "Wait for the file to become available or select a readable copy, then retry.",
  });

it("reports a selected target held by another process as retryable and unavailable", async () => {
  const workspace = await createTestWorkspace("rea-target-busy-");
  const path = join(workspace.root, "busy.exe");
  await writeFile(path, pe(0x8664));
  onTestFinished(async () => {
    busy.path = "";
    await removeTestWorkspace(workspace.root);
  });
  busy.path = path;

  const result = await parseBinaryTarget(path, { cwd: workspace.root });
  if (result.ok) throw new Error("Expected a busy target rejection");
  expectRetryableBusyTarget(result.error, path);

  busy.path = "";
  expect((await parseBinaryTarget(path, { cwd: workspace.root })).ok).toBe(
    true,
  );
});

it("classifies a busy doctor target as a runtime failure, not an unsupported target", async () => {
  const workspace = await createTestWorkspace("rea-doctor-target-busy-");
  const path = join(workspace.root, "busy.exe");
  await writeFile(path, pe(0x8664));
  const doctor = systemDoctorHost();
  onTestFinished(async () => {
    busy.path = "";
    await doctor.close?.();
    await removeTestWorkspace(workspace.root);
  });
  busy.path = path;

  expectBusyDoctorTarget(await inspectDoctorTarget(doctor, path), path);

  busy.path = "";
  expect(await inspectDoctorTarget(doctor, path)).toMatchObject({
    ok: true,
    classification: "healthy",
  });
});

it("reports a selected PE image held by another process as retryable and unavailable", async () => {
  const workspace = await createTestWorkspace("rea-pe-resources-busy-");
  const path = join(workspace.root, "busy.exe");
  await writeFile(path, peResourceFixture().bytes);
  const service = createPeResourcesService();
  onTestFinished(async () => {
    busy.path = "";
    await service.close();
    await removeTestWorkspace(workspace.root);
  });
  busy.path = path;

  const result = await service.inspect({ path });
  if (result.ok) throw new Error("Expected a busy PE image rejection");
  expectRetryableBusyTarget(result.error, path);

  busy.path = "";
  expect((await service.inspect({ path })).ok).toBe(true);
});

it.runIf(process.platform === "win32")(
  "retries target resolution, doctor and PE inspection after Windows releases exclusive access",
  async () => {
    const workspace = await createTestWorkspace("rea-target-busy-native-");
    const target = join(workspace.root, "target.exe");
    const image = join(workspace.root, "image.exe");
    await writeFile(target, pe(0x8664));
    await writeFile(image, peResourceFixture().bytes);
    const service = createPeResourcesService();
    const doctor = systemDoctorHost();
    onTestFinished(async () => {
      await service.close();
      await doctor.close?.();
      await removeTestWorkspace(workspace.root);
    });
    await withWindowsFilesHeld([target, image], async () => {
      const resolved = await parseBinaryTarget(target, { cwd: workspace.root });
      if (resolved.ok) throw new Error("Expected a busy target rejection");
      expectRetryableBusyTarget(resolved.error, target);
      expectBusyDoctorTarget(await inspectDoctorTarget(doctor, target), target);

      const inspected = await service.inspect({ path: image });
      if (inspected.ok) throw new Error("Expected a busy PE image rejection");
      expectRetryableBusyTarget(inspected.error, image);
    });

    expect((await parseBinaryTarget(target, { cwd: workspace.root })).ok).toBe(
      true,
    );
    expect(await inspectDoctorTarget(doctor, target)).toMatchObject({
      ok: true,
      classification: "healthy",
    });
    expect((await service.inspect({ path: image })).ok).toBe(true);
  },
  20_000,
);

it.runIf(process.platform === "win32")(
  "never starts inspection if Windows can only lock the first file",
  async () => {
    const workspace = await createTestWorkspace("rea-target-busy-partial-");
    onTestFinished(() => removeTestWorkspace(workspace.root));
    const first = join(workspace.root, "first.exe");
    await writeFile(first, pe(0x8664));
    const inspect = vi.fn(async () => undefined);
    await expect(
      withWindowsFilesHeld(
        [first, join(workspace.root, "missing.exe")],
        inspect,
      ),
    ).rejects.toThrow(
      "Windows exclusive file access was not acknowledged before the triggering operation settled",
    );
    expect(inspect).not.toHaveBeenCalled();
    expect((await parseBinaryTarget(first, { cwd: workspace.root })).ok).toBe(
      true,
    );
  },
  20_000,
);
