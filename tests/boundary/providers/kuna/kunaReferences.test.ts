import { expect, it as test, onTestFinished } from "vitest";

import { executeFunctionAnalysisEvidence } from "../../../../src/application/FunctionAnalysisEvidence.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { EnhancedTools } from "../../../../src/application/EnhancedTools.js";
import { KunaQueryWork } from "../../../../src/kuna/KunaQueryWork.js";
import { KunaReferenceQueries } from "../../../../src/kuna/KunaReferenceQueries.js";
import { KunaRunSlots } from "../../../../src/kuna/KunaRunSlots.js";
import { KunaTargetCommands } from "../../../../src/kuna/KunaTargetCommands.js";
import {
  fakeKunaCalls,
  setFakeKunaBehavior,
  type FakeKunaBehavior,
} from "./fakeKuna.js";
import { inspectKunaInstallationOwned } from "./kunaResourceScope.js";
import {
  FUNCTIONS,
  run,
  session,
  unprovenCleanupLauncher,
} from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

it("preserves observed edges while qualifying undiscovered calls in both directions", async () => {
  const { open } = await session("rea-kuna-data-call-path-", {
    graphIndirectCalls: false,
    graphDataFunction: "parse",
  });
  const client = open();
  try {
    const tools = new EnhancedTools(client);
    const forward = await tools.executeValidated({
      name: "trace_call_path",
      input: { start: "main", goal: "0x2000", direction: "forward" },
    });
    if (!forward.ok) throw forward.error;
    expect(forward.value).toMatchObject({
      goal_status: "unknown",
      search_scope: {
        discovery: "partial",
        observed_goal_status: "not_reached",
      },
      relationship_coverage: {
        "0x1040": {
          status: "complete",
          discovery: { callees: { status: "partial" } },
        },
      },
      truncated: false,
    });
    const backward = await tools.executeValidated({
      name: "trace_call_path",
      input: { start: "0x2000", goal: "main", direction: "backward" },
    });
    if (!backward.ok) throw backward.error;
    expect(backward.value).toMatchObject({
      goal_status: "unknown",
      search_scope: {
        discovery: "unknown",
        observed_goal_status: "not_reached",
      },
    });
    const observed = await tools.executeValidated({
      name: "trace_call_path",
      input: { start: "main", goal: "parse", direction: "forward" },
    });
    if (!observed.ok) throw observed.error;
    expect(observed.value).toMatchObject({
      goal_status: "reached",
      traversal_path: ["0x1000", "0x1040"],
      search_scope: { discovery: "unknown", observed_goal_status: "reached" },
    });
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it("resolves graph-only imports as graph roots and path endpoints without exporting C", async () => {
  const { open, kuna } = await session("rea-kuna-graph-only-import-", {
    inventoryImports: false,
  });
  const client = open();
  try {
    expect((await run(client, "list_procedures")).result).not.toContainEqual(
      expect.objectContaining({ address: "0x2000" }),
    );
    const tools = new EnhancedTools(client);
    const graph = await tools.executeValidated({
      name: "get_call_graph",
      input: { address: "0x2000", direction: "backward" },
    });
    if (!graph.ok) throw graph.error;
    expect(graph.value).toMatchObject({
      graph: { "0": [{ address: "0x2000", calls: ["0x1040"] }] },
    });
    for (const [start, goal, direction] of [
      ["main", "0x2000", "forward"],
      ["0x2000", "main", "backward"],
    ] as const) {
      const path = await tools.executeValidated({
        name: "trace_call_path",
        input: { start, goal, direction },
      });
      if (!path.ok) throw path.error;
      expect(path.value).toMatchObject({ goal_status: "reached" });
    }
    expect(
      await client.execute("procedure_address", { procedure: "0x9999" }),
    ).toMatchObject({ ok: false });
    const calls = await fakeKunaCalls(kuna);
    expect(
      calls.filter(({ argv }) => argv[0] === "decompile-graph"),
    ).toHaveLength(1);
    expect(calls.some(({ argv }) => argv[0] === "decompile-project")).toBe(
      false,
    );
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it.each([
  {
    behavior: { graphIndirectCalls: false },
    procedure: "main",
    coverage: { status: "complete" },
    available: true,
  },
  {
    behavior: {},
    procedure: "main",
    coverage: {
      status: "partial",
      limited_directions: ["callers", "callees"],
    },
    available: true,
  },
  {
    behavior: {},
    procedure: "parse",
    coverage: { status: "partial", limited_directions: ["callers"] },
    available: true,
  },
  {
    behavior: { graph: "not-json" as const },
    procedure: "main",
    coverage: {
      status: "unknown",
      reason: expect.stringContaining("call graph cannot be used"),
    },
    available: false,
  },
])(
  "preserves dossier relationship coverage in application Evidence: $procedure $coverage.status",
  async ({ behavior, procedure, coverage, available }) => {
    const { open, target } = await session(
      "rea-kuna-dossier-coverage-",
      behavior,
    );
    const client = open();
    try {
      const answer = await executeFunctionAnalysisEvidence(
        client,
        { procedure },
        target,
      );
      if (!answer.ok) throw answer.error;
      expect(answer.value.relationship_coverage).toMatchObject(coverage);
      expect(answer.value.normalized_result).toMatchObject({
        facet_availability: { callers: { available }, callees: { available } },
      });
    } finally {
      expect(await client.close()).toEqual({ ok: true, value: null });
    }
  },
);

it("shares one body-free graph across both directions without exporting C", async () => {
  const { open, kuna } = await session("rea-kuna-calls-");
  const client = open();
  try {
    const [outgoing, incoming] = await Promise.all([
      run(client, "procedure_callees", { procedure: "main" }),
      run(client, "procedure_callers", { procedure: "parse" }),
    ]);
    expect(outgoing.result).toEqual(["0x1040"]);
    expect(incoming.result).toEqual(["0x1000"]);
    expect(outgoing.relationshipCoverage).toMatchObject({
      status: "partial",
      limited_directions: ["callees"],
    });
    expect(incoming.relationshipCoverage).toMatchObject({
      status: "partial",
      limited_directions: ["callers"],
    });
    expect(outgoing.rawResult).toMatchObject({
      references: {
        kind: "kuna-call-graph",
        schema_version: 4,
        functions: 4,
        edges: 3,
      },
    });
    expect(JSON.stringify(outgoing.rawResult)).not.toContain("codeC");
    expect(
      (await run(client, "procedure_callers", { procedure: "broken" })).result,
    ).toEqual([]);
    const commands = (await fakeKunaCalls(kuna)).map(({ argv }) => argv);
    expect(
      commands.filter((argv) => argv[0] === "decompile-graph"),
    ).toHaveLength(1);
    expect(
      commands.some(
        (argv) => argv[0] === "decompile-project" || argv[0] === "decompile",
      ),
    ).toBe(false);
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it("filters forwarding aliases and reuses exact-address xrefs without inventory or C", async () => {
  const { open, kuna } = await session("rea-kuna-xrefs-");
  const client = open();
  try {
    const first = await run(client, "xrefs", { address: "0x2000" });
    expect(first.result).toEqual(["0x1004"]);
    expect(first.rawResult).toMatchObject({
      references: {
        examined_rows: 2,
        excluded_alias_rows: 1,
        target: "0x2000",
      },
    });
    expect(
      (await run(client, "xrefs", { address: "0X00002000" })).result,
    ).toEqual(first.result);
    expect(
      (await fakeKunaCalls(kuna))
        .filter(({ argv }) => argv[0] !== "--version")
        .map(({ argv }) => argv[0]),
    ).toEqual(["xrefs"]);
  } finally {
    await client.close();
  }
});

it("distinguishes exact xrefs from recorded pointer rows to forwarding aliases", async () => {
  const { open } = await session("rea-kuna-pointer-alias-", {
    version: { stdout: "kuna 1.990\n" },
    pointerAliasReferences: true,
  });
  const client = open();
  try {
    const answer = await run(client, "xrefs", { address: "0x2000" });
    expect(answer.result).toEqual(["0x1004", "0x1100"]);
    expect(answer.rawResult).toMatchObject({
      references: {
        pointers: [{ to_address: "0x2000" }, { to_address: "0x3000" }],
      },
    });
    expect(answer.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("compare each row's to_address"),
      ]),
    );
  } finally {
    await client.close();
  }
});

it("resolves an xref procedure name without starting the project export", async () => {
  const { open, kuna } = await session("rea-kuna-named-xrefs-");
  const client = open();
  try {
    expect((await run(client, "xrefs", { address: "parse" })).result).toEqual([
      "0x1004",
    ]);
    expect(
      (await fakeKunaCalls(kuna)).some(
        ({ argv }) => argv[0] === "decompile-project",
      ),
    ).toBe(false);
  } finally {
    await client.close();
  }
});

it("bounds retained xref work and omits unused native instruction text", async () => {
  const { open, kuna } = await session("rea-kuna-xref-cache-cap-", {
    referencePadding: 9 * 1024 * 1024,
  });
  const client = open();
  try {
    for (const address of ["0x4000", "0x4001", "0x4000"]) {
      const answer = await run(client, "xrefs", { address });
      expect(answer.result).toEqual(["0x1004"]);
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(4096);
    }
    expect(
      (await fakeKunaCalls(kuna)).filter(({ argv }) => argv[0] === "xrefs"),
    ).toHaveLength(3);
  } finally {
    await client.close();
  }
});

it("caps distinct pending xrefs and cancels queued work without launching it", async () => {
  const { open, kuna } = await session("rea-kuna-xref-queue-cap-", {
    xrefs: "hang",
  });
  const client = open();
  const pending = Array.from({ length: 8 }, (_, index) =>
    client.execute("xrefs", { address: `0x${(0x4000 + index).toString(16)}` }),
  );
  try {
    await expect
      .poll(async () =>
        (await fakeKunaCalls(kuna)).some(({ argv }) => argv[0] === "xrefs"),
      )
      .toBe(true);
    expect(await client.execute("xrefs", { address: "0x5000" })).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisResourceConstraintError" },
    });
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
    for (const result of await Promise.all(pending))
      expect(result.ok).toBe(false);
  }
  expect(
    (await fakeKunaCalls(kuna)).filter(({ argv }) => argv[0] === "xrefs"),
  ).toHaveLength(1);
});

it("retries malformed xrefs without retaining an empty result", async () => {
  const { open, kuna } = await session("rea-kuna-bad-xrefs-", {
    xrefs: "not-json",
  });
  const client = open();
  try {
    expect(await client.execute("xrefs", { address: "0x3000" })).toMatchObject({
      ok: false,
      error: { _tag: "ProviderAdapterError" },
    });
    await setFakeKunaBehavior(kuna, { functions: FUNCTIONS });
    expect((await run(client, "xrefs", { address: "0x3000" })).result).toEqual([
      "0x1004",
    ]);
  } finally {
    await client.close();
  }
});

it.each(["not-json", "miscounted", "with-bodies"] as const)(
  "does not cache an unusable graph: %s",
  async (graph) => {
    const { open, kuna } = await session("rea-kuna-bad-graph-", { graph });
    const client = open();
    const operation = "procedure_callees";
    try {
      expect(
        await client.execute(operation, { procedure: "main" }),
      ).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisOutputError",
          operation,
          diagnostics: { producer_operation: "kuna:call-graph" },
          cause: expect.objectContaining({
            _tag: "AnalysisOutputError",
            operation: "kuna:call-graph",
          }),
        },
      });
      await setFakeKunaBehavior(kuna, { functions: FUNCTIONS });
      expect(
        (await run(client, operation, { procedure: "main" })).result,
      ).toEqual(["0x1040"]);
      expect(
        (await fakeKunaCalls(kuna)).filter(
          ({ argv }) => argv[0] === "decompile-graph",
        ),
      ).toHaveLength(2);
    } finally {
      await client.close();
    }
  },
);

it("lets one graph waiter cancel while another receives its relationships", async () => {
  const { open, kuna } = await session("rea-kuna-shared-calls-", {
    referenceDelayMs: 250,
  });
  const client = open();
  const controller = new AbortController();
  const first = client.execute(
    "procedure_callees",
    { procedure: "main" },
    { signal: controller.signal },
  );
  const second = run(client, "procedure_callers", { procedure: "parse" });
  try {
    await expect
      .poll(async () =>
        (await fakeKunaCalls(kuna)).some(
          ({ argv }) => argv[0] === "decompile-graph",
        ),
      )
      .toBe(true);
    controller.abort();
    expect(await first).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect((await second).result).toEqual(["0x1000"]);
    expect(
      (await fakeKunaCalls(kuna)).filter(
        ({ argv }) => argv[0] === "decompile-graph",
      ),
    ).toHaveLength(1);
  } finally {
    await Promise.allSettled([first, second]);
    await client.close();
  }
});

it("stops an abandoned graph and allows retry on the same session", async () => {
  const { open, kuna } = await session("rea-kuna-abandoned-calls-", {
    graph: "hang",
  });
  const client = open();
  const controller = new AbortController();
  const first = client.execute(
    "procedure_callees",
    { procedure: "main" },
    { signal: controller.signal },
  );
  try {
    await expect
      .poll(async () =>
        (await fakeKunaCalls(kuna)).some(
          ({ argv }) => argv[0] === "decompile-graph",
        ),
      )
      .toBe(true);
    controller.abort();
    expect(await first).toMatchObject({ ok: false });
    await setFakeKunaBehavior(kuna, { functions: FUNCTIONS });
    expect(
      (await run(client, "procedure_callees", { procedure: "main" })).result,
    ).toEqual(["0x1040"]);
  } finally {
    await client.close();
  }
});

it("close cancels a running graph and queued xref before releasing their input", async () => {
  const { open, kuna } = await session("rea-kuna-close-references-", {
    graph: "hang",
  });
  const client = open();
  const graph = client.execute("procedure_callees", { procedure: "main" });
  await expect
    .poll(async () =>
      (await fakeKunaCalls(kuna)).some(
        ({ argv }) => argv[0] === "decompile-graph",
      ),
    )
    .toBe(true);
  const xrefs = client.execute("xrefs", { address: "0x3000" });
  expect(await client.close()).toEqual({ ok: true, value: null });
  for (const result of await Promise.all([graph, xrefs]))
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
  expect(
    (await fakeKunaCalls(kuna)).some(({ argv }) => argv[0] === "xrefs"),
  ).toBe(false);
});

const referenceQueryFixture = async (
  behavior: FakeKunaBehavior,
  cleanup?: ReturnType<typeof unprovenCleanupLauncher>,
) => {
  const { kuna, cacheRoot, target } = await session(
    "rea-kuna-bidirectional-xrefs-",
    behavior,
  );
  const installed = await inspectKunaInstallationOwned({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: cacheRoot,
  });
  if (!installed.ok) throw new Error(installed.error.reason);
  const owner = new AbortController();
  const commands = new KunaTargetCommands(target, {
    signal: owner.signal,
    ...(cleanup === undefined ? {} : { launcher: cleanup.launcher }),
  });
  onTestFinished(async () => {
    owner.abort();
    cleanup?.release();
    expect(await commands.close()).toEqual({ ok: true, value: null });
  });
  const queries = new KunaReferenceQueries(
    new KunaQueryWork(commands, {
      signal: owner.signal,
      own: (promise) => promise,
      runSlots: new KunaRunSlots(1),
    }),
  );
  return {
    query: (signal?: AbortSignal) =>
      queries.functionReferences(installed.value, "0x2000", signal),
    directions: async () =>
      (await fakeKunaCalls(kuna))
        .filter(({ argv }) => argv[0] === "xrefs")
        .map(({ argv }) => argv[2]),
    retry: () => setFakeKunaBehavior(kuna, { functions: FUNCTIONS }),
    commands,
  };
};

it.each(["to", "from"] as const)(
  "keeps the successful direction when %s fails and retries only the failed direction",
  async (failed) => {
    const { query, directions, retry } = await referenceQueryFixture(
      failed === "to" ? { xrefs: "not-json" } : { outgoingXrefs: "not-json" },
    );
    const first = await query();
    const observed = {
      ok: true,
      value: { instructionReferences: [{ kind: "call" }] },
    };
    const refused = { ok: false, error: { _tag: "ProviderAdapterError" } };
    expect(first).toMatchObject({
      incoming: failed === "to" ? refused : observed,
      outgoing: failed === "from" ? refused : observed,
    });
    await retry();
    const retried = await query();
    expect(retried).toMatchObject({ incoming: observed, outgoing: observed });
    const successful = failed === "to" ? "outgoing" : "incoming";
    expect(retried[successful]).toEqual(first[successful]);
    expect(await directions()).toEqual(["--to", "--from", `--${failed}`]);
  },
);

it("preserves inbound observations when the outbound query is cancelled", async () => {
  const { query, directions, retry } = await referenceQueryFixture({
    outgoingXrefs: "hang",
  });
  const controller = new AbortController();
  const pending = query(controller.signal);
  try {
    await expect.poll(directions).toEqual(["--to", "--from"]);
  } finally {
    controller.abort();
  }
  const observed = await pending;
  expect(observed).toMatchObject({
    incoming: { ok: true, value: { direction: "to" } },
    outgoing: { ok: false, error: { _tag: "AnalysisCancelledError" } },
  });
  await retry();
  expect(await query()).toEqual(
    expect.objectContaining({
      incoming: observed.incoming,
      outgoing: expect.objectContaining({ ok: true }),
    }),
  );
  expect(await directions()).toEqual(["--to", "--from", "--from"]);
});

it("leaves outbound unattempted when inbound cleanup owns native admission", async () => {
  const cleanup = unprovenCleanupLauncher("xrefs");
  const { query, directions, commands } = await referenceQueryFixture(
    {},
    cleanup,
  );
  const result = await query(AbortSignal.timeout(3000));
  expect(result).toMatchObject({
    incoming: { ok: false, error: { cleanupIncomplete: true } },
  });
  expect(result).not.toHaveProperty("outgoing");
  expect(await directions()).toEqual(["--to"]);
  cleanup.release();
  expect(await commands.close()).toEqual({ ok: true, value: null });
});

it("retains the bounded flow dossier as Evidence when reference cleanup is unproven", async () => {
  const cleanup = unprovenCleanupLauncher("xrefs");
  const { open, kuna } = await session(
    "rea-kuna-structure-retained-cleanup-",
    { flow: "unresolved" },
    {},
    cleanup.launcher,
  );
  const client = open();
  try {
    const result = await client.execute("analyze_function", {
      procedure: "main",
      include_structure: true,
    });
    if (result.ok) throw new Error("Unconfirmed cleanup reported success");
    expect(result.error.cleanupIncomplete).toBe(true);
    const partial = parseEvidence(result.error.partialObservation);
    expect(partial.normalized_result).toMatchObject({
      basic_blocks: [{ successor_edges: [{ kind: "indirect", target: null }] }],
      scoped_coverage: {
        cfg: { status: "partial" },
        incoming_references: { status: "unknown" },
        outgoing_references: { status: "unknown" },
      },
    });
    expect(result.error.capturedOutput?.stdout).toContain('"direction":"to"');
    expect(partial.raw_result).not.toHaveProperty(
      "structure_sources.failures.incoming_references.details.captured_output",
    );
    expect(
      (await fakeKunaCalls(kuna))
        .filter(({ argv }) => argv[0] === "xrefs")
        .map(({ argv }) => argv[2]),
    ).toEqual(["--to"]);
  } finally {
    cleanup.release();
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it("keeps each concurrent dossier on its own error when graph cleanup is unproven", async () => {
  const cleanup = unprovenCleanupLauncher("decompile-graph");
  const { open, kuna } = await session(
    "rea-kuna-shared-dossier-failure-",
    { referenceDelayMs: 100 },
    {},
    cleanup.launcher,
  );
  const client = open();
  const requests = FUNCTIONS.slice(0, 2).map(({ name, addr }) => ({
    parameters: { procedure: name, include_structure: true },
    procedure: { name, address: addr },
  }));
  try {
    await run(client, "procedure_assembly", { procedure: "main" });
    const responses = await Promise.all(
      requests.map(({ parameters }) =>
        client.execute("analyze_function", parameters, {
          signal: AbortSignal.timeout(5000),
        }),
      ),
    );
    expect(
      (await fakeKunaCalls(kuna)).filter(
        ({ argv }) => argv[0] === "decompile-graph",
      ),
    ).toHaveLength(1);
    const failures = responses.map((response) => {
      if (response.ok)
        throw new Error("Unconfirmed graph cleanup reported success");
      expect(response.error).toMatchObject({
        cleanupIncomplete: true,
        diagnostics: { producer_operation: "kuna:call-graph" },
      });
      return response.error;
    });
    expect(failures[0]?.cause).toBe(failures[1]?.cause);
    expect(failures[0]?.cause).toHaveProperty("partialObservation", undefined);
    expect(failures[0]?.cleanupResources).toEqual(
      failures[1]?.cleanupResources,
    );
    const evidence = failures.map(({ partialObservation }) =>
      parseEvidence(partialObservation),
    );
    expect(
      evidence.map(({ parameters, normalized_result }) => ({
        parameters,
        normalized_result,
      })),
    ).toMatchObject(
      requests.map(({ parameters, procedure }) => ({
        parameters,
        normalized_result: { procedure, callers: [], callees: [] },
      })),
    );
    expect(new Set(evidence.map(({ evidence_id }) => evidence_id)).size).toBe(
      2,
    );
    cleanup.release();
    expect(await client.close()).toEqual({ ok: true, value: null });
    for (const failure of failures)
      expect(failure.cleanupIncomplete).toBe(false);
  } finally {
    cleanup.release();
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});
