import { expect, it } from "vitest";

import { refusedAt } from "../../../tests/support/issueFacts.js";

import {
  analyzeJavaScriptStaticSource,
  analyzeParsedJavaScriptStaticSource,
} from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { parseJavaScriptSource } from "../../domain/javascript/javascriptSourceParser.js";

import {
  javaScriptWorkerModuleHeaderSchema,
  javaScriptWorkerModuleRecordSchema,
  javaScriptWorkerStaticAnalysisSchema,
} from "./JavaScriptAnalysisWorkerSchemas.js";
import { webBundleScriptAnalysisSchema } from "../../domain/webBundleScriptAnalysis.js";
import { analyzeJavaScriptSemantics } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { getterExpansionSource } from "../../../tests/fixtures/javascriptGetterExpansion.js";
import { aliasSelectionBudgetSource } from "../../../tests/fixtures/javascriptAliasSelectionBudget.js";

const analyzeCommonJsSource = (source: string) => {
  const file = parseJavaScriptSource(source, "fixture.cjs");
  if (file === null) throw new Error("Expected valid CommonJS fixture");
  return analyzeParsedJavaScriptStaticSource(source, file);
};
it("transfers native bridge calls with literal, dynamic and candidate values", () => {
  const facts = analyzeJavaScriptStaticSource(
    'const name = "Camera"; cordova.exec(ok, fail, name, action, []); require("cordova/exec")(ok, fail, "Camera", "take", []);',
  );
  expect(facts.native_bridge_calls).toHaveLength(2);
  expect(
    javaScriptWorkerStaticAnalysisSchema.parse(
      JSON.parse(JSON.stringify(facts)),
    ),
  ).toEqual(facts);
});
it("preserves independent static coverage and refuses facts without it", () => {
  const facts = analyzeJavaScriptStaticSource("require(moduleName);");
  expect(
    javaScriptWorkerStaticAnalysisSchema.parse(
      JSON.parse(JSON.stringify(facts)),
    ),
  ).toEqual(facts);
  const { analysis_coverage: _coverage, ...unmeasured } = facts;
  expect(refusedAt(javaScriptWorkerStaticAnalysisSchema, unmeasured)).toEqual([
    "analysis_coverage",
  ]);
  expect(
    refusedAt(javaScriptWorkerStaticAnalysisSchema, {
      ...facts,
      analysis_coverage: {
        ...facts.analysis_coverage,
        syntax: { status: "complete", error_count: -1 },
      },
    }),
  ).toEqual(["analysis_coverage.syntax.error_count"]);
});

it("transfers bounded alias selection coverage across the worker boundary", () => {
  const source = aliasSelectionBudgetSource();
  const facts = analyzeJavaScriptStaticSource(source);
  const ir = analyzeJavaScriptSemantics(source);
  const header = { coverage: ir.coverage, limitations: ir.limitations };
  expect(ir.coverage).toMatchObject({
    status: "partial",
    resourceLimits: ["alias-selections"],
  });
  expect(
    javaScriptWorkerModuleHeaderSchema.parse(
      JSON.parse(JSON.stringify(header)) as unknown,
    ),
  ).toEqual(header);
  expect(
    javaScriptWorkerStaticAnalysisSchema.parse(
      JSON.parse(JSON.stringify(facts)) as unknown,
    ),
  ).toEqual(facts);
});

it("retains application path change identity and provenance across the worker boundary", () => {
  const facts = analyzeCommonJsSource(`
    const { app } = require("electron");
    app.setAppPath("./other");
  `);
  expect(facts.electron.app_path_changes).toHaveLength(1);
  expect(
    javaScriptWorkerStaticAnalysisSchema.parse(
      JSON.parse(JSON.stringify(facts)) as unknown,
    ),
  ).toEqual(facts);
});

