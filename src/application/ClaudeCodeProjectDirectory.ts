import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { isEnoentError } from "./ClientConfigPath.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { SetupClient } from "./SupportedClients.js";
import { dirname, join, resolve } from "node:path";
import type { ArtifactResourceScope } from "../resources/index.js";
import { withRegularFile } from "../process/RegularFileRead.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";

export const claudeCodeLocalClients = async (
  clients: readonly SetupClient[],
  workspaceDirectory: string,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
): Promise<readonly SetupClient[]> => {
  const client = clients.find(({ name }) => name === "claude_code");
  if (client === undefined)
    throw new AnalysisInputError(
      "Claude Code local registration",
      {
        userMessage:
          "Claude Code is unavailable in the selected client catalog.",
      },
      [
        {
          path: ["client"],
          reason: "invalid_value",
          message: "Local scope requires the Claude Code client.",
        },
      ],
    );
  let claudeProjectDirectory: string;
  try {
    claudeProjectDirectory = await claudeCodeProjectDirectory(
      workspaceDirectory,
      resources,
    );
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    throw new AnalysisInputError(
      "Claude Code local registration",
      {
        cause,
        userMessage: `Cannot resolve Claude Code project ${workspaceDirectory}. Select an existing, readable directory and repair its Git metadata before retrying.`,
      },
      [
        {
          path: ["project"],
          reason: "invalid_value",
          message:
            "Select an existing readable project directory with valid Git metadata.",
        },
      ],
    );
  }
  return [
    {
      ...client,
      claudeProject: {
        directory: claudeCodeProjectKey(claudeProjectDirectory, platform),
        mode: "local",
      },
    },
  ];
};

export const claudeCodeProjectKey = (
  directory: string,
  platform: NodeJS.Platform,
): string =>
  platform === "win32" ? directory.replaceAll("\\", "/") : directory;

export const claudeCodeProjectDirectory = async (
  workspaceDirectory: string,
  resources?: ArtifactResourceScope,
): Promise<string> => {
  let directory = await realpath(resolve(workspaceDirectory));
  if (!(await stat(directory)).isDirectory())
    throw new TypeError("Claude Code project must be an existing directory");
  const workspace = directory;
  for (;;) {
    let marker: Stats | undefined;
    try {
      marker = await stat(join(directory, ".git"));
    } catch (cause: unknown) {
      if (!isEnoentError(cause)) throw cause;
    }
    if (marker?.isDirectory()) return directory;
    if (marker?.isFile()) return gitFileProjectDirectory(directory, resources);
    if (marker !== undefined)
      throw new TypeError(
        "Claude Code project Git marker is not a directory or worktree file",
      );
    const parent = dirname(directory);
    if (parent === directory) return workspace;
    directory = parent;
  }
};

const gitFileProjectDirectory = async (
  directory: string,
  resources?: ArtifactResourceScope,
): Promise<string> => {
  const pointer = await readGitPath(join(directory, ".git"), resources);
  if (!pointer.startsWith("gitdir: ") || pointer.length === 8)
    throw new TypeError("Invalid Claude Code project Git directory pointer");
  const gitDirectory = resolve(directory, pointer.slice(8));
  if (!(await stat(gitDirectory)).isDirectory())
    throw new TypeError(
      "Claude Code project Git directory pointer does not identify a directory",
    );
  let common: string;
  try {
    common = await readGitPath(join(gitDirectory, "commondir"), resources);
  } catch (cause: unknown) {
    if (isEnoentError(cause)) {
      try {
        await stat(join(gitDirectory, "gitdir"));
      } catch (backlinkCause: unknown) {
        if (isEnoentError(backlinkCause)) return directory;
        throw backlinkCause;
      }
      throw new TypeError(
        "Claude Code linked worktree is missing its common Git directory metadata",
      );
    }
    throw cause;
  }
  const commonDirectory = await realpath(resolve(gitDirectory, common));
  if (!(await stat(commonDirectory)).isDirectory())
    throw new TypeError(
      "Claude Code project common Git directory does not identify a directory",
    );
  return dirname(commonDirectory);
};

const readGitPath = (
  path: string,
  resources?: ArtifactResourceScope,
): Promise<string> =>
  withRegularFile(
    path,
    async (handle, stats) => {
      const maximumBytes = 128 * 1024;
      if (stats.size > maximumBytes)
        throw new RangeError(
          "Claude Code project Git path metadata exceeds 128 KiB",
        );
      const bytes = await readBoundedFileBytes(handle, maximumBytes, {
        expectedSize: stats.size,
      });
      if (bytes === undefined || bytes.length !== stats.size)
        throw new TypeError("Truncated Claude Code project Git path metadata");
      const value = decodeStrictUtf8(bytes, "strip-signature").replace(
        /\r?\n$/u,
        "",
      );
      if (value.length === 0 || /[\r\n\0]/u.test(value))
        throw new TypeError("Invalid Claude Code project Git path metadata");
      return value;
    },
    resources === undefined ? {} : { resources },
  );
