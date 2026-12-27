import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import { projectJavaScriptModuleSemantics } from "../../domain/javascript/javascriptModuleSemanticIr.js";
import { moduleResolutionModeForJavaScriptReference } from "../../domain/javascript/javascriptModuleResolutionMode.js";
import { analyzeParsedJavaScriptSemanticsSteps } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { parseJavaScriptSource } from "../../domain/javascript/javascriptSourceParser.js";
import { analyzeParsedJavaScriptStaticSourceSteps } from "../../domain/javascript/javascriptStaticAnalysis.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import type { AnalyzedJavaScriptArtifactFile } from "./JavaScriptArtifactAnalysisTypes.js";
import { javascriptArtifactAnalysisScopes } from "./JavaScriptArtifactAnalysisTypes.js";
import { completeJavaScriptAnalysisSteps } from "./JavaScriptAnalysisControl.js";
import { buildImmutableJavaScriptArtifactGraphSteps as buildGraph } from "./JavaScriptArtifactGraphBuilder.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { artifactAnalysisFixture } from "../../../tests/fixtures/javascriptArtifactGraph.js";

const SHA256 = "a".repeat(64);
const PATH = "main.js";

const EMPTY_COVERAGE =
  "Electron modules are referenced but no Electron boundary fact was recovered from inert syntax. Zero IPC operations and zero BrowserWindows here mean empty coverage, not evidence that the application has none.";

const fileFor = (
  source: string,
  path: string = PATH,
): JavaScriptArtifactFile => ({
  path,
  container_sha256: SHA256,
  sha256: SHA256,
  bytes: source.length,
  inventory_artifact_id: `art_${SHA256}`,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value: source },
});

const analyzedEntry = async (
  source: string,
  path: string = PATH,
  includeSemantics = true,
): Promise<AnalyzedJavaScriptArtifactFile> => {
  const file = fileFor(source, path);
  const parsed = parseJavaScriptSource(source, path);
  if (parsed === null) throw new Error("expected a parsed source");
  const facts = await completeJavaScriptAnalysisSteps(
    analyzeParsedJavaScriptStaticSourceSteps(source, parsed),
  );
  if (!includeSemantics) return { file, javascript: facts, semantic: null };
  const ir = await completeJavaScriptAnalysisSteps(
    analyzeParsedJavaScriptSemanticsSteps(
      parsed,
      moduleResolutionModeForJavaScriptReference(path, "static-import"),
      100_000,
    ),
  );
  return {
    file,
    javascript: facts,
    semantic: { ir: projectJavaScriptModuleSemantics(ir) },
  };
};

const snapshot = {
  manifest: {
    root_artifact_id: `art_${SHA256}`,
    root_sha256: SHA256,
    root_format: "directory",
    manifest_id: `agm_${SHA256}`,
    graph_sha256: SHA256,
  },
  nodes: [{ artifact_id: `art_${SHA256}`, sha256: SHA256, size: 1 }],
  occurrences: [],
  limitations: [],
  integrity_contradictions: [],
  coverage: { scope: "root", status: "complete" },
} as unknown as ArtifactInventorySnapshot;

const graphFor = async (source: string, path = PATH) =>
  graphForEntries([await analyzedEntry(source, path)]);

const graphForEntries = (
  entries: readonly AnalyzedJavaScriptArtifactFile[],
) => {
  const analysis = artifactAnalysisFixture(entries);
  const fileSet = {
    files: entries.map(({ file }) => file),
    unavailable_relevant_files: [],
    containers: [],
    text_bytes_read: entries.reduce((total, { file }) => total + file.bytes, 0),
    invalid_utf8_files: 0,
  };
  const { graph, electronSummary } = completeSteps(
    buildGraph(snapshot, fileSet, analysis),
  );
  return {
    limitations: graph.limitations,
    electronSemantics: electronSummary.electron_semantics,
    browserWindows: electronSummary.browser_windows,
    ipc: electronSummary.ipc,
    unproven: electronSummary.unproven,
  };
};

