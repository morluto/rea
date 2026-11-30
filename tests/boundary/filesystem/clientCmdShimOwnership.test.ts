import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  classifyClientRegistrationCommand,
  inspectClientRegistrationCommand,
} from "../../../src/application/ClientRegistrationIdentity.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const npmCmdShim = (script: string, template: "legacy" | "v9" = "legacy") =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    ...(template === "legacy" ? ["  SET PATHEXT=%PATHEXT:;.JS;=;%"] : []),
    ")",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${template === "v9" ? "set PATHEXT=%PATHEXT:;.JS;=;% & " : ""}"%_prog%"  "%dp0%\\${script}" %*`,
    "",
  ].join("\r\n");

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
      const script = join(
        root,
        "node_modules",
        PRODUCT_IDENTITY.packageName,
        "scripts",
        "rea.mjs",
      );
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "// owned dispatcher\n");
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
      const packageRoot = join(
        root,
        "node_modules",
        PRODUCT_IDENTITY.packageName,
      );
      const script = join(packageRoot, "scripts", "rea.mjs");
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "// installed dispatcher\n");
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
      const script = join(
        directory,
        "node_modules",
        PRODUCT_IDENTITY.packageName,
        "scripts",
        "rea.mjs",
      );
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "// selected dispatcher\n");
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

  it.each(["rem", "@rem"] as const)(
    "ignores %s comments when reading an npm rea.cmd shim",
    async (comment) => {
      const root = await createTestTempDirectory("rea-cmd-rem-");
      const script = join(
        root,
        "node_modules",
        PRODUCT_IDENTITY.packageName,
        "scripts",
        "rea.mjs",
      );
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "// owned dispatcher\n");
      const foreign = join(root, "other.mjs");
      await writeFile(foreign, "// foreign\n");
      const cmd = join(root, "rea.cmd");
      await writeFile(
        cmd,
        [
          "@ECHO off",
          `${comment} "%dp0%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs"`,
          `endLocal & "%_prog%"  "%dp0%\\other.mjs" %*`,
          "",
        ].join("\r\n"),
      );
      // Comment names this package, but the launch statement does not.
      expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
        "unknown",
      );
    },
  );

  it("ignores echoed npm launch text when a later launch is foreign", async () => {
    const root = await createTestTempDirectory("rea-cmd-echo-");
    const script = join(
      root,
      "node_modules",
      PRODUCT_IDENTITY.packageName,
      "scripts",
      "rea.mjs",
    );
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, "// owned dispatcher\n");
    const cmd = join(root, "rea.cmd");
    await writeFile(
      cmd,
      [
        "@ECHO off",
        `echo "%_prog%" "%dp0%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %*`,
        `endLocal & "%_prog%"  "%dp0%\\other.mjs" %*`,
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "unknown",
    );
  });

  it("ignores conditional echo of npm launch text before a foreign launch", async () => {
    const root = await createTestTempDirectory("rea-cmd-if-echo-");
    const script = join(
      root,
      "node_modules",
      PRODUCT_IDENTITY.packageName,
      "scripts",
      "rea.mjs",
    );
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, "// owned dispatcher\n");
    const cmd = join(root, "rea.cmd");
    await writeFile(
      cmd,
      [
        "@ECHO off",
        `if errorlevel 1 echo "%_prog%" "%dp0%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %*`,
        `endLocal & "%_prog%"  "%dp0%\\other.mjs" %*`,
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "unknown",
    );
  });

  it("keeps rea.cmd wrappers unknown when launches are chained or followed by other commands", async () => {
    const root = await createTestTempDirectory("rea-cmd-chained-");
    const script = join(
      root,
      "node_modules",
      PRODUCT_IDENTITY.packageName,
      "scripts",
      "rea.mjs",
    );
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, "// owned dispatcher\n");
    const cmd = join(root, "rea.cmd");

    await writeFile(
      cmd,
      [
        "@ECHO off",
        "SETLOCAL",
        'SET "_prog=node"',
        `endLocal & "%_prog%"  "%dp0%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %* & "%_prog%"  "%dp0%\\other.mjs" %*`,
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "unknown",
    );

    await writeFile(
      cmd,
      [
        "@ECHO off",
        "SETLOCAL",
        'SET "_prog=node"',
        `endLocal & "%_prog%"  "%dp0%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %*`,
        "node other.mjs",
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "unknown",
    );

    await writeFile(
      cmd,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        'SET "dp0=C:\\other"',
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %*`,
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "unknown",
    );

    await writeFile(
      cmd,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\%TARGET%\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %*`,
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([cmd, "mcp"], script)).toBe(
      "unknown",
    );

    const localBin = join(root, "node_modules", ".bin");
    await mkdir(localBin, { recursive: true });
    const localCmd = join(localBin, "rea.cmd");
    await writeFile(
      localCmd,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs" %*`,
        "",
      ].join("\r\n"),
    );
    expect(classifyClientRegistrationCommand([localCmd, "mcp"], script)).toBe(
      "owned",
    );
  });
});
