import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import pino from "pino";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { cleanupStoppedTraversal } from "../../../src/application/CallRelationshipTraversal.js";
import { runDirectAnalysis } from "../../../src/application/DirectAnalysis.js";
import type { DirectAnalysisDependencies } from "../../../src/application/DirectAnalysisDependencies.js";
import { registerCoreBinaryCommands } from "../../../src/cli/coreBinaryCommands.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { AnalysisCapabilityUnavailableError } from "../../../src/domain/analysisErrorCore.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { REA_WORKFLOW_PROVIDER } from "../../../src/domain/investigationProviders.js";
import type { RelationshipCoverage } from "../../../src/domain/relationshipCoverage.js";
import { err, ok } from "../../../src/domain/result.js";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisProvider,
} from "../../../src/ports/AnalysisProvider.js";
import { createFixtureProviderIdentity } from "../../fixtures/analysisExecution.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { minimalMachoImage } from "../../fixtures/nativeHeaders.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createCliShell } from "../../../src/cli/cliShell.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const providerIdentity = createFixtureProviderIdentity();
const effects = {
  mutatesArtifact: false,
  launchesProcess: false,
  mayShowUi: false,
  mayAccessNetwork: false,
  mayWriteFilesystem: false,
  changesPermissions: false,
  requiresRoot: false,
};

type RelationshipReply =
  | {
      readonly related: readonly string[];
      readonly coverage?: RelationshipCoverage;
      readonly limitations?: readonly string[];
    }
  | AnalysisError;

interface CallPathFixtureOptions {
  readonly symbols?: Readonly<Record<string, string>>;
  readonly callees?: Readonly<Record<string, RelationshipReply>>;
  readonly callers?: Readonly<Record<string, RelationshipReply>>;
  readonly agentResultBudgetBytes?: number;
  readonly cachePolicy?: "snapshot" | "live";
  readonly close?: AnalysisClient["close"];
}

const COMPLETE_COVERAGE: RelationshipCoverage = {
  status: "complete",
  discovery: {
    callers: { status: "complete" },
    callees: { status: "complete" },
  },
};

const cliFailureSchema = z.object({
  code: z.string(),
  details: z
    .object({
      resources: z.array(z.string()).optional(),
      partial_observation: z.unknown().optional(),
    })
    .loose(),
});

