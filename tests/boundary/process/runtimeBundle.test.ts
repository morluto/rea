import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect } from "vitest";

import { bundleRuntime } from "../../../scripts/bundle-runtime.mjs";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

const checkSharedCliState = `
const entries = await Promise.all([
  import("./cli.js"),
  import("./cliOneShot.js"),
  import("./cliResources.js"),
  import("./cliResultOutput.js"),
]);
const { facts, entryUrl } = entries[0];
const shared = facts !== undefined && entries.every((entry) => entry.facts === facts);
process.stdout.write(JSON.stringify({ shared, entryUrl }));`;

describe("CLI and MCP runtime bundles", () => {
  workspaceCliTest(
    "preserves module locations, lazy side effects, package resolution and worker entrypoints",
    async ({ processes, workspace }) => {
      await workspace.mkdir("dist/provider");
      await workspace.mkdir("dist/composition");
      await workspace.mkdir("dist/cli");
      await workspace.mkdir("bridge");
      await workspace.mkdir("node_modules/external-probe");
      const entryLocation = "export const entryUrl = import.meta.url;";
      const files = {
        "package.json": JSON.stringify({
          type: "module",
          imports: {
            "#javascript-analysis-worker":
              "./dist/composition/javascriptAnalysisWorkerProcess.js",
          },
        }),
        "bridge/resource.txt": "bridge resource\n",
        "node_modules/external-probe/package.json": JSON.stringify({
          name: "external-probe",
          main: "index.cjs",
        }),
        "node_modules/external-probe/index.cjs": 'module.exports = "external";',
        "dist/provider/probe λ.js": `
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import imported from 'external-probe';
globalThis.effects ??= [];
globalThis.effects.push('provider');
export const facts = {
  url: import.meta.url,
  resource: readFileSync(new URL('../../bridge/resource.txt', import.meta.url), 'utf8'),
  external: createRequire(import.meta.url)('external-probe'),
  imported,
  worker: import.meta.resolve('#javascript-analysis-worker')
};`,
        "dist/lazy.js": `
globalThis.effects.push('lazy');
export const lazyUrl = import.meta.url;`,
        "dist/composition/javascriptAnalysisWorkerProcess.js":
          'process.stdout.write("worker-entry");',
        "dist/generatedPackageMetadata.js":
          'export const generatedPackageMetadata = { version: "1.0.0" };',
        "dist/cli-location.js": entryLocation,
        "dist/mcp-location.js": entryLocation,
        "dist/cli.js": `
export { entryUrl } from "./cli-location.js";
export { facts, run } from "./main.js";`,
        "dist/cliBuiltinArguments.js": "export {};\n",
        "dist/cliOneShot.js": 'export { facts } from "./provider/probe λ.js";',
        "dist/cli/cliResources.js":
          'export { facts } from "../provider/probe λ.js";',
        "dist/cli/cliResultOutput.js":
          'export { facts } from "../provider/probe λ.js";',
        "dist/mcpDoctor.js": 'export { run } from "./main.js";',
        "dist/main.js": `
export { entryUrl } from './mcp-location.js';
import { facts } from './provider/probe λ.js';
import { generatedPackageMetadata } from './generatedPackageMetadata.js';
export { facts };
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
globalThis.effects.push('main');
export const run = async () => {
  const beforeLazy = [...globalThis.effects];
  const { lazyUrl } = await import('./lazy.js');
  return {
    ...facts, version: generatedPackageMetadata.version, beforeLazy, afterLazy: globalThis.effects, lazyUrl,
    workerOutput: execFileSync(process.execPath, [fileURLToPath(facts.worker)], { encoding: 'utf8' })
  };
};`,
      };
      for (const [path, contents] of Object.entries(files))
        await workspace.write(path, contents);
      const invoke = async (entry: string) => {
        const moduleUrl = pathToFileURL(join(workspace.root, entry)).href;
        const result = await processes.run(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `const { run } = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify(await run()));`,
          ],
          { cwd: workspace.root },
        );
        expect(result.exitCode).toBe(0);
        return JSON.parse(result.stdout) as unknown;
      };
      const original = await invoke("dist/main.js");
      await bundleRuntime(workspace.root);
      const bundled = await invoke("dist/mcp/main.js");
      expect(bundled).toEqual(original);
      expect(await invoke("dist/cli-runtime/cli.js")).toEqual(
        await invoke("dist/cli.js"),
      );
      const identity = await processes.run(
        process.execPath,
        ["--input-type=module", "--eval", checkSharedCliState],
        { cwd: join(workspace.root, "dist/cli-runtime") },
      );
      expect(identity.exitCode, identity.stderr).toBe(0);
      expect(JSON.parse(identity.stdout)).toEqual({
        shared: true,
        entryUrl: pathToFileURL(workspace.path("dist/cli-location.js")).href,
      });
      expect(bundled).toMatchObject({
        resource: "bridge resource\n",
        external: "external",
        imported: "external",
        beforeLazy: ["provider", "main"],
        afterLazy: ["provider", "main", "lazy"],
        workerOutput: "worker-entry",
      });
      for (const [path, contents] of Object.entries(files))
        expect(await readFile(join(workspace.root, path), "utf8")).toBe(
          contents,
        );
      expect(
        (await readdir(join(workspace.root, "dist/mcp"))).length,
      ).toBeGreaterThan(1);
      await workspace.write(
        "dist/generatedPackageMetadata.js",
        'export const generatedPackageMetadata = { version: "0.0.0" };',
      );
      await workspace.write(
        "node_modules/external-probe/index.cjs",
        'module.exports = "replacement";',
      );
      const previousRelease = await invoke("dist/main.js");
      expect(previousRelease).toMatchObject({
        version: "0.0.0",
        imported: "replacement",
      });
      expect(await invoke("dist/mcp/main.js")).toEqual(previousRelease);
      expect(await invoke("dist/cli-runtime/cli.js")).toEqual(previousRelease);
    },
  );

  workspaceCliTest(
    "rejects module-relative resolution and unknown import metadata during the build",
    async ({ workspace }) => {
      await workspace.mkdir("dist");
      await workspace.mkdir("dist/cli");
      await workspace.write("package.json", '{"type":"module"}');
      for (const path of [
        "dist/cliBuiltinArguments.js",
        "dist/cliOneShot.js",
        "dist/cli/cliResources.js",
        "dist/cli/cliResultOutput.js",
        "dist/mcpDoctor.js",
      ])
        await workspace.write(path, "export {};\n");
      for (const entry of ["dist/main.js", "dist/cli.js"]) {
        for (const expression of [
          "import.meta.resolve('./worker.js')",
          "import.meta.env",
        ]) {
          await workspace.write("dist/main.js", "export {};\n");
          await workspace.write("dist/cli.js", "export {};\n");
          await workspace.write(entry, `export const value = ${expression};`);
          await expect(bundleRuntime(workspace.root)).rejects.toThrow(
            "Unsupported import.meta use in runtime bundle",
          );
        }
      }
    },
  );
});
