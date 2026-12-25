import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as processOutput from "../process/ExecFileOutput.js";

import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { ProcessAdmissionError } from "../process/ProcessAdmissionError.js";
import {
  createSystemProcessOwnershipHost,
  LinuxOwnedProcessPrerequisiteError,
  processOwnershipAdmissionRecovery,
} from "../process/ProcessOwnershipObservation.js";
import {
  inspectOwnedProcessPrerequisites,
  ownedProcessPrerequisiteAvailability,
} from "./ownedProcessAvailability.js";
import * as ownership from "../process/ProcessOwnershipObservation.js";
import { ArtifactResourceScope } from "../resources/index.js";
import {
  AnalysisError,
  primaryAnalysisError,
} from "../domain/analysisErrorBase.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { releaseOwnedCleanup } from "../../tests/support/cleanupRelease.js";
import { spawnFailure } from "../../tests/support/process/spawnFailure.js";

describe("Linux process table prerequisite discovery", () => {
  it.each(["ENOENT", "EACCES", "EIO"])(
    "reports %s with its own recovery",
    async (code) => {
      const cause = Object.assign(new Error(`ps failed: ${code}`), { code });
      const command = vi
        .spyOn(processOutput, "execFileOutput")
        .mockRejectedValue(cause);
      onTestFinished(() => command.mockRestore());
      const host = createSystemProcessOwnershipHost("linux", {});
      let failure: unknown;
      try {
        await host.prepare?.();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(LinuxOwnedProcessPrerequisiteError);
      expect(failure).toMatchObject({
        cause,
        message: expect.stringMatching(/\(ran ps (?:at \/|from REA's PATH)/u),
        diagnostics: {
          system_code: code,
          ps_command: expect.stringMatching(/(?:^|\/)ps$/u),
          ps_source: expect.stringMatching(/^(?:system|path)$/u),
        },
      });
      const availability = ownedProcessPrerequisiteAvailability(failure);
      expect(availability).toMatchObject({
        status: "unavailable",
        reason: expect.stringContaining(code),
        diagnostics: {
          system_code: code,
          ps_command: expect.stringMatching(/(?:^|\/)ps$/u),
          ps_source: expect.stringMatching(/^(?:system|path)$/u),
        },
      });
      if (availability?.status !== "unavailable")
        throw new Error("expected unavailability");
      expect(availability.remediation).toContain(
        code === "ENOENT" ? "procps" : code,
      );
      if (code !== "ENOENT")
        expect(availability.remediation).not.toContain("Install");
    },
  );

  it("reports a ps probe failure with no error code without blaming missing procps", async () => {
    const cause = new Error("ps failed without error code");
    const command = vi
      .spyOn(processOutput, "execFileOutput")
      .mockRejectedValue(cause);
    onTestFinished(() => command.mockRestore());
    const host = createSystemProcessOwnershipHost("linux", {});
    let failure: unknown;
    try {
      await host.prepare?.();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(LinuxOwnedProcessPrerequisiteError);
    expect(failure).toMatchObject({
      cause,
      reason: expect.stringContaining(
        "could not obtain the process table using ps: ps failed without error code",
      ),
    });
    const availability = ownedProcessPrerequisiteAvailability(failure);
    expect(availability).toMatchObject({
      status: "unavailable",
      code: "runtime_unavailable",
      remediation: processOwnershipAdmissionRecovery(
        "baseline_unavailable",
        "linux",
      ),
      diagnostics: {
        stage: "ownership_preparation",
        prerequisite_provider_id: "process-ownership",
        prerequisite_operation: "prepare_owned_process",
      },
    });
    if (availability?.status !== "unavailable")
      throw new Error("expected unavailability");
    expect(availability.diagnostics).not.toHaveProperty("system_code");
    expect(availability.remediation).not.toContain("procps");
    expect(availability.remediation).not.toContain("Install");
  });

  it("does not convert host spawn capacity exhaustion to unavailability", async () => {
    const cause = Object.assign(new Error("capacity"), { code: "EAGAIN" });
    const command = vi
      .spyOn(processOutput, "execFileOutput")
      .mockRejectedValue(cause);
    onTestFinished(() => command.mockRestore());
    const host = createSystemProcessOwnershipHost("linux", {});
    await expect(host.prepare?.()).rejects.toBe(cause);
  });
});

describe("Darwin ownership prerequisite discovery", () => {
  it("retains compiler diagnostics when a provider probe cannot prepare ownership", () => {
    const preparation = new DarwinProcessOwnershipInspectionError(
      "macOS process ownership helper compilation failed: missing DEVELOPER_DIR",
      {
        compilerOutcome: {
          outcome: "exited",
          code: 1,
          signal: null,
          stderr: "missing DEVELOPER_DIR",
          stderrTruncated: false,
          outputTruncated: false,
          killed: false,
        },
      },
    );
    const wrapped = new ProviderAdapterError(
      "apktool",
      "inspect_apktool_client",
      {
        cause: new OwnedCommandFailure(
          "process",
          "preparation failed",
          null,
          null,
          {
            preparationFailure: preparation,
          },
        ),
        diagnostics: { stage: "ownership_preparation" },
      },
    );
    expect(ownedProcessPrerequisiteAvailability(wrapped)).toMatchObject({
      status: "unavailable",
      code: "runtime_unavailable",
      reason: expect.stringContaining("missing DEVELOPER_DIR") as unknown,
      diagnostics: {
        stage: "ownership_preparation",
        compiler_outcome: { outcome: "exited", code: 1 },
      },
    });
  });

  it("does not downgrade cancellation, failed cleanup, or unrelated provider failures", () => {
    const preparation = new DarwinProcessOwnershipInspectionError(
      "compiler failed",
    );
    expect(
      ownedProcessPrerequisiteAvailability(new AnalysisCancelledError("probe")),
    ).toBeUndefined();
    expect(
      ownedProcessPrerequisiteAvailability(
        new ProviderAdapterError("apktool", "probe", {
          cause: preparation,
          diagnostics: { stage: "cleanup" },
        }),
      ),
    ).toBeUndefined();
    expect(
      ownedProcessPrerequisiteAvailability(
        new ProviderAdapterError("apktool", "probe", {
          cause: preparation,
          diagnostics: { stage: "ownership_preparation" },
          cleanup: { reason: "still owned", resources: ["helper"] },
        }),
      ),
    ).toBeUndefined();
    expect(
      ownedProcessPrerequisiteAvailability(
        new DarwinProcessOwnershipInspectionError("cancelled", {
          cancellation: { reason: "stop" },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("Linux ownership prerequisite discovery", () => {
  it("restricts procps/PATH remediation to missing ps and preserves system error codes", () => {
    const psMissing = new LinuxOwnedProcessPrerequisiteError(
      Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" }),
    );
    const wrappedMissing = new AnalysisCapabilityUnavailableError(
      "jadx",
      "inspect_jadx_client",
      "prerequisite failed",
      {
        cause: psMissing,
        diagnostics: { stage: "ownership_preparation" },
      },
    );
    expect(ownedProcessPrerequisiteAvailability(wrappedMissing)).toMatchObject({
      status: "unavailable",
      code: "runtime_unavailable",
      remediation: expect.stringContaining("procps"),
      diagnostics: {
        stage: "ownership_preparation",
        system_code: "ENOENT",
      },
    });

    const eioError = new LinuxOwnedProcessPrerequisiteError(
      Object.assign(new Error("ps EIO"), { code: "EIO" }),
      "EIO",
    );
    const wrappedEio = new AnalysisCapabilityUnavailableError(
      "jadx",
      "inspect_jadx_client",
      "prerequisite failed",
      {
        cause: eioError,
        diagnostics: { stage: "ownership_preparation" },
      },
    );
    const eioAvailability = ownedProcessPrerequisiteAvailability(wrappedEio);
    expect(eioAvailability).toMatchObject({
      status: "unavailable",
      code: "runtime_unavailable",
      remediation: expect.stringContaining("EIO"),
      diagnostics: {
        stage: "ownership_preparation",
        system_code: "EIO",
      },
    });
    expect(eioAvailability?.status).toBe("unavailable");
    if (eioAvailability?.status === "unavailable") {
      expect(eioAvailability.remediation).not.toContain("procps");
      expect(eioAvailability.remediation).not.toContain("PATH");
    }

    const unreported = new LinuxOwnedProcessPrerequisiteError(
      new ProcessAdmissionError("current_process_unreported"),
    );
    expect(ownedProcessPrerequisiteAvailability(unreported)).toMatchObject({
      status: "unavailable",
      code: "runtime_unavailable",
      remediation: expect.stringContaining("/proc or ps"),
      diagnostics: {
        stage: "ownership_preparation",
        admission_code: "current_process_unreported",
      },
    });
  });

  it("does not report macOS ownership helper capacity exhaustion as missing Command Line Tools", () => {
    const emfile = spawnFailure("EMFILE", "/usr/bin/swiftc");
    const darwin = new DarwinProcessOwnershipInspectionError(
      "helper compiler capacity exhausted",
      { cause: emfile },
    );
    expect(ownedProcessPrerequisiteAvailability(darwin)).toBeUndefined();
    expect(
      ownedProcessPrerequisiteAvailability(
        new OwnedCommandFailure("process", "preparation failed", null, null, {
          preparationFailure: darwin,
        }),
      ),
    ).toBeUndefined();
  });
});

it("keeps a failed Swift lookup primary during cancelled session discovery", async () => {
  const reason = { caller: "stop discovery" };
  const diagnostic = "Swift toolchain could not locate the macOS SDK";
  const lookup = new DarwinProcessOwnershipInspectionError(diagnostic, {
    origin: "physical",
    cancellation: { reason },
    capturedOutput: { stdout: "", stderr: diagnostic, truncated: false },
  });
  const resources = new ArtifactResourceScope();
  const prepare = vi
    .spyOn(ownership, "prepareProcessOwnershipInspection")
    .mockRejectedValue(lookup);
  try {
    const failure: unknown = await inspectOwnedProcessPrerequisites(
      { platform: "darwin", architecture: "arm64" },
      resources,
      AbortSignal.abort(reason),
      "binary_session",
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected discovery to reject");
    const primary = primaryAnalysisError(failure);
    expect(primary).toBeInstanceOf(ProviderAdapterError);
    expect(primary.cause).toBe(lookup);
    expect(primary.capturedOutput?.stderr).toBe(diagnostic);
    expect(primary.secondaryFailures).toHaveLength(1);
    const [cancellation] = primary.secondaryFailures;
    expect(cancellation).toBeInstanceOf(AnalysisCancelledError);
    expect(cancellation?.cause).toBe(reason);
  } finally {
    prepare.mockRestore();
    await resources.close();
  }
});

it("joins cancelled session discovery and retains late inspector cleanup for retry", async () => {
  const resources = new ArtifactResourceScope();
  const controller = new AbortController();
  const reason = { caller: "stop discovery" };
  const cleanup = new ProviderCleanupError(
    "process-ownership",
    ["session-inspector"],
    {},
    { operation: "prepare_owned_process" },
  );
  let denied = true;
  const owner = {
    close: vi.fn(async () => {
      if (denied) throw cleanup;
      releaseOwnedCleanup(cleanup);
    }),
  };
  let closing: Promise<PromiseSettledResult<void>[]> | undefined;
  const prepare = vi
    .spyOn(ownership, "prepareProcessOwnershipInspection")
    .mockImplementation(async (signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort(reason);
      closing = Promise.allSettled([resources.close()]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      throw new DarwinProcessOwnershipInspectionError(
        "late helper cleanup failed",
        {
          cancellation: { reason },
          cleanupFailure: cleanup,
          cleanupOwner: owner,
        },
      );
    });
  try {
    const failure: unknown = await inspectOwnedProcessPrerequisites(
      { platform: "darwin", architecture: "arm64" },
      resources,
      controller.signal,
      "binary_session",
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected discovery to reject");
    const primary = primaryAnalysisError(failure);
    expect(primary).toBeInstanceOf(AnalysisCancelledError);
    expect(primary.cause).toBe(reason);
    expect(await closing).toMatchObject([{ status: "rejected" }]);
    expect(failure.cleanupIncomplete).toBe(true);
    expect(failure.cleanupResources).toContain("session-inspector");
    denied = false;
    await resources.close();
    expect(owner.close).toHaveBeenCalledTimes(2);
    expect(failure.cleanupIncomplete).toBe(false);
  } finally {
    prepare.mockRestore();
    denied = false;
    await closing;
    await resources.close();
  }
});

it.each([
  ["Termux", { TERMUX_VERSION: "0.118.3", PREFIX: undefined }, true],
  [
    "Android outside Termux",
    { TERMUX_VERSION: undefined, PREFIX: "/usr" },
    false,
  ],
] as const)(
  "checks the process table before advertising workers on %s: %#",
  async (_name, markers, checked) => {
    for (const [name, value] of Object.entries(markers))
      vi.stubEnv(name, value);
    const resources = new ArtifactResourceScope();
    const prepare = vi
      .spyOn(ownership, "prepareProcessOwnershipInspection")
      .mockRejectedValue(
        new LinuxOwnedProcessPrerequisiteError(spawnFailure("ENOENT", "ps")),
      );
    try {
      const availability = await inspectOwnedProcessPrerequisites(
        { platform: "android", architecture: "arm64" },
        resources,
        new AbortController().signal,
        "binary_session",
      );
      expect(prepare).toHaveBeenCalledTimes(checked ? 1 : 0);
      if (checked)
        expect(availability).toMatchObject({
          status: "unavailable",
          code: "runtime_unavailable",
        });
      else expect(availability).toBeUndefined();
    } finally {
      prepare.mockRestore();
      vi.unstubAllEnvs();
      await resources.close();
    }
  },
);
