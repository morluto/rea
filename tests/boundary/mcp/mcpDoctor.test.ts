import { TOOL_FAMILY_IDS } from "../../../src/contracts/toolFamilyIds.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../../../src/domain/analysisResourceLimits.js";
import { contractsForToolFamilies } from "../../../src/contracts/toolFamilies.js";
import { SerialTaskQueue } from "../../../src/kernel/SerialTaskQueue.js";
import {
  HOT_TOOL_NAMES,
  progressiveCatalogIdentity,
} from "../../../src/contracts/catalog/catalogDiscovery.js";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";
import { processHasStopped } from "../../support/process/observePosixProcess.js";
import { OwnedMcpStdioTransport } from "../../../src/process/OwnedMcpStdioTransport.js";
import { LinuxOwnedProcessPrerequisiteError } from "../../../src/process/ProcessOwnershipObservation.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { createCliCommandSession } from "../../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../../support/cli/cliFixture.js";

import {
  runProductionMcpDoctor,
  runProductionMcpDoctorCli,
} from "../../../src/mcpDoctor.js";
import {
  DEFAULT_CATALOG_IDENTITY,
  catalogIdentityForToolFamilies,
  createCatalogIdentity,
} from "../../../src/contracts/catalog/catalogIdentity.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { runSessionStatus } from "../../../src/application/DirectAnalysisStatus.js";
import { ok } from "../../../src/domain/result.js";
import { MCP_PHASE_BUDGET_FLOOR_MS } from "../../../src/config/mcpStartupBudgets.js";
import { MCP_STARTUP_POLICY } from "../../../src/config/mcpStartupPolicy.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { waitFor } from "../../support/testWait.js";
import { COMPACT_INPUT_SCHEMA_PRESENTATION } from "../../../src/contracts/mcpSchemaPresentation.js";

const schemaValidation = createMcpSchemaValidation();
const cliSession = createCliCommandSession();
const catalogComparisons = new SerialTaskQueue();
let compileCacheRoot = "";
let compileCache = "";
beforeAll(async () => {
  compileCacheRoot = (await createTestWorkspace("rea-mcp-doctor-compile-"))
    .root;
  compileCache = join(compileCacheRoot, "node-compile");
});
afterAll(async () => {
  schemaValidation.clear();
  await cliSession.close();
  if (compileCacheRoot !== "") {
    await removeTestWorkspace(compileCacheRoot);
  }
});

const withCompileCache = <T extends NodeJS.ProcessEnv | Record<string, string>>(
  environment: T,
): T =>
  compileCache === "" || environment.NODE_V8_COVERAGE !== undefined
    ? environment
    : ({ NODE_COMPILE_CACHE: compileCache, ...environment } as T);

const runCachedMcpDoctor = (
  options: Parameters<typeof runProductionMcpDoctor>[0],
) =>
  runProductionMcpDoctor({
    ...options,
    environment: withCompileCache(options.environment),
  });

const expectDoctorDeadline = (
  detail: string | undefined,
  milliseconds: number,
) => {
  expect(detail).toContain("REA_MCP_DOCTOR_DEADLINE_MS");
  expect(detail).toContain(`${String(milliseconds)} ms`);
  expect(detail).toContain("source setting");
  expect(detail).toMatch(/restart REA/i);
  expect(detail).toMatch(/Codex.*startup_timeout_sec.*client guidance/i);
  expect(detail).toMatch(/REA does not enforce/i);
};