describe("Electron semantic coverage", () => {
  it.each(["main.js", "main.MJS"])(
    "does not present candidate Electron boundaries as proven coverage for %s",
    async (path) => {
      const { limitations, electronSemantics } = await graphFor(
        'const { BrowserWindow } = require("electron"); new BrowserWindow();',
        path,
      );
      expect(electronSemantics).toBeUndefined();
      expect(limitations.join(" ")).toContain("Conditional Electron findings");
      expect(limitations).not.toContain(EMPTY_COVERAGE);
    },
  );

  it("counts Electron calls a Webpack runtime patch leaves unproven", async () => {
    const bundle = (patch: string): string =>
      `(()=>{var m={1:e=>{e.exports=require("electron")},2:(e,t,n)=>{const s=n(1);new s.BrowserWindow({});s.ipcMain.handle("a",()=>1);s.ipcMain.on("b",()=>1)},` +
      `3:(e,t,n)=>{t.set=(id,key,value)=>{n.c[id][key]=value}}},c={};` +
      `function n(t){var r=c[t];if(void 0!==r)return r.exports;var o=c[t]={exports:{}};return m[t](o,o.exports,n),o.exports}` +
      `n.c=c;${patch}n(2)})();`;
    const { unproven, browserWindows, limitations, ipc } = await graphFor(
      bundle("n(3);"),
      "main.cjs",
    );
    expect(browserWindows).toBe(0);
    expect(ipc).toMatchObject({ operations: 0, main_handlers: 0 });
    expect(unproven).toEqual({
      browser_windows: 1,
      context_bridge_apis: 0,
      ipc_operations: 2,
      main_handlers: 2,
    });
    expect(limitations.join(" ")).toContain("Conditional Electron findings");
    expect(limitations).not.toContain(EMPTY_COVERAGE);
    const replaced = await graphFor(bundle("n.c[1]={exports:{}};"), "main.cjs");
    expect(replaced).toMatchObject({
      browserWindows: 0,
      ipc: { operations: 0, main_handlers: 0 },
      unproven: undefined,
    });
    const proven = await graphFor(
      bundle("").replace("n.c[id][key]=value", "return id"),
      "main.cjs",
    );
    expect(proven).toMatchObject({
      browserWindows: 1,
      ipc: { operations: 2, main_handlers: 2 },
      unproven: undefined,
    });
  });

  it("reports empty Electron coverage when the module is referenced but nothing is recovered", async () => {
    const { limitations, electronSemantics } = await graphFor(
      `const { app } = require("electron");\napp.whenReady();\n`,
      "main.cjs",
    );
    expect(limitations).toContain(EMPTY_COVERAGE);
    expect(electronSemantics).toBe("empty");
  });

  it("reports idle-coverage limits, not empty coverage, once a boundary fact is recovered", async () => {
    const { limitations, electronSemantics } = await graphFor(
      `const { ipcMain } = require("electron");\nipcMain.handle("ping", () => 1);\n`,
      "main.cjs",
    );
    expect(limitations).not.toContain(EMPTY_COVERAGE);
    expect(limitations).toContainEqual(
      expect.stringMatching(
        /inert syntax.*runtime registration.*reachability.*defaults.*enforcement.*unproven/iu,
      ),
    );
    expect(electronSemantics).toBe("recovered");
  });

  it.each([
    ["plain export", PATH, "export const value = 1;"],
    [
      "type-only import",
      "main.ts",
      'import type { BrowserWindow } from "electron"; export type Window = BrowserWindow;',
    ],
    [
      "unrelated package",
      "main.cjs",
      'const helper = require("electron-helper"); helper.run();',
    ],
    ["resolve only", "main.cjs", 'const entry = require.resolve("electron");'],
  ])("omits Electron coverage for %s", async (_, path, source) => {
    const result = await graphFor(source, path);
    expect(result.electronSemantics).toBeUndefined();
    expect(result.limitations).not.toContain(EMPTY_COVERAGE);
  });

  it("keeps the coverage state when a rejected projection drops the file", async () => {
    const entry = await analyzedEntry(
      'const { app } = require("electron"); app.whenReady();',
      "main.cjs",
    );
    const result = graphForEntries([
      {
        ...entry,
        application_projection_failure: {
          reason: "result budget exhausted",
          error: { code: "result_budget_exhausted" },
          limits: null,
        },
      },
    ]);
    expect(result.electronSemantics).toBe("empty");
    expect(result.limitations).toContain(EMPTY_COVERAGE);
  });

  it.each([
    [
      "main.cjs",
      'const { app } = require("electron"); app.whenReady();',
      "empty",
    ],
    [PATH, 'import { app } from "electron"; app.whenReady();', "empty"],
    [
      "main.mts",
      'import type { IpcMain } from "electron"; export const value = 1;',
      undefined,
    ],
  ] as const)(
    "classifies %s without a semantic pass",
    async (path, source, expected) => {
      const result = graphForEntries([
        await analyzedEntry(source, path, false),
      ]);
      expect(result.electronSemantics).toBe(expected);
    },
  );
});

