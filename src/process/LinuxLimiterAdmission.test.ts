import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { admitLinuxLimiter } from "./LinuxLimiterAdmission.js";

const HELP = " --as --fsize --cpu --core\n";

const admit = (configured: string) =>
  admitLinuxLimiter({
    environment: { REA_TEST_PRLIMIT_COMMAND: configured },
    configurationKey: "REA_TEST_PRLIMIT_COMMAND",
    subject: "running the test tool",
    operation: "test_operation",
    provider: "test-provider",
    probe: async (_selected, [argument]) => {
      const stdout =
        argument === "--version" ? "prlimit from util-linux 2.40\n" : HELP;
      return {
        stdout,
        capturedOutput: { stdout, stderr: "", truncated: false },
      };
    },
  });

const refusal = (configured: string) => ({
  _tag: "AnalysisCapabilityUnavailableError",
  diagnostics: {
    configuration_key: "REA_TEST_PRLIMIT_COMMAND",
    configured,
  },
});

it("refuses a relative limiter path", async () => {
  await expect(admit("prlimit")).rejects.toMatchObject(refusal("prlimit"));
});

it.skipIf(process.platform === "win32")(
  "refuses a directory configured as the limiter",
  async () => {
    const limiter = join(
      await createTestTempDirectory("rea-limiter-admission-"),
      "prlimit",
    );
    await mkdir(limiter);
    await expect(admit(limiter)).rejects.toMatchObject(refusal(limiter));
  },
);

it.skipIf(process.platform === "win32")(
  "admits a symlink to a regular executable limiter",
  async () => {
    const root = await createTestTempDirectory("rea-limiter-admission-");
    const limiter = join(root, "prlimit");
    const target = join(root, "prlimit-bin");
    await writeFile(target, "#!/bin/sh\n", { mode: 0o700 });
    await symlink(target, limiter);
    await expect(admit(limiter)).resolves.toMatchObject({
      command: {
        invocationPath: limiter,
        resolvedPath: await realpath(target),
      },
    });
  },
);
