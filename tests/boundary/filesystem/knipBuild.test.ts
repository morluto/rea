import {
  appendFile,
  copyFile,
  glob,
  mkdir,
  readdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { npmInvocation } from "../../../scripts/lib/npm-invocation.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { executeWorkflowFixture } from "../../support/workflowGit.js";

it("checks the same imports again after the missing build outputs appear", async () => {
  const cwd = await createTestTempDirectory("rea-knip-build-");
  await copyFile("package.json", join(cwd, "package.json"));
  await mkdir(join(cwd, "scripts/ci"), { recursive: true });
  for await (const script of glob([
    "scripts/*knip*.mjs",
    "scripts/ci/coverage-*.mjs",
    "scripts/ci/test-blob-reporter.mjs",
  ]))
    await copyFile(script, join(cwd, script));
  await writeFile(
    join(cwd, "scripts/record-catalog-digests.mjs"),
    "export {};\n",
  );
  await writeFile(
    join(cwd, "index.js"),
    'import "#dist/cli-runtime/cli.js";\nimport "#javascript-analysis-worker";\nimport "#web-bundle-analysis-worker";\n',
  );
  const modules = join(cwd, "node_modules");
  const cache = join(modules, ".cache/knip");
  await mkdir(modules);
  await symlink(
    resolve("node_modules/knip"),
    join(modules, "knip"),
    "junction",
  );
  const npm = npmInvocation(
    ["run", "knip", "--", "--include", "unresolved"],
    process.env,
  );
  const check = (actions: boolean) =>
    executeWorkflowFixture(npm.command, npm.arguments, {
      cwd,
      env: { ...process.env, GITHUB_ACTIONS: String(actions) },
    });
  const beforeBuild = check(false);
  await expect(beforeBuild).rejects.toMatchObject({ code: 1 });
  for (const file of [
    "dist/cli-runtime/cli.js",
    "dist/composition/javascriptAnalysisWorkerProcess.js",
    "dist/composition/webBundleAnalysisWorkerProcess.js",
  ]) {
    const path = join(cwd, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "export {};\n");
  }
  await expect(check(true)).resolves.toBeDefined();
  await expect(readdir(cache)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(check(false)).resolves.toBeDefined();
  expect(await readdir(join(cache, "built"))).not.toHaveLength(0);
  for (const specifier of [
    "#dist/cli-runtime/cli.js",
    "#javascript-analysis-worker",
    "#web-bundle-analysis-worker",
  ])
    await expect(beforeBuild).rejects.toMatchObject({
      stderr: expect.stringContaining(specifier),
    });
  await appendFile(
    join(cwd, "index.js"),
    'import "./missing-on-actions.js";\n',
  );
  await expect(check(true)).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("missing-on-actions.js"),
  });
  await unlink(join(cwd, "dist/composition/webBundleAnalysisWorkerProcess.js"));
  await expect(check(true)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("npm run build:cached"),
  });
});
