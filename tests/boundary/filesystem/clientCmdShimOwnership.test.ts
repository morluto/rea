import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  classifyClientRegistrationCommand,
  inspectClientRegistrationCommand,
} from "../../../src/application/ClientRegistrationIdentity.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import { npmCmdShim } from "../../fixtures/npmCmdShim.js";

const writePackageDispatcher = async (
  directory: string,
  contents = "// owned dispatcher\n",
) => {
  const packageRoot = join(
    directory,
    "node_modules",
    PRODUCT_IDENTITY.packageName,
  );
  const script = join(packageRoot, "scripts", "rea.mjs");
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, contents);
  return { packageRoot, script };
};

describe("npm CMD registration ownership", () => {
  it("unwraps a path-qualified cmd.exe before recognizing the package runner", () => {
    expect(
      classifyClientRegistrationCommand(
        [
          "C:\\Windows\\System32\\cmd.exe",
          "/d",
          "/c",
          "npx",
          "-y",
          `${PRODUCT_IDENTITY.packageName}@6.10.1`,
          "mcp",
        ],
        undefined,
      ),
    ).toBe("owned");
    expect(
      classifyClientRegistrationCommand(
        ["/usr/bin/cmd.exe", "/c", "npx", "-y", "another-package", "mcp"],
        undefined,
      ),
    ).toBe("foreign");
  });

  it.each(["legacy", "v9"] as const)(
    "reads the script an npm rea.cmd shim launches (%s)",
    async (template) => {
      const root = await createTestTempDirectory("rea-cmd-shim-");
      const { script } = await writePackageDispatcher(root);
      const cmd = join(root, "rea.cmd");
      await writeFile(
        cmd,
        npmCmdShim(
          `node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`,
          template,
        ),
      );
      expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
        "owned",
      );
      expect(classifyClientRegistrationCommand([cmd, "mcp"], undefined)).toBe(
        "unknown",
      );
      const foreign = join(root, "other.mjs");
      await writeFile(foreign, "// foreign\n");
      expect(classifyClientRegistrationCommand([cmd, "mcp"], foreign)).toBe(
        "foreign",
      );
    },
  );

  it.each(
    [
      { manifest: "verified", identity: "owned", installation: "other" },
      { manifest: "foreign", identity: "foreign", installation: undefined },
      { manifest: "missing", identity: "foreign", installation: undefined },
      { manifest: "malformed", identity: "unknown", installation: undefined },
      { manifest: "wrong-bin", identity: "foreign", installation: undefined },
    ].flatMap((test) =>
      (["legacy", "v9"] as const).map((template) => ({ ...test, template })),
    ),
  )(
    "retains npm shim package evidence: $manifest ($template)",
    async ({ manifest, identity, installation, template }) => {
      const root = await createTestTempDirectory("rea-cmd-package-");
      const { packageRoot, script } = await writePackageDispatcher(
        root,
        "// installed dispatcher\n",
      );
      if (manifest !== "missing")
        await writeFile(
          join(packageRoot, "package.json"),
          manifest === "malformed"
            ? "{"
            : JSON.stringify({
                name:
                  manifest === "foreign"
                    ? "another-package"
                    : PRODUCT_IDENTITY.packageName,
                bin: {
                  [PRODUCT_IDENTITY.cliBinary]:
                    manifest === "wrong-bin" ? "other.mjs" : "scripts/rea.mjs",
                },
              }),
        );
      const current = join(root, "selected.mjs");
      await writeFile(current, "// selected dispatcher\n");
      const cmd = join(root, "rea.cmd");
      await writeFile(
        cmd,
        npmCmdShim(
          `node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`,
          template,
        ),
      );
      expect(
        inspectClientRegistrationCommand([cmd, "mcp"], current),
      ).toMatchObject({
        identity,
        ...(installation === undefined ? {} : { installation }),
        entrypoint: script,
      });
      expect(
        inspectClientRegistrationCommand(
          [cmd, "mcp"],
          join(root, "missing.mjs"),
        ).identity,
      ).toBe("unknown");
    },
  );

  it.each(
    (["legacy", "v9"] as const).flatMap((template) =>
      ["&", "^", "%", "!"].map((character) => ({ template, character })),
    ),
  )(
    "keeps unquoted npm shim directory expansion unknown for $character ($template)",
    async ({ character, template }) => {
      const root = await createTestTempDirectory("rea-cmd-expansion-");
      const directory = join(root, `part${character}name`);
      const { script } = await writePackageDispatcher(
        directory,
        "// selected dispatcher\n",
      );
      const cmd = join(directory, "rea.cmd");
      await writeFile(
        cmd,
        npmCmdShim(
          `node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`,
          template,
        ),
      );
      expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
        "unknown",
      );
    },
  );

  const target = `node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`;
  const launch = `"%_prog%"  "%dp0%\\${target}" %*`;
  const beforeLaunch = (line: string) => (shim: string) =>
    shim.replace(/^endLocal/imu, `${line}\r\nendLocal`);

  it.each<[string, (shim: string) => string]>([
    ["comments out a launch", beforeLaunch(`rem ${launch}`)],
    ["quietly comments out a launch", beforeLaunch(`@rem ${launch}`)],
    ["echoes a launch", beforeLaunch(`echo ${launch}`)],
    [
      "echoes a launch conditionally",
      beforeLaunch(`if errorlevel 1 echo ${launch}`),
    ],
    [
      "runs commands inside its last block",
      (shim) =>
        shim.replace(
          "\r\n)\r\nendLocal",
          "\r\ncall other.cmd\r\ncall other.cmd\r\n)\r\nendLocal",
        ),
    ],
    [
      "replaces a preamble line",
      (shim) => shim.replace('SET "_prog=node"', "node other.mjs"),
    ],
    [
      "chains a second launch",
      (shim) =>
        shim.replace(/%\*(?=\s*$)/u, '%* & "%_prog%"  "%dp0%\\other.mjs" %*'),
    ],
    ["runs another command afterwards", (shim) => `${shim}node other.mjs\r\n`],
    [
      "changes the directory it launches from",
      (shim) => shim.replace("%~dp0", "C:\\other"),
    ],
    [
      "launches through another variable",
      (shim) => shim.replace(`"%dp0%\\${target}"`, `"%TARGET%\\${target}"`),
    ],
  ])("keeps an npm shim unknown when it %s", async (_name, change) => {
    const root = await createTestTempDirectory("rea-cmd-changed-");
    const { script } = await writePackageDispatcher(root);
    const cmd = join(root, "rea.cmd");
    for (const template of ["legacy", "v9"] as const) {
      const shim = npmCmdShim(target, template);
      await writeFile(cmd, shim);
      expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
        "owned",
      );
      const changed = change(shim);
      expect(changed).not.toBe(shim);
      await writeFile(cmd, changed);
      expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
        "unknown",
      );
    }
  });

  it("owns the rea.cmd wrapper npm writes for a local install", async () => {
    const root = await createTestTempDirectory("rea-cmd-local-");
    const { script } = await writePackageDispatcher(root);
    const bin = join(root, "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    const cmd = join(bin, "rea.cmd");
    await writeFile(
      cmd,
      npmCmdShim(`..\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "owned",
    );
  });
});