const captureProductionCli = async (
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
) =>
  new Promise<{
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
  }>((finish, reject) => {
    const child = spawn(
      process.execPath,
      [resolve("scripts/rea.mjs"), ...arguments_],
      {
        cwd: process.cwd(),
        env: withCompileCache(environment),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timeout = setTimeout(() => child.kill("SIGTERM"), 15_000);
    child.once("error", reject);
    child.once("close", (exitCode) => {
      clearTimeout(timeout);
      finish({ exitCode, stdout, stderr });
    });
  });

const useFakeTimeouts = () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
};

const assertCliCatalogIdentity = (
  environment: NodeJS.ProcessEnv,
  identity: ReturnType<typeof createCatalogIdentity>,
) =>
  catalogComparisons.run(async () => {
    const sessionEnvironment = definedCliEnvironment(
      cliProcessEnvironment(
        { ...environment, REA_LOG_LEVEL: "silent" },
        compileCache,
      ),
    );
    for (const command of ["capabilities", "providers"]) {
      const result = await cliSession.run({
        arguments: [command, "--json"],
        cwd: process.cwd(),
        environment: sessionEnvironment,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.json, command).toMatchObject({
        server_identity: {
          catalog: { counts: identity.counts, digests: identity.digests },
        },
      });
    }
  });

const assertStatusCatalogIdentity = async (
  environment: NodeJS.ProcessEnv,
  identity: ReturnType<typeof createCatalogIdentity>,
) => {
  const session = createTestBinarySession(() => ({
    close: async () => ok(null),
    execute: async () => observed(null),
  }));
  const status = await runSessionStatus({
    readConfiguration: () => parseConfig(environment),
    createBinarySession: () => session,
  });
  expect(status).toMatchObject({
    ok: true,
    value: {
      server_identity: {
        catalog: { counts: identity.counts, digests: identity.digests },
      },
    },
  });
};

const catalogProfiles = [
  {
    name: "all families explicitly selected across pages",
    cliParity: true,
    environment: {
      REA_MCP_TOOL_FAMILIES: TOOL_FAMILY_IDS.join(","),
      REA_MCP_TOOLS_LIST_PAGE_BYTES: "32768",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: undefined,
    },
    identity: DEFAULT_CATALOG_IDENTITY,
  },
  {
    name: "default",
    cliParity: true,
    environment: {
      REA_MCP_INPUT_SCHEMA_PROFILE: undefined,
      REA_MCP_OUTPUT_SCHEMA_PROFILE: undefined,
    },
    identity: DEFAULT_CATALOG_IDENTITY,
  },
  {
    name: "spelled compact input and compact output schemas",
    cliParity: true,
    environment: {
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
    },
    identity: createCatalogIdentity({ outputSchemaProfile: "compact" }),
  },
];

const withoutOutputProfile = (
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
  const { REA_MCP_OUTPUT_SCHEMA_PROFILE: _profile, ...rest } = environment;
  return rest;
};

it("recognizes a hot/cold initial catalog and its inventory identity", async () => {
  const result = await runCachedMcpDoctor({
    command: process.execPath,
    args: [resolve("scripts/rea.mjs"), "mcp"],
    cwd: process.cwd(),
    environment: {
      ...withoutOutputProfile(process.env),
      REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
    },
  });
  expect(result.healthy).toBe(true);
  expect(result.catalog).toMatchObject({
    profiles: {
      tool_catalog: "hot-cold",
      input_schema: "compact",
      output_schema: "off",
    },
    complete: true,
    output_schema_json_bytes: 0,
    largest_output_schema: null,
  });
  expect(result.inventory?.tools).toMatchObject({
    expected: HOT_TOOL_NAMES.size + 1,
    observed: HOT_TOOL_NAMES.size + 1,
    missing: [],
    unexpected: [],
  });
  expect(result.identity?.observed_catalog_digest).toBe(
    progressiveCatalogIdentity(DEFAULT_CATALOG_IDENTITY).digests
      .combined_sha256,
  );
  const environment = {
    ...withoutOutputProfile(process.env),
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  };
  const identity = progressiveCatalogIdentity(DEFAULT_CATALOG_IDENTITY);
  await assertStatusCatalogIdentity(environment, identity);
  await assertCliCatalogIdentity(environment, identity);
});

describe("production MCP doctor catalog identity", () => {
  it.concurrent("reuses immutable compiled profile digests and preserves custom-budget identity", async () => {
    await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
        import assert from "node:assert/strict";
        import { createCatalogIdentity, createCatalogDigests } from "./dist/contracts/catalog/catalogIdentity.js";
        import { readFile } from "node:fs/promises";
        import { RECORDED_CATALOG_DIGEST_PROFILES as profiles, RECORDED_DEFAULT_CATALOG_IDENTITY as recorded } from "./dist/contracts/catalog/recordedCatalogDigests.js";
        import { COMPACT_INPUT_SCHEMA_BUDGET_BYTES as budgetBytes } from "./dist/contracts/mcpSchemaPresentation.js";
        const catalog = JSON.parse(await readFile("dist/mcp-catalog.json", "utf8"));
        assert.deepEqual(catalog.identity, recorded);
        assert.ok(Object.isFrozen(profiles));
        assert.deepEqual(Object.keys(profiles).sort(), ["compact", "off"]);
        for (const output of ["compact", "off"]) {
          const identity = createCatalogIdentity({ outputSchemaProfile: output });
          assert.equal(identity.digests, profiles[output]);
          assert.ok(Object.isFrozen(identity.digests));
        }
        const selection = { budgetBytes: 1 };
        const custom = createCatalogIdentity({compactPresentation: selection, outputSchemaProfile: "off"});
        selection.budgetBytes = budgetBytes;
        const expected = createCatalogDigests(undefined, undefined, { budgetBytes: 1 }, "off");
        assert.deepEqual(custom.digests, expected);
        assert.notEqual(custom.digests.tools_sha256, profiles.off.tools_sha256);
        assert.equal(custom.digests, custom.digests);
      `,
      ],
      { timeout: 30_000 },
    );
  });

  it.concurrent("reuses compiled digests only for complete named packs at the recorded budget", async () => {
    await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
        import assert from "node:assert/strict";
        import { catalogIdentityForToolFamilies, createCatalogDigests } from "./dist/contracts/catalog/catalogIdentity.js";
        import { RECORDED_TOOL_PACK_DIGESTS as packs } from "./dist/contracts/catalog/recordedCatalogDigests.js";
        import { COMPACT_INPUT_SCHEMA_PRESENTATION as presentation } from "./dist/contracts/mcpSchemaPresentation.js";
        import { MCP_TOOL_PACKS } from "./dist/contracts/mcpToolPacks.js";
        import { contractsForToolFamilies } from "./dist/contracts/toolFamilies.js";
        import { promptsForToolFamilies } from "./dist/contracts/promptToolFamilyScope.js";
        const focused = MCP_TOOL_PACKS.filter(({ id }) => id !== "all");
        assert.deepEqual(packs.map(({ families }) => families), focused.map(({ families }) => families));
        assert.ok(Object.isFrozen(packs));
        for (const pack of packs) {
          const selected = new Set([...pack.families].reverse());
          const tools = contractsForToolFamilies(selected);
          const prompts = promptsForToolFamilies(selected);
          assert.ok(Object.isFrozen(pack) && Object.isFrozen(pack.families) && Object.isFrozen(pack.profiles));
          for (const output of ["off", "compact"]) {
            const identity = catalogIdentityForToolFamilies(presentation, output, selected);
            assert.equal(identity.digests, pack.profiles[output]);
            assert.ok(Object.isFrozen(identity.digests));
            assert.equal(identity.counts.mcp_tools, tools.length);
            assert.equal(identity.counts.mcp_prompts, prompts.length);
            assert.deepEqual(identity.digests, createCatalogDigests(tools, prompts, presentation, output));
          }
        }
        for (const [families, config] of [
          [["session"], presentation],
          [["managed", "application"], presentation],
          [["managed", "session", "application"], presentation],
          [["managed", "session"], { budgetBytes: 1 }],
        ]) {
          const selection = new Set(families);
          const actual = catalogIdentityForToolFamilies(config, "off", selection);
          const expected = createCatalogDigests(contractsForToolFamilies(selection), promptsForToolFamilies(selection), config, "off");
          assert.deepEqual(actual.digests, expected);
          assert.ok(!packs.some(({ profiles }) => profiles.off === actual.digests));
        }
      `,
      ],
      { timeout: 30_000 },
    );
  });
});
describe("production MCP doctor", () => {
  it("preserves the full-output envelope for startup failures", async () => {
    const result = await runProductionMcpDoctorCli(
      ["--json", "--full-output"],
      {
        dispatcherPath: resolve("tests/fixtures/mcpDoctorExit.mjs"),
        packageRoot: process.cwd(),
        stdoutIsTerminal: false,
      },
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({
      ok: false,
      error: {
        healthy: false,
        catalog: null,
        scope: expect.stringContaining(
          "does not verify a client's registered command",
        ),
        checks: [{ name: "transport", ok: false }],
      },
      meta: {
        command: "rea mcp doctor",
        duration: expect.stringMatching(/^\d+ms$/u),
      },
    });
  });

  it.concurrent.for(catalogProfiles)(
    "verifies the $name catalog through production stdio and status",
    async ({ environment, identity, cliParity }) => {
      const result = await runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("scripts/rea.mjs"), "mcp"],
        cwd: process.cwd(),
        environment: { ...process.env, ...environment },
      });

      expect(result).toMatchObject({
        healthy: true,
        adapter: "production-stdio",
        catalog: {
          complete: true,
          profiles: {
            tool_catalog: "full",
            input_schema: "compact",
            output_schema: environment.REA_MCP_OUTPUT_SCHEMA_PROFILE ?? "off",
          },
          tools_list_json_bytes: expect.any(Number),
        },
        inventory: {
          tools: {
            expected: expect.any(Number),
            observed: expect.any(Number),
            missing: [],
            unexpected: [],
          },
        },
        request_flow: { tool: "binary_session", ok: true },
      });
      expect(result.inventory?.tools.expected).toBe(
        result.inventory?.tools.observed,
      );
      expect(result.inventory?.tools.expected).toBe(
        DEFAULT_CATALOG_IDENTITY.counts.mcp_tools,
      );
      expect(result.identity?.expected_catalog_digest).toBe(
        identity.digests.combined_sha256,
      );
      expect(result.identity?.observed_catalog_digest).toBe(
        identity.digests.combined_sha256,
      );
      const selectedEnvironment = { ...process.env, ...environment };
      await assertStatusCatalogIdentity(selectedEnvironment, identity);
      if (cliParity)
        await assertCliCatalogIdentity(selectedEnvironment, identity);
    },
  );
});