it.each([
  [PATH, 'const electron = import("electron"); electron.then(() => {});'],
  ["main.cjs", 'const { app } = require("electron/main"); app.whenReady();'],
])(
  "reports empty coverage for %s loading Electron without boundary facts",
  async (path, source) => {
    const result = await graphFor(source, path);
    expect(result.electronSemantics).toBe("empty");
    expect(result.limitations).toContain(EMPTY_COVERAGE);
  },
);

it("retains an electron-named worker URL without claiming Electron coverage", async () => {
  const entry = await analyzedEntry(
    `const worker = new Worker(new URL("electron", import.meta.url));\n`,
    PATH,
    false,
  );
  expect(entry.javascript?.references).toContainEqual(
    expect.objectContaining({ kind: "worker", specifier: "electron" }),
  );
  expect(entry.javascript?.analysis_coverage.applicability.electron).toBe(
    "unknown",
  );
  const graph = graphForEntries([entry]);
  expect(graph.electronSemantics).toBeUndefined();
  expect(graph.limitations).not.toContain(EMPTY_COVERAGE);
});

it("classifies a bundle module by its loader, not by its name", async () => {
  const shell = (modules: string, consumer: string) =>
    `(()=>{var m={${modules}},c={};` +
    `function n(t){var r=c[t];if(void 0!==r)return r.exports;var o=c[t]={exports:{}};` +
    `return m[t](o,o.exports,n),o.exports}${consumer}})();`;

  const local = await graphFor(
    shell(
      `"electron":(e,t,n)=>{"use strict";e.exports={local:1}},` +
        `100:(e,t,n)=>{"use strict";const s=n("electron");s.local}`,
      `n(100);`,
    ),
  );
  expect(local.electronSemantics).toBeUndefined();
  expect(local.limitations).not.toContain(EMPTY_COVERAGE);

  const external = await graphFor(
    shell(
      `45840:e=>{"use strict";e.exports=require("electron")},` +
        `100:(e,t,n)=>{"use strict";const s=n(45840);s.ipcMain.handle("x",()=>1)}`,
      `n(100);`,
    ),
    "main.cjs",
  );
  expect(external.electronSemantics).toBe("recovered");

  const externalUnderKey = await graphFor(
    shell(
      `"electron":(e,t,n)=>{"use strict";e.exports=require("electron")},` +
        `100:(e,t,n)=>{"use strict";const s=n("electron");s.ipcMain.handle("x",()=>1)}`,
      `n(100);`,
    ),
    "main.cjs",
  );
  expect(externalUnderKey.electronSemantics).toBe("recovered");
});

it("reports partial coverage when an Electron source was dropped for the result budget", async () => {
  // #9321: IPC handlers from an admitted source were reported while the
  // window source's projection was rejected, so zero windows is unknown.
  const reported = await analyzedEntry(
    `const electron = require("electron");\nelectron.ipcMain.handle("ping", () => "pong");\n`,
    "out/main/ipc.cjs",
  );
  const window = await analyzedEntry(
    `const electron = require("electron");\nnew electron.BrowserWindow({ webPreferences: { contextIsolation: true } });\n`,
    "out/main/window.cjs",
  );
  expect(window.javascript?.electron.browser_windows).toHaveLength(1);
  const complete = graphForEntries([reported, window]);
  expect(complete.electronSemantics).toBe("recovered");
  expect(complete.browserWindows).toBe(1);

  const notStarted = new AnalysisResourceConstraintError(
    "analyze_javascript_application",
    "memory",
    "semantic analysis of out/main/window.cjs was not started",
    { semantic_result_budget_bytes: 0 },
  );
  const dropped: AnalyzedJavaScriptArtifactFile[] = [
    {
      ...window,
      application_projection_failure: {
        reason: "result budget exhausted",
        error: projectAnalysisError(notStarted),
        limits: null,
      },
    },
    {
      ...window,
      semantic: null,
      analysis_failure: {
        scope: javascriptArtifactAnalysisScopes.javascript,
        status: "interrupted",
        reason: `out/main/window.cjs: ${notStarted.message}`,
        error: projectAnalysisError(notStarted),
        limits: notStarted.reportedLimits,
      },
    },
  ];
  for (const entry of dropped) {
    const partial = graphForEntries([reported, entry]);
    expect(partial.electronSemantics).toBe("partial");
    expect(partial.browserWindows).toBe(
      entry.application_projection_failure ? 0 : 1,
    );
    expect(partial.limitations).not.toContain(EMPTY_COVERAGE);
    expect(partial.limitations).toContainEqual(
      expect.stringContaining(
        "Electron boundary facts are partial: 1 Electron-loading source(s)",
      ),
    );
  }
});

