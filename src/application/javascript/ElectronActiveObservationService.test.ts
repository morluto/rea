import { chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { electronActiveObservationInputSchema } from "../../domain/javascript/electronActiveObservation.js";
import { ok } from "../../domain/result.js";
import { digestCanonicalValue } from "../../domain/canonicalDigest.js";
import { createElectronActiveObservationFixtureResult } from "../../domain/javascript/electronActiveObservation.fixture.js";
import { withoutSearchPermission } from "../../../tests/fixtures/permissionDenial.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import type { ElectronActiveObservationPort } from "../../ports/javascript/ElectronActiveObservationPort.js";
import { captureElectronScenario } from "./ElectronActiveObservationService.js";

const SKIP_PERMISSIONS =
  process.platform === "win32" || process.getuid?.() === 0;

const identity = () => ({ id: "test", name: "test", version: "1" });
const recordingProvider = () => ({
  identity,
  capture: vi.fn<ElectronActiveObservationPort["capture"]>(),
});

const scenario = (application_path: string, application_root?: string) =>
  electronActiveObservationInputSchema.parse({
    executable_path: process.execPath,
    application_path,
    ...(application_root ? { application_root } : {}),
  });

const fixture = async () => {
  const root = await createTestTempDirectory("rea-electron-admission-");
  const readable = join(root, "readable");
  await mkdir(readable);
  const application = join(readable, "main.js");
  await writeFile(application, "module.exports = {};\n");
  return { root, readable, application };
};

const denialFixture = async () => {
  const paths = await fixture();
  const denied = join(paths.root, "denied");
  await mkdir(join(denied, "root"), { recursive: true });
  const executable = join(denied, "electron");
  await writeFile(executable, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(denied, "main.js"), "module.exports = {};\n");
  return { ...paths, denied, executable };
};

it
  .skipIf(SKIP_PERMISSIONS)
  .each(["application_path", "application_root", "executable_path"] as const)(
  "reports a search-denied %s as host access denial before any provider work",
  async (field) => {
    const { denied, readable, executable } = await denialFixture();
    const selected = {
      application_path: join(denied, "main.js"),
      application_root: join(denied, "root"),
      executable_path: executable,
    }[field];
    const provider = recordingProvider();
    const result = await withoutSearchPermission(denied, () =>
      captureElectronScenario(
        provider,
        electronActiveObservationInputSchema.parse({
          executable_path: process.execPath,
          application_path: join(readable, "main.js"),
          actions: [],
          [field]: selected,
        }),
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "access_denied",
      category: "unavailable",
      details: {
        operation: "capture_electron_scenario",
        path: selected,
        system_code: "EACCES",
        boundary: "filesystem-read",
      },
    });
    expect(provider.capture).not.toHaveBeenCalled();
  },
);

it.skipIf(SKIP_PERMISSIONS)(
  "reports invalid selections before a host denial on another path",
  async () => {
    const { root, denied } = await denialFixture();
    const missing = join(root, "missing.js");
    const provider = recordingProvider();
    const result = await withoutSearchPermission(denied, () =>
      captureElectronScenario(
        provider,
        electronActiveObservationInputSchema.parse({
          executable_path: process.execPath,
          application_path: missing,
          application_root: join(denied, "root"),
          actions: [],
        }),
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["application_path"],
            reason: "invalid_value",
            message: expect.stringContaining("ENOENT"),
          },
        ],
      },
    });
    expect(provider.capture).not.toHaveBeenCalled();
  },
);

it.skipIf(SKIP_PERMISSIONS).each([
  { label: "0644", mode: 0o644 },
  { label: "0000", mode: 0o000 },
])(
  "keeps a reachable executable without execute permission (mode $label) as invalid input",
  async ({ mode }) => {
    const { root, readable } = await fixture();
    const executable = join(root, "not-executable");
    await writeFile(executable, "not executable");
    await chmod(executable, mode);
    const provider = recordingProvider();
    const result = await captureElectronScenario(
      provider,
      electronActiveObservationInputSchema.parse({
        executable_path: executable,
        application_path: join(readable, "main.js"),
        actions: [],
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["executable_path"],
            reason: "invalid_value",
            message: expect.stringContaining("is not an executable file"),
          },
        ],
      },
    });
    expect(provider.capture).not.toHaveBeenCalled();
  },
);

it("rejects a regular-file application root before provider capture", async () => {
  const { application } = await fixture();
  const provider = recordingProvider();
  const result = await captureElectronScenario(
    provider,
    scenario(application, application),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [
        {
          path: ["application_root"],
          reason: "invalid_value",
          message: expect.stringContaining("not a directory"),
        },
      ],
    },
  });
  expect(provider.capture).not.toHaveBeenCalled();
});

