import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as v8 from "node:v8";

import { expect, it, vi } from "vitest";

import { normalizeKunaAddress } from "../../../../src/kuna/KunaAddress.js";
import {
  KunaCallGraphReader,
  parseKunaReferences,
} from "../../../../src/kuna/KunaReferenceFiles.js";

vi.mock("node:v8", { spy: true });

const input = "/snapshot/program";
// Fixture-only numeric placeholders preserve decimal u64 tokens in JSON text.
const wire = (value: unknown) =>
  JSON.stringify(value).replace(/"@(\d+)"/gu, "$1");
const node = (address: string, name: string) => ({
  address: `@${address}`,
  name,
  kind: "normal",
  hasIndirectCalls: false,
  forwardsTo: null,
  codeC: null,
  assembly: null,
  error: null,
});
const graph = () => ({
  schemaVersion: 4,
  binary: { sourcePath: input, functionCount: 3, edgeCount: 2 },
  functions: [
    node("9007199254740993", "caller"),
    node("18446744073709551615", "callee"),
    node("1", "jump-target"),
  ],
  edges: [
    {
      callerAddress: "@9007199254740993",
      calleeAddress: "@18446744073709551615",
      kind: "call",
      calleeOrder: 0,
    },
    {
      callerAddress: "@9007199254740993",
      calleeAddress: "@1",
      kind: "jump",
      calleeOrder: 1,
    },
  ],
});

/** Stream a graph through the reader in small pieces, as Kuna's stdout arrives. */
const parseKunaCallGraph = async (text: string, selected: string) => {
  const bytes = Buffer.from(text);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 7)
    chunks.push(bytes.subarray(offset, offset + 7));
  const reader = new KunaCallGraphReader();
  await pipeline(Readable.from(chunks), reader);
  return reader.finish(selected);
};

it("preserves u64 numeric tokens and excludes non-call edges", async () => {
  const result = await parseKunaCallGraph(wire(graph()), input);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect([...result.value.nodes.keys()]).toEqual([
    "0x20000000000001",
    "0xffffffffffffffff",
    "0x1",
  ]);
  expect(result.value.callees.get("0x20000000000001")).toEqual([
    "0xffffffffffffffff",
  ]);
  expect(result.value.callers.get("0xffffffffffffffff")).toEqual([
    "0x20000000000001",
  ]);
  expect(result.value.callers.has("0x1")).toBe(false);
});

it("keeps a forwarding instruction address separate from function identity", async () => {
  const value = graph();
  const result = await parseKunaCallGraph(
    wire({
      ...value,
      functions: value.functions.map((fn, index) =>
        index === 0 ? { ...fn, forwardsTo: "@9007199254741000" } : fn,
      ),
    }),
    input,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.nodes.get("0x20000000000001")?.forwardsTo).toBe(
    "0x20000000000008",
  );
  expect(result.value.nodes.has("0x20000000000008")).toBe(false);
  expect(result.value.callees.get("0x20000000000001")).toEqual([
    "0xffffffffffffffff",
  ]);
});

it.each([
  [
    "version",
    (value: ReturnType<typeof graph>) => {
      value.schemaVersion = 5;
    },
  ],
  [
    "count",
    (value: ReturnType<typeof graph>) => {
      value.binary.edgeCount = 1;
    },
  ],
  [
    "duplicate node",
    (value: ReturnType<typeof graph>) => {
      value.functions[1]!.address = value.functions[0]!.address;
    },
  ],
  [
    "unknown endpoint",
    (value: ReturnType<typeof graph>) => {
      value.edges[0]!.calleeAddress = "@2";
    },
  ],
  [
    "duplicate edge",
    (value: ReturnType<typeof graph>) => {
      value.edges[1]!.calleeAddress = value.edges[0]!.calleeAddress;
    },
  ],
  [
    "duplicate order",
    (value: ReturnType<typeof graph>) => {
      value.edges[1]!.calleeOrder = 0;
    },
  ],
  [
    "missing order",
    (value: ReturnType<typeof graph>) => {
      value.edges[1]!.calleeOrder = 2;
    },
  ],
  [
    "overflow",
    (value: ReturnType<typeof graph>) => {
      value.functions[0]!.address = "@18446744073709551616";
    },
  ],
] as const)(
  "rejects graph %s rather than returning an empty relationship set",
  async (_name, mutate) => {
    const value = graph();
    mutate(value);
    expect(await parseKunaCallGraph(wire(value), input)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError", operation: "kuna:call-graph" },
    });
  },
);

