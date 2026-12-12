import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  artifactFilePrimaryFacts,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { hashGhidraPackedProgram } from "./GhidraCheckpoint.js";
import { readGhidraProfileArtifact } from "./GhidraFileArtifacts.js";

export interface GhidraHostedWorker {
  readonly runner: string;
  readonly module: string;
  readonly identity: string;
}

export function defaultGhidraAccountableDirectory(
  environment: Readonly<NodeJS.ProcessEnv>,
): string {
  const state = environment.XDG_STATE_HOME;
  return join(
    state !== undefined && isAbsolute(state)
      ? state
      : join(homedir(), ".local", "state"),
    "rea",
    "ghidra-checkpoints",
  );
}

export function ghidraAccountableUnavailable(reason: string) {
  return new ConfigurationError("Accountable Ghidra analysis is unavailable", {
    settings: [{ setting: "REA_GHIDRA_EXECUTION_MODE", constraint: reason }],
  });
}

/** Only distributions explicitly advertising the bridge contract select hosted recovery. */
export async function resolveGhidraHostedWorker(
  installDir: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GhidraHostedWorker | undefined> {
  const capability = await readGhidraProfileArtifact(
    join(installDir, "support/checkpoint/capabilities.json"),
    1024,
    resources,
    signal,
    (bytes): unknown => JSON.parse(bytes.toString("utf8")),
  ).catch((cause: unknown) => {
    if (signal?.aborted === true) throw cause;
    return undefined;
  });
  if (
    typeof capability !== "object" ||
    capability === null ||
    !("queue_checkpoint_protocol" in capability) ||
    capability.queue_checkpoint_protocol !== 1 ||
    !("durable_hosted_function_protocol" in capability) ||
    capability.durable_hosted_function_protocol !== 1
  )
    return undefined;

  const runner = join(installDir, "support/hosted-worker/runner.cjs");
  const module = join(installDir, "support/hosted-worker/decompile.wasm");
  const installedWorkerHashes = await Promise.all(
    [runner, module].map((file) =>
      hashGhidraPackedProgram(file, resources, signal).catch(
        (cause: unknown) => {
          const failure = artifactFilePrimaryFacts(cause).cause;
          if (
            signal?.aborted !== true &&
            failure instanceof Error &&
            "code" in failure &&
            failure.code === "ENOENT"
          )
            return undefined;
          throw cause;
        },
      ),
    ),
  );
  if (installedWorkerHashes.includes(undefined)) return undefined;
  const nodeHash = await hashGhidraPackedProgram(
    process.execPath,
    resources,
    signal,
  );
  return {
    runner,
    module,
    identity: sha256Hex(
      JSON.stringify([1, nodeHash, ...installedWorkerHashes]),
    ),
  };
}
