import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { createVerifierCommands } from "../../../scripts/lib/verify-commands.mjs";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { beforeAll, describe, expect, it, onTestFinished } from "vitest";

import { buildManagedPeFixture } from "../../../src/dotnet/ManagedPe.fixture.js";
import { jvmFixtureExecution } from "../../fixtures/jvmExecution.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliCompileCacheEnvironment } from "../../support/cli/cliFixture.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const MARKER = "REA_TEST_RESOLVED ";
const BROWSER_COMPOSITION = {
  name: "browser-composition",
  path: "/dist/composition/browserObservation.js",
};
const BUNDLED_BROWSER_COMPOSITION = {
  ...BROWSER_COMPOSITION,
  bundledSource: true,
};
const BUNDLED_WORKFLOWS = [
  {
    name: "one-shot-operation-catalog",
    path: "/dist/application/oneShotOperationInput.js",
    bundledSource: true,
  },
  {
    name: "composed-workflow-evidence",
    path: "/dist/application/WorkflowEvidence.js",
    bundledSource: true,
  },
] as const;
const DEFERRED_IMPORTS = [
  {
    name: "inspect-byte-entropy",
    path: "/dist/composition/binaryDiagnostics/byteEntropy.js",
  },
  {
    name: "guided-workflows",
    path: "/dist/application/GuidedWorkflowAccess.js",
  },
  {
    name: "direct-analysis",
    path: "/dist/application/DirectAnalysis.js",
  },
  {
    name: "direct-analysis-status",
    path: "/dist/application/DirectAnalysisStatus.js",
  },
  {
    name: "doctor",
    path: "/dist/application/Doctor.js",
  },
  {
    name: "doctor-runtime",
    path: "/dist/doctorRuntime.js",
  },
  {
    name: "setup",
    path: "/dist/application/Setup.js",
  },
  {
    name: "setup-host",
    path: "/dist/application/SetupHost.js",
  },
  {
    name: "uninstall",
    path: "/dist/application/Uninstall.js",
  },
  {
    name: "update",
    path: "/dist/application/Update.js",
  },
  {
    name: "update-runtime",
    path: "/dist/application/UpdateRuntime.js",
  },
  {
    name: "catalog-identity",
    path: "/dist/contracts/catalog/catalogIdentity.js",
  },
  {
    name: "server-identity",
    path: "/dist/process/ServerIdentity.js",
  },
  {
    name: "tool-contracts",
    path: "/dist/contracts/toolContracts.js",
  },
  {
    name: "playwright-core",
    path: "/node_modules/playwright-core/",
  },
  {
    name: "isomorphic-git",
    path: "/node_modules/isomorphic-git/",
  },
  {
    name: "binary-composition",
    path: "/dist/composition/binary.js",
  },
  {
    name: "javascript-application",
    path: "/dist/application/javascript/JavaScriptApplicationService.js",
  },
  {
    name: "javascript-workflows",
    path: "/dist/application/javascript/JavaScriptApplicationWorkflowService.js",
  },
  {
    name: "javascript-semantic-trace",
    path: "/dist/application/javascript/JavaScriptSemanticTraceService.js",
  },
  {
    name: "electron-observation",
    path: "/dist/application/javascript/ElectronObservationService.js",
  },
  {
    name: "electron-active-observation",
    path: "/dist/application/javascript/ElectronActiveObservationService.js",
  },
  {
    name: "javascript-runtime-reconciliation",
    path: "/dist/application/javascript/JavaScriptRuntimeReconciliationService.js",
  },
  {
    name: "application-inventory-projection",
    path: "/dist/application/InventoryProjectionEvidence.js",
  },
  {
    name: "reconstruction-coverage",
    path: "/dist/application/ReconstructionCoverageService.js",
  },
  {
    name: "reconstruction-obligation-ledger",
    path: "/dist/application/ReconstructionObligationLedgerService.js",
  },
  {
    name: "environment-source",
    path: "/dist/application/environment/environmentSource.js",
  },
  {
    name: "environment-export",
    path: "/dist/application/environment/environmentExport.js",
  },
  {
    name: "environment-server",
    path: "/dist/server/environment/serveEnvironment.js",
  },
  {
    name: "mcp-registration",
    path: "/dist/cli/mcpRegistration.js",
  },
] as const;