describe("production MCP doctor catalog recovery", () => {
  it("keeps the server's recovery when one tool cannot fit on a page", async () => {
    const report = await runCachedMcpDoctor({
      command: process.execPath,
      args: [resolve("scripts/rea.mjs"), "mcp"],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        REA_MCP_TOOL_FAMILIES: "session",
        REA_MCP_TOOLS_LIST_PAGE_BYTES: "128",
      },
    });
    expect(report.healthy).toBe(false);
    expect(report.inventory).toBeNull();
    expect(report.catalog).toBeNull();
    const detail = report.checks.find(
      ({ name }) => name === "transport",
    )?.detail;
    expect(detail).toContain("REA_MCP_TOOLS_LIST_PAGE_BYTES");
    expect(detail).toContain("128 bytes");
    expect(detail).toContain("source setting");
    expect(detail).toContain("rea mcp doctor --json");
  });

  it.each(["tools/list", "prompts/list"])(
    "distinguishes the SDK page limit on %s from a server refusal",
    async (method) => {
      const report = await runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("tests/fixtures/mcpStartupProbeChild.mjs")],
        cwd: process.cwd(),
        environment: {
          ...process.env,
          REA_MCP_PROBE_MODE: `page-${method}`,
          REA_MCP_TOOLS_LIST_PAGE_BYTES: "8192",
        },
      });
      expect(report.healthy).toBe(false);
      expect(report.inventory).toBeNull();
      expect(report.catalog).toBeNull();
      const detail = report.checks.find(
        ({ name }) => name === "transport",
      )?.detail;
      expect(detail).toContain(method);
      if (method === "tools/list") {
        expect(detail).toContain("64 pages");
        expect(detail).toContain("REA_MCP_TOOLS_LIST_PAGE_BYTES");
        expect(detail).toContain("rea mcp doctor --json");
      } else {
        expect(detail).not.toContain("REA_MCP_TOOLS_LIST_PAGE_BYTES");
      }
    },
  );
});

