import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { vi } from "vitest";

import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import type {
  FakeCommand,
  FakeCommandOptions,
} from "./reverseEngineeringService.js";

export type { FakeCommandOptions };

export const rizinExecutableFixture = async () => {
  const directory = await createTestTempDirectory("rea-rizin-identity-");
  const executable = join(directory, "rizin");
  const path = join(directory, "sample.bin");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(path, "sample");
  const digest = async () =>
    createHash("sha256")
      .update(await readFile(executable))
      .digest("hex");
  return { executable, path, digest };
};

type ProbeOutput = Awaited<ReturnType<FakeCommand>>;

export const versionProbeRunner = (probe: () => string | ProbeOutput) =>
  vi.fn(
    async (
      _command: string,
      args: readonly string[],
      _options?: FakeCommandOptions,
    ): Promise<ProbeOutput> => {
      if (args[0] !== "-v") return { stdout: "command output", stderr: "" };
      const output = probe();
      return typeof output === "string"
        ? { stdout: output, stderr: "" }
        : output;
    },
  );

export const versionProbeCount = (run: ReturnType<typeof versionProbeRunner>) =>
  run.mock.calls.filter(([, args]) => args[0] === "-v").length;