const HEAVY_SHARED_MODULES = [
  {
    name: "analysis-view-service",
    path: "/dist/application/analysisView/AnalysisViewService.js",
  },
  {
    name: "analysis-view-result",
    path: "/dist/domain/analysisView/analysisViewResult.js",
  },
  {
    name: "session-tool-contracts",
    path: "/dist/contracts/sessionToolContracts.js",
  },
  {
    name: "application-tool-contracts",
    path: "/dist/contracts/applicationToolContracts.js",
  },
  {
    name: "evidence-bundle-commands",
    path: "/dist/application/EvidenceBundleCommands.js",
  },
  ...DEFERRED_IMPORTS,
] as const;

interface ImportMarker {
  readonly name: string;
  readonly path: string;
  readonly bundledSource?: boolean;
}

const createResolutionHook = (entries: readonly ImportMarker[]): string =>
  `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
const imports = ${JSON.stringify(entries)};
const runtimePrefix = "/dist/cli-runtime/";
const bundled = imports.filter((item) => item.bundledSource);
const markers = imports.filter((item) => !item.bundledSource).map(({ name, path }) => {
  if (!path.startsWith("/dist/") || !path.endsWith(".js")) return { name, path };
  const facade = runtimePrefix + path.slice(6, -3).replaceAll("/", "__") + "-";
  const shared = runtimePrefix + path.slice(path.lastIndexOf("/") + 1, -3) + "-";
  return { name, path, facade, shared };
});
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const inRuntime = resolved.url.includes(runtimePrefix);
    const name = markers.find((item) =>
      resolved.url.includes(item.path) ||
      (inRuntime && item.facade !== undefined &&
        (resolved.url.includes(item.facade) || resolved.url.includes(item.shared)))
    );
    if (name !== undefined)
      process.stderr.write(${JSON.stringify(MARKER)} + name.name + "\\n");
    return resolved;
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes(runtimePrefix) || loaded.source == null) return loaded;
    if (bundled.length === 0) return loaded;
    const source = typeof loaded.source === "string"
      ? loaded.source
      : Buffer.from(loaded.source).toString("utf8");
    for (const item of bundled) {
      if (source.includes("// " + item.path.slice(1) + "\\n"))
        process.stderr.write(${JSON.stringify(MARKER)} + item.name + "\\n");
    }
    return loaded;
  },
});
`)}`;

const resolvedMarkers = (stderr: string): ReadonlySet<string> =>
  new Set(
    stderr
      .split("\n")
      .filter((line) => line.startsWith(MARKER))
      .map((line) => line.slice(MARKER.length)),
  );

let compileCache: string | undefined;

beforeAll(async () => {
  if (process.platform !== "linux") return;
  const workspace = await createTestWorkspace("rea-startup-imports-cache-");
  compileCache = workspace.path("node-compile");
  return () => removeTestWorkspace(workspace.root);
});

const startupCommandOptions = () => ({
  cwd: process.cwd(),
  env:
    compileCache === undefined
      ? undefined
      : cliCompileCacheEnvironment(process.env, compileCache),
  maxBuffer: 16 * 1_024 * 1_024,
  timeout: 15_000,
});

const resolvedPackages = async (
  arguments_: readonly string[],
  entries: readonly ImportMarker[] = DEFERRED_IMPORTS,
  registerCleanup: typeof onTestFinished = onTestFinished,
): Promise<ReadonlySet<string>> => {
  const commands = await createVerifierCommands();
  registerCleanup(() => commands.close());
  const { stderr } = await withVerifierCleanup(
    () =>
      commands.exec(
        process.execPath,
        [`--import=${createResolutionHook(entries)}`, ...arguments_],
        startupCommandOptions(),
      ),
    [() => commands.close()],
  );
  return resolvedMarkers(stderr);
};

const evaluate = (source: string): readonly string[] => [
  "--input-type=module",
  "--eval",
  source,
];

describe("CLI startup imports", () => {
  it("detects each deferred package when its command code loads", async () => {
    await expect(
      resolvedPackages(
        evaluate(
          'await import("./dist/application/environment/environmentSource.js");',
        ),
      ),
    ).resolves.toContain("environment-source");
    await expect(
      resolvedPackages(
        evaluate(
          'await import("./dist/application/environment/environmentExport.js");',
        ),
      ),
    ).resolves.toContain("environment-export");
    await expect(
      resolvedPackages(
        evaluate('await import("./dist/composition/browserObservation.js");'),
        [BROWSER_COMPOSITION],
      ),
    ).resolves.toContain("browser-composition");
    const missingBrowser = join(
      await createTestTempDirectory("rea-startup-browser-"),
      "missing-browser",
    );
    const scenario = {
      browser: { mode: "launch", executable_path: missingBrowser },
      environment: { viewport: { width: 1, height: 1 } },
    };
    await expect(
      resolvedPackages(
        evaluate(
          `const { openPlaywrightScenarioBrowser } = await import("./dist/browser/PlaywrightScenarioBrowser.js"); await openPlaywrightScenarioBrowser(${JSON.stringify(scenario)}, {}).catch(() => undefined);`,
        ),
      ),
    ).resolves.toContain("playwright-core");
    const source = await createTestTempDirectory("rea-startup-imports-");
    await mkdir(join(source, ".git"));
    await expect(
      resolvedPackages(
        evaluate(
          `const { readReferenceSourceVcs } = await import("./dist/application/ReferenceSourceVcsAdapter.js"); const { ArtifactResourceScope } = await import("./dist/resources/ArtifactResourceScope.js"); const resources = new ArtifactResourceScope(); try { await readReferenceSourceVcs(${JSON.stringify(source)}, resources); } finally { await resources.close(); }`,
        ),
      ),
    ).resolves.toContain("isomorphic-git");
    await expect(
      resolvedPackages(["scripts/rea.mjs", "mcp", "add", "--help"]),
    ).resolves.toContain("mcp-registration");
  });

  it("does not load command-specific code to register the command catalog", async () => {
    const rootImports = [
      ...DEFERRED_IMPORTS,
      {
        name: "artifact-commands",
        path: "/dist/cli/artifactCommands.js",
        bundledSource: true,
      },
    ];
    for (const flag of ["--help", "-h"]) {
      await expect(
        resolvedPackages(["scripts/rea.mjs", flag], rootImports),
      ).resolves.toEqual(new Set());
    }
    await expect(
      resolvedPackages(
        ["scripts/rea.mjs", "inspect-artifact", "--help"],
        rootImports,
      ),
    ).resolves.toContain("artifact-commands");
    await expect(
      resolvedPackages(evaluate('await import("./dist/cli.js");')),
    ).resolves.toEqual(new Set());
  });

  it("renders guidance without loading the tool catalog or provider composition", async () => {
    await expect(
      resolvedPackages([
        "scripts/rea.mjs",
        "guided-workflows",
        "--action",
        "render",
        "--workflow-id",
        "investigate_feature",
        "--arguments-json",
        JSON.stringify({ feature: "offline search" }),
        "--json",
      ]),
    ).resolves.toEqual(new Set(["guided-workflows"]));
  });

  it("does not load native provider composition for JavaScript application analysis", async () => {
    const source = await createTestTempDirectory("rea-cli-js-startup-");
    await mkdir(join(source, "src"));
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({
        name: "startup-fixture",
        version: "1.0.0",
        main: "src/index.js",
      }),
    );
    await writeFile(
      join(source, "src/index.js"),
      "export const answer = 42;\n",
    );

    await expect(
      resolvedPackages([
        "scripts/rea.mjs",
        "analyze-javascript-application",
        source,
        "--json",
      ]),
    ).resolves.toEqual(new Set(["javascript-application"]));
  });

  it("detects marked modules by source inside bundled chunks", async () => {
    const directory = "dist/cli-runtime";
    const controls = [...BUNDLED_WORKFLOWS, BUNDLED_BROWSER_COMPOSITION];
    const missing = new Set(controls.map(({ path }) => path.slice(1)));
    const entries: string[] = [];
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".js")) continue;
      const source = await readFile(join(directory, name), "utf8");
      const count = missing.size;
      for (const path of missing)
        if (source.includes(`// ${path}\n`)) missing.delete(path);
      if (missing.size < count) entries.push(`./${directory}/${name}`);
      if (missing.size === 0) break;
    }
    expect([...missing]).toEqual([]);
    const imports = await resolvedPackages(
      evaluate(
        entries
          .map((entry) => `await import(${JSON.stringify(entry)});`)
          .join("\n"),
      ),
      controls,
    );
    expect(imports).toEqual(new Set(controls.map(({ name }) => name)));
  });

  it("inspects a ZIP without loading unrelated provider and workflow modules", async () => {
    const directory = await createTestTempDirectory(
      "rea-cli-artifact-imports-",
    );
    const archive = join(directory, "fixture.zip");
    const zip = new ZipWriter(new Uint8ArrayWriter());
    await zip.add("hello.txt", new TextReader("hello"));
    await writeFile(archive, await zip.close());

    const imports = await resolvedPackages(
      ["scripts/rea.mjs", "inspect-artifact", archive, "--json"],
      [
        {
          name: "artifact-session",
          path: "/dist/composition/artifactSession.js",
        },
        { name: "binary-composition", path: "/dist/composition/binary.js" },
        {
          name: "tool-contracts",
          path: "/dist/contracts/toolContracts.js",
          bundledSource: true,
        },
        ...BUNDLED_WORKFLOWS,
      ],
    );
    expect(imports).toEqual(new Set(["artifact-session"]));
  });

  it.each([
    {
      provider: "IDA",
      setup: `import { IdaSessionClient } from "./dist/ida/IdaSessionClient.js";
        const client = new IdaSessionClient({ protocol: "native", mode: "attached" }, {}, { close: async () => {} });`,
      input: "/dist/ida/IdaInput.js",
      unsupported: "resolve_containing_procedure",
      closed: "AnalysisProtocolError",
    },
    {
      provider: "attached Binary Ninja",
      setup: `import { BinaryNinjaSessionClient } from "./dist/binaryNinja/BinaryNinjaSessionClient.js";
        const client = new BinaryNinjaSessionClient({}, {}, { close: async () => {} });`,
      input: "/dist/binaryNinja/BinaryNinjaInput.js",
      unsupported: "resolve_containing_procedure",
      closed: "AnalysisProtocolError",
    },
    {
      provider: "headless Binary Ninja",
      setup: `import { BinaryNinjaHeadlessSessionClient } from "./dist/binaryNinjaHeadless/BinaryNinjaHeadlessSessionClient.js";
        const client = new BinaryNinjaHeadlessSessionClient({});`,
      input: "/dist/binaryNinjaHeadless/BinaryNinjaHeadlessInput.js",
      unsupported: "list_names",
      closed: "ProviderAdapterError",
    },
  ])(
    "refuses closed, cancelled and unavailable $provider calls without loading input contracts",
    async ({ setup, input, unsupported, closed }) => {
      const resolved = await resolvedPackages(
        evaluate(`
          import assert from "node:assert/strict";
          ${setup}
          const refusal = async (operation, signal) => (await client.execute(operation, {}, { signal })).error?._tag;
          assert.equal(await refusal("list_documents", AbortSignal.abort()), "AnalysisCancelledError");
          assert.equal(await refusal("read_bytes"), "AnalysisCapabilityUnavailableError");
          assert.equal(await refusal(${JSON.stringify(unsupported)}), "AnalysisCapabilityUnavailableError");
          assert.equal((await client.close()).ok, true);
          assert.equal(await refusal("list_documents"), ${JSON.stringify(closed)});
        `),
        [...DEFERRED_IMPORTS, { name: "provider-input", path: input }],
      );
      expect(resolved).not.toContain("provider-input");
      expect(resolved).not.toContain("tool-contracts");
    },
  );

  it("checks one-shot input and a missing target without loading the full catalog", async () => {
    const target = join(
      await createTestTempDirectory("rea-startup-target-"),
      "missing.exe",
    );
    const resolved = await resolvedPackages(
      evaluate(`
        import assert from "node:assert/strict";
        import { createDirectAnalysis } from "./dist/composition/directAnalysis.js";
        const analysis = createDirectAnalysis({});
        const inspect = input => analysis.runDirectAnalysis(
          ${JSON.stringify(target)}, "inspect_native_load_image", input, { providerId: "ghidra" },
        );
        const invalid = await inspect({ detail: "summary" });
        assert.equal(invalid.error?._tag, "AnalysisInputError");
        const missing = await inspect({});
        assert.equal(missing.error?._tag, "BinaryTargetError");
      `),
    );
    expect(resolved).toContain("direct-analysis");
    expect(resolved).toContain("binary-composition");
    expect(resolved).not.toContain("tool-contracts");
  });

  it("loads native provider composition when a provider operation is called", async () => {
    const resolved = await resolvedPackages(
      evaluate(
        'const { createDirectAnalysis } = await import("./dist/composition/directAnalysis.js"); await createDirectAnalysis({}).runSessionStatus();',
      ),
    );
    expect(resolved).toContain("binary-composition");
    expect(resolved).not.toContain("direct-analysis");
    expect(resolved).toContain("direct-analysis-status");
    expect(resolved).toContain("server-identity");
    expect(resolved).toContain("catalog-identity");
    expect(resolved).toContain("tool-contracts");
  });
});

