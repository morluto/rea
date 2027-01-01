import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { open, unlink } from "node:fs/promises";

import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import {
  ArtifactResourceScope,
  ArtifactFileCleanupFailure,
  artifactFilePrimaryFacts,
  withArtifactFileHandle,
} from "../resources/index.js";
import { ghidraSessionRoot } from "./GhidraSessionRoot.js";
import { errorMessage } from "../kernel/errorMessage.js";

export const GHIDRA_RESTRICTED_TEMP_REMEDIATION =
  "REA places each Ghidra session's private runtime under the Ghidra session root: os.tmpdir(), which follows TMP/TEMP on Windows, or, when that path has a dot-prefixed element that Ghidra rejects, its nearest ancestor without one. On a restricted or sandboxed host that denies child-process writes outside an allowed tree, set TMP and TEMP to a directory inside that allowed tree whose path has no dot-prefixed element, in the environment that starts REA (your shell or the MCP client's registration), restart REA, and retry. Ghidra's LaunchSupport rewrites java_home.save, so creating that file in advance does not help.";

export type GhidraTemporaryDirectoryProbe =
  | { readonly ok: true; readonly directory: string }
  | {
      readonly ok: false;
      readonly directory: string;
      readonly stage: "write" | "cleanup";
      readonly code: string | undefined;
      readonly message: string;
      readonly retainedPath?: string;
    };

const writeProbe = async (
  path: string,
  resourceOwner: RetainedResourceScope,
) => {
  const resources = new ArtifactResourceScope();
  try {
    await withArtifactFileHandle(
      path,
      await open(path, "wx", 0o600),
      resources,
      undefined,
      (handle) => handle.writeFile("rea doctor probe\n"),
    );
  } finally {
    if (resources.hasPending)
      resourceOwner.retain(
        { close: () => resources.close(), cleanupResources: [path] },
        path,
      );
  }
};

export const probeGhidraTemporaryDirectory = async (
  resourceOwner: RetainedResourceScope,
): Promise<GhidraTemporaryDirectoryProbe> => {
  const directory = ghidraSessionRoot();
  const path = join(directory, `rea-doctor-probe-${randomUUID()}`);
  const remove = () =>
    unlink(path).catch((cause: unknown) => {
      if (systemCodeFromError(cause) !== "ENOENT") throw cause;
    });
  const retain = () =>
    resourceOwner.retain({ close: remove, cleanupResources: [path] }, path);
  try {
    await writeProbe(path, resourceOwner);
  } catch (cause: unknown) {
    const cleanupOnly =
      cause instanceof ArtifactFileCleanupFailure &&
      cause.fileCleanupFailure.outcome.kind === "completed";
    const primary = cleanupOnly
      ? cause.fileCleanupFailure.cleanupCause
      : artifactFilePrimaryFacts(cause).cause;
    const stage = cleanupOnly ? "cleanup" : "write";
    const removed = await remove().then(
      () => true,
      () => false,
    );
    if (!removed) retain();
    return {
      ok: false,
      directory,
      stage,
      code: systemCodeFromError(primary),
      message: errorMessage(primary),
      ...(removed ? {} : { retainedPath: path }),
    };
  }
  try {
    await unlink(path);
  } catch (cause: unknown) {
    retain();
    return {
      ok: false,
      directory,
      stage: "cleanup",
      code: systemCodeFromError(cause),
      message: errorMessage(cause),
      retainedPath: path,
    };
  }
  return { ok: true, directory };
};
