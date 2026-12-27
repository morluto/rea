import { spawnSync } from "node:child_process";
import { lstat } from "node:fs/promises";

import { onTestFinished } from "vitest";

import {
  createVerifierCommands,
  type VerifierCommandExitError,
} from "../../scripts/lib/verify-commands.mjs";
import { withVerifierCleanup } from "../../scripts/lib/verifier-cleanup.mjs";

export const xcodeIbtoolAvailable =
  process.platform === "darwin" &&
  spawnSync("/usr/bin/xcrun", ["--find", "ibtool"], {
    stdio: "ignore",
    timeout: 5_000,
  }).status === 0;

const outputIsAbsent = (output: string) =>
  lstat(output).then(
    () => false,
    (cause: unknown) =>
      cause instanceof Error && "code" in cause && cause.code === "ENOENT",
  );

const isCompilerExit = (cause: unknown): cause is VerifierCommandExitError =>
  cause instanceof Error && cause.name === "VerifierCommandExitError";

export const compileIbtoolFixture = async (
  source: string,
  output: string,
): Promise<void> => {
  const commands = await createVerifierCommands();
  onTestFinished(() => commands.close());
  await withVerifierCleanup(async () => {
    const arguments_ = [
      "ibtool",
      "--errors",
      "--warnings",
      "--compile",
      output,
      source,
    ];
    let timeout = 90_000;
    const deadline = performance.now() + timeout;
    let firstExit: VerifierCommandExitError | undefined;
    for (;;) {
      try {
        await commands.exec("/usr/bin/xcrun", arguments_, { timeout });
        if (firstExit !== undefined)
          console.warn(
            "Interface Builder fixture compilation recovered after ibtool exited with code 255 without diagnostics.",
          );
        return;
      } catch (cause: unknown) {
        if (!isCompilerExit(cause)) {
          if (firstExit === undefined) throw cause;
          throw new AggregateError([firstExit, cause], "ibtool retry failed", {
            cause,
          });
        }
        const { code, snapshot } = cause;
        if (
          firstExit === undefined &&
          code === 255 &&
          snapshot.signal === null &&
          snapshot.stdout.observedBytes === 0 &&
          snapshot.stderr.observedBytes === 0 &&
          commands.cleanupResources.length === 0 &&
          (await outputIsAbsent(output))
        ) {
          timeout = Math.floor(deadline - performance.now());
          if (timeout > 0) {
            firstExit = cause;
            continue;
          }
        }
        const lines = [`ibtool exited with code ${code} compiling ${source}`];
        // ibtool writes its diagnostic plist to stdout. Launcher errors can use stderr.
        if (snapshot.stdout.text.length > 0)
          lines.push(`stdout:\n${snapshot.stdout.text.trimEnd()}`);
        if (snapshot.stderr.text.length > 0)
          lines.push(`stderr:\n${snapshot.stderr.text.trimEnd()}`);
        if (firstExit !== undefined)
          lines.push(
            "The first attempt exited with code 255 without diagnostics.",
          );
        throw new Error(lines.join("\n"), {
          cause:
            firstExit === undefined
              ? cause
              : new AggregateError(
                  [firstExit, cause],
                  "ibtool failed on both attempts",
                ),
        });
      }
    }
  }, [() => commands.close()]);
};