it("rejects unrequested bodies and a document for a different input", async () => {
  const value = graph();
  expect((await parseKunaCallGraph(wire(value), "/other/program")).ok).toBe(
    false,
  );
  const body = {
    ...value,
    functions: value.functions.map((fn) => ({
      ...fn,
      codeC: "must not be materialized as reference data",
    })),
  };
  expect(await parseKunaCallGraph(wire(body), input)).toMatchObject({
    ok: false,
    error: {
      reason: "row_must_be_null",
      diagnostics: { member: "functions", field: "codeC" },
    },
  });
});

it("admits the edge index while edges stream and refuses it under low headroom", async () => {
  const nodes = Array.from({ length: 300 }, (_, index) =>
    node(String(index + 1), `f${String(index)}`),
  );
  const edges = Array.from({ length: 3000 }, (_, index) => ({
    callerAddress: `@${String((index % 10) + 1)}`,
    calleeAddress: `@${String(Math.floor(index / 10) + 1)}`,
    kind: "call",
    calleeOrder: Math.floor(index / 10),
  }));
  const text = wire({
    schemaVersion: 4,
    binary: { sourcePath: input, functionCount: 300, edgeCount: 3000 },
    functions: nodes,
    edges,
  });
  expect(await parseKunaCallGraph(text, input)).toMatchObject({
    ok: true,
    value: { edgeCount: 3000 },
  });
  const heap = v8.getHeapStatistics();
  let samples = 0;
  // Headroom runs out after the node rows have been admitted.
  vi.mocked(v8.getHeapStatistics).mockImplementation(() => ({
    ...heap,
    total_available_size:
      (samples += 1) <= 2 ? heap.total_available_size : 1024,
  }));
  try {
    const refused = await parseKunaCallGraph(text, input);
    expect(refused).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        resource: "memory",
      },
    });
    if (refused.ok) return;
    const retained = (
      refused.error as unknown as {
        reportedLimits: { retained_rows: number };
      }
    ).reportedLimits.retained_rows;
    expect(retained).toBeGreaterThan(nodes.length);
    expect(retained).toBeLessThan(nodes.length + edges.length);
  } finally {
    vi.mocked(v8.getHeapStatistics).mockReset();
  }
});

it("skips fields it does not interpret, including nested parameters", async () => {
  const value = graph();
  const result = await parseKunaCallGraph(
    wire({
      ...value,
      binary: { ...value.binary, name: "program", analysisImageBase: 0 },
      functions: value.functions.map((fn) => ({
        ...fn,
        size: 16,
        parameters: [{ name: "a0", type: "int" }],
        signature: "int f(int a0)",
        isEntryPoint: false,
      })),
    }),
    input,
  );
  expect(result).toMatchObject({ ok: true, value: { edgeCount: 2 } });
});

const identity = (name: string, value: number) => ({
  name,
  address: `@${value}`,
  address_hex: `0x${value.toString(16)}`,
});
const row = (from: number, to: number) => ({
  address: `@${from}`,
  address_hex: `0x${from.toString(16)}`,
  from_address: `@${from}`,
  from_address_hex: `0x${from.toString(16)}`,
  to_address: `@${to}`,
  to_address_hex: `0x${to.toString(16)}`,
  kind: "call",
  from_function: identity("caller", 4096),
  to_function: null,
  instruction: "CALL",
});
const xrefs = () => ({
  binary: input,
  direction: "to",
  count: 3,
  target: { ...identity("callee", 8192), aliases: [identity("slot", 12288)] },
  xrefs: [row(4100, 8192), row(4100, 8192), row(4200, 12288)],
});

it("keeps exact endpoints, deduplicates sites and counts excluded forwarding aliases", () => {
  expect(parseKunaReferences(wire(xrefs()), input, "0x2000")).toMatchObject({
    ok: true,
    value: { addresses: ["0x1004"], rows: 3, excludedAliasRows: 1 },
  });
});