describe("CLI one-shot command imports", () => {
  it("loads the TOON encoder only for a completed TOON output", async () => {
    const directory = await createTestTempDirectory("rea-cli-toon-imports-");
    const file = join(directory, "capture.bin");
    await writeFile(file, "REA output format control");
    const command = ["scripts/rea.mjs", "inspect-byte-entropy", file];
    const imports = [
      { name: "toon-encoder", path: "/node_modules/@toon-format/toon/" },
    ];
    await expect(
      resolvedPackages([...command, "--json"], imports),
    ).resolves.toEqual(new Set());
    await expect(
      resolvedPackages([...command, "--format", "toon"], imports),
    ).resolves.toEqual(new Set(["toon-encoder"]));
  });

  it("keeps the live browser out of offline comparison and observation discovery", async () => {
    const imports = [BUNDLED_BROWSER_COMPOSITION];
    for (const name of ["compare-web-screenshots", "inspect-web-page"])
      await expect(
        resolvedPackages(
          ["scripts/rea.mjs", name, "--schema", "--json"],
          imports,
        ),
      ).resolves.toEqual(new Set());
  });

  it("does not load artifact comparison for inventory discovery", async () => {
    const imports = [
      {
        name: "artifact-comparison",
        path: "/dist/cli/artifactComparisonCommand.js",
        bundledSource: true,
      },
    ];
    await expect(
      resolvedPackages(
        ["scripts/rea.mjs", "inspect-artifact", "--schema", "--json"],
        imports,
      ),
    ).resolves.toEqual(new Set());
    await expect(
      resolvedPackages(
        ["scripts/rea.mjs", "compare-artifacts", "--schema", "--json"],
        imports,
      ),
    ).resolves.toEqual(new Set(["artifact-comparison"]));
  });

  it("loads static JavaScript discovery without registering Electron runtime commands", async () => {
    const entries = [
      {
        name: "javascript-application-contract",
        path: "/dist/contracts/javascript/javascriptApplicationContract.js",
      },
      {
        name: "electron-commands",
        path: "/dist/cli/electronCommands.js",
      },
      {
        name: "electron-contracts",
        path: "/dist/contracts/javascript/electronToolContracts.js",
      },
      {
        name: "javascript-application",
        path: "/dist/application/javascript/JavaScriptApplicationService.js",
      },
    ];
    await expect(
      resolvedPackages(
        [
          "scripts/rea.mjs",
          "analyze-javascript-application",
          "--schema",
          "--json",
        ],
        entries,
      ),
    ).resolves.toEqual(new Set(["javascript-application-contract"]));
    const electron = await resolvedPackages(
      ["scripts/rea.mjs", "inspect-electron-fuses", "--schema", "--json"],
      entries,
    );
    expect(electron).toContain("electron-commands");
    expect(electron).toContain("electron-contracts");
  });

  it("loads only the selected diagnostic factory for a standalone command", async () => {
    const directory = await createTestTempDirectory(
      "rea-cli-diagnostics-imports-",
    );
    const input = join(directory, "bytes");
    await writeFile(input, "Some bytes to inspect.");
    await expect(
      resolvedPackages(
        ["scripts/rea.mjs", "inspect-byte-entropy", input, "--json"],
        HEAVY_SHARED_MODULES,
      ),
    ).resolves.toEqual(new Set(["inspect-byte-entropy"]));
  });

  it("opens a managed target without loading desktop providers or the shared operation catalog", async () => {
    const dir = await createTestTempDirectory("rea-managed-startup-");
    const target = join(dir, "sample.dll");
    await writeFile(target, buildManagedPeFixture());
    const modules = [
      ...BUNDLED_WORKFLOWS,
      {
        name: "managed",
        path: "/dist/dotnet/ManagedStaticProvider.js",
        bundledSource: true,
      },
      {
        name: "ghidra",
        path: "/dist/ghidra/GhidraProvider.js",
        bundledSource: true,
      },
      {
        name: "hopper",
        path: "/dist/hopper/HopperProvider.js",
        bundledSource: true,
      },
      { name: "ida", path: "/dist/ida/IdaProvider.js", bundledSource: true },
      { name: "kuna", path: "/dist/kuna/KunaProvider.js", bundledSource: true },
    ];
    await expect(
      resolvedPackages(
        [
          "scripts/rea.mjs",
          "inspect-managed-artifact",
          target,
          "--json",
          "--no-retain",
        ],
        modules,
      ),
    ).resolves.toEqual(new Set(["managed"]));
  });

  it("loads summary projection and bundle delivery only when requested", async () => {
    const source = await createTestTempDirectory("rea-cli-js-summary-imports-");
    await writeFile(join(source, "index.js"), "export const answer = 42;\n");
    const command = [
      "scripts/rea.mjs",
      "analyze-javascript-application",
      source,
      "--json",
    ];
    const output = join(
      await createTestTempDirectory("rea-cli-js-delivery-"),
      "evidence.json",
    );
    await expect(
      resolvedPackages(command, HEAVY_SHARED_MODULES),
    ).resolves.toEqual(new Set(["javascript-application"]));
    await expect(
      resolvedPackages(
        [...command, "--detail", "summary", "--evidence_output", output],
        HEAVY_SHARED_MODULES,
      ),
    ).resolves.toEqual(
      new Set([
        "javascript-application",
        "analysis-view-result",
        "analysis-view-service",
        "evidence-bundle-commands",
      ]),
    );
  });
});

