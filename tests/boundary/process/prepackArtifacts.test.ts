import { spawnSync } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("rejects incomplete artifacts when repacking without source", async () => {
  const root = await createTestTempDirectory("rea-prepack-");
  const script = "scripts/prepack.mjs";
  for (const dir of [
    "scripts/lib",
    "dist/mcp",
    "dist/cli-runtime",
    "dist/cli",
    "skills/reverse-engineer-anything",
  ])
    await mkdir(join(root, dir), { recursive: true });
  await copyFile(script, join(root, script));
  for (const file of [
    "scripts/rea.mjs",
    "scripts/plugin-mcp-launcher.mjs",
    "scripts/lib/cli-compiled-runtime.mjs",
    "scripts/lib/cli-process-environment.mjs",
    "scripts/lib/mcp-idle-catalog.mjs",
    "scripts/lib/mcp-idle-front.mjs",
    "scripts/lib/mcp-idle-protocol.mjs",
    "scripts/lib/runtime-admission.mjs",
    ...["main", "mcp/main", "mcpDoctor", "cli", "cli/cliOutput"].map(
      (name) => `dist/${name}.js`,
    ),
    ...[
      "cli",
      "cliOneShot",
      "cliBuiltinArguments",
      "cliResultOutput",
      "mcpDoctor",
    ].map((name) => `dist/cli-runtime/${name}.js`),
    "skills/reverse-engineer-anything/SKILL.md",
  ])
    await writeFile(join(root, file), "fixture");
  const pack = () =>
    spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  expect(pack().status).toBe(0);
  const protocol = "scripts/lib/mcp-idle-protocol.mjs";
  await rm(join(root, protocol));
  const missingProtocol = pack();
  expect(missingProtocol.status).toBe(1);
  expect(missingProtocol.stderr).toContain("mcp-idle-protocol.mjs");
  await writeFile(join(root, protocol), "restored");
  await writeFile(join(root, "dist/main.js"), "");
  const emptyArtifact = pack();
  expect(emptyArtifact.status).toBe(1);
  expect(emptyArtifact.stderr).toContain("dist/main.js");
  await writeFile(join(root, "dist/main.js"), "restored");
  await rm(join(root, "scripts/rea.mjs"));
  const missingLauncher = pack();
  expect(missingLauncher.status).toBe(1);
  expect(missingLauncher.stderr).toContain("rea.mjs");
});

it("uses the compiled version only for an unqualified bare version request", async () => {
  const root = await createTestTempDirectory("rea-bare-version-");
  await mkdir(join(root, "scripts/lib"), { recursive: true });
  const runtime = join(root, "dist/cli-runtime");
  await mkdir(runtime, { recursive: true });
  for (const file of [
    "scripts/rea.mjs",
    "scripts/lib/cli-compiled-runtime.mjs",
    "scripts/lib/cli-process-environment.mjs",
    "scripts/lib/runtime-admission.mjs",
  ])
    await copyFile(file, join(root, file));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ type: "module", version: "9.8.7" }),
  );
  await writeFile(
    join(root, "dist/generatedPackageMetadata.js"),
    'export const PACKAGE_METADATA = { version: "1.2.3" };',
  );
  await writeFile(
    join(runtime, "cliBuiltinArguments.js"),
    "export const classifyCliEntrypoint = () => undefined;",
  );
  for (const file of ["cli.js", "cliOneShot.js", "cliResultOutput.js"])
    await writeFile(join(runtime, file), 'throw new Error("loaded");');
  const env = { ...process.env };
  delete env.COMPLETE;
  delete env.REA_LOG_LEVEL;
  const version = (extra: Record<string, string> = {}) => {
    const result = spawnSync(
      process.execPath,
      ["scripts/rea.mjs", "--version"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...env, ...extra },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  };
  expect(version()).toBe("1.2.3\n");
  await writeFile(
    join(runtime, "cliOneShot.js"),
    'export const runOneShotCli = () => process.stdout.write("one-shot\\n");',
  );
  expect(version({ COMPLETE: "bash" })).toBe("one-shot\n");
  expect(version({ REA_LOG_LEVEL: "invalid" })).toBe("one-shot\n");
  await rm(join(root, "dist/generatedPackageMetadata.js"));
  expect(version()).toBe("one-shot\n");
});