describe("production MCP doctor family scopes", () => {
  it.concurrent.for([
    { families: "session", output: "off", cliParity: false },
    { families: "session,managed", output: "compact", cliParity: true },
    { families: "managed,session,views", output: "compact", cliParity: true },
    { families: "session,application", output: "compact", cliParity: true },
  ] as const)(
    "reports a selected family scope healthy with its own inventory and digest ($families, $output)",
    async ({ families, output, cliParity }) => {
      const environment = {
        ...process.env,
        REA_MCP_TOOL_FAMILIES: families,
        REA_MCP_OUTPUT_SCHEMA_PROFILE: output,
      };
      const result = await runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("scripts/rea.mjs"), "mcp"],
        cwd: process.cwd(),
        environment,
      });

      const expected = contractsForToolFamilies(new Set(families.split(",")));
      expect(result).toMatchObject({
        healthy: true,
        adapter: "production-stdio",
        inventory: {
          tools: {
            expected: expected.length,
            observed: expected.length,
            missing: [],
            unexpected: [],
          },
        },
        request_flow: { tool: "binary_session", ok: true },
      });
      const identity = catalogIdentityForToolFamilies(
        COMPACT_INPUT_SCHEMA_PRESENTATION,
        output,
        new Set(families.split(",")),
      );
      expect(result.identity?.expected_catalog_digest).toBe(
        identity.digests.combined_sha256,
      );
      expect(result.identity?.observed_catalog_digest).toBe(
        identity.digests.combined_sha256,
      );
      await assertStatusCatalogIdentity(environment, identity);
      if (cliParity) await assertCliCatalogIdentity(environment, identity);
    },
  );

  it.each(["browser", "native"])(
    "explains unobserved identity for a %s scope without session",
    async (families) => {
      const result = await runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("scripts/rea.mjs"), "mcp"],
        cwd: process.cwd(),
        environment: { ...process.env, REA_MCP_TOOL_FAMILIES: families },
      });
      expect(result).toMatchObject({
        healthy: false,
        adapter: "production-stdio",
        inventory: {
          prompts: { expected: 0, observed: 0, missing: [], unexpected: [] },
        },
        request_flow: { tool: "binary_session", ok: false },
        identity: {
          observed_package_version: null,
          observed_catalog_digest: null,
        },
      });
      const scopeLimitation =
        /binary_session.*outside.*selected tool families.*include.*session family.*request.flow.*identity/iu;
      expect(result.checks).toContainEqual({
        name: "server-identity",
        ok: false,
        detail: expect.stringMatching(
          new RegExp(`^identity not observed: ${scopeLimitation.source}`, "iu"),
        ),
      });
      expect(result.checks).not.toContainEqual(
        expect.objectContaining({
          name: "server-identity",
          detail: expect.stringContaining("missing"),
        }),
      );
      expect(result.checks).toContainEqual({
        name: "request-flow",
        ok: false,
        detail: expect.stringMatching(scopeLimitation),
      });
    },
  );

  it("fails startup instead of misreporting inventory for an invalid scope", async () => {
    const result = await runCachedMcpDoctor({
      command: process.execPath,
      args: [resolve("scripts/rea.mjs"), "mcp"],
      cwd: process.cwd(),
      environment: { ...process.env, REA_MCP_TOOL_FAMILIES: "session,typo" },
    });

    expect(result.healthy).toBe(false);
    expect(result.checks).toContainEqual({
      name: "transport",
      ok: false,
      detail: expect.any(String),
    });
    expect(result.diagnostics?.stderr).toEqual(
      expect.stringContaining("REA_MCP_TOOL_FAMILIES"),
    );
  });
});