it("transfers getter expansion limits and unknown bindings across the worker boundary", () => {
  const ir = analyzeJavaScriptSemantics(getterExpansionSource());
  const header = { coverage: ir.coverage, limitations: ir.limitations };
  expect(
    javaScriptWorkerModuleHeaderSchema.parse(
      JSON.parse(JSON.stringify(header)) as unknown,
    ),
  ).toEqual(header);
  for (const value of ir.bindings) {
    const record = { kind: "binding", value };
    expect(
      javaScriptWorkerModuleRecordSchema.parse(
        JSON.parse(JSON.stringify(record)) as unknown,
      ),
    ).toEqual(record);
  }
  expect(ir.coverage.resourceLimits).toEqual(["getter-expansion"]);
});

it("retains conditional CommonJS provenance and links across the worker boundary", () => {
  const ir = analyzeJavaScriptSemantics(
    'const { readFile } = require("node:fs");',
  );
  const binding = ir.bindings.find(({ name }) => name === "readFile");
  const link = ir.moduleLinks.find(({ specifier }) => specifier === "node:fs");
  expect(binding?.provenance).toMatchObject({
    status: "ambiguous",
    origins: [{ loaderAuthority: "candidate" }],
  });
  expect(link).toMatchObject({ loaderAuthority: "candidate" });
  expect(
    refusedAt(javaScriptWorkerModuleRecordSchema, {
      kind: "binding",
      value: {
        ...binding,
        provenance: { ...binding?.provenance, status: "module", reason: null },
      },
    }),
  ).toEqual(["value.provenance.origins.0"]);
  for (const record of [
    { kind: "binding", value: binding },
    { kind: "module-link", value: link },
  ]) {
    expect(
      javaScriptWorkerModuleRecordSchema.parse(
        JSON.parse(JSON.stringify(record)),
      ),
    ).toEqual(record);
  }
});

it("transfers conditional require requests without claiming a loader", () => {
  const facts = analyzeJavaScriptStaticSource(
    'require("./dep.cjs"); require.resolve("./config.json");',
  );
  expect(facts.references).toEqual([
    expect.objectContaining({
      specifier: "./dep.cjs",
      operation: "load",
      loader_authority: "candidate",
    }),
    expect.objectContaining({
      specifier: "./config.json",
      operation: "resolve",
      loader_authority: "candidate",
    }),
  ]);
  expect(
    javaScriptWorkerStaticAnalysisSchema.parse(
      JSON.parse(JSON.stringify(facts)),
    ),
  ).toEqual(facts);
});

it("retains candidate endpoint interpretation across the worker boundary", () => {
  const facts = analyzeJavaScriptStaticSource(`
    client.get("settingKey");
    fetch("/api");
    http.request("POST", target);
  `);
  expect(facts.endpoints).toEqual([
    expect.objectContaining({
      value: "settingKey",
      interpretation: "candidate",
    }),
    expect.objectContaining({ value: "/api" }),
    expect.objectContaining({
      kind: "network",
      value: "POST",
      interpretation: "candidate",
    }),
  ]);
  expect(facts.endpoints[1]).not.toHaveProperty("interpretation");
  const serialized = JSON.parse(JSON.stringify(facts)) as unknown;
  expect(javaScriptWorkerStaticAnalysisSchema.parse(serialized)).toEqual(facts);
  expect(
    refusedAt(javaScriptWorkerStaticAnalysisSchema, {
      ...facts,
      endpoints: facts.endpoints.map((endpoint) => ({
        ...endpoint,
        interpretation: "confirmed",
      })),
    }),
  ).toEqual([
    "endpoints.0.interpretation",
    "endpoints.1.interpretation",
    "endpoints.2.interpretation",
  ]);
});

