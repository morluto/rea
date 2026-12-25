import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import { Radare2AnalysisProvider } from "../../../src/radare2/Radare2AnalysisProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock("../../../src/process/ExecFileOutput.js", () => ({
  execFileOutput: vi.fn(async () => ({
    stdout: "radare2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
    stderr: "",
  })),
}));
import { execFileOutput } from "../../../src/process/ExecFileOutput.js";

const host = vi.hoisted(() => ({
  platform: process.platform as NodeJS.Platform,
}));
vi.mock("../../../src/platform/HostPlatform.js", () => ({
  HOST_PLATFORM: Object.freeze({
    get platform() {
      return host.platform;
    },
    architecture: process.arch,
  }),
}));

const target: BinaryTarget = {
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
};

describe("Radare2AnalysisProvider on Windows", () => {
  it("ends a start at the failed executable lookup, before any version probe", async () => {
    host.platform = "win32";
    onTestFinished(() => {
      host.platform = process.platform as NodeJS.Platform;
    });
    const directory = await createTestTempDirectory("rea-r2-win32-");
    const probeLog = join(directory, "probe.log");
    await writeFile(
      join(directory, "radare2"),
      `#!/bin/sh
printf 'PROBED\\n' >> '${probeLog.replace(/'/gu, "'\\''")}'
echo "radare2 6.2.6 +0 abi:174 @ darwin-arm_64"
`,
    );
    await chmod(join(directory, "radare2"), 0o755);
    vi.mocked(execFileOutput).mockClear();
    const provider = new Radare2AnalysisProvider({
      REA_R2_COMMAND: "radare2",
      PATH: directory,
      PATHEXT: ".EXE;.CMD",
    });
    const client = provider.createClient(target);
    onTestFinished(async () => {
      await client.close();
    });

    const executed = await client.execute("list_procedures", {});
    expect(executed.ok).toBe(false);
    if (executed.ok) return;
    expect(executed.error._tag).toBe("AnalysisCapabilityUnavailableError");
    expect(executed.error.diagnostics).toMatchObject({
      boundary: "provider-lookup",
      lookup_failure: "not_found",
      command: "radare2",
    });
    expect(executed.error.userMessage).toContain(
      "did not search the current directory",
    );
    await expect(readFile(probeLog, "utf8")).rejects.toThrow("ENOENT");
    expect(execFileOutput).not.toHaveBeenCalled();
    expect(await client.close()).toEqual({ ok: true, value: null });
  });
});