it("preserves pointer and walk coverage separately and rejects inconsistent pointer identity", () => {
  const pointer = {
    kind: "pointer",
    from_address: "@16384",
    from_address_hex: "0x4000",
    from_name: "slot",
    to_address: "@8192",
    to_address_hex: "0x2000",
    to_name: "callee",
    width: 8,
    source: "chained-fixups",
  };
  const source = {
    ...xrefs(),
    coverage: {
      decoded: true,
      section: "__TEXT,__text",
      code_section: true,
      executable: true,
      unwalked: [
        {
          name: "middle",
          address: "@20480",
          address_hex: "0x5000",
          section: "__TEXT,__const",
        },
      ],
      notes: ["middle was not walked"],
    },
    data_refs_coverage: "chained-fixups",
    data_refs_count: 1,
    data_refs: [pointer],
  };
  expect(parseKunaReferences(wire(source), input, "0x2000")).toMatchObject({
    ok: true,
    value: {
      addresses: ["0x1004", "0x4000"],
      pointerCoverage: "chained-fixups",
      pointers: [
        {
          from_address: "0x4000",
          to_address: "0x2000",
          source: "chained-fixups",
        },
      ],
      walkCoverage: { unwalked: [{ address: "0x5000" }] },
    },
  });
  pointer.to_address_hex = "0x2001";
  expect(parseKunaReferences(wire(source), input, "0x2000")).toMatchObject({
    ok: false,
    error: { code: "xref_endpoints" },
  });
});

it("counts pointer rows excluded because they target a forwarding alias", () => {
  const pointer = (from: number, to: number) => ({
    kind: "pointer",
    from_address: `@${from}`,
    from_address_hex: `0x${from.toString(16)}`,
    from_name: null,
    to_address: `@${to}`,
    to_address_hex: `0x${to.toString(16)}`,
    to_name: null,
    width: 8,
    source: "dynamic-relocations",
  });
  const source = {
    ...xrefs(),
    data_refs_coverage: "dynamic-relocations",
    data_refs_count: 2,
    data_refs: [pointer(16384, 8192), pointer(16392, 12288)],
  };
  expect(parseKunaReferences(wire(source), input, "0x2000")).toMatchObject({
    ok: true,
    value: {
      addresses: ["0x1004", "0x4000"],
      rows: 5,
      excludedAliasRows: 2,
      targetAliases: [{ name: "slot", address: "0x3000" }],
      storedPointers: [{ from_address: "0x4000", to_address: "0x2000" }],
      pointers: [
        { from_address: "0x4000", to_address: "0x2000" },
        { from_address: "0x4008", to_address: "0x3000" },
      ],
    },
  });
});

it("preserves full-width pointer and unwalked addresses without numeric rounding", () => {
  const source = {
    binary: input,
    direction: "to",
    count: 0,
    target: {
      name: null,
      address: "@18446744073709551615",
      address_hex: "0xffffffffffffffff",
      aliases: [],
    },
    xrefs: [],
    coverage: {
      decoded: false,
      section: null,
      code_section: null,
      executable: null,
      unwalked: [
        {
          name: "candidate",
          address: "@9007199254740993",
          address_hex: "0x20000000000001",
          section: ".text",
        },
      ],
      notes: [],
    },
    data_refs_coverage: "dynamic-relocations",
    data_refs_count: 1,
    data_refs: [
      {
        kind: "pointer",
        from_address: "@9007199254740995",
        from_address_hex: "0x20000000000003",
        from_name: null,
        to_address: "@18446744073709551615",
        to_address_hex: "0xffffffffffffffff",
        to_name: null,
        width: 8,
        source: "dynamic-relocations",
      },
    ],
  };
  expect(
    parseKunaReferences(wire(source), input, "0xffffffffffffffff"),
  ).toMatchObject({
    ok: true,
    value: {
      addresses: ["0x20000000000003"],
      rows: 1,
      excludedAliasRows: 0,
      pointers: [
        { from_address: "0x20000000000003", to_address: "0xffffffffffffffff" },
      ],
      walkCoverage: { unwalked: [{ address: "0x20000000000001" }] },
    },
  });
});

