import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { combineFunctionRelationshipCoverage } from "../../dist/domain/functionCallCoverage.js";

const entries = async (path) => {
  try {
    return (await readdir(path)).sort();
  } catch (cause) {
    if (cause.code === "ENOENT") return [];
    throw cause;
  }
};

/** Verify selected public reference answers without requesting source text. */
export const verifyKunaReferences = async ({
  call,
  cacheRoot,
  name,
  address,
  expectedCaller,
  nativeIncoming,
  verifyNamedTrace = false,
  minimumTraceReferences = 1,
}) => {
  const before = await Promise.all([
    entries(join(cacheRoot, "projects")),
    entries(join(cacheRoot, "staging")),
  ]);
  const callers = await call("procedure_callers", {
    detail: "complete",
    procedure: address,
  });
  const callees = await call("procedure_callees", {
    detail: "complete",
    procedure: address,
  });
  const incoming = await call("xrefs", { address });
  for (const [label, result] of [
    ["callers", callers],
    ["callees", callees],
    ["xrefs", incoming],
  ]) {
    assert.ok(
      Array.isArray(result.value),
      `${name} ${label} omitted its address list`,
    );
    assert.equal(
      new Set(result.value).size,
      result.value.length,
      `${label} repeats an address`,
    );
    assert.ok(
      result.value.every((value) =>
        /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/u.test(value),
      ),
      `${label} returned a noncanonical u64 address`,
    );
    assert.equal(result.structured.provider.id, "kuna");
    const source = result.structured.raw_result.references;
    assert.match(source.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(source.bytes > 0);
  }
  let composed;
  if (expectedCaller !== undefined) {
    assert.ok(
      callers.value.includes(expectedCaller),
      `${name} lost its source-owned caller`,
    );
    assert.ok(
      incoming.value.length > 0,
      `${name} lost its source-owned call site`,
    );
    assert.deepEqual(
      [...incoming.value].sort(),
      await nativeIncoming(address),
      `${name} incoming references differ from exact-target native sites`,
    );
    const graph = await call("get_call_graph", {
      detail: "complete",
      address: expectedCaller,
      direction: "forward",
    });
    assert.ok(graph.value.graph["0"][0].calls.includes(address));
    const path = await call("trace_call_path", {
      start: expectedCaller,
      goal: address,
      direction: "forward",
    });
    assert.equal(path.value.goal_status, "reached");
    let traceMs;
    if (verifyNamedTrace) {
      const trace = await call("trace_feature", {
        detail: "complete",
        query: name,
      });
      traceMs = trace.ms;
      assert.ok(
        trace.value.matches.some(
          (match) => match.type === "procedure" && match.address === address,
        ),
        `${name} was not retained in its feature trace`,
      );
      assert.ok(
        incoming.value.length >= minimumTraceReferences,
        `${name} fixture did not produce the expected incoming references`,
      );
      const references = trace.value.references.filter(
        (row) => row.target_address === address,
      );
      assert.deepEqual(
        references.map((row) => row.source_address).sort(),
        [...incoming.value].sort(),
        `${name} lost or duplicated an observed incoming reference`,
      );
      for (const reference of references) {
        assert.equal(reference.containing_procedure.status, "unavailable");
        assert.equal(reference.containing_procedure.provider_id, "kuna");
        assert.ok(
          trace.value.residual_unknowns.some((unknown) =>
            unknown.includes(reference.source_address),
          ),
        );
      }
      assert.equal(trace.value.truncated, false);
      const summary = await call("trace_feature", {
        query: name,
        detail: "summary",
      });
      assert.equal(
        summary.value.parent_evidence_id,
        trace.structured.evidence_id,
      );
      assert.equal(
        summary.value.summary.references,
        trace.value.references.length,
      );
      assert.equal(
        summary.value.summary.unknowns,
        trace.value.residual_unknowns.length,
      );
      for (const [collection, values] of [
        ["matches", trace.value.matches],
        ["references", trace.value.references],
        ["unknowns", trace.value.residual_unknowns],
      ]) {
        const view = await call("inspect_analysis_view", {
          source: {
            kind: "retained-evidence",
            evidence_id: trace.structured.evidence_id,
          },
          view: {
            kind: "native-feature-trace",
            collection,
            offset: 0,
            limit: 1,
          },
        });
        assert.equal(view.value.coverage.total, values.length);
        assert.deepEqual(
          view.value.items.rows.map(({ value }) => value),
          values.slice(0, 1),
        );
        assert.equal(view.value.items.collection, collection);
      }
    }
    composed = {
      graph_ms: graph.ms,
      path_ms: path.ms,
      ...(traceMs === undefined ? {} : { feature_trace_ms: traceMs }),
    };
  }
  assert.deepEqual(
    await Promise.all([
      entries(join(cacheRoot, "projects")),
      entries(join(cacheRoot, "staging")),
    ]),
    before,
    "A reference-only workflow started a C project export",
  );
  const repeated = await call("procedure_callees", {
    detail: "complete",
    procedure: address,
  });
  assert.deepEqual(repeated.value, callees.value);
  return {
    callers: callers.value.length,
    callees: callees.value.length,
    xrefs: incoming.value.length,
    first_graph_ms: callers.ms,
    warm_graph_ms: repeated.ms,
    xrefs_ms: incoming.ms,
    response_bytes: callers.bytes + callees.bytes + incoming.bytes,
    relationship_coverage: combineFunctionRelationshipCoverage(
      callers.structured.relationship_coverage,
      callees.structured.relationship_coverage,
    ),
    ...composed,
  };
};

/** Verify the bounded dossier against the named sites in the source-owned ELF. */
export const verifyKunaFunctionStructure = async ({ call, symbols }) => {
  const procedure = symbols.get("rea_structure");
  const callee = symbols.get("rea_target");
  const tail = symbols.get("rea_tail");
  const cell = symbols.get("rea_cell");
  const slot = symbols.get("rea_pointer_slot");
  for (const address of [procedure, callee, tail, cell, slot])
    assert.match(address, /^0x[0-9a-f]+$/u);
  const legacy = await call("analyze_function", {
    procedure,
    detail: "complete",
  });
  assert.equal(legacy.value.scoped_coverage, undefined);
  assert.deepEqual(legacy.value.basic_blocks, []);
  assert.deepEqual(legacy.value.incoming_references, []);
  const summary = await call("analyze_function", {
    procedure,
    include_structure: true,
    detail: "summary",
  });
  const page = async (facet, offset, limit) =>
    (
      await call("inspect_analysis_view", {
        source: {
          kind: "retained-evidence",
          evidence_id: summary.value.parent_evidence_id,
        },
        view: { kind: "native", facet, offset, limit },
      })
    ).value;
  const { value: full } = await call("analyze_function", {
    procedure,
    include_structure: true,
    detail: "complete",
  });
  for (const [facet, scope] of [
    ["cfg", "bounded-reachability"],
    ["incoming_references", "exact-target"],
    ["outgoing_references", "outgoing-selection"],
  ]) {
    const observed = full.scoped_coverage[facet];
    assert.equal(observed.scope, scope);
    assert.equal(observed.status, "partial");
    assert.match(observed.source.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(observed.source.bytes > 0);
    assert.deepEqual(summary.value.summary.scoped_coverage[facet], observed);
  }
  const flow = full.scoped_coverage.cfg;
  assert.equal(flow.window.start, procedure);
  assert.ok(BigInt(flow.window.end) > BigInt(procedure));
  const split = full.basic_blocks.find(
    ({ successor_edges }) =>
      successor_edges.some(({ kind }) => kind === "branch") &&
      successor_edges.some(({ kind }) => kind === "fallthrough"),
  );
  assert.ok(
    split,
    "A conditional branch must preserve both observed successor kinds",
  );
  for (const block of full.basic_blocks) {
    assert.ok(BigInt(block.start) < BigInt(block.end));
    assert.ok(BigInt(block.start) >= BigInt(flow.window.start));
    assert.ok(BigInt(block.end) <= BigInt(flow.window.end));
  }
  for (const [kind, target] of [
    ["call", callee],
    ["jump", tail],
    ["data", cell],
    ["read", cell],
    ["write", cell],
  ]) {
    const edge = full.outgoing_references.find(
      ({ classification, target_address }) =>
        classification?.kind === kind && target_address === target,
    );
    assert.ok(edge, `Missing ${kind} to ${target}`);
    assert.equal(edge.source_procedure?.address, procedure);
    assert.equal(edge.classification.width_bytes, undefined);
  }
  const first = await page("outgoing_references", 0, 1);
  assert.equal(first.coverage.next_offset, 1);
  assert.deepEqual(
    first.source_coverage,
    full.scoped_coverage.outgoing_references,
  );
  const rest = await page(
    "outgoing_references",
    1,
    full.outgoing_references.length,
  );
  assert.ok(rest.coverage.exhausted);
  assert.deepEqual([...first.item, ...rest.item], full.outgoing_references);
  const incoming = await call("analyze_function", {
    procedure: callee,
    include_structure: true,
    detail: "complete",
  });
  assert.ok(
    incoming.value.incoming_references.some(
      (edge) =>
        edge.source_address === slot &&
        edge.target_address === callee &&
        edge.classification?.kind === "pointer" &&
        edge.classification.width_bytes === 8 &&
        edge.classification.provenance === "dynamic-relocations",
    ),
    "Missing the fixture's relocation-backed pointer",
  );
  return {
    status: "passed",
    blocks: full.basic_blocks,
    outgoing: full.outgoing_references,
    cfg_coverage: flow,
    summary_response_bytes: summary.bytes,
    stored_pointer: { slot, target: callee, width_bytes: 8 },
  };
};