it("admits the current fingerprint version and refuses an incompatible one", () => {
  const facts =
    analyzeJavaScriptStaticSource(`globalThis.webpackChunkApp.push([[1], {
    17(module, exports) { const key = selectKey(); exports.read = value[key]; }
  }]);`);
  expect(facts.bundler_registrations[0]?.modules[0]).toMatchObject({
    structural_fingerprint_algorithm: "babel-ast-v3",
    structural_fingerprint_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  expect(
    javaScriptWorkerStaticAnalysisSchema.safeParse(
      JSON.parse(JSON.stringify(facts)) as unknown,
    ).success,
  ).toBe(true);
  const old = {
    ...facts,
    bundler_registrations: facts.bundler_registrations.map((registration) => ({
      ...registration,
      modules: registration.modules.map((module) => ({
        ...module,
        structural_fingerprint_algorithm: "babel-ast-v2",
      })),
    })),
  };
  expect(refusedAt(javaScriptWorkerStaticAnalysisSchema, old)).toEqual([
    "bundler_registrations.0.modules.0.structural_fingerprint_algorithm",
  ]);
});

it("preserves partial request targets through the strict worker schema", () => {
  const facts = analyzeJavaScriptStaticSource("fetch(endpointUrl);");
  expect(facts.endpoints).toContainEqual(
    expect.objectContaining({
      kind: "network",
      value: "endpointUrl",
      resolution: "partial",
    }),
  );
  const serialized = JSON.parse(JSON.stringify(facts)) as unknown;
  expect(javaScriptWorkerStaticAnalysisSchema.parse(serialized)).toEqual(facts);
});

it("preserves scoped IPC receiver provenance and rejects malformed scope metadata", () => {
  const facts =
    analyzeCommonJsSource(`const {BrowserWindow} = require("electron");
    const window = new BrowserWindow(); window.webContents.mainFrame.ipc.handle("scoped", () => {});`);
  expect(facts.electron.ipc).toHaveLength(1);
  expect(facts.electron.ipc[0]?.receiver?.kind).toBe("main-frame");
  expect(
    javaScriptWorkerStaticAnalysisSchema.parse(
      JSON.parse(JSON.stringify(facts)) as unknown,
    ),
  ).toEqual(facts);
  const finding = facts.electron.ipc[0]!;
  for (const [receiver, path] of [
    [{ kind: "global", owner_location: finding.receiver?.owner_location }, ""],
    [{ kind: "main-frame" }, ""],
    [
      { ...finding.receiver, runtime_frame_id: 42 },
      ".receiver.runtime_frame_id",
    ],
  ] as const) {
    expect(
      refusedAt(javaScriptWorkerStaticAnalysisSchema, {
        ...facts,
        electron: {
          ...facts.electron,
          ipc: [{ ...finding, receiver }],
        },
      }),
    ).toEqual([`electron.ipc.0${path}`]);
  }
});

it("preserves known and unknown SDK base URLs across worker messages", () => {
  for (const extra of [
    { base_url: "https://api.example.test/supabase/" },
    {},
  ]) {
    const summary = {
      profile: "supabase-js",
      origins: ["https://api.example.test"],
      exported_clients: [
        {
          export_name: "db",
          binding_id: "fixture-db",
          origin: "https://api.example.test",
          ...extra,
        },
      ],
      has_sdk_marker: true,
    };
    const worker = {
      ...analyzeJavaScriptStaticSource(""),
      sdk_clients: [summary],
    };
    const web = {
      status: "analyzed",
      script_key: "scr_" + "1".repeat(64),
      parse_status: "parsed",
      visited_ast_nodes: 0,
      widened_return_references: false,
      observations: {
        edges: [],
        routes: [],
        endpoints: [],
        webmcp_declarations: [],
        unresolved_endpoints: [],
        sdk_clients: [summary],
      },
      inferences: [],
    };
    expect(
      javaScriptWorkerStaticAnalysisSchema.parse(
        JSON.parse(JSON.stringify(worker)),
      ),
    ).toEqual(worker);
    expect(
      webBundleScriptAnalysisSchema.parse(JSON.parse(JSON.stringify(web))),
    ).toEqual(web);
    const invalid = {
      ...summary,
      exported_clients: [{ ...summary.exported_clients[0], base_url: 123 }],
    };
    expect(
      refusedAt(javaScriptWorkerStaticAnalysisSchema, {
        ...worker,
        sdk_clients: [invalid],
      }),
    ).toEqual(["sdk_clients.0.exported_clients.0.base_url"]);
    expect(
      refusedAt(webBundleScriptAnalysisSchema, {
        ...web,
        observations: { ...web.observations, sdk_clients: [invalid] },
      }),
    ).toEqual(["observations.sdk_clients.0.exported_clients.0.base_url"]);
  }
});