/** One-shot CLI harness backed by a simulated static call-relationship provider. */
const createCallPathCli = async (options: CallPathFixtureOptions) => {
  const directory = await createTestTempDirectory("rea-call-path-cli-");
  const targetPath = join(directory, "fixture.macho");
  await writeFile(targetPath, minimalMachoImage(64));
  const reads: string[] = [];
  const cachePolicy = options.cachePolicy ?? "live";
  const provider: AnalysisProvider = {
    identity: () => providerIdentity,
    capabilities: () =>
      (
        ["procedure_address", "procedure_callees", "procedure_callers"] as const
      ).map((operation) => ({
        provider: providerIdentity,
        operation,
        available: true,
        reason: null,
        cachePolicy,
        limitations: [],
        effects,
      })),
    resolveAnalysisProfile: async () =>
      ok({
        profile: createAnalysisProfile(providerIdentity, { fixture: true }),
      }),
    createClient: () => ({
      execute: async (operation, parameters) => {
        if (operation === "health")
          return ok(createAnalysisExecution(null, providerIdentity));
        const procedure = String(parameters.procedure);
        if (operation === "procedure_address") {
          reads.push(`${operation}:${procedure}`);
          return ok(
            createAnalysisExecution(
              options.symbols?.[procedure] ?? procedure,
              providerIdentity,
            ),
          );
        }
        if (
          operation === "procedure_callees" ||
          operation === "procedure_callers"
        ) {
          reads.push(`${operation}:${procedure}`);
          const table =
            operation === "procedure_callees"
              ? options.callees
              : options.callers;
          const reply = table?.[procedure] ?? {
            related: [],
            coverage: COMPLETE_COVERAGE,
          };
          if (reply instanceof AnalysisError) return err(reply);
          return ok(
            createAnalysisExecution([...reply.related], providerIdentity, {
              ...(reply.coverage === undefined
                ? {}
                : { relationshipCoverage: reply.coverage }),
              ...(reply.limitations === undefined
                ? {}
                : { limitations: reply.limitations }),
            }),
          );
        }
        return err(
          new AnalysisCapabilityUnavailableError(
            providerIdentity.id,
            operation,
            `Unexpected operation: ${operation}`,
          ),
        );
      },
      close: options.close ?? (async () => ok(null)),
    }),
  };
  const createSession = () => createTestBinarySession(provider);
  const dependencies: DirectAnalysisDependencies = {
    readConfiguration: () => parseConfig({}),
    createBinarySession: createSession,
    createNativeDispatchBinarySession: createSession,
    createArtifactBinarySession: createSession,
    createNativeBinarySession: createSession,
    createManagedBinarySession: createSession,
  };
  const cli = createCliShell({
    selectedEnvironment: {
      HOME: directory,
      USERPROFILE: directory,
      XDG_CACHE_HOME: directory,
      NO_UPDATE_NOTIFIER: "1",
      ...(options.agentResultBudgetBytes === undefined
        ? {}
        : {
            REA_AGENT_RESULT_BUDGET_BYTES: String(
              options.agentResultBudgetBytes,
            ),
          }),
    },
    registrations: [],
  });
  registerCoreBinaryCommands(
    cli,
    pino({ enabled: false }),
    (target, tool, arguments_, runOptions) =>
      runDirectAnalysis(dependencies, target, tool, arguments_, runOptions),
    {},
  );
  return {
    directory,
    targetPath,
    reads,
    // Existing graph-semantic cases explicitly request their complete records.
    run: async (args: readonly string[], defaultDelivery = false) => {
      const served = await serveInProcessCli(cli, [
        "trace-call-path",
        targetPath,
        ...args,
        ...(!defaultDelivery && !args.includes("--detail")
          ? ["--detail", "complete"]
          : []),
        "--json",
      ]);
      return {
        exitCode: served.exitCode,
        output: JSON.parse(served.stdout) as unknown,
      };
    },
  };
};

