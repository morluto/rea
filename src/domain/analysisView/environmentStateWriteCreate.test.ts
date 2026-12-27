import { expect, it, vi } from "vitest";
import type { JsonValue } from "../jsonValue.js";
import { EnvironmentStateWriteSimulation } from "./EnvironmentStateWriteSimulation.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";
import {
  StateRecordChronology,
  type StateRecordFacts,
} from "../environment/StateRecordChronology.js";
import type { StateListView } from "./environmentStateRules.js";
import { applyCreate } from "./environmentStateWriteCreate.js";
import { SimulatedState } from "./environmentStateWriteChecks.js";
import type {
  EffectContext,
  WriteDraft,
  WriteIo,
} from "./environmentStateWriteEffects.js";

const publish = (ordinal: number, project: number): StateRecordFacts => ({
  ordinal,
  method: "POST",
  path: `/api/projects/${String(project)}/publish`,
  query: undefined,
  status: 201,
  timing: { start: undefined, end: undefined, endMs: undefined },
});

const replayContext = (
  records: StateRecordFacts[],
  observed: Set<number>,
  viewOf: EffectContext["viewOf"] = () => undefined,
): EffectContext => {
  const withBody: WriteIo["withBody"] = (ordinal, use) => {
    observed.add(ordinal);
    return use(undefined);
  };
  return {
    state: new SimulatedState([], []),
    records,
    chronology: new StateRecordChronology(records, "record-order"),
    idField: () => "id",
    overlapsWrite: () => false,
    isWrite: (record) => record.method === "POST",
    viewOf,
    volatileOf: () => new Set(),
    observed: () => undefined,
    unknown: () => false,
    initialDocument: () => undefined,
    startedWith: () => [],
    laterFields: () => new Set(),
    pending: () => false,
    io: {
      withBody,
      requestBody: () => ({ kind: "absent" }),
      withRequestBody: (_, use) => use({ kind: "absent" }),
      emptyResponse: () => true,
      retain: () => undefined,
      queryOf: () => undefined,
    },
  };
};

it.each([16, 128])(
  "bounds ordinal reads across %i interleaved collection views",
  (count) => {
    const type = "/api/projects/{id}/notes";
    const collection = "/api/projects/11/notes";
    const records = Array.from({ length: count }, (_, ordinal) => ({
      ...publish(ordinal, 11),
      method: "GET",
      path:
        ordinal % 2 === 0
          ? "/api/projects/%31%31/notes"
          : "/api/projects/12/notes",
    }));
    const reads = [0, 0];
    const lists = reads.map((_, group) => {
      const ordinals = records
        .filter(({ ordinal }) => ordinal % 2 === group)
        .map(({ ordinal }) => ordinal);
      for (const [index, ordinal] of ordinals.entries()) {
        Object.defineProperty(ordinals, index, {
          get() {
            reads[group] = reads[group]! + 1;
            return ordinal;
          },
        });
      }
      return {
        type,
        shape: "list",
        checked_record_ordinals: ordinals,
      } as StateListView;
    });
    const record = { ...publish(count, 11), path: collection };
    const observed = new Set<number>();
    const context = replayContext([...records, record], observed, (ordinal) =>
      ordinal === count ? undefined : lists[ordinal % 2],
    );
    const draft = {
      plan: { target: type, collection, exemplar_ordinal: count },
    } as WriteDraft;
    const result = applyCreate(context, draft, {
      record,
      index: count,
      pinned: false,
      observeOnly: false,
      tool: {
        name: "post_projects_notes_by_id",
        method: "POST",
        path_template: type,
        record_ordinals: [count],
      },
    });
    expect(result.kind).toBe("unknown");
    expect(observed.size).toBe(0);
    for (const inspected of reads) {
      expect(inspected).toBeGreaterThan(0);
      expect(inspected).toBeLessThanOrEqual(count);
    }
  },
);

const listed = (project: string) => `/api/projects/${project}/notes`;

const simulateCreates = (retain: WriteIo["retain"]) => {
  const type = listed("{id}");
  const first = { id: 1, tags: ["alpha", "beta"] };
  const changed = { id: 1, tags: ["zeta", "delta"] };
  const rows: [string, string, JsonValue][] = [
    ["GET", listed("%31%31"), []],
    ["GET", listed("%312"), []],
    ["GET", listed("%31%33"), []],
    ["GET", listed("1"), [first]],
    ["GET", listed("%31%34"), []],
    ["GET", listed("%31%34"), []],
    ["PATCH", listed("1") + "/1", changed],
    ["POST", listed("11"), { id: 11, tags: [] }],
    ["GET", listed("1"), [{ id: 1, tags: ["delta", "zeta"] }]],
    ["POST", listed("12"), { id: 12, tags: [] }],
    ["GET", listed("1"), [changed]],
    ["POST", listed("14"), { id: 14, tags: [] }],
    ["POST", listed("13"), { id: 13, tags: [] }],
  ];
  const records = rows.map(([method, path], ordinal) => ({
    ...publish(ordinal, 1),
    method,
    path,
    status: method === "POST" ? 201 : 200,
  }));
  const checked = [0, 2, 3, 4];
  const view: StateListView = {
    tool: "list",
    type,
    shape: "list",
    pointer: "",
    fields: ["id", "tags"],
    required_fields: ["id", "tags"],
    membership: "all",
    counters: [],
    checked_record_ordinals: checked,
  };
  const summary: StateListView = {
    ...view,
    tool: "summary",
    fields: ["id"],
    required_fields: ["id"],
    checked_record_ordinals: [1, 5],
  };
  const context = replayContext(records, new Set());
  const simulation = new EnvironmentStateWriteSimulation({
    records,
    chronology: context.chronology,
    readOnly: new Set(),
    documents: [],
    views: new Map([
      [view.tool, view],
      [summary.tool, summary],
    ]),
    tools: [
      {
        name: "list",
        method: "GET",
        path_template: type,
        record_ordinals: [...checked, 8, 10],
      },
      {
        name: summary.tool,
        method: "GET",
        path_template: type,
        record_ordinals: summary.checked_record_ordinals,
      },
      {
        name: "edit",
        method: "PATCH",
        path_template: type + "/{id}",
        record_ordinals: [6],
      },
      {
        name: "create",
        method: "POST",
        path_template: type,
        record_ordinals: [7, 9, 11, 12],
      },
    ],
    types: [
      {
        collection_template: type,
        id_field: "id",
        id_basis: "field-name",
        init_before_ordinal: 6,
        volatile_fields: [],
      },
    ],
    entities: [
      {
        type,
        collection: listed("1"),
        id: "1",
        fields: first,
        view_fields: [],
        record_ordinals: [3],
      },
    ],
    volatileOf: context.volatileOf,
    io: {
      ...context.io,
      retain,
      emptyResponse: () => false,
      withBody: (ordinal, use) => use(rows[ordinal]?.[2]),
      withRequestBody: (ordinal, use) =>
        use({
          kind: "json",
          value: { tags: ordinal === 6 ? changed.tags : [] },
        }),
    },
  });
  return { simulation, view, summary };
};