describe("production MCP doctor output", () => {
  it("keeps both structured stdout formats parseable when prompts are not advertised", async () => {
    const root = await createTestTempDirectory("rea-mcp-doctor-output-");
    const directories = {
      home: join(root, "home"),
      config: join(root, "config"),
      data: join(root, "data"),
      cache: join(root, "cache"),
      state: join(root, "state"),
      temp: join(root, "temp"),
    };
    await Promise.all(
      Object.values(directories).map((path) =>
        mkdir(path, { recursive: true }),
      ),
    );
    const environment = {
      ...process.env,
      REA_MCP_TOOL_FAMILIES: "browser",
      HOME: directories.home,
      XDG_CONFIG_HOME: directories.config,
      XDG_DATA_HOME: directories.data,
      XDG_CACHE_HOME: directories.cache,
      XDG_STATE_HOME: directories.state,
      TMPDIR: directories.temp,
    };

    const [json, jsonl] = await Promise.all([
      captureProductionCli(["mcp", "doctor", "--json"], environment),
      captureProductionCli(["mcp", "doctor", "--format", "jsonl"], environment),
    ]);

    expect([json.exitCode, jsonl.exitCode]).toEqual([1, 1]);
    expect(JSON.parse(json.stdout)).toMatchObject({
      healthy: false,
      catalog: { tools_list_json_bytes: expect.any(Number), complete: true },
      inventory: {
        prompts: { expected: 0, observed: 0, missing: [], unexpected: [] },
      },
    });
    expect(JSON.parse(jsonl.stdout)).toMatchObject({
      $rea: "jsonl/v1",
      type: "error",
      ok: false,
      result: {
        healthy: false,
        catalog: { tools_list_json_bytes: expect.any(Number), complete: true },
        inventory: {
          prompts: { expected: 0, observed: 0, missing: [], unexpected: [] },
        },
      },
    });
  });

  it.each([false, true])(
    "frames unhealthy JSONL diagnostics and retains the selected envelope (%s)",
    async (full) => {
      const result = await runProductionMcpDoctorCli(
        ["--format", "jsonl", ...(full ? ["--full-output"] : [])],
        {
          dispatcherPath: resolve("tests/fixtures/mcpDoctorExit.mjs"),
          packageRoot: process.cwd(),
          stdoutIsTerminal: true,
        },
      );
      expect(result.exitCode).toBe(1);
      expect(result.output.trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(result.output)).toMatchObject({
        $rea: "jsonl/v1",
        type: "error",
        result: full
          ? {
              ok: false,
              error: { healthy: false },
              meta: { command: "rea mcp doctor" },
            }
          : { healthy: false },
      });
    },
  );

  it("frames JSONL validation errors before opening a diagnostic session", async () => {
    const result = await runProductionMcpDoctorCli(
      ["--format", "jsonl", "--unknown"],
      {
        dispatcherPath: "/must-not-start",
        packageRoot: process.cwd(),
        stdoutIsTerminal: false,
      },
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({
      $rea: "jsonl/v1",
      type: "error",
      result: { code: "VALIDATION_ERROR" },
    });
  });

  const refusedCatalog = { healthy: false, server: { name: "probe-fixture" } };
  it.each([
    { name: "report", args: ["--json"], expected: refusedCatalog },
    {
      name: "full-output envelope",
      args: ["--json", "--full-output"],
      expected: { ok: false, error: refusedCatalog },
    },
    {
      name: "validation error",
      args: ["--json", "--unknown"],
      expected: { code: "VALIDATION_ERROR" },
    },
  ])(
    "indents $name JSON only for a terminal stdout",
    async ({ args, expected }) => {
      const render = (stdoutIsTerminal: boolean) =>
        runProductionMcpDoctorCli(args, {
          dispatcherPath: resolve("tests/fixtures/mcpStartupProbeChild.mjs"),
          packageRoot: process.cwd(),
          stdoutIsTerminal,
        });
      vi.stubEnv("REA_MCP_PROBE_MODE", "refuse-list");
      const [redirected, terminal] = await Promise.all([
        render(false),
        render(true),
      ]).finally(() => vi.unstubAllEnvs());

      expect(redirected.output.split("\n")).toHaveLength(2);
      expect(redirected.output.endsWith("\n")).toBe(true);
      expect(terminal.output).toContain('\n  "');
      const withoutDuration = (output: string): unknown => {
        const value = JSON.parse(output) as { meta?: { duration?: string } };
        if (value.meta) delete value.meta.duration;
        return value;
      };
      const compact = withoutDuration(redirected.output);
      expect(compact).toMatchObject(expected);
      expect(compact).toEqual(withoutDuration(terminal.output));
      expect([redirected.exitCode, terminal.exitCode]).toEqual([1, 1]);
    },
  );
});

describe("production MCP doctor probe validation", () => {
  it.each([undefined, "compact"] as const)(
    "reports schema-invalid probes and mismatched inventory from the child (output profile %s)",
    async (outputProfile) => {
      const root = await createTestTempDirectory("rea-mcp-doctor-reply-");
      const snapshotPath = join(root, "reply.json");
      const environment = {
        PATH: process.env.PATH ?? "",
        ...(outputProfile === undefined
          ? {}
          : { REA_MCP_OUTPUT_SCHEMA_PROFILE: outputProfile }),
      };
      const client = new Client(
        { name: "doctor-reply-capture", version: "1" },
        { jsonSchemaValidator: schemaValidation },
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [resolve("scripts/rea.mjs"), "mcp"],
        cwd: process.cwd(),
        env: withCompileCache(environment),
        stderr: "pipe",
      });
      let removedToolName = "";
      let listedBytes = 0;
      transport.stderr?.on("data", () => undefined);
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        listedBytes = Buffer.byteLength(JSON.stringify(tools));
        expect(
          tools.tools.some(({ outputSchema }) => outputSchema !== undefined),
        ).toBe(outputProfile !== undefined);
        removedToolName =
          tools.tools.find(({ name }) => name !== "binary_session")?.name ?? "";
        if (removedToolName === "")
          throw new Error("Expected a second production tool");
        const prompts = await client.listPrompts();
        const toolDefinition = tools.tools.find(
          ({ name }) => name === "binary_session",
        );
        if (toolDefinition === undefined)
          throw new Error("Production binary_session contract is missing");
        const reply = await client.callTool(
          { name: "binary_session", arguments: {} },
          { toolDefinition },
        );
        await writeFile(
          snapshotPath,
          JSON.stringify({
            serverInfo: client.getServerVersion(),
            protocolVersion: client.getNegotiatedProtocolVersion(),
            tools,
            prompts,
            reply,
          }),
        );
      } finally {
        await client.close();
        await transport.close();
      }
      for (const mode of ["valid", "invalid", "inventory"]) {
        const result = await runCachedMcpDoctor({
          command: process.execPath,
          args: [
            resolve("tests/fixtures/mcpDoctorReply.mjs"),
            snapshotPath,
            mode,
          ],
          cwd: process.cwd(),
          environment,
        });
        expect(result.healthy).toBe(mode === "valid");
        expect(result.catalog).toMatchObject({
          profiles: {
            tool_catalog: "full",
            input_schema: "compact",
            output_schema: outputProfile ?? "off",
          },
          complete: true,
          largest_tool: { name: expect.any(String) },
          largest_output_schema:
            outputProfile === undefined ? null : { name: expect.any(String) },
        });
        expect(result.inventory?.tools.observed).toBe(
          DEFAULT_CATALOG_IDENTITY.counts.mcp_tools +
            (mode === "inventory" ? 1 : 0),
        );
        expect(result.inventory?.prompts.observed).toBe(
          DEFAULT_CATALOG_IDENTITY.counts.mcp_prompts,
        );
        expect(result.checks).toContainEqual({
          name: "initialize",
          ok: true,
          detail: expect.any(String),
        });
        expect(result.checks).toContainEqual({
          name: "server-identity",
          ok: mode !== "invalid",
          detail:
            mode === "invalid"
              ? expect.stringMatching(
                  /^identity not observed: .*output schema/iu,
                )
              : expect.stringMatching(/^package=.+; catalog=.+$/u),
        });
        if (mode === "invalid")
          expect(result.checks).toContainEqual({
            name: "request-flow",
            ok: false,
            detail: expect.stringMatching(/output schema/iu),
          });
        if (mode === "inventory") {
          expect(result.catalog?.tools_list_json_bytes).not.toBe(listedBytes);
          expect(result.inventory?.tools).toMatchObject({
            expected: DEFAULT_CATALOG_IDENTITY.counts.mcp_tools,
            observed: DEFAULT_CATALOG_IDENTITY.counts.mcp_tools + 1,
            missing: [removedToolName],
            unexpected: ["doctor_unexpected_fixture"],
            duplicates: ["doctor_unexpected_fixture"],
          });
          expect(result.checks).toContainEqual({
            name: "inventory:tools",
            ok: false,
            detail: expect.stringContaining("doctor_unexpected_fixture"),
          });
        } else expect(result.catalog?.tools_list_json_bytes).toBe(listedBytes);
      }
    },
  );
});

