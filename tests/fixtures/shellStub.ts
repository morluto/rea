import { execFile } from "node:child_process";
import {
  chmod,
  link,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DISPATCHER = '#!/bin/sh\n. "$0.sh"\n';

let dispatcher: Promise<string> | undefined;
let dispatcherDirectory: string | undefined;

const readyDispatcher = (): Promise<string> =>
  (dispatcher ??= (async () => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), "rea-shell-stub-"),
    );
    dispatcherDirectory = directory;
    const path = join(directory, "dispatch");
    await writeFile(`${path}.sh`, "exit 0\n");
    await writeFile(path, DISPATCHER, { mode: 0o755 });
    await execFileAsync(path);
    return path;
  })());

export const writeShellStub = async (
  path: string,
  script: string,
): Promise<string> => {
  await writeFile(`${path}.sh`, script);
  await link(await readyDispatcher(), path);
  return path;
};

export const writeExecutable = async (
  path: string,
  source: string,
): Promise<string> => {
  await writeFile(path, source);
  await chmod(path, 0o755);
  return path;
};

export const writeCommandStub =
  process.platform === "darwin" ? writeShellStub : writeExecutable;

export const closeShellStubDispatcher = async (): Promise<void> => {
  const directory = dispatcherDirectory;
  if (directory === undefined) return;
  await dispatcher?.catch(() => undefined);
  await rm(directory, { recursive: true, force: true });
  dispatcherDirectory = undefined;
  dispatcher = undefined;
};
