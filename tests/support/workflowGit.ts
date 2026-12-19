import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

export const executeWorkflowFixture = promisify(execFile);

export const workflowFixtureEnvironment = (
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("GITHUB_") &&
        !name.startsWith("CI_") &&
        name !== "NO_COLOR" &&
        name !== "FORCE_COLOR",
    ),
  ),
  ...overrides,
});

export async function workflowGit(
  directory: string,
  args: readonly string[],
  date = "2026-01-04T00:00:00Z",
) {
  const result = await executeWorkflowFixture(
    "git",
    [
      "-c",
      "user.name=REA fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      `core.hooksPath=${join(directory, "no-hooks")}`,
      ...args,
    ],
    {
      cwd: directory,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    },
  );
  return result.stdout.trim();
}

export const scopeFlags = async () =>
  z
    .object({ CI_FLAGS: z.array(z.string()) })
    .parse(
      await import(
        new URL("../../scripts/ci/scopes.mjs", import.meta.url).href
      ),
    ).CI_FLAGS;
