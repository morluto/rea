import { spawnSync } from "node:child_process";

import { onTestFinished } from "vitest";

import {
  createVerifierCommands,
  type VerifierCommandExitError,
} from "../../scripts/lib/verify-commands.mjs";
import { withVerifierCleanup } from "../../scripts/lib/verifier-cleanup.mjs";

/**
 * Whether Xcode's ibtool can compile Interface Builder sources on this host.
 * Command Line Tools install the /usr/bin/ibtool and xcrun shims without the
 * tool itself, so probe resolution instead of checking the shim path.
 */
export const xcodeIbtoolAvailable =
  process.platform === "darwin" &&
  spawnSync("/usr/bin/xcrun", ["--find", "ibtool"], {
    stdio: "ignore",
    timeout: 5_000,
  }).status === 0;

export const compileIbtoolFixture = async (
  source: string,
  output: string,
): Promise<void> => {
  const commands = await createVerifierCommands();
  onTestFinished(() => commands.close());
  await withVerifierCleanup(async () => {
    try {
      await commands.exec(
        "/usr/bin/xcrun",
        ["ibtool", "--errors", "--warnings", "--compile", output, source],
        { timeout: 90_000 },
      );
    } catch (cause: unknown) {
      if (!(
        cause instanceof Error && cause.name === "VerifierCommandExitError"
      ))
        throw cause;
      const { code, snapshot } = cause as VerifierCommandExitError;
      const lines = [`ibtool exited with code ${code} compiling ${source}`];
      // ibtool writes its diagnostic plist to stdout. Launcher errors can use stderr.
      if (snapshot.stdout.text.length > 0)
        lines.push(`stdout:\n${snapshot.stdout.text.trimEnd()}`);
      if (snapshot.stderr.text.length > 0)
        lines.push(`stderr:\n${snapshot.stderr.text.trimEnd()}`);
      throw new Error(lines.join("\n"), { cause });
    }
  }, [() => commands.close()]);
};
