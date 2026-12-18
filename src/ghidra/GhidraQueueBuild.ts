import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { hashGhidraPackedProgram } from "./GhidraCheckpoint.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  ghidraFileDialect,
  readGhidraProfileArtifact,
} from "./GhidraFileArtifacts.js";

const checkpointModules = [
  "Ghidra/Framework/Generic/lib/Generic.jar",
  "Ghidra/Features/Base/lib/Base.jar",
  "Ghidra/Features/Decompiler/lib/Decompiler.jar",
] as const;

/** Walk loadable code, data and native helpers in the installed module tree. */
async function moduleArtifacts(
  installDir: string,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const artifacts = new Map<string, string>();
  const ancestors = new Set<string>();
  const walk = async (dir: string, logicalDir: string): Promise<void> => {
    assertArtifactReadActive(signal);
    if (ancestors.has(dir))
      throw new Error(`cyclic Ghidra module path ${logicalDir}`);
    ancestors.add(dir);
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        // Ghidra lazily creates these beside processor specifications on first
        // use. They coordinate access to Sleigh data but contain no module data.
        if (
          logicalDir.endsWith("/data/languages") &&
          entry.name.endsWith(".sla.lock")
        )
          continue;
        const physical = join(dir, entry.name);
        const logical = `${logicalDir}/${entry.name}`;
        const path = entry.isSymbolicLink()
          ? await realpath(physical)
          : physical;
        const facts = entry.isSymbolicLink() ? await lstat(path) : entry;
        if (facts.isDirectory()) {
          await walk(path, logical);
        } else if (
          facts.isFile() &&
          (/(?:\.jar|\.xml|\.properties)$/iu.test(entry.name) ||
            entry.name === "Module.manifest" ||
            /\/(?:data|os|patch)\//u.test(logical))
        ) {
          artifacts.set(logical, path);
        }
      }
    } finally {
      ancestors.delete(dir);
    }
  };
  await walk(await realpath(join(installDir, "Ghidra")), "Ghidra");
  return artifacts;
}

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
    const artifacts = await moduleArtifacts(installDir, signal);
    for (const file of checkpointModules)
      if (!artifacts.has(file))
        throw new Error(`missing checkpoint module ${file}`);
    const hashes: [name: string, sha256: string][] = [];
    for (const [name, path] of [...artifacts].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ))
      hashes.push([
        name,
        await hashGhidraPackedProgram(path, resources, signal),
      ]);
    return sha256Hex(
      JSON.stringify([
        "queue-checkpoint-installation",
        2,
        protocol.queue_checkpoint_protocol,
        hashes,
      ]),
    );
  } catch (cause: unknown) {
    if (
      resources.hasPending ||
      (cause instanceof ArtifactReaderFailure && cause.reason === "cancelled")
    )
      throw classifyProviderFailure(cause, ghidraFileDialect("open_binary"));
    throw new ConfigurationError(
      "REA_GHIDRA_CHECKPOINT_MODE=queue requires Ghidra with queue checkpoint protocol 1 and readable installed analysis modules.",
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
