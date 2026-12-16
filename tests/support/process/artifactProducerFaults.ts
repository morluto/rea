import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { OwnedCommandFailure } from "../../../src/process/OwnedCommand.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { readStableArtifact } from "../../../src/resources/readStableArtifact.js";
import { createDeferred } from "../../fixtures/binarySession.js";
import { spawnFailure } from "./spawnFailure.js";

/** Inject producer faults around real command and workspace ownership. */
export const createArtifactProducerFaults = ({
  mode,
  failCleanup,
  directory,
  script,
  launchScript = script,
  snapshot,
  diskFullMessage,
  probeArguments = [],
  limiterProbes = false,
  oversizedAtCall = 2,
}: {
  readonly mode: string;
  readonly failCleanup: boolean;
  readonly directory: string;
  readonly script: string;
  readonly launchScript?: string;
  readonly snapshot: { readonly name: string; readonly contents: string };
  readonly diskFullMessage: string;
  readonly probeArguments?: readonly string[];
  /**
   * Treat launches without the prlimit `--` terminator as limiter probes:
   * never producer runs, named by `REA_FIXTURE_LIMITER`, and failed by the
   * `probe-launch-capacity` mode.
   */
  readonly limiterProbes?: boolean;
  /** Launch count after which `oversized-tool` grows the tool script. */
  readonly oversizedAtCall?: number;
}) => {
  const controller = new AbortController();
  let calls = 0;
  let producerLaunched = false;
  let mayClean = !failCleanup;
  let mayStopDecoder = mode !== "process-cleanup";
  const acquired = createDeferred<void>();
  const release = createDeferred<void>();

  const launcher: typeof spawnOwnedProviderProcess = async (input) => {
    calls++;
    const limiterProbe = limiterProbes && !input.arguments.includes("--");
    if (mode === "probe-launch-capacity" && limiterProbe)
      throw spawnFailure("EAGAIN", input.command);
    // Version and caller-declared probes are not producer runs; the
    // post-run abort must land after the producer command.
    if (
      !limiterProbe &&
      !input.arguments.includes("--version") &&
      !probeArguments.some((argument) => input.arguments.includes(argument))
    )
      producerLaunched = true;
    const producer = !limiterProbe && !input.arguments.includes("--version");
    if (mode === "launch-failure" && producer)
      throw spawnFailure("E2BIG", input.command);
    if (mode === "file-limit" && producer) {
      const stdout = { text: "", bytes: 0, observedBytes: 0 };
      const stderr = {
        text: "before file limit\n",
        bytes: 18,
        observedBytes: 18,
      };
      throw new OwnedCommandFailure("process", "Synthetic SIGXFSZ snapshot", {
        stdout,
        stderr,
        exitCode: null,
        signal: "SIGXFSZ",
      });
    }
    const spawned = await spawnOwnedProviderProcess({
      ...input,
      command: process.execPath,
      arguments: [launchScript, ...input.arguments],
      expectedCommand: process.execPath,
      ...(limiterProbes
        ? {
            env: { ...input.env, REA_FIXTURE_LIMITER: basename(input.command) },
          }
        : {}),
    });
    if (mode === "wait" && producer)
      spawned.process.stdout?.once("data", () => controller.abort());
    if (mode === "process-cleanup" && producer)
      return {
        ...spawned,
        // The decoder exits by itself; only the cleanup proof is withheld.
        cleanup: async () =>
          mayStopDecoder
            ? { cleaned: true, signaled: false }
            : { cleaned: false, reason: "decoder owner remains unverified" },
      };
    return spawned;
  };

  const createRuntime = async () => {
    if (mode === "workspace-full")
      throw Object.assign(new Error(diskFullMessage), {
        code: "ENOSPC",
      });
    const root = await PrivateRuntimeRoot.create({
      parent: directory,
      prefix: "decoder-",
    });
    if (mode === "gated") {
      acquired.resolve();
      await release.promise;
    }
    if (mode === "snapshot-write-failure")
      await writeFile(join(root.path, snapshot.name), snapshot.contents);
    return {
      path: root.path,
      close: async () => {
        if (mode === "close-abort")
          controller.abort({ request: "cancel during workspace close" });
        if (!mayClean) throw new Error("cleanup fixture failure");
        await root.close();
      },
    };
  };

  const readArtifact: typeof readStableArtifact = async (...args) => {
    if (
      mode === "oversized-tool" &&
      calls === oversizedAtCall &&
      args[0] === script
    ) {
      const { truncate } = await import("node:fs/promises");
      await truncate(script, 64 * 1024 * 1024 + 1);
    }
    if (mode === "post-run-abort" && producerLaunched) controller.abort();
    return readStableArtifact(...args);
  };

  return {
    launcher,
    createRuntime,
    readArtifact,
    controls: {
      controller,
      calls: () => calls,
      acquired: acquired.promise,
      release: () => release.resolve(),
      allowCleanup: () => {
        mayClean = true;
        mayStopDecoder = true;
      },
    },
  };
};
