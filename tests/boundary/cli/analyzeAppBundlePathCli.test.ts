import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPackageWithOptions } from "@electron/asar";
import { describe, expect } from "vitest";

import { thinMach } from "../../../src/domain/binaryTarget.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const environment = {
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "missing-provider",
} as const;

const fixtureApp = async () => {
  const directory = await createTestTempDirectory("rea-analyze-app-path-");
  const contents = join(directory, "Sample.app", "Contents");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await writeFile(
    join(contents, "MacOS/Sample"),
    thinMach(0xfeedfacf, 0x100000c),
  );
  await writeFile(
    join(contents, "Info.plist"),
    "<plist><dict><key>CFBundleExecutable</key><string>Sample</string></dict></plist>",
  );
  return directory;
};

describe("analyze app bundle path spellings", () => {
  cliTest.for([
    "Sample.app",
    "Sample.app/",
    "Sample.app/.",
    "Sample.app//",
    ...(process.platform === "win32" ? [] : ["bundle-alias"]),
  ])("routes %s to native provider selection", async (path, { cli }) => {
    const cwd = await fixtureApp();
    if (path === "bundle-alias")
      await symlink(join(cwd, "Sample.app"), join(cwd, path));
    const result = await cli.run({
      arguments: ["analyze", path, "--json"],
      cwd,
      environment,
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "capability_unavailable",
      details: {
        operation: "open_binary",
        selection_reason: "unknown_provider",
        requested_provider_id: "missing-provider",
      },
    });
  });
});

cliTest(
  "routes an ordinary JavaScript directory named .app through the static application lane",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-analyze-js-app-name-");
    const app = join(root, "web.app");
    await mkdir(app);
    await writeFile(join(app, "package.json"), '{"main":"main.js"}');
    await writeFile(join(app, "main.js"), "export const marker = 1;\n");
    const result = await cli.run({
      arguments: ["analyze", app, "--json"],
      cwd: root,
      environment,
    });
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      operation: "analyze_javascript_application",
    });
  },
);

cliTest(
  "analyzes an empty directory with an explicit no-input limitation",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-analyze-empty-dir-");
    const empty = join(root, "empty");
    await mkdir(empty);
    const result = await cli.run({
      arguments: ["analyze", empty, "--json"],
      cwd: root,
      environment,
    });
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      operation: "analyze_javascript_application",
    });
    expect(result.stdout).toContain("No JavaScript inputs were found");
  },
);

cliTest(
  "keeps analyzing a directory whose only application input is an HTML page",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-analyze-html-dir-");
    const site = join(root, "site");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<!doctype html><p>x</p>\n");
    await writeFile(join(site, "data.json"), "{}");
    const result = await cli.run({
      arguments: ["analyze", site, "--json"],
      cwd: root,
      environment,
    });
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      operation: "analyze_javascript_application",
    });
  },
);

cliTest.for([
  { archive: "app.asar", selected: "app.asar" },
  ...(process.platform === "win32"
    ? []
    : [
        { archive: "target", selected: "selected.AsAr" },
        { archive: "target.asar", selected: "selected" },
      ]),
])(
  "analyzes unpacked sources selected as $selected from $archive",
  async ({ archive, selected }, { cli }) => {
    const root = await createTestTempDirectory("rea-analyze-asar-");
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(join(source, "main.js"), "module.exports = 42;");
    const target = join(root, archive);
    const path = join(root, selected);
    await createPackageWithOptions(source, target, { unpack: "*.js" });
    if (path !== target) {
      await symlink(target, path);
      await rename(`${target}.unpacked`, `${path}.unpacked`);
    }
    const result = await cli.run({
      arguments: ["analyze", selected, "--detail", "complete", "--json"],
      cwd: root,
      environment,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.json).toMatchObject({
      operation: "analyze_javascript_application",
      normalized_result: {
        statistics: { parsed_javascript_files: 1, parse_failures: 0 },
      },
    });
  },
);
