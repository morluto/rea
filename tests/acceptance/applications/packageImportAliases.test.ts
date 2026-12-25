import { createRequire } from "node:module";
import { join, relative } from "node:path";

import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import {
  analyzeJavaScriptDirectory,
  sourceEvidence,
} from "../../support/cli/javascriptApplication.js";

import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";

const resolvedImports = {
  "#config": "./config.cjs",
  "#x%2Fy": "./config.cjs",
  "#fallback": ["./.\t./outside.cjs", "./config.cjs"],
};
const resolvedAliases = Object.keys(resolvedImports);
const refusedAliases = {
  "#blocked": {
    target: null,
    status: "external",
    limitation: "an explicit null imports target",
  },
  "#exact-file": {
    target: "./extensionless",
    status: "not-found",
    limitation: "import targets are exact files",
  },
  "#encoded-separator": {
    target: ["./con%2ffig.cjs", "./config.cjs"],
    status: "rejected",
    limitation: "separator bytes",
  },
};
const allAliases = [...resolvedAliases, ...Object.keys(refusedAliases)];

const createPackageImportAliasFixture = async () => {
  const root = await createTestTempDirectory("rea-package-import-aliases-");
  const mainSource = [
    'const nested = require("./node_modules/fixture/index.cjs");',
    'const missing = require("#missing");',
    ...allAliases.map((specifier) => `require(${JSON.stringify(specifier)});`),
  ].join("\n");
  const moduleSource = allAliases
    .map((specifier) => `import ${JSON.stringify(specifier)};`)
    .join("\n");
  const nestedSource = [
    'const config = require("#config");',
    "module.exports = config;",
  ].join("\n");
  const files = {
    "package.json": JSON.stringify({
      name: "app",
      imports: {
        ...resolvedImports,
        ...Object.fromEntries(
          Object.entries(refusedAliases).map(([specifier, { target }]) => [
            specifier,
            target,
          ]),
        ),
      },
    }),
    "main.cjs": mainSource,
    "main.mjs": moduleSource,
    "config.cjs": "module.exports = 'app-config';",
    "extensionless.js": "module.exports = 'extension decoy';",
    "extensionless/index.js": "module.exports = 'index decoy';",
    "node_modules/fixture/package.json": JSON.stringify({
      name: "fixture",
      imports: { "#config": "./local.cjs" },
    }),
    "node_modules/fixture/index.cjs": nestedSource,
    "node_modules/fixture/local.cjs": "module.exports = 'fixture-config';",
  };
  await writeFixtureFiles(root, files);
  return { root, mainSource, moduleSource, nestedSource };
};

cliTest(
  "resolves exact package import aliases with package scope",
  async ({ cli }) => {
    const { root, mainSource, moduleSource, nestedSource } =
      await createPackageImportAliasFixture();
    const nativeRequire = createRequire(join(root, "main.cjs"));
    expect(
      relative(root, nativeRequire.resolve("#config")).replaceAll("\\", "/"),
    ).toBe("config.cjs");
    expect(
      relative(
        root,
        createRequire(join(root, "node_modules/fixture/index.cjs")).resolve(
          "#config",
        ),
      ).replaceAll("\\", "/"),
    ).toBe("node_modules/fixture/local.cjs");
    expect(() => nativeRequire.resolve("#missing")).toThrow(
      expect.objectContaining({ code: "ERR_PACKAGE_IMPORT_NOT_DEFINED" }),
    );

    const { graph } = await analyzeJavaScriptDirectory("stdio MCP", cli, root);
    for (const specifier of resolvedAliases)
      for (const [moduleKind, sourcePath, source] of [
        ["require", "main.cjs", mainSource],
        ["import", "main.mjs", moduleSource],
      ] as const)
        expect(graph.edges).toContainEqual(
          expect.objectContaining({
            properties: expect.objectContaining({
              module_link_kind: moduleKind,
              specifier,
              resolved_path: "config.cjs",
              resolution_status: "resolved",
            }),
            evidence: sourceEvidence(sourcePath, source),
          }),
        );
    const imports = graph.edges.filter(
      ({ properties }) => properties.module_link_kind === "require",
    );
    for (const [specifier, { status, limitation }] of Object.entries(
      refusedAliases,
    ))
      for (const [moduleKind, sourcePath, source] of [
        ["require", "main.cjs", mainSource],
        ["import", "main.mjs", moduleSource],
      ] as const)
        expect(graph.edges).toContainEqual(
          expect.objectContaining({
            properties: expect.objectContaining({
              module_link_kind: moduleKind,
              specifier,
              resolved_path: null,
              resolution_status: status,
            }),
            evidence: sourceEvidence(sourcePath, source, limitation),
          }),
        );
    expect(imports).toContainEqual(
      expect.objectContaining({
        properties: expect.objectContaining({
          specifier: "#config",
          resolved_path: "node_modules/fixture/local.cjs",
          resolution_status: "resolved",
        }),
        evidence: sourceEvidence(
          "node_modules/fixture/index.cjs",
          nestedSource,
        ),
      }),
    );
    expect(imports).toContainEqual(
      expect.objectContaining({
        properties: expect.objectContaining({
          specifier: "#missing",
          resolved_path: null,
          resolution_status: "external",
        }),
        evidence: expect.objectContaining({
          limitations: expect.arrayContaining([
            expect.stringContaining(
              "does not define package import alias #missing",
            ),
            expect.stringContaining("#config"),
          ]),
        }),
      }),
    );
  },
);