describe("production MCP doctor child lifecycle", () => {
  it("shows compatible ps recovery when Linux rejects the process-table flags", async () => {
    const failure = Object.assign(
      new Error("/bin/ps: unrecognized option: x"),
      {
        code: 1,
      },
    );
    const start = vi
      .spyOn(OwnedMcpStdioTransport.prototype, "start")
      .mockRejectedValueOnce(
        new LinuxOwnedProcessPrerequisiteError(failure, { missing: false }),
      );
    try {
      const result = await runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("tests/fixtures/mcpDoctorExit.mjs")],
        cwd: process.cwd(),
        environment: { ...process.env },
      });
      expect(result.healthy).toBe(false);
      const transport = result.checks.find(({ name }) => name === "transport");
      expect(transport?.detail).toContain("/bin/ps: unrecognized option: x");
      expect(transport?.detail).toContain(
        "Install your distribution's procps or procps-ng package",
      );
      expect(result.server).toBeNull();
    } finally {
      start.mockRestore();
    }
  });

  it("captures startup exit diagnostics", async () => {
    const result = await runCachedMcpDoctor({
      command: process.execPath,
      args: [resolve("tests/fixtures/mcpDoctorExit.mjs")],
      cwd: process.cwd(),
      environment: { ...process.env, REA_MCP_DOCTOR_DEADLINE_MS: "2000" },
    });
    expect(result).toMatchObject({
      healthy: false,
      checks: [{ name: "transport", ok: false }],
      diagnostics: { stderr: expect.stringContaining("startup exit") },
    });
  });

  it("drains the complete child stderr and withholds a code point split by the byte limit", async () => {
    const prefixBytes = MCP_STARTUP_POLICY.doctorStderrBytes - 1;
    const trailingBytes = 4 * 1024 * 1024;
    const result = await runNoisyDoctorChild(`
      for (const chunk of [
        Buffer.alloc(${prefixBytes}, 0x78),
        Buffer.from([0xe2, 0x82, 0xac]),
        Buffer.alloc(${trailingBytes}, 0x79),
      ]) {
        await new Promise((resolve, reject) => {
          process.stderr.write(chunk, (error) =>
            error ? reject(error) : resolve(),
          );
        });
      }
      process.exitCode = 1;
    `);

    expect(result).toMatchObject({
      healthy: false,
      diagnostics: {
        stderr: "x".repeat(prefixBytes),
        stderr_bytes: prefixBytes + 3 + trailingBytes,
        stderr_truncated: true,
      },
    });
  });

  it("preserves replacement decoding for malformed UTF-8 within an untruncated stream", async () => {
    const result = await runNoisyDoctorChild(`
      await new Promise((resolve, reject) => {
        process.stderr.write(Buffer.from([0xff]), (error) =>
          error ? reject(error) : resolve(),
        );
      });
      process.exitCode = 1;
    `);

    expect(result.diagnostics).toEqual({
      stderr: "�",
      stderr_bytes: 1,
      stderr_truncated: false,
    });
  });

  it("applies the configured startup deadline and kills the child", async () => {
    const root = await createTestTempDirectory("rea-mcp-doctor-");
    const pidPath = join(root, "pid");
    useFakeTimeouts();
    const pending = runCachedMcpDoctor({
      command: process.execPath,
      args: [resolve("tests/fixtures/mcpDoctorHang.mjs")],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        REA_MCP_DOCTOR_PID_PATH: pidPath,
        REA_MCP_DOCTOR_DEADLINE_MS: "60000",
      },
    });
    const pid = await waitFor(async () => {
      const value = Number.parseInt(await readFile(pidPath, "utf8"), 10);
      expect(Number.isSafeInteger(value) && value > 0).toBe(true);
      return value;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waitFor(() => pending);
    vi.useRealTimers();
    expect(result.healthy).toBe(false);
    expectDoctorDeadline(result.checks[0]?.detail, 60_000);
    expect(result.checks[0]?.detail).not.toContain("REA_MCP_STARTUP");
    await expect(waitForExit(pid)).resolves.toBeUndefined();
  });
});

