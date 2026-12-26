import { copyFile, glob, mkdir, unlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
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
  const npm = npmInvocation(
    ["run", "knip", "--", "--include", "unresolved"],
    process.env,
  );
  const check = () =>
    executeWorkflowFixture(npm.command, npm.arguments, {
      cwd,
      env: {
        ...process.env,
        PATH: [resolve("node_modules/.bin"), process.env.PATH].join(delimiter),
      },
    });
  const beforeBuild = check();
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
  await expect(check()).resolves.toBeDefined();
  for (const specifier of [
    "#dist/cli-runtime/cli.js",
    "#javascript-analysis-worker",
    "#web-bundle-analysis-worker",
  ])
    await expect(beforeBuild).rejects.toMatchObject({
      stderr: expect.stringContaining(specifier),
    });
  await unlink(join(cwd, "dist/composition/webBundleAnalysisWorkerProcess.js"));
  await expect(check()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("npm run build:cached"),
  });
});
