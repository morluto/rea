import { expect, it } from "vitest";
import type { ErlangBeam } from "../domain/erlang/beam.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { projectView } from "../../tests/fixtures/projectAnalysisView.js";
import { erlangBeamChunksFixture, erlangBeamFixture } from "./Beam.fixture.js";
import { parseErlangBeamFromHandle } from "./BeamParser.js";
import { inspectErlangBeamInputSchema } from "../domain/erlang/beam.js";
import { projectAnalysisView } from "../domain/analysisView/analysisView.js";

const sha256 = "a".repeat(64);
const artifact = { path: "/fixtures/example.beam", sha256, bytes: 14400 };

const read = (imports: ErlangBeam["imports"]) => {
  const report: ErlangBeam = {
    artifact,
    form: {
      location: { offset: 0, bytes: artifact.bytes },
      size: artifact.bytes,
    },
    chunks: [],
    atoms: null,
    atom_encoding: "utf8",
    exports: null,
    imports,
    lambdas: null,
    code: null,
    module: "example",
    coverage: { status: "complete", examined_chunks: 0, atoms: 0 },
    limitations: [],
  };
  const result = projectAnalysisView(
    {
      evidenceId: `ev_${sha256}`,
      operation: "inspect_erlang_beam",
      predicateType: "fixture",
      normalizedResult: report,
      artifact,
      limitations: [],
    },
    {
      kind: "beam",
      collection: "imports",
      offset: 0,
      limit: 64,
    },
  );
  if (!result.ok) throw result.error;
  const view = result.value;
  if (view.kind !== "beam" || view.page.collection !== "imports")
    throw new Error("Expected a BEAM import page");
  return view;
};

it("keeps unavailable and decoded-empty BEAM tables distinct", () => {
  const missing = read(null);
  const empty = read([]);
  expect(missing.page.items).toEqual([]);
  expect(empty.page.items).toEqual([]);
  expect(missing.beam.counts.imports).toBeNull();
  expect(empty.beam.counts.imports).toBe(0);
  expect(missing.coverage.total).toBeNull();
  expect(empty.coverage.total).toBe(0);
});

const pagesOf = async (bytes: Buffer) => {
  const parsed = { ...artifact, sha256: sha256Hex(bytes), bytes: bytes.length };
  const report = await parseErlangBeamFromHandle(
    {
      sha256: parsed.sha256,
      size: bytes.length,
      prefix: bytes.subarray(0, 12),
      readRange: async (offset, length) =>
        bytes.subarray(offset, offset + length),
    },
    parsed,
    inspectErlangBeamInputSchema.parse({ path: parsed.path }),
  );
  return (view: object) =>
    projectView(
      {
        evidenceId: `ev_${sha256}`,
        operation: "inspect_erlang_beam",
        predicateType: "fixture",
        normalizedResult: report,
        artifact: parsed,
        limitations: [],
      },
      { kind: "beam", ...view },
    );
};

it("selects rows of each BEAM table by name, module, index and field", async () => {
  const module = erlangBeamFixture("views");
  const page = await pagesOf(module);
  const offset = module.indexOf("Code") + 8;
  const length = module.readUInt32BE(offset - 4);
  const codePayload = {
    bytes: length,
    location: { offset, bytes: length },
    sha256: sha256Hex(module.subarray(offset, offset + length)),
  };
  for (const [view, items] of [
    [
      { collection: "exports", indices: [0], fields: [] },
      [{ source_index: 0 }],
    ],
    [{ collection: "exports", indices: [], fields: [] }, []],
    [{ collection: "exports", names: [], fields: [] }, []],
    [{ collection: "exports", names: ["missing"], fields: [] }, []],
    [
      {
        collection: "exports",
        names: ["module_info"],
        indices: [0],
        fields: [],
      },
      [],
    ],
    [{ collection: "exports", offset: 999, fields: [] }, []],
    [
      {
        collection: "atoms",
        names: ["module_info"],
        fields: ["index", "name"],
      },
      [{ source_index: 1, index: 2, name: "module_info" }],
    ],
    [
      {
        collection: "imports",
        names: ["get_module_info"],
        modules: ["erlang"],
      },
      [
        {
          source_index: 0,
          module_index: 4,
          module: "erlang",
          function_index: 5,
          function: "get_module_info",
          arity: 1,
        },
      ],
    ],
    [{ collection: "imports", modules: [], fields: [] }, []],
    [
      { collection: "lambdas", fields: ["index", "old_unique"] },
      [{ source_index: 0, index: 0, old_unique: 42 }],
    ],
    [
      {
        collection: "lambdas",
        names: ["start"],
        fields: ["function", "arity", "old_unique"],
      },
      [{ source_index: 0, function: "start", arity: 1, old_unique: 42 }],
    ],
    [{ collection: "lambdas", names: ["missing"], fields: [] }, []],
    [
      {
        collection: "chunks",
        names: ["Code"],
        fields: ["index", "name", "payload"],
      },
      [{ source_index: 1, index: 1, name: "Code", payload: codePayload }],
    ],
    [{ collection: "chunks", names: ["Xyzz"], fields: [] }, []],
  ] as const) {
    expect(page(view)).toHaveProperty("page.items", items);
  }
});

it("keeps missing tables, empty exports and unresolved atoms apart", async () => {
  const imports = Buffer.alloc(16);
  [1, 999, 998, 2].forEach((value, i) => imports.writeUInt32BE(value, i * 4));
  const page = await pagesOf(
    erlangBeamChunksFixture([
      ["ExpT", Buffer.alloc(4)],
      ["ImpT", imports],
      ["FunT", Buffer.alloc(0)],
    ]),
  );
  for (const [collection, items, count] of [
    [
      "imports",
      [
        {
          source_index: 0,
          module_index: 999,
          module: null,
          function_index: 998,
          function: null,
          arity: 2,
        },
      ],
      1,
    ],
    ["exports", [], 0],
    ["lambdas", [], null],
  ] as const) {
    const view = page({ collection });
    expect(view).toHaveProperty("page.items", items);
    expect(view).toHaveProperty(`beam.counts.${collection}`, count);
    expect(view).toMatchObject({
      beam: { counts: { atoms: null }, module: null, atom_encoding: null },
      unknowns: expect.arrayContaining([
        expect.stringMatching(/\batoms\b.*not established/u),
      ]),
    });
  }
});