describe("production MCP doctor child ownership", () => {
  it("omits inherited target selection using the host's environment key identity", async () => {
    const result = await runNoisyDoctorChild(
      `process.stderr.write(JSON.stringify({
        pathPresent: process.env.HOPPER_TARGET_PATH !== undefined,
        kindPresent: process.env.HOPPER_TARGET_KIND !== undefined,
        loaderArgsPresent: process.env.HOPPER_LOADER_ARGS_JSON !== undefined,
        caseAliasPresent: process.env.hopper_target_kind !== undefined,
        callerSetting: process.env.REA_MCP_DOCTOR_FIXTURE_SENTINEL,
      }));`,
      {
        HOPPER_TARGET_PATH: "/fixture/ambient-target",
        HOPPER_TARGET_KIND: "database",
        HOPPER_LOADER_ARGS_JSON: '["fixture-loader"]',
        hopper_target_kind: "caller-case-alias",
        REA_MCP_DOCTOR_FIXTURE_SENTINEL: "preserved",
      },
    );
    expect(result.healthy).toBe(false);
    expect(JSON.parse(result.diagnostics.stderr)).toEqual({
      pathPresent: false,
      kindPresent: false,
      loaderArgsPresent: false,
      caseAliasPresent: process.platform !== "win32",
      callerSetting: "preserved",
    });
  });

  it.each([
    ["in the launcher's process group", "0"],
    ["in its own session", "1"],
  ])(
    "stops a descendant %s that outlives the launcher",
    async (_case, detached) => {
      const root = await createTestTempDirectory("rea-mcp-doctor-descendant-");
      const pidPath = join(root, "pids.json");
      useFakeTimeouts();
      const pending = runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("tests/fixtures/mcpDoctorForkDescendant.mjs")],
        cwd: process.cwd(),
        environment: {
          ...process.env,
          REA_MCP_DOCTOR_PID_PATH: pidPath,
          REA_MCP_DOCTOR_DESCENDANT_DETACHED: detached,
          REA_MCP_DOCTOR_DEADLINE_MS: "60000",
        },
      });
      const pids = await waitFor(async () => {
        const value = JSON.parse(await readFile(pidPath, "utf8")) as {
          launcher: number;
          descendant: number;
        };
        expect(Number.isSafeInteger(value.descendant)).toBe(true);
        return value;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await waitFor(() => pending);
      vi.useRealTimers();
      expect(result.healthy).toBe(false);
      expect(result.checks.map(({ name }) => name)).toEqual(["transport"]);
      expectDoctorDeadline(result.checks[0]?.detail, 60_000);
      await expect(waitForExit(pids.descendant)).resolves.toBeUndefined();
    },
  );
});

