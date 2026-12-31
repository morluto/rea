import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { listFixtureFiles } from "./workspace/listFixtureFiles.js";
import { writeFixtureFiles } from "./workspace/writeFixtureFiles.js";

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
      "maintenance.auto=false",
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

export async function trackedWorkflowFiles(...paths: string[]) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const files = await workflowGit(root, ["ls-files", "-z", "--", ...paths]);
  return files.split("\0").filter(Boolean);
}

export async function commitWorkflowInputs(
  root: string,
  files: Readonly<Record<string, string>>,
) {
  await workflowGit(root, ["init", "-q", "--template="]);
  await writeFixtureFiles(root, files);
  await workflowGit(root, ["add", "--force", "."]);
  await workflowGit(root, ["commit", "-qm", "checkout inputs"]);
}

async function setSparseCheckout(root: string, rules: string) {
  await workflowGit(root, [
    "sparse-checkout",
    "set",
    "--no-cone",
    ...rules.trim().split("\n"),
  ]);
}

export async function filteredWorkflowCheckout(
  source: string,
  root: string,
  rules: string,
  fetchOptions: readonly string[],
) {
  await workflowGit(source, ["config", "uploadpack.allowFilter", "true"]);
  await workflowGit(root, ["init", "-q", "--template="]);
  await workflowGit(root, [
    "remote",
    "add",
    "origin",
    pathToFileURL(source).href,
  ]);
  await workflowGit(root, ["fetch", ...fetchOptions, "origin", "HEAD"]);
  await setSparseCheckout(root, rules);
  await workflowGit(root, ["checkout", "--detach", "FETCH_HEAD"]);
}

export async function sparseCheckoutFiles(
  root: string,
  rules: string,
  files: readonly string[],
) {
  await commitWorkflowInputs(
    root,
    Object.fromEntries(files.map((path) => [path, ""])),
  );
  await setSparseCheckout(root, rules);
  return (await listFixtureFiles(root)).filter(
    (path) => !path.startsWith(".git/"),
  );
}

export const scopeFlags = async () =>
  z
    .object({ CI_FLAGS: z.array(z.string()) })
    .parse(
      await import(new URL("../../scripts/ci/lanes.mjs", import.meta.url).href),
    ).CI_FLAGS;

export const gateOutputs = async (
  selected: readonly string[] = [],
): Promise<Record<string, string>> => ({
  ...Object.fromEntries(
    (await scopeFlags()).map((flag) => [flag, String(selected.includes(flag))]),
  ),
  tier: "fast",
  test_mode: "full",
});

export const runRequiredGate = (
  jobs: Readonly<Record<string, unknown>>,
  { event, cwd }: { readonly event?: string; readonly cwd?: string } = {},
) =>
  executeWorkflowFixture(
    process.execPath,
    [fileURLToPath(new URL("../../scripts/ci/required.mjs", import.meta.url))],
    {
      cwd,
      env: workflowFixtureEnvironment({
        ...(event === undefined ? {} : { GITHUB_EVENT_NAME: event }),
        CI_JOBS: JSON.stringify(jobs),
        CI_QUALIFICATION_DIRECTORY: "",
      }),
    },
  );
