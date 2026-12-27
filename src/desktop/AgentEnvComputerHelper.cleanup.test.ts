import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { ArtifactFileCleanupFailure } from "../resources/ArtifactFileOperation.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { removeTestWorkspace } from "../../tests/support/workspace/workspaceFixture.js";
import {
  agentEnvInterpreter,
  ComputerHelper,
} from "./AgentEnvComputerHelper.js";

it("retains a failed runner descriptor close for retry by the caller", async () => {
  const directory = await createTestTempDirectory("rea-agentenv-close-");
  const path = join(directory, "agent-env");
  await writeFile(path, "#!/usr/bin/python3\n");
  const resources = new ArtifactResourceScope();
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockRejectedValueOnce(new Error("close denied"));
  try {
    let failure: unknown;
    try {
      await agentEnvInterpreter(
        { REA_AGENT_ENV_COMMAND: path },
        "desktop_build_doctor",
        resources,
      );
    } catch (cause: unknown) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(ArtifactFileCleanupFailure);
    expect(resources.cleanupResources).toContain(path);
    await resources.retryCleanup();
    expect(resources.cleanupResources).toEqual([]);
    expect(
      failure instanceof ArtifactFileCleanupFailure &&
        failure.cleanupLease.released,
    ).toBe(true);
    close.mockRejectedValueOnce(new Error("close denied without scope"));
    let unscoped: unknown;
    try {
      await agentEnvInterpreter(
        { REA_AGENT_ENV_COMMAND: path },
        "check_build_task",
      );
    } catch (cause: unknown) {
      unscoped = cause;
    }
    expect(unscoped).toBeInstanceOf(ArtifactFileCleanupFailure);
    if (unscoped instanceof ArtifactFileCleanupFailure)
      await unscoped.cleanupLease.release();
  } finally {
    close.mockRestore();
    await resources.retryCleanup();
  }
});

it.skipIf(process.platform === "win32")(
  "stops waiting for a silent helper before its process exits",
  async () => {
    const directory = await createTestTempDirectory("rea-helper-handshake-");
    const runner = join(directory, "agent-env");
    const interpreter = join(directory, "python3");
    await writeFile(runner, "#!/usr/bin/env python3\n");
    await writeFile(interpreter, "#!/bin/sh\nexec cat\n", { mode: 0o700 });
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    const helper = await ComputerHelper.spawn({
      bundle: directory,
      environment: { ...process.env, REA_AGENT_ENV_COMMAND: runner },
      signal: new AbortController().signal,
      operation: "check_build_task",
    });
    try {
      const waiting = helper.handshake(controller.signal);
      const reason = new Error("stop waiting");
      controller.abort(reason);
      await expect(waiting).rejects.toBe(reason);
    } finally {
      await helper.release();
    }
  },
);

const createShebangTempDirectory = async (prefix: string): Promise<string> => {
  const primary = await createTestTempDirectory(prefix);
  if (!/\s/u.test(primary)) return primary;
  const fallback = await realpath(
    await mkdtemp(join(await realpath("/tmp"), prefix)),
  );
  onTestFinished(async () => {
    await removeTestWorkspace(fallback);
  });
  return fallback;
};

it.skipIf(process.platform === "win32")(
  "skips directories and directory symlinks when selecting the agent-env Python interpreter",
  async () => {
    const directory = await createShebangTempDirectory(
      "rea-agentenv-interpreter-dir-",
    );
    expect(/\s/u.test(directory)).toBe(false);
    const staleDirectory = join(directory, "python-stale");
    const directoryLink = join(directory, "python-dir-link");
    const siblingPython = join(directory, "python3");
    const fileLink = join(directory, "python-file-link");
    const runner = join(directory, "agent-env");
    await mkdir(staleDirectory, { mode: 0o755 });
    await symlink(staleDirectory, directoryLink);
    await writeFile(siblingPython, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(siblingPython, fileLink);

    await writeFile(runner, `#!${staleDirectory}\n`);
    await expect(
      agentEnvInterpreter(
        { REA_AGENT_ENV_COMMAND: runner },
        "desktop_build_doctor",
      ),
    ).resolves.toBe(siblingPython);

    await writeFile(runner, `#!${directoryLink}\n`);
    await expect(
      agentEnvInterpreter(
        { REA_AGENT_ENV_COMMAND: runner },
        "desktop_build_doctor",
      ),
    ).resolves.toBe(siblingPython);

    await writeFile(runner, `#!${fileLink}\n`);
    await expect(
      agentEnvInterpreter(
        { REA_AGENT_ENV_COMMAND: runner },
        "desktop_build_doctor",
      ),
    ).resolves.toBe(fileLink);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a searchable python3 directory beside agent-env when no regular Python file is available",
  async () => {
    const directory = await createTestTempDirectory(
      "rea-agentenv-sibling-dir-",
    );
    const runner = join(directory, "agent-env");
    await mkdir(join(directory, "python3"), { mode: 0o755 });
    await writeFile(runner, "#!/usr/bin/env python3\n");
    await expect(
      agentEnvInterpreter(
        { REA_AGENT_ENV_COMMAND: runner },
        "desktop_build_doctor",
      ),
    ).rejects.toThrow(AnalysisCapabilityUnavailableError);
  },
);
