import { AnalysisError } from "../domain/analysisErrorBase.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  copyGhidraRegularFile,
  updateGhidraRegularFileHash,
  ghidraFileDialect,
} from "./GhidraFileArtifacts.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { z } from "zod";
import {
  type ArtifactResourceScope,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  mapArtifactFileFailure,
  withArtifactRegularFile,
} from "../resources/index.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCapabilityUnavailableError,
} from "../domain/analysisErrorCore.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { GhidraProjectSelection } from "../config/ghidraExistingProject.js";
import { ghidraProgramNameSchema } from "../config/ghidraExistingProject.js";

const GHIDRA_PROJECT_PROFILE_MISMATCH =
  "Selected Ghidra project content no longer matches the profile committed by open_binary; when it changed is not established";

const projectFileOperation = async <Value>(
  path: string,
  operation: string,
  work: () => Promise<Value>,
): Promise<Value> => {
  try {
    return await work();
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) throw cause;
    throw classifyProviderFailure(
      cause,
      ghidraFileDialect(operation, { path }),
    );
  }
};

export const ghidraProjectCommitmentSchema = z.strictObject({
  configured_path: z.string().refine(isAbsolute),
  project_path: z.string().refine(isAbsolute),
  project_name: z
    .string()
    .min(1)
    .refine((name) => basename(name) === name),
  program_name: ghidraProgramNameSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type GhidraProjectCommitment = z.infer<
  typeof ghidraProjectCommitmentSchema
>;

const selectionFailure = (
  message: string,
  setting = "REA_GHIDRA_PROJECT_PATH",
  diagnostics?: Readonly<Record<string, JsonValue>>,
): ConfigurationError =>
  new ConfigurationError(message, {
    settings: [{ setting, constraint: message }],
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
const entriesFor = (name: string) => [`${name}.gpr`, `${name}.rep`] as const;

const absentProjectEntry = (cause: unknown): undefined => {
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
    return undefined;
  throw cause;
};

const validateProject = async (root: string, name: string): Promise<void> => {
  if (!(await lstat(root).catch(absentProjectEntry))?.isDirectory())
    throw selectionFailure(
      `Existing Ghidra project directory does not exist: ${root}`,
    );
  // Inspect both entries even when one is missing; a physical failure of the
  // other entry must not be mistaken for an invalid project selection.
  const [markerName, dataName] = entriesFor(name);
  const marker = await lstat(join(root, markerName)).catch(absentProjectEntry);
  const data = await lstat(join(root, dataName)).catch(absentProjectEntry);
  if (!marker?.isFile() || !data?.isDirectory())
    throw selectionFailure(
      `Existing Ghidra project requires a regular ${name}.gpr marker and ${name}.rep directory; restore saved .grez archives before selecting the project: ${root}`,
    );
};

const projectVisitFailure = (
  cause: unknown,
  operation: string,
  path: string,
): unknown => {
  const primary = artifactFilePrimaryFacts(cause).cause;
  if (!(
    primary instanceof Error &&
    "code" in primary &&
    primary.code === "EBUSY" &&
    ("path" in primary
      ? primary.path === path
      : "syscall" in primary && primary.syscall === "read")
  ))
    return cause;
  const message = `Ghidra project file is locked by another program, probably Ghidra (EBUSY): ${path}. Close the program that has the project open, then retry.`;
  return mapArtifactFileFailure(cause, (failure) =>
    Object.is(failure, primary)
      ? new AnalysisCapabilityUnavailableError("ghidra", operation, message, {
          cause: primary,
          retry: "same_call",
          userMessage: message,
        })
      : failure,
  );
};

const visitProject = async (
  root: string,
  name: string,
  operation: string,
  visit: (path: string, directory: boolean) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> => {
  const walk = async (path: string): Promise<void> => {
    assertArtifactReadActive(signal);
    const metadata = await lstat(join(root, path));
    if (!metadata.isFile() && !metadata.isDirectory())
      throw selectionFailure(
        `Existing Ghidra project contains a symbolic link or non-regular entry: ${join(root, path)}`,
      );
    try {
      await visit(path, metadata.isDirectory());
    } catch (cause: unknown) {
      throw projectVisitFailure(cause, operation, join(root, path));
    }
    if (metadata.isDirectory())
      for (const child of (await readdir(join(root, path))).sort(
        compareUnicodeCodePoints,
      ))
        await walk(join(path, child));
  };
  for (const entry of entriesFor(name)) await walk(entry);
};

export const fingerprintGhidraProject = async (
  root: string,
  name: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<string> => {
  assertArtifactReadActive(signal);
  await validateProject(root, name);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  await visitProject(
    root,
    name,
    "resolve_analysis_profile",
    async (path, directory) => {
      hash.update(
        JSON.stringify([
          path.split(sep).join("/"),
          directory ? "directory" : "file",
        ]) + "\n",
      );
      if (directory) return;
      const file = join(root, path);
      await withArtifactRegularFile(
        file,
        resources,
        signal,
        async (descriptor) => {
          hash.update(String(descriptor.initial.size) + "\n");
          await updateGhidraRegularFileHash(
            descriptor,
            file,
            hash,
            buffer,
            signal,
          );
        },
      );
    },
    signal,
  );
  return hash.digest("hex");
};

export const resolveGhidraProject = async (
  selection: GhidraProjectSelection,
  target: Pick<BinaryTarget, "path">,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GhidraProjectCommitment> => {
  return projectFileOperation(
    selection.path,
    "resolve_analysis_profile",
    async () => {
      assertArtifactReadActive(signal);
      const marker = await lstat(selection.path).catch(absentProjectEntry);
      if (marker === undefined)
        throw selectionFailure(
          `Existing Ghidra project marker does not exist: ${selection.path}`,
          "REA_GHIDRA_PROJECT_PATH",
          { system_code: "ENOENT", syscall: "lstat" },
        );
      if (!marker.isFile())
        throw selectionFailure(
          `Existing Ghidra project marker must be a regular file: ${selection.path}`,
        );
      const projectName = basename(selection.path, ".gpr");
      const projectPath = await realpath(dirname(selection.path));
      const program = ghidraProgramNameSchema.safeParse(
        selection.programName ?? basename(target.path),
      );
      if (!program.success)
        throw selectionFailure(
          program.error.message,
          "REA_GHIDRA_PROGRAM_NAME",
        );
      const programName = program.data;
      return {
        configured_path: selection.path,
        project_path: projectPath,
        project_name: projectName,
        program_name: programName,
        sha256: await fingerprintGhidraProject(
          projectPath,
          projectName,
          resources,
          signal,
        ),
      };
    },
  );
};

const pathsOverlap = (first: string, second: string): boolean => {
  const contains = (ancestor: string, descendant: string): boolean => {
    const rel = relative(ancestor, descendant);
    return (
      rel === "" ||
      (!isAbsolute(rel) &&
        rel !== ".." &&
        !rel.startsWith(`..${HOST_PLATFORM.platform === "win32" ? "\\" : "/"}`))
    );
  };
  return contains(first, second) || contains(second, first);
};

const COPY_BUFFER_BYTES = 256 * 1024;

export const copyExistingGhidraProject = async (
  sourcePath: string,
  destinationRoot: string,
  {
    signal,
    projectName,
    expectedSha256,
    resources,
  }: {
    readonly signal?: AbortSignal | undefined;
    readonly projectName: string;
    readonly expectedSha256: string;
    readonly resources: ArtifactResourceScope;
  },
): Promise<void> => {
  return projectFileOperation(sourcePath, "open_binary", async () => {
    assertArtifactReadActive(signal);
    const source = await realpath(sourcePath).catch(absentProjectEntry);
    const runtime =
      (await realpath(dirname(destinationRoot)).catch(absentProjectEntry)) ??
      resolve(dirname(destinationRoot));
    if (
      source !== undefined &&
      entriesFor(projectName).some((entry) =>
        pathsOverlap(join(source, entry), runtime),
      )
    )
      throw selectionFailure(
        `Existing Ghidra project directory overlaps the REA runtime directory; select a project outside the runtime: ${sourcePath}`,
      );
    if (source === undefined)
      throw selectionFailure(
        `Existing Ghidra project directory does not exist: ${sourcePath}`,
      );
    await validateProject(source, projectName);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
    await visitProject(
      source,
      projectName,
      "open_binary",
      async (path, directory) => {
        hash.update(
          JSON.stringify([
            path.split(sep).join("/"),
            directory ? "directory" : "file",
          ]) + "\n",
        );
        const destination = join(destinationRoot, path);
        if (directory) await mkdir(destination, { mode: 0o700 });
        else
          await copyGhidraRegularFile(
            join(source, path),
            destination,
            resources,
            {
              signal,
              buffer,
              hash,
              onOpenedSource: (initialSize) => {
                hash.update(`${String(initialSize)}\n`);
              },
            },
          );
        assertArtifactReadActive(signal);
      },
      signal,
    );
    if (hash.digest("hex") !== expectedSha256)
      throw new AnalysisArtifactChangedError(
        "open_binary",
        sourcePath,
        GHIDRA_PROJECT_PROFILE_MISMATCH,
      );
  });
};