it("distinguishes unreported pointer coverage from an explicitly empty pointer list", () => {
  const source = xrefs();
  expect(parseKunaReferences(wire(source), input, "0x2000")).toMatchObject({
    ok: true,
    value: { pointerCoverage: null, pointers: null, walkCoverage: null },
  });
  expect(
    parseKunaReferences(
      wire({
        ...source,
        data_refs_coverage: "none",
        data_refs_count: 0,
        data_refs: [],
      }),
      input,
      "0x2000",
    ),
  ).toMatchObject({
    ok: true,
    value: { pointerCoverage: "none", pointers: [], walkCoverage: null },
  });
});

it("rejects partial or inconsistent pointer inventories rather than reporting them empty", () => {
  const source = xrefs();
  for (const fields of [
    { data_refs: [] },
    { data_refs_count: 0 },
    { data_refs_count: 1, data_refs: [] },
  ]) {
    expect(
      parseKunaReferences(wire({ ...source, ...fields }), input, "0x2000"),
    ).toEqual({
      ok: false,
      error: { code: "xref_count" },
    });
  }
});

it("preserves unknown coverage for an address outside known sections", () => {
  const source = {
    ...xrefs(),
    coverage: {
      decoded: false,
      section: null,
      code_section: null,
      executable: null,
      unwalked: [],
      notes: [],
    },
  };
  expect(parseKunaReferences(wire(source), input, "0x2000")).toMatchObject({
    ok: true,
    value: {
      walkCoverage: { section: null, code_section: null, executable: null },
    },
  });
});

it.each([
  [
    "count",
    (value: ReturnType<typeof xrefs>) => {
      value.count = 2;
    },
  ],
  [
    "target",
    (value: ReturnType<typeof xrefs>) => {
      value.target.address = "@8193";
    },
  ],
  [
    "unadvertised alias",
    (value: ReturnType<typeof xrefs>) => {
      value.target.aliases = [];
    },
  ],
  [
    "numeric/hex mismatch",
    (value: ReturnType<typeof xrefs>) => {
      value.xrefs[0]!.from_address_hex = "0x1005";
    },
  ],
] as const)(
  "rejects xref %s without inventing absent references",
  (_name, mutate) => {
    const value = xrefs();
    mutate(value);
    expect(parseKunaReferences(wire(value), input, "0x2000").ok).toBe(false);
  },
);

it.each([
  ["not-an-address", "invalid_address"],
  ["@18446744073709551616", "address_exceeds_u64"],
] as const)(
  "keeps the failed address field for incoming reference %s",
  (token, code) => {
    const value = xrefs();
    value.xrefs[0]!.from_address = token;
    expect(parseKunaReferences(wire(value), input, "0x2000")).toEqual({
      ok: false,
      error: { code, field: "from_address" },
    });
  },
);

it("bounds u64 input parsing before BigInt allocation", () => {
  expect(normalizeKunaAddress(`0X${"0".repeat(1000)}ABC`)).toBe("0xabc");
  expect(normalizeKunaAddress("0xffffffffffffffff")).toBe("0xffffffffffffffff");
  expect(normalizeKunaAddress("0x10000000000000000")).toBeUndefined();
  expect(normalizeKunaAddress("caller")).toBeUndefined();
});

it("accepts out-of-order calleeOrder sequences and rejects gaps or fast-path row fallback errors", async () => {
  const reordered = graph();
  reordered.edges[0]!.calleeOrder = 1;
  reordered.edges[1]!.calleeOrder = 0;
  expect(await parseKunaCallGraph(wire(reordered), input)).toMatchObject({
    ok: true,
    value: { edgeCount: 2 },
  });
  const gapped = graph();
  gapped.edges[0]!.calleeOrder = 2;
  gapped.edges[1]!.calleeOrder = 0;
  expect(await parseKunaCallGraph(wire(gapped), input)).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisOutputError",
      reason: "graph callee orders are incomplete",
    },
  });
  const badEdge = graph();
  badEdge.edges[0]!.kind = "invalid";
  expect(await parseKunaCallGraph(wire(badEdge), input)).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisOutputError",
      diagnostics: { code: "row_field", member: "graph edge", field: "kind" },
    },
  });
});