it.each([false, true])(
  "admits readable selections with explicit root %s and hands canonical paths to the provider",
  async (explicitRoot) => {
    const { root, readable, application } = await fixture();
    const provider = recordingProvider();
    provider.capture.mockResolvedValue(
      ok(createElectronActiveObservationFixtureResult(application)),
    );
    const input = scenario(application, explicitRoot ? root : undefined);
    const result = await captureElectronScenario(provider, input);
    if (!result.ok) throw result.error;
    const paths = {
      executable_path: await realpath(process.execPath),
      application_path: application,
      application_root: explicitRoot ? root : readable,
    };
    expect(provider.capture).toHaveBeenCalledOnce();
    expect(provider.capture.mock.calls[0]?.[0]).toMatchObject(paths);
    expect(result.value.parameters).toMatchObject({
      ...input,
      resolved_paths: paths,
    });
  },
);

it.skipIf(process.platform === "win32")(
  "records selected scenario paths and omission while executing canonical paths",
  async () => {
    const { root, readable } = await fixture();
    const alias = join(root, "selected-application");
    await symlink(readable, alias);
    const input = scenario(join(alias, "main.js"));
    const canonicalApplication = await realpath(input.application_path);
    const provider = recordingProvider();
    provider.capture.mockResolvedValue(
      ok(createElectronActiveObservationFixtureResult(canonicalApplication)),
    );
    const result = await captureElectronScenario(provider, input);
    const paths = {
      executable_path: await realpath(process.execPath),
      application_path: canonicalApplication,
      application_root: await realpath(readable),
    };
    expect(provider.capture.mock.calls[0]?.[0]).toMatchObject(paths);
    if (!result.ok) throw result.error;
    expect(result.value.parameters).toEqual({
      ...input,
      scenario_sha256: digestCanonicalValue(input, "Electron scenario"),
      resolved_paths: paths,
    });
    expect(result.value.parameters).not.toHaveProperty("application_root");
    expect(result.value.normalized_result).toMatchObject({
      application: { application_path: canonicalApplication },
    });
  },
);

it("does not enter the active provider after caller cancellation", async () => {
  const { application } = await fixture();
  const provider = recordingProvider();
  const controller = new AbortController();
  const reason = { requested: "stop before capture" };
  controller.abort(reason);
  const result = await captureElectronScenario(
    provider,
    scenario(application),
    { signal: controller.signal },
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", cause: reason },
  });
  expect(provider.capture).not.toHaveBeenCalled();
});

it.each([false, true])(
  "validates completed active output before late cancellation (malformed: %s)",
  async (malformed) => {
    const { application } = await fixture();
    const controller = new AbortController();
    const reason = { requested: "stop during capture finalization" };
    const report = createElectronActiveObservationFixtureResult(application);
    const result = await captureElectronScenario(
      {
        identity,
        capture: async () => {
          controller.abort(reason);
          return ok(
            malformed
              ? { ...report, limitations: [undefined] as never }
              : report,
          );
        },
      },
      scenario(application),
      { signal: controller.signal },
    );
    expect(result).toMatchObject({
      ok: false,
      error: malformed
        ? { _tag: "AnalysisOutputError", partialObservation: undefined }
        : {
            _tag: "AnalysisCancelledError",
            cause: reason,
            partialObservation: {
              operation: "capture_electron_scenario",
              normalized_result: report,
            },
          },
    });
  },
);

it.each(["executable_path", "application_path"] as const)(
  "does not attest active output for another %s",
  async (field) => {
    const { application } = await fixture();
    const report = createElectronActiveObservationFixtureResult(application);
    const changed = {
      ...report,
      application: { ...report.application, [field]: `${application}.other` },
    };
    const result = await captureElectronScenario(
      {
        identity,
        capture: async () => ok(changed),
      },
      scenario(application),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError", partialObservation: changed },
    });
  },
);

it("does not invoke hidden provider getters while validating an active capture", async () => {
  const { application } = await fixture();
  const report = createElectronActiveObservationFixtureResult(application);
  let getterCalls = 0;
  Object.defineProperty(report, "windows", {
    enumerable: false,
    get() {
      getterCalls += 1;
      throw new Error("Hidden windows getter must not run");
    },
  });
  await expect(
    captureElectronScenario(
      {
        identity,
        capture: async () => ok(report),
      },
      scenario(application),
    ),
  ).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError" },
  });
  expect(getterCalls).toBe(0);
});

it("refuses active result extensions under its strict completed contract", async () => {
  const { application } = await fixture();
  const report = createElectronActiveObservationFixtureResult(application);
  const result = await captureElectronScenario(
    {
      identity,
      capture: async () =>
        ok({ ...report, provider_metadata: { source_id: "unsupported" } }),
    },
    scenario(application),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError" },
  });
});
