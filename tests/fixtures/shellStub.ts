import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { link, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// macOS assesses every newly written executable on its first exec, one file at
// a time for the whole host (about 150 ms each, measured with 50 parallel
// launches taking 9 s). A fresh stub per test therefore waits behind every
// other test's fresh stubs, and that wait lands inside whatever production
// deadline first runs it. A hard link shares the assessed file, so every stub
// links one dispatcher this process has already executed. The dispatcher
// sources `<stub>.sh`; `$0` and the arguments stay the stub's own.
const DISPATCHER = '#!/bin/sh\n. "$0.sh"\n';

let dispatcher: Promise<string> | undefined;

const readyDispatcher = (): Promise<string> =>
  (dispatcher ??= (async () => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), "rea-shell-stub-"),
    );
    process.once("exit", () => {
      rmSync(directory, { recursive: true, force: true });
    });
    const path = join(directory, "dispatch");
    await writeFile(`${path}.sh`, "exit 0\n");
    await writeFile(path, DISPATCHER, { mode: 0o755 });
    // Pay the first-exec assessment here, before any stub is linked.
    await execFileAsync(path);
    return path;
  })());

/**
 * Write a POSIX shell stub at `path` that runs `script` with the stub's own
 * `$0` and arguments, as an executable `#!/bin/sh` script would.
 */
export const writeShellStub = async (
  path: string,
  script: string,
): Promise<string> => {
  await writeFile(`${path}.sh`, script);
  await link(await readyDispatcher(), path);
  return path;
};