it("keeps arm64 direct BL normalization while skipping non-BL instructions and rejecting malformed xref rows", () => {
  const doc = xrefs();
  doc.xrefs[0]!.instruction = "bl\t0X002000";
  doc.xrefs[1]!.instruction = "blx 0x2000";
  const parsed = parseKunaReferences(wire(doc), input, "0x2000");
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      arm64DirectCalls: [
        {
          from_address: "0x1004",
          caller_address: "0x1000",
          to_address: "0x2000",
          instruction: "bl\t0X002000",
        },
      ],
    },
  });
  const malformed = xrefs();
  malformed.xrefs[0]!.address_hex = "0x01";
  expect(parseKunaReferences(wire(malformed), input, "0x2000")).toEqual({
    ok: false,
    error: { code: expect.any(String) },
  });
});

it("retains only exact inbound observations while preserving the legacy address projection", () => {
  const doc = xrefs();
  doc.xrefs[0] = { ...doc.xrefs[0]!, kind: "read" };
  doc.xrefs[1] = { ...doc.xrefs[1]!, kind: "write" };
  const result = parseKunaReferences(wire(doc), input, "0x2000");
  expect(result).toMatchObject({
    ok: true,
    value: {
      direction: "to",
      target: "0x2000",
      addresses: ["0x1004"],
      excludedAliasRows: 1,
      instructionReferences: [
        { from_address: "0x1004", to_address: "0x2000", kind: "read" },
        { from_address: "0x1004", to_address: "0x2000", kind: "write" },
      ],
    },
  });
});

it("keeps the outbound endpoint, coarse kind and nullable provider attribution", () => {
  const names = ["call", "jump", "data", "read", "write"];
  const doc = {
    ...xrefs(),
    direction: "from",
    target: { ...identity("source", 4096), aliases: [] },
    count: names.length,
    xrefs: names.map((kind, i) => ({
      ...row(4096 + i, 8192),
      kind,
      address: "@8192",
      address_hex: "0x2000",
      from_function: i === 4 ? null : identity("source", 4096),
    })),
  };
  const result = parseKunaReferences(wire(doc), input, "0x1000", "from");
  if (!result.ok) throw new Error(result.error.code);
  expect(result.value.instructionReferences).toEqual(
    names.map((kind, i) => ({
      kind,
      from_address: `0x${(4096 + i).toString(16)}`,
      to_address: "0x2000",
      from_function: i === 4 ? null : { name: "source", address: "0x1000" },
      to_function: null,
    })),
  );
  expect(parseKunaReferences(wire(doc), input, "0x1000", "to")).toMatchObject({
    ok: false,
    error: { code: "xref_identity" },
  });
  doc.xrefs[1]!.from_function = identity("different", 12288);
  expect(parseKunaReferences(wire(doc), input, "0x1000", "from")).toMatchObject(
    {
      ok: false,
      error: { code: "xref_target" },
    },
  );
});

it("keeps outbound relocation slots distinct from instruction references", () => {
  const doc = {
    ...xrefs(),
    direction: "from",
    target: { ...identity("table", 4096), aliases: [] },
    count: 0,
    xrefs: [],
    data_refs_coverage: "partial",
    data_refs_reason: "some relocation records were unavailable",
    data_refs_count: 2,
    data_refs: [4096, 4104].map((slot, i) => ({
      kind: "pointer",
      from_address: `@${slot}`,
      from_address_hex: `0x${slot.toString(16)}`,
      from_name: "table",
      to_address: `@${8192 + i}`,
      to_address_hex: `0x${(8192 + i).toString(16)}`,
      to_name: null,
      width: 8,
      source: "dynamic-relocations",
    })),
  };
  expect(parseKunaReferences(wire(doc), input, "0x1000", "from")).toMatchObject(
    {
      ok: true,
      value: {
        instructionReferences: [],
        pointerCoverage: "partial",
        pointerCoverageReason: "some relocation records were unavailable",
        storedPointers: [
          {
            from_address: "0x1000",
            to_address: "0x2000",
            width: 8,
            source: "dynamic-relocations",
          },
          {
            from_address: "0x1008",
            to_address: "0x2001",
            width: 8,
            source: "dynamic-relocations",
          },
        ],
      },
    },
  );
  doc.data_refs[0]!.from_address = "@4095";
  doc.data_refs[0]!.from_address_hex = "0xfff";
  expect(parseKunaReferences(wire(doc), input, "0x1000", "from")).toMatchObject(
    {
      ok: false,
      error: { code: "xref_target" },
    },
  );
});