it("reports partial coverage when a successful static pass stopped at a limit", async () => {
  const entry = await analyzedEntry(
    'const electron = require("electron"); electron.ipcMain.handle("ping", () => "pong");',
    "main.cjs",
  );
  const javascript = entry.javascript!;
  const coverage = javascript.analysis_coverage;
  const { electronSemantics, limitations } = graphForEntries([
    {
      ...entry,
      javascript: {
        ...javascript,
        analysis_coverage: {
          ...coverage,
          examination: {
            ...coverage.examination,
            status: "limited",
            electron_call_paths_limited: true,
          },
        },
      },
    },
  ]);
  expect(electronSemantics).toBe("partial");
  expect(limitations).toContainEqual(
    expect.stringContaining(
      "Electron boundary facts are partial: 1 Electron-loading source(s)",
    ),
  );
});

it("does not treat a CommonJS wrapper redeclaration as another application owner", async () => {
  const digest = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const textFile = (
    path: string,
    source: string,
    kind: JavaScriptArtifactFile["kind"],
  ): JavaScriptArtifactFile => ({
    path,
    container_sha256: SHA256,
    sha256: digest(path + source),
    bytes: source.length,
    inventory_artifact_id: `art_${digest(path)}`,
    kind,
    unpacked: false,
    text: { included: true, value: source },
  });
  const files = [
    textFile(
      "a/package.json",
      JSON.stringify({ main: "main.cjs" }),
      "package-json",
    ),
    textFile(
      "a/main.cjs",
      "const require={main:{require(){}}};require.main.require('../shared/window.cjs');",
      "javascript",
    ),
    textFile("b/package.json", '{"main":"main.cjs"}', "package-json"),
    textFile("b/main.cjs", "require('../shared/window.cjs');", "javascript"),
    textFile(
      "shared/window.cjs",
      "const {BrowserWindow}=require('electron');new BrowserWindow().loadFile('index.html');",
      "javascript",
    ),
    textFile("a/index.html", "possible page", "html"),
    textFile("b/index.html", "proven page", "html"),
    textFile("shared/index.html", "source-relative decoy", "html"),
    textFile("index.html", "artifact-root decoy", "html"),
  ];
  const analyzed = await Promise.all(
    files
      .filter((file) => file.kind === "javascript")
      .map((file) =>
        analyzedEntry(
          file.text.included ? file.text.value : "",
          file.path,
        ).then((entry) => ({ ...entry, file })),
      ),
  );
  const local = analyzed.find((entry) => entry.file.path === "a/main.cjs");
  expect(local?.javascript).toMatchObject({
    parse_status: "complete",
    parse_error_count: 0,
    references: [],
    analysis_coverage: {
      syntax: { status: "complete", error_count: 0 },
      semantics: { uncertainty: ["commonjs-wrapper-redeclaration"] },
    },
  });
  const packageObservation = (path: string, main: string) => ({
    path,
    sha256: digest(path),
    status: "included" as const,
    name: null,
    version: null,
    main,
    main_status: "declared" as const,
    main_entrypoint: main,
    renderer_declarations: {},
    renderer_entrypoint: null,
    limitation: null,
  });
  const analysis = artifactAnalysisFixture(analyzed, [
    packageObservation("a/package.json", "main.cjs"),
    packageObservation("b/package.json", "main.cjs"),
  ]);
  const steps = buildGraph(
    snapshot,
    {
      files,
      unavailable_relevant_files: [],
      containers: [],
      text_bytes_read: files.reduce((total, file) => total + file.bytes, 0),
      invalid_utf8_files: 0,
    },
    analysis,
  );
  const { graph } = completeSteps(steps);
  const roles = graph.nodes.filter((node) => node.kind === "electron-renderer");
  expect(roles).toHaveLength(1);
  expect(roles[0]?.observations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        properties: expect.objectContaining({
          declared_path: "index.html",
          resolution_status: "resolved",
          resolved_path: "b/index.html",
          limitations: [],
        }),
      }),
    ]),
  );
});

it("keeps recovered Electron facts partial after syntax recovery", async () => {
  const source = `import { BrowserWindow } from "electron"; new BrowserWindow({webPreferences: {sandbox: true}}); const duplicate = 1; const duplicate = 2;`;
  const entry = await analyzedEntry(source, "main.mjs");
  expect(entry.javascript?.parse_status).toBe("partial");
  expect(entry.javascript?.electron.browser_windows.length).toBeGreaterThan(0);
  expect(graphForEntries([entry])).toMatchObject({
    electronSemantics: "partial",
    browserWindows: 1,
  });
});