describe("production MCP doctor request-flow deadline", () => {
  it("names the applied deadline when binary_session exceeds it after the catalog", async () => {
    const root = await createTestTempDirectory("rea-mcp-doctor-session-");
    const readyPath = join(root, "ready");
    useFakeTimeouts();
    const pending = runCachedMcpDoctor({
      command: process.execPath,
      args: [resolve("tests/fixtures/mcpStartupProbeChild.mjs")],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        REA_MCP_PROBE_MODE: "hang-on-call",
        REA_MCP_PROBE_READY_PATH: readyPath,
        REA_MCP_DOCTOR_DEADLINE_MS: "60000",
      },
    });
    await waitFor(async () => {
      await readFile(readyPath, "utf8");
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waitFor(() => pending);
    vi.useRealTimers();
    expect(result.server).not.toBeNull();
    const requestFlow = result.checks.find(
      (check) => check.name === "request-flow",
    );
    expect(requestFlow?.ok).toBe(false);
    expectDoctorDeadline(requestFlow?.detail, 60_000);
    expect(requestFlow?.detail).not.toContain("REA_MCP_STARTUP");
  });

  it.each([
    [
      "refuse-list",
      "transport",
      "Request timed out while reading a remote fixture",
    ],
    [
      "refuse-call",
      "request-flow",
      "Maximum total timeout exceeded in a remote operation",
    ],
    ["refuse-call", "request-flow", "Production MCP doctor deadline expired"],
  ] as const)(
    "keeps initialization evidence when %s reports %s: %s",
    async (mode, failedCheck, message) => {
      const result = await runCachedMcpDoctor({
        command: process.execPath,
        args: [resolve("tests/fixtures/mcpStartupProbeChild.mjs")],
        cwd: process.cwd(),
        environment: {
          ...process.env,
          REA_MCP_PROBE_MODE: mode,
          REA_MCP_PROBE_ERROR_MESSAGE: message,
          REA_MCP_DOCTOR_DEADLINE_MS: "5000",
        },
      });
      expect(result.server).toEqual({
        name: "probe-fixture",
        version: "1",
        protocol_version: expect.any(String),
      });
      expect(result.checks).toContainEqual({
        name: "initialize",
        ok: false,
        detail: `probe-fixture@1; protocol=${result.server?.protocol_version}`,
      });
      const refusal = result.checks.find(({ name }) => name === failedCheck);
      expect(refusal?.ok).toBe(false);
      expect(refusal?.detail).toContain(message);
      expect(refusal?.detail).not.toContain("REA_MCP_DOCTOR_DEADLINE_MS");
    },
  );

  it("refuses an invalid phase budget before starting a child", async () => {
    const result = await runCachedMcpDoctor({
      command: process.execPath,
      args: ["definitely-missing-mcp-doctor-child.mjs"],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        REA_MCP_INITIALIZE_BUDGET_MS: "0",
        REA_MCP_DOCTOR_DEADLINE_MS: "0",
      },
    });
    expect(result.healthy).toBe(false);
    expect(result.server).toBeNull();
    expect(result.checks.map(({ name }) => name)).toEqual([
      "REA_MCP_INITIALIZE_BUDGET_MS",
      "REA_MCP_DOCTOR_DEADLINE_MS",
    ]);
    const budgetRange = `from ${String(MCP_PHASE_BUDGET_FLOOR_MS)} to ${String(MAX_NODE_TIMER_DELAY_MS)} ms`;
    expect(result.checks[0]?.detail).toContain("REA_MCP_INITIALIZE_BUDGET_MS");
    expect(result.checks[0]?.detail).toContain(budgetRange);
    expect(result.checks[1]?.detail).toContain("REA_MCP_DOCTOR_DEADLINE_MS");
    expect(result.checks[1]?.detail).toContain(budgetRange);
  });
});

const runNoisyDoctorChild = async (
  body: string,
  environment: NodeJS.ProcessEnv = {},
) => {
  const root = await createTestTempDirectory("rea-mcp-doctor-stderr-");
  const scriptPath = join(root, "noisy.mjs");
  await writeFile(scriptPath, body);
  return runCachedMcpDoctor({
    command: process.execPath,
    args: [scriptPath],
    cwd: root,
    environment: {
      ...process.env,
      REA_MCP_DOCTOR_DEADLINE_MS: "5000",
      ...environment,
    },
  });
};

const waitForExit = async (pid: number): Promise<void> => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await processHasStopped(pid)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`MCP doctor fixture process ${String(pid)} remained alive`);
};