describe("JVM export startup imports", () => {
  it.each(["explicit", "automatic"])(
    "delivers an %s JVM summary without loading the full view service",
    async (mode) => {
      const root = await createTestTempDirectory("rea-jvm-startup-");
      const fixture = join(root, "execution.json");
      const input = {
        path: join(root, "probe.jar"),
        output_directory: join(root, "sources"),
        classpath: [],
      };
      const explicit = mode === "explicit";
      await writeFile(
        fixture,
        JSON.stringify(
          jvmFixtureExecution(
            { operation: "decompile_jvm_artifact", input },
            explicit ? "ok" : "observed warning\n".repeat(3000),
          ),
        ),
      );
      const argv = [
        "decompile-jvm-artifact",
        input.path,
        input.output_directory,
        ...(explicit ? ["--detail", "summary"] : []),
        "--evidence_output",
        join(root, "retained.json"),
        "--json",
      ];
      const loaded = await resolvedPackages(
        evaluate(`
          import assert from "node:assert/strict";
          import { readFile } from "node:fs/promises";
          import { createCliShell } from "./dist/cli/cliShell.js";
          import { registerJvmCommands } from "./dist/cli/jvmCommands.js";
          import { silentLogger } from "./dist/logger.js";
          const execution = JSON.parse(await readFile(${JSON.stringify(fixture)}, "utf8"));
          const cli = createCliShell({ selectedEnvironment: { NO_UPDATE_NOTIFIER: "1" }, registrations: [] });
          registerJvmCommands(cli, silentLogger, {}, {
            inspectAvailability: async () => ({ status: "available", code: null, reason: null, diagnostics: {} }),
            execute: async () => execution,
            close: async () => {},
          });
          let text = "";
          await cli.serve(${JSON.stringify(argv)}, {
            stdout: (chunk) => { text += chunk; },
            exit: (code) => assert.equal(code, 0),
          });
          const { summary, delivery } = JSON.parse(text);
          assert.equal(summary.normalized_result.parent_operation, "decompile_jvm_artifact");
          assert.equal(summary.normalized_result.summary.source_count, 1);
          assert.equal(delivery?.kind, ${explicit ? "undefined" : '"agent-budget-summary"'});
        `),
        [
          {
            name: "jvm-source-view",
            path: "/dist/domain/analysisView/jvmSourceView.js",
          },
          {
            name: "analysis-views",
            path: "/dist/domain/analysisView/analysisView.js",
          },
          ...HEAVY_SHARED_MODULES,
        ],
      );
      expect(loaded).toContain("jvm-source-view");
      expect(loaded).not.toContain("analysis-view-service");
      expect(loaded).not.toContain("analysis-views");
    },
  );
});

