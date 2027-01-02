import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { extractPluginPlatforms } from "../../../scripts/lib/plugin-package.mjs";
import { createPackageVerifierCommands } from "../../../scripts/lib/verify-package-commands.mjs";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "extracts platform archives in order under one owner and stops at the first bad archive",
  async () => {
    const root = await createTestTempDirectory("rea-platform-archives-");
    const staging = join(root, "stage $HOME 'quoted'");
    const source = join(root, "package");
    await mkdir(source);
    await writeFile(join(source, "payload"), "packed");
    const commands = await createPackageVerifierCommands({
      workspace: { path: root, close: async () => {} },
    });
    await withVerifierCleanup(async () => {
      const filename = "first; literal.tgz";
      await commands.exec("tar", [
        "-czf",
        join(root, filename),
        "-C",
        root,
        "package",
      ]);
      await writeFile(join(root, "broken.tgz"), "invalid archive");
      const exec = vi.spyOn(commands, "exec");
      await extractPluginPlatforms([], root, staging, commands);
      expect(exec).not.toHaveBeenCalled();
      const nested = "node_modules/a/node_modules/b";
      await expect(
        extractPluginPlatforms(
          [
            { filename, path: "first" },
            { filename, path: nested },
            { filename: "broken.tgz", path: "broken" },
            { filename, path: "last" },
          ],
          root,
          staging,
          commands,
        ),
      ).rejects.toMatchObject({
        name: "VerifierCommandExitError",
        snapshot: {
          stderr: { text: expect.stringContaining(join(root, "broken.tgz")) },
        },
      });
      expect(exec).toHaveBeenCalledTimes(1);
      for (const path of ["first", nested])
        expect(await readFile(join(staging, path, "payload"), "utf8")).toBe(
          "packed",
        );
      await expect(
        readFile(join(staging, "last", "payload")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }, [() => commands.close()]);
  },
);
