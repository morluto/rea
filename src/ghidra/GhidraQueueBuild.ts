import { join } from "node:path";
import { ConfigurationError } from "../domain/configurationErrors.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { hashGhidraPackedProgram } from "./GhidraCheckpoint.js";
import { readGhidraProfileArtifact } from "./GhidraFileArtifacts.js";

const checkpointModules = [
  "Ghidra/Framework/Generic/lib/Generic.jar",
  "Ghidra/Features/Base/lib/Base.jar",
  "Ghidra/Features/Decompiler/lib/Decompiler.jar",
] as const;

export async function resolveGhidraQueueBuild(
  installDir: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const protocol = await readGhidraProfileArtifact(
      join(installDir, "support/checkpoint/capabilities.json"),
      1024,
      resources,
      signal,
      (bytes): unknown => JSON.parse(bytes.toString("utf8")),
    );
    if (
      typeof protocol !== "object" ||
      protocol === null ||
      !("queue_checkpoint_protocol" in protocol) ||
      protocol.queue_checkpoint_protocol !== 1
    )
      throw new Error("unsupported queue checkpoint protocol");
    const hashes = [];
    for (const file of checkpointModules)
      hashes.push(
        await hashGhidraPackedProgram(
          join(installDir, file),
          resources,
          signal,
        ),
      );
    return sha256Hex(JSON.stringify([1, ...hashes]));
  } catch (cause: unknown) {
    throw new ConfigurationError(
      "REA_GHIDRA_CHECKPOINT_MODE=queue requires Ghidra with queue checkpoint protocol 1 and readable core jars.",
      {
        cause,
        settings: [
          {
            setting: "REA_GHIDRA_CHECKPOINT_MODE",
            constraint:
              "Select the checkpoint-enabled Ghidra installation, or choose completed checkpoints.",
          },
        ],
      },
    );
  }
}