it("keeps shared paths but drops paths checked only by a retired list", () => {
  const { simulation, view, summary } = simulateCreates(() => undefined);
  const scans = vi.spyOn(view.checked_record_ordinals, Symbol.iterator);
  const summaryScans = vi.spyOn(
    summary.checked_record_ordinals,
    Symbol.iterator,
  );
  const put = vi.spyOn(SimulatedState.prototype, "put");
  try {
    simulation.run();
    expect(simulation.views([view, summary])).toMatchObject([
      { shape: "recorded", reason: "list-differs" },
      { shape: "list", tool: "summary" },
    ]);
    expect(put.mock.calls.map(([entity]) => entity.collection)).toEqual([
      listed("1"),
      listed("%31%31"),
      listed("%312"),
      listed("%31%34"),
      listed("13"),
    ]);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(summaryScans).toHaveBeenCalledTimes(1);
  } finally {
    put.mockRestore();
    scans.mockRestore();
    summaryScans.mockRestore();
  }
});

it("charges the surviving checked path once across sort adoption and list retirement", () => {
  const pathBytes = ENTRY_BYTES * 2 + textBytes(listed("%312").length);
  let charges = 0;
  const { simulation } = simulateCreates((bytes) => {
    if (bytes === pathBytes) charges += 1;
  });
  simulation.run();
  expect(charges).toBe(1);
});

it("propagates a budget refusal while retaining a checked collection", () => {
  const refusal = new Error("collection budget exceeded");
  const { simulation } = simulateCreates((bytes) => {
    if (bytes === ENTRY_BYTES * 2 + textBytes(listed("%31%31").length))
      throw refusal;
  });
  expect(() => simulation.run()).toThrow(refusal);
});

const replay = (
  records: StateRecordFacts[],
  exemplar: number | null,
  start: number,
  shared = false,
) => {
  const tool = {
    name: "post_projects_publish_by_id",
    method: "POST",
    path_template: "/api/projects/{id}/publish",
    record_ordinals: records
      .filter((record) => record.method === "POST")
      .map(({ ordinal }) => ordinal),
  };
  const linked = shared ? "/api/notes" : "/api/projects/11/notes";
  const draft = {
    linked,
    plan: {
      target: shared ? linked : "/api/projects/{id}/notes",
      collection: linked,
      exemplar_ordinal: exemplar,
      rules: shared ? [{ field: "project", rule: "path", from: "id" }] : [],
    },
  } as WriteDraft;
  const observed = new Set<number>();
  const context = replayContext(records, observed);
  const later = records.slice(start);
  let reads = 0;
  for (const [index, record] of records.slice(0, start).entries())
    Object.defineProperty(records, index, {
      get() {
        reads += 1;
        return record;
      },
    });
  for (const [offset, record] of later.entries()) {
    const step = {
      record,
      tool,
      index: start + offset,
      pinned: false,
      observeOnly: false,
    };
    expect(applyCreate(context, draft, step).kind).toBe("unknown");
  }
  return { reads, observed: [...observed] };
};

it("checks other projects without scanning the recording for each linked create", () => {
  const count = 128;
  const before = Array.from({ length: count }, (_, i) => ({
    ...publish(100 + i, i),
    method: "GET",
    path: `/api/jobs/${String(i)}`,
  }));
  const later = Array.from({ length: count }, (_, i) =>
    publish(500 + i, i + 12),
  );
  const result = replay([...before, publish(17, 11), ...later], 17, count + 1);
  expect(result.observed).toEqual([]);
  expect(result.reads).toBeLessThanOrEqual(count);
});

it("uses position zero for a matching project and rejects a missing exemplar", () => {
  const calls = () => [publish(17, 11), publish(42, 11)];
  expect(replay(calls(), 17, 1).observed).toEqual([42]);
  expect(replay([publish(3, 12), ...calls()], 17, 2).observed).toEqual([42]);
  expect(replay(calls(), 99, 1).observed).toEqual([]);
});

it("observes a linked create without looking up a source when the exemplar is null", () => {
  expect(replay([publish(17, 12), publish(42, 11)], null, 1)).toEqual({
    reads: 0,
    observed: [42],
  });
});

it("skips the exemplar for a shared collection with a rule for each path parameter", () => {
  expect(replay([publish(17, 11), publish(42, 12)], 17, 1, true)).toEqual({
    reads: 0,
    observed: [42],
  });
});
