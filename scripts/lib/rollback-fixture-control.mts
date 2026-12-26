import { lstat, unlink, writeFile } from "node:fs/promises";
import { arch, release, version } from "node:os";
import { join } from "node:path";

import { OwnedCommandFailure } from "../../src/process/OwnedCommand.js";
import {
  spawnOwnedProviderProcess,
  type SpawnedOwnedProviderProcess,
} from "../../src/process/ProviderProcess.js";
import {
  observeProcessStartIdentity,
  observeProcessStartIdentityExit,
} from "../../src/process/ProcessOwnershipObservation.js";
import {
  createVerifierCommands,
  type VerifierCommands,
} from "./verify-commands.mjs";
import { bindVerifierCommandInterruption } from "./verifier-command-interruption.mjs";
import { VerifierCommandExitError } from "./verifier-command-owner.mjs";
import { VerifierFixture } from "./verifier-fixture.mjs";
import {
  createVerifierRun,
  finalizeVerifierFixtureRun,
} from "./verifier-run.mjs";

const markerName = "rollback-fixture-marker";

const observeFile = async (path: string) => {
  try {
    await lstat(path);
    return { state: "present" } as const;
  } catch (cause) {
    const code =
      typeof cause === "object" && cause !== null && "code" in cause
        ? cause.code
        : undefined;
    return code === "ENOENT"
      ? ({ state: "absent" } as const)
      : { state: "unknown" as const, reason: String(code ?? "lookup_failed") };
  }
};

const observeFixture = async (
  marker: string,
  pid: number,
  identity: Awaited<ReturnType<typeof observeProcessStartIdentity>>,
) => {
  const file = await observeFile(marker);
  if (identity?.state !== "readable")
    return {
      file,
      process: {
        state: "unknown" as const,
        reason:
          identity?.state === "unavailable"
            ? identity.reason
            : "fixture process identity was unavailable at launch",
      },
    };
  const processState = await observeProcessStartIdentityExit(
    pid,
    identity.identity,
  );
  return {
    file,
    process:
      processState === "unverified"
        ? {
            state: "unknown" as const,
            reason: "fixture process identity could not be inspected",
          }
        : {
            state:
              processState === "exited" ? ("absent" as const) : processState,
          },
  };
};

const observeOsBuild = async (
  commands: VerifierCommands,
  signal: AbortSignal,
) => {
  const source = process.platform === "darwin" ? "sw_vers" : "kernel_version";
  try {
    const output =
      source === "sw_vers"
        ? (
            await commands.exec("/usr/bin/sw_vers", ["-buildVersion"], {
              timeout: 5_000,
              signal,
            })
          ).stdout
        : version();
    return { source, value: output.trim() || null };
  } catch (cause) {
    const probeTimedOutAfterCleanup =
      cause instanceof OwnedCommandFailure &&
      cause.reason === "timeout" &&
      cause.snapshot !== null &&
      cause.cancellation === undefined &&
      cause.cleanupFailure === null &&
      cause.cleanupOwner === undefined;
    if (
      !(cause instanceof VerifierCommandExitError) &&
      !probeTimedOutAfterCleanup
    )
      throw cause;
    return { source, value: null };
  }
};

export const runRollbackFixtureControl = async () => {
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error("The rollback fixture control requires macOS or Linux.");

  const run = createVerifierRun();
  let publishLaunch: (owned: SpawnedOwnedProviderProcess) => void;
  const launch = new Promise<SpawnedOwnedProviderProcess>((resolve) => {
    publishLaunch = resolve;
  });
  const commands = await createVerifierCommands({
    launcher: async (input) => {
      const owned = await spawnOwnedProviderProcess(input);
      publishLaunch(owned);
      return owned;
    },
  });
  const interruption = bindVerifierCommandInterruption(commands);

  const collect = async (fixture: VerifierFixture) => {
    interruption.throwIfInterrupted();
    const marker = join(fixture.path, markerName);
    await writeFile(marker, "REA rollback control\n", { flag: "wx" });
    const completion = commands.exec(
      process.execPath,
      ["--eval", "process.stdin.resume()"],
      { stdin: "pipe", timeout: 15_000, signal: interruption.signal },
    );
    const owned = await Promise.race([
      launch,
      completion.then(() => {
        throw new Error(
          "The rollback fixture process exited before observation.",
        );
      }),
    ]);
    const { leaderPid: pid, runId } = owned.ownership;
    const input = owned.process.stdin;
    if (input == null)
      throw new Error("The rollback fixture process did not expose its gate.");
    const identity = await observeProcessStartIdentity(pid, undefined, runId);
    const before = await observeFixture(marker, pid, identity);

    interruption.throwIfInterrupted();
    await unlink(marker);
    input.end();
    await completion;
    const after = await observeFixture(marker, pid, identity);
    const osBuild = await observeOsBuild(commands, interruption.signal);
    const hasOsBuild = osBuild.value !== null;

    return {
      schema_version: 1,
      scope: "local_fixture_cleanup",
      snapshot_id: null,
      os: {
        platform: process.platform,
        architecture: arch(),
        kernel_release: release(),
        build: osBuild,
      },
      declared_fixture: { file: markerName, process: "owned_node", pid },
      checks: { before_cleanup: before, after_cleanup: after },
      unknowns: [
        "snapshot_restore",
        "permissions",
        "keychain",
        "quarantine",
        "credential_cleanup",
        ...(hasOsBuild ? [] : ["os_build"]),
      ],
      passed:
        hasOsBuild &&
        before.file.state === "present" &&
        before.process.state === "present" &&
        after.file.state === "absent" &&
        after.process.state === "absent",
    };
  };

  try {
    const fixture = await VerifierFixture.open({
      prefix: "rea-rollback-fixture-",
    });
    const result = await collect(fixture).then(
      (report) => ({ ok: true as const, report }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    await finalizeVerifierFixtureRun({
      run,
      workspaceFixture: fixture,
      closeCommands: () => commands.close(),
      commandInterruption: interruption,
      primaryFailure: result.ok ? undefined : result.cause,
      label: "Rollback fixture control",
    });
    if (!result.ok) throw result.cause;
    return result.report;
  } finally {
    interruption.finish();
  }
};