describe("rea trace-call-path CLI workflow", () => {
  it.each([
    {
      direction: "forward",
      args: ["_audit_0", "_audit_2"],
      expectedReads: [
        "procedure_address:_audit_0",
        "procedure_address:_audit_2",
        "procedure_callees:0x1000",
        "procedure_callees:0x2000",
      ],
      expectedEdges: [
        {
          source_address: "0x1000",
          target_address: "0x2000",
          discovery_depth: 1,
        },
        {
          source_address: "0x2000",
          target_address: "0x3000",
          discovery_depth: 2,
        },
      ],
      expectedPath: ["0x1000", "0x2000", "0x3000"],
    },
    {
      direction: "backward",
      args: ["_audit_2", "_audit_0", "--direction", "backward"],
      expectedReads: [
        "procedure_address:_audit_2",
        "procedure_address:_audit_0",
        "procedure_callers:0x3000",
        "procedure_callers:0x2000",
      ],
      expectedEdges: [
        {
          source_address: "0x2000",
          target_address: "0x3000",
          discovery_depth: 1,
        },
        {
          source_address: "0x1000",
          target_address: "0x2000",
          discovery_depth: 2,
        },
      ],
      expectedPath: ["0x3000", "0x2000", "0x1000"],
    },
  ] as const)(
    "traces a reached $direction call path and preserves workflow Evidence",
    async ({ direction, args, expectedReads, expectedEdges, expectedPath }) => {
      const fixture = await createCallPathCli({
        symbols: {
          _audit_0: "0x1000",
          _audit_1: "0x2000",
          _audit_2: "0x3000",
        },
        callees: {
          "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
          "0x2000": { related: ["0x3000"], coverage: COMPLETE_COVERAGE },
        },
        callers: {
          "0x3000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
          "0x2000": { related: ["0x1000"], coverage: COMPLETE_COVERAGE },
        },
      });
      const { exitCode, output } = await fixture.run(args);
      expect(exitCode).toBe(0);
      expect(fixture.reads).toEqual(expectedReads);
      const evidence = parseEvidence(output);
      expect(evidence).toMatchObject({
        operation: "trace_call_path",
        caller_input_path: fixture.targetPath,
        provider: REA_WORKFLOW_PROVIDER,
        confidence: "derived",
        normalized_result: {
          direction,
          goal_status: "reached",
          search_scope: {
            graph: "provider_observed_graph",
            discovery: "complete",
            observed_goal_status: "reached",
          },
          traversal_path: expectedPath,
          edges: expectedEdges,
          failures: [],
          truncated: false,
          residual_unknowns: [],
        },
      });
      expect(evidence.evidence_links.length).toBeGreaterThan(0);
    },
  );

  it("distinguishes complete not_reached from unknown discovery and partial coverage", async () => {
    const completeFixture = await createCallPathCli({
      symbols: { _audit_0: "0x1000", _unrelated: "0x9000" },
      callees: {
        "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
        "0x2000": { related: [], coverage: COMPLETE_COVERAGE },
      },
    });
    const complete = await completeFixture.run(["_audit_0", "_unrelated"]);
    expect(complete.exitCode).toBe(0);
    expect(parseEvidence(complete.output).normalized_result).toMatchObject({
      goal_status: "not_reached",
      search_scope: {
        discovery: "complete",
        observed_goal_status: "not_reached",
      },
      traversal_path: [],
      truncated: false,
      residual_unknowns: [],
    });

    const partialLimitation = "Computed call target at 0x1010 is unresolved.";
    const partialFixture = await createCallPathCli({
      symbols: { _audit_0: "0x1000", _unrelated: "0x9000" },
      callees: {
        "0x1000": {
          related: ["0x2000"],
          coverage: {
            status: "partial",
            limitations: [partialLimitation],
            limited_directions: ["callees"],
          },
        },
        "0x2000": { related: [], coverage: COMPLETE_COVERAGE },
      },
    });
    const partial = await partialFixture.run(["_audit_0", "_unrelated"]);
    expect(partial.exitCode).toBe(0);
    expect(parseEvidence(partial.output).normalized_result).toMatchObject({
      goal_status: "unknown",
      search_scope: {
        discovery: "unknown",
        observed_goal_status: "unknown",
      },
      traversal_path: [],
      truncated: true,
      residual_unknowns: [
        `Call relationships for 0x1000 are limited: ${partialLimitation}`,
      ],
    });

    const unknownDiscoveryFixture = await createCallPathCli({
      symbols: { _audit_0: "0x1000", _unrelated: "0x9000" },
      callees: {
        "0x1000": { related: [], coverage: { status: "complete" } },
      },
    });
    const unknownDiscovery = await unknownDiscoveryFixture.run([
      "_audit_0",
      "_unrelated",
    ]);
    expect(unknownDiscovery.exitCode).toBe(0);
    expect(
      parseEvidence(unknownDiscovery.output).normalized_result,
    ).toMatchObject({
      goal_status: "unknown",
      search_scope: {
        discovery: "unknown",
        observed_goal_status: "not_reached",
      },
      truncated: false,
      residual_unknowns: [],
    });
  });

  it("supports omitted goal and leading-dash Objective-C named selectors", async () => {
    const fixture = await createCallPathCli({
      symbols: {
        "-[AuditController start]": "0x1000",
        "-[AuditController finish]": "0x2000",
      },
      callees: {
        "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
        "0x2000": { related: [], coverage: COMPLETE_COVERAGE },
      },
    });
    const withoutGoal = await fixture.run(["--start=-[AuditController start]"]);
    expect(withoutGoal.exitCode).toBe(0);
    expect(parseEvidence(withoutGoal.output).normalized_result).toMatchObject({
      start: "0x1000",
      goal: null,
      goal_status: "not_requested",
      nodes: [
        { address: "0x1000", depth: 0 },
        { address: "0x2000", depth: 1 },
      ],
      traversal_path: [],
    });

    const withGoal = await fixture.run([
      "--start=-[AuditController start]",
      "--goal=-[AuditController finish]",
    ]);
    expect(withGoal.exitCode).toBe(0);
    expect(parseEvidence(withGoal.output).normalized_result).toMatchObject({
      start: "0x1000",
      goal: "0x2000",
      goal_status: "reached",
      traversal_path: ["0x1000", "0x2000"],
    });
  });

  it("enforces --max-depth and --max-nodes caller bounds with partial discovery", async () => {
    const callees: Readonly<Record<string, RelationshipReply>> = {
      "0x1000": { related: ["0x2000", "0x2100"], coverage: COMPLETE_COVERAGE },
      "0x2000": { related: ["0x3000"], coverage: COMPLETE_COVERAGE },
      "0x2100": { related: ["0x3100"], coverage: COMPLETE_COVERAGE },
      "0x3000": { related: ["0x4000"], coverage: COMPLETE_COVERAGE },
    };

    const depthFixture = await createCallPathCli({ callees });
    const depthBounded = await depthFixture.run([
      "0x1000",
      "0x3000",
      "--max-depth",
      "1",
    ]);
    expect(depthBounded.exitCode).toBe(0);
    const depthResult = parseEvidence(depthBounded.output)
      .normalized_result as {
      goal_status: string;
      truncated: boolean;
      search_scope: { discovery: string; observed_goal_status: string };
      residual_unknowns: string[];
    };
    expect(depthResult).toMatchObject({
      goal_status: "unknown",
      truncated: true,
      search_scope: { discovery: "partial", observed_goal_status: "unknown" },
    });
    expect(
      depthResult.residual_unknowns.some((line) =>
        line.includes("max_depth 1"),
      ),
    ).toBe(true);

    const nodesFixture = await createCallPathCli({ callees });
    const nodesBounded = await nodesFixture.run([
      "0x1000",
      "0x4000",
      "--max-nodes",
      "2",
    ]);
    expect(nodesBounded.exitCode).toBe(0);
    expect(nodesFixture.reads).toEqual([
      "procedure_address:0x1000",
      "procedure_address:0x4000",
      "procedure_callees:0x1000",
      "procedure_callees:0x2000",
    ]);
    const nodesResult = parseEvidence(nodesBounded.output)
      .normalized_result as {
      goal_status: string;
      truncated: boolean;
      search_scope: { discovery: string };
      residual_unknowns: string[];
    };
    expect(nodesResult).toMatchObject({
      goal_status: "unknown",
      truncated: true,
      search_scope: { discovery: "partial" },
    });
    expect(
      nodesResult.residual_unknowns.some((line) =>
        line.includes("max_nodes 2"),
      ),
    ).toBe(true);
  });

  it("stops on unconfirmed provider cleanup and preserves partial workflow Evidence", async () => {
    const cleanupFailure = new AnalysisCapabilityUnavailableError(
      providerIdentity.id,
      "procedure_callees",
      "controlled worker failure",
      {
        cleanup: {
          reason: "worker cleanup failed",
          resources: ["owned worker"],
        },
      },
    );
    const fixture = await createCallPathCli({
      callees: {
        "0x1000": {
          related: ["0x2000", "0x2100"],
          coverage: COMPLETE_COVERAGE,
        },
        "0x2000": cleanupFailure,
        "0x2100": { related: ["0x4000"], coverage: COMPLETE_COVERAGE },
      },
    });
    const { exitCode, output } = await fixture.run(["0x1000", "0x4000"]);
    expect(exitCode).not.toBe(0);
    expect(fixture.reads).toEqual([
      "procedure_address:0x1000",
      "procedure_address:0x4000",
      "procedure_callees:0x1000",
      "procedure_callees:0x2000",
    ]);
    const failed = cliFailureSchema.parse(output);
    expect(failed.code).toBe("cleanup_incomplete");
    expect(failed.details.resources).toEqual(["owned worker"]);
    const partial = parseEvidence(failed.details.partial_observation);
    expect(partial).toMatchObject({
      operation: "trace_call_path",
      caller_input_path: fixture.targetPath,
      normalized_result: {
        goal_status: "unknown",
        truncated: true,
        residual_unknowns: [cleanupStoppedTraversal("0x2000", 1)],
      },
    });
  });

  it("replays snapshot-eligible trace-call-path results from --snapshot without re-querying the provider", async () => {
    const fixture = await createCallPathCli({
      cachePolicy: "snapshot",
      callees: {
        "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
        "0x2000": { related: ["0x3000"], coverage: COMPLETE_COVERAGE },
      },
    });
    const snapshotPath = join(fixture.directory, "call-path-snapshot.json");
    const first = await fixture.run([
      "0x1000",
      "0x3000",
      "--snapshot",
      snapshotPath,
    ]);
    expect(first.exitCode).toBe(0);
    const readsAfterFirst = fixture.reads.length;
    expect(readsAfterFirst).toBeGreaterThan(0);

    const second = await fixture.run([
      "0x1000",
      "0x3000",
      "--snapshot",
      snapshotPath,
    ]);
    expect(second.exitCode).toBe(0);
    expect(fixture.reads).toHaveLength(readsAfterFirst);
    expect(second.output).toEqual(first.output);
  });

  it("rejects out-of-range bounds and unknown directions before opening the target", async () => {
    const fixture = await createCallPathCli({});
    for (const badArgs of [
      ["0x1000", "--max-nodes", "0"],
      ["0x1000", "--max-depth", "-1"],
      ["0x1000", "--direction", "sideways"],
    ]) {
      const { exitCode, output } = await fixture.run(badArgs);
      expect(exitCode, badArgs.join(" ")).not.toBe(0);
      expect(output, badArgs.join(" ")).toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    expect(fixture.reads).toEqual([]);
  });

  it("delivers a bounded summary with --detail summary and writes the complete Evidence bundle with --evidence_output", async () => {
    const fixture = await createCallPathCli({
      symbols: { _start: "0x1000", _goal: "0x3000" },
      callees: {
        "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
        "0x2000": { related: ["0x3000"], coverage: COMPLETE_COVERAGE },
      },
    });
    const evidencePath = join(fixture.directory, "call-path-evidence.json");
    const { exitCode, output } = await fixture.run([
      "_start",
      "_goal",
      "--detail",
      "summary",
      "--evidence_output",
      evidencePath,
    ]);
    expect(exitCode, JSON.stringify(output)).toBe(0);
    expect(output).toMatchObject({
      evidence_bundle: {
        path: evidencePath,
      },
      summary: {
        operation: "inspect_analysis_view",
        normalized_result: {
          kind: "summary",
          parent_operation: "trace_call_path",
          summary: {
            start: "0x1000",
            goal: "0x3000",
            direction: "forward",
            goal_status: "reached",
            nodes: 3,
            edges: 2,
            traversal_path_length: 3,
            failures: 0,
            nodes_visited: 3,
            unknowns: 0,
            truncated: false,
          },
        },
      },
    });
    const saved = JSON.parse(await readFile(evidencePath, "utf8")) as {
      readonly records?: readonly {
        readonly operation?: string;
        readonly normalized_result?: {
          readonly traversal_path?: readonly string[];
        };
      }[];
    };
    const record = saved.records?.find(
      ({ operation }) => operation === "trace_call_path",
    );
    expect(record?.normalized_result?.traversal_path).toEqual([
      "0x1000",
      "0x2000",
      "0x3000",
    ]);
  });
  it.each([{ goal: [] }, { goal: ["_goal"] }])(
    "defaults small unbounded graphs to retained summaries with goal %j",
    async ({ goal }) => {
      const fixture = await createCallPathCli({
        symbols: { _start: "0x1000", _goal: "0x3000" },
        callees: {
          "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
          "0x2000": { related: ["0x3000"], coverage: COMPLETE_COVERAGE },
        },
      });
      const reply = await fixture.run(["_start", ...goal], true);
      expect(reply.exitCode, JSON.stringify(reply.output)).toBe(0);
      expect(reply.output).not.toHaveProperty("delivery");
      const result = z
        .object({
          summary: z.object({
            normalized_result: z.object({
              parent_operation: z.literal("trace_call_path"),
              summary: z.object({ nodes: z.literal(3), edges: z.literal(2) }),
            }),
          }),
          evidence_bundle: z.object({ path: z.string() }),
        })
        .parse(reply.output);
      const bundle = JSON.parse(
        await readFile(result.evidence_bundle.path, "utf8"),
      ) as { records: unknown[] };
      const parent = bundle.records
        .map(parseEvidence)
        .find((evidence) => evidence.operation === "trace_call_path");
      expect(parent?.normalized_result).toMatchObject({
        nodes: [
          { address: "0x1000" },
          { address: "0x2000" },
          { address: "0x3000" },
        ],
        edges: [
          { source_address: "0x1000", target_address: "0x2000" },
          { source_address: "0x2000", target_address: "0x3000" },
        ],
        traversal_path: goal.length ? ["0x1000", "0x2000", "0x3000"] : [],
      });
    },
  );

  it.each([
    ["--max-depth", "0"],
    ["--max-nodes", "1"],
    ["--detail", "complete"],
  ])("keeps explicit controls %j complete", async (...args) => {
    const fixture = await createCallPathCli({});
    const reply = await fixture.run(["0x1000", ...args], true);
    expect(reply.exitCode, JSON.stringify(reply.output)).toBe(0);
    expect(reply.output).toMatchObject({ operation: "trace_call_path" });
    expect(reply.output).not.toHaveProperty("summary");
  });

  it("refuses unavailable retention before opening the target and gives a usable recovery", async () => {
    const fixture = await createCallPathCli({});
    const reply = await fixture.run(["0x1000", "--no-retain"], true);
    expect(reply.exitCode).not.toBe(0);
    expect(reply.output).toMatchObject({
      code: "capability_unavailable",
    });
    expect(JSON.stringify(reply.output)).toContain("--detail complete");
    expect(reply.output).not.toHaveProperty("summary");
    expect(reply.output).not.toHaveProperty("details.partial_observation");
    expect(fixture.reads).toEqual([]);
    const complete = await fixture.run(
      ["0x1000", "--no-retain", "--detail", "complete"],
      true,
    );
    expect(complete.exitCode).toBe(0);
  });
});

it.each([[], ["--no-retain"]])(
  "honors explicit output filtering with retention options %j",
  async (...retentionFlags) => {
    const fixture = await createCallPathCli({
      symbols: { _start: "0x1000", _goal: "0x3000" },
      callees: {
        "0x1000": { related: ["0x2000"], coverage: COMPLETE_COVERAGE },
        "0x2000": { related: ["0x3000"], coverage: COMPLETE_COVERAGE },
      },
    });
    const result = await fixture.run(
      [
        "_start",
        "_goal",
        ...retentionFlags,
        "--filter-output",
        "normalized_result.goal_status",
      ],
      true,
    );
    expect(result.exitCode, JSON.stringify(result.output)).toBe(0);
    expect(result.output).toEqual({
      normalized_result: { goal_status: "reached" },
    });
    expect(fixture.reads).toContain("procedure_callees:0x1000");
  },
);

it.each([false, true])(
  "withholds an oversized default summary after retaining its parent (explicit file=%s)",
  async (explicitFile) => {
    const limitations = Array.from(
      { length: 20 },
      (_, index) => String(index) + ":" + "c".repeat(220),
    );
    const fixture = await createCallPathCli({
      agentResultBudgetBytes: 4096,
      callees: {
        "0x1000": { related: [], coverage: COMPLETE_COVERAGE, limitations },
      },
    });
    const selectedPath = join(fixture.directory, "saved.json");
    const result = await fixture.run(
      [
        "0x1000",
        ...(explicitFile
          ? ["--no-retain", "--evidence_output", selectedPath]
          : []),
      ],
      true,
    );
    expect(result.exitCode, JSON.stringify(result.output)).toBe(0);
    expect(result.output).not.toHaveProperty("summary");
    expect(
      Buffer.byteLength(JSON.stringify(result.output)),
    ).toBeLessThanOrEqual(4096);
    const output = z
      .object({
        evidence_bundle: z.object({ path: z.string() }),
        delivery: z
          .object({
            evidence_id: z.string(),
            budget_bytes: z.literal(4096),
            note: z.string(),
          })
          .loose(),
      })
      .parse(result.output);
    expect(output.delivery.note).toContain("selected summary response");
    const bundle = JSON.parse(
      await readFile(output.evidence_bundle.path, "utf8"),
    ) as { records: unknown[] };
    const parent = bundle.records
      .map(parseEvidence)
      .find((evidence) => evidence.evidence_id === output.delivery.evidence_id);
    expect(parent?.operation).toBe("trace_call_path");
    expect(JSON.stringify(parent)).toContain(limitations[19]);
  },
);
