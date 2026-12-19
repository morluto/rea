import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { resolveProviderCommand } from "../../../src/composition/selectProviderCommand.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const posixOnly = test.skipIf(process.platform === "win32");

describe("shared provider command lookup on the filesystem", () => {
  posixOnly("resolves a bare name on PATH to its executable file", async () => {
    const root = await createTestTempDirectory("provider-command-");
    const executable = join(root, "example");
    await writeFile(executable, "#!/bin/sh\n");
    await chmod(executable, 0o755);
    expect(
      resolveProviderCommand("example", { PATH: root }, process.platform),
    ).toEqual({ ok: true, value: executable });
  });

  posixOnly(
    "distinguishes a missing bare name from a non-executable path",
    async () => {
      const root = await createTestTempDirectory("provider-command-");
      const plain = join(root, "plain");
      await writeFile(plain, "data");
      expect(
        resolveProviderCommand("example", { PATH: root }, process.platform),
      ).toEqual({ ok: false, error: { kind: "not_found" } });
      expect(
        resolveProviderCommand(plain, { PATH: root }, process.platform),
      ).toEqual({ ok: false, error: { kind: "not_executable", path: plain } });
    },
  );
});