describe("Bundled heavy startup controls", () => {
  const helpImports = (
    command: string,
    registerCleanup: typeof onTestFinished,
  ) =>
    resolvedPackages(
      ["scripts/rea.mjs", command, "--help"],
      HEAVY_SHARED_MODULES,
      registerCleanup,
    );

  it.concurrent.for([
    { command: "match-native-functions", marker: "session-tool-contracts" },
    { command: "inspect-analysis-view", marker: "analysis-view-result" },
    {
      command: "trace-application-feature",
      marker: "application-tool-contracts",
    },
  ])(
    "detects $marker in $command help",
    async ({ command, marker }, { onTestFinished }) => {
      expect(await helpImports(command, onTestFinished)).toContain(marker);
    },
  );

  it("loads AnalysisViewService and its result for a summary", async () => {
    const viewDir = await createTestTempDirectory("rea-startup-view-");
    const samplePath = join(viewDir, "sample.bin");
    const viewInputPath = join(viewDir, "view.json");
    await writeFile(samplePath, "hello world 1234".repeat(40));
    const entropyCommands = await createVerifierCommands();
    onTestFinished(() => entropyCommands.close());
    const { stdout: evidenceJson } = await withVerifierCleanup(
      () =>
        entropyCommands.exec(
          process.execPath,
          ["scripts/rea.mjs", "inspect-byte-entropy", samplePath, "--json"],
          startupCommandOptions(),
        ),
      [() => entropyCommands.close()],
    );
    await writeFile(
      viewInputPath,
      JSON.stringify({
        source: { kind: "inline", evidence: JSON.parse(evidenceJson) },
        view: { kind: "summary" },
      }),
    );
    const viewResolved = await resolvedPackages(
      ["scripts/rea.mjs", "inspect-analysis-view", viewInputPath, "--json"],
      HEAVY_SHARED_MODULES,
    );
    expect(viewResolved).toContain("analysis-view-service");
    expect(viewResolved).toContain("analysis-view-result");
  });

  it("skips unrelated output schemas and defers managed workflows during inspection", async () => {
    const entries = [
      {
        name: "shared",
        path: "/dist/contracts/toolOutputSchemaGroups.js",
        bundledSource: true,
      },
      {
        name: "inspection",
        path: "/dist/contracts/managed/managedToolContracts.js",
        bundledSource: true,
      },
      {
        name: "workflow",
        path: "/dist/contracts/managed/managedWorkflowToolContracts.js",
        bundledSource: true,
      },
      {
        name: "comparison",
        path: "/dist/application/managed/ManagedMemberComparisonService.js",
        bundledSource: true,
      },
    ];
    const resolveSchema = (name: string) =>
      resolvedPackages(["scripts/rea.mjs", name, "--schema"], entries);
    const comparison = await resolveSchema("compare-managed-members");
    expect(comparison).toContain("workflow");
    expect(comparison).not.toContain("shared");
    await expect(resolveSchema("inspect-managed-artifact")).resolves.toEqual(
      new Set(["inspection"]),
    );
  });

  it.concurrent.for([
    "inspect-uefi-nvram",
    "inspect-sqlite-database",
    "inspect-wasm-artifact",
    "guided-workflows",
    "compare-source-to-bundle",
    "compare-static-and-observed-endpoints",
    "environment-serve",
    "environment-compare",
    "environment-export",
    "environment-build",
  ])(
    "skips heavy shared modules in %s help",
    async (command, { onTestFinished }) => {
      expect(await helpImports(command, onTestFinished)).toEqual(new Set());
    },
  );

  it.concurrent.for(["inspect-artifact", "compare-artifacts", "frida-devices"])(
    "defers AnalysisViewService in %s help",
    async (command, { onTestFinished }) => {
      expect(await helpImports(command, onTestFinished)).not.toContain(
        "analysis-view-service",
      );
    },
  );

  it.concurrent.for([
    "./dist/application/environment/environmentState.js",
    "./dist/application/environment/environmentBuild.js",
  ])(
    "defers AnalysisViewService when importing %s",
    async (modulePath, { onTestFinished }) => {
      await expect(
        resolvedPackages(
          evaluate(`await import(${JSON.stringify(modulePath)});`),
          HEAVY_SHARED_MODULES,
          onTestFinished,
        ),
      ).resolves.not.toContain("analysis-view-service");
    },
  );

  it("defers AnalysisViewService for artifact inspection and non-summary comparison", async () => {
    const dir = await createTestTempDirectory("rea-startup-artifact-compare-");
    const leftDir = join(dir, "left");
    const rightDir = join(dir, "right");
    const leftEvidence = join(dir, "left-evidence.json");
    const rightEvidence = join(dir, "right-evidence.json");
    await mkdir(leftDir);
    await mkdir(rightDir);
    await writeFile(join(leftDir, "a.txt"), "one\n");
    await writeFile(join(rightDir, "a.txt"), "two\n");
    const inspectCommands = await createVerifierCommands();
    onTestFinished(() => inspectCommands.close());
    const [leftOut, rightOut] = await withVerifierCleanup(
      () =>
        Promise.all([
          inspectCommands.exec(
            process.execPath,
            [
              `--import=${createResolutionHook(HEAVY_SHARED_MODULES)}`,
              "scripts/rea.mjs",
              "inspect-artifact",
              leftDir,
              "--json",
            ],
            startupCommandOptions(),
          ),
          inspectCommands.exec(
            process.execPath,
            ["scripts/rea.mjs", "inspect-artifact", rightDir, "--json"],
            startupCommandOptions(),
          ),
        ]),
      [() => inspectCommands.close()],
    );
    expect(resolvedMarkers(leftOut.stderr)).not.toContain(
      "analysis-view-service",
    );
    await writeFile(leftEvidence, leftOut.stdout);
    await writeFile(rightEvidence, rightOut.stdout);

    const compareInput = join(dir, "compare.json");
    await writeFile(
      compareInput,
      JSON.stringify({
        left: { kind: "evidence-file", path: leftEvidence },
        right: { kind: "evidence-file", path: rightEvidence },
      }),
    );
    const compareResolved = await resolvedPackages(
      ["scripts/rea.mjs", "compare-artifacts", compareInput, "--json"],
      HEAVY_SHARED_MODULES,
    );
    expect(compareResolved).not.toContain("analysis-view-service");
  });
});

describe("MCP startup imports", () => {
  it("initializes and lists tools over stdio with HTTP-only environment settings present", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        `--import=${createResolutionHook(DEFERRED_IMPORTS)}`,
        "scripts/rea.mjs",
        "mcp",
      ],
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        MCP_HOST: " ",
        MCP_PORT: "not-a-port",
      },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const client = new Client(
      { name: "rea-startup-imports", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain(
        "capture_browser_scenario",
      );
    } finally {
      await client.close();
    }
    const resolved = resolvedMarkers(stderr);
    expect(stderr).not.toContain("MCP transport listening");
    expect(resolved).not.toContain("playwright-core");
    expect(resolved).not.toContain("isomorphic-git");
  });
});
