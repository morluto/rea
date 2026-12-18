import { expect, it } from "vitest";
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

it("takes checked collections from the context without scanning every record", () => {
  const type = "/api/projects/{id}/notes";
  const collection = "/api/projects/11/notes";
  const record = { ...publish(128, 11), path: collection };
  const values = [
    ...Array.from({ length: 128 }, (_, ordinal) => ({
      ...publish(ordinal, 11),
      path: collection,
    })),
    record,
  ];
  const records: StateRecordFacts[] = [...values];
  const context: EffectContext = {
    ...replayContext(records, new Set()),
    checkedCollections: (requested) => (requested === type ? [collection] : []),
  };
  let scanned = 0;
  for (let index = 0; index < records.length; index += 1)
    Object.defineProperty(records, index, {
      configurable: true,
      get() {
        if (index < 128) scanned += 1;
        return values[index]!;
      },
    });
  const result = applyCreate(
    context,
    { plan: { target: type, collection, exemplar_ordinal: 128 } } as WriteDraft,
    {
      record,
      index: 128,
      pinned: false,
      observeOnly: false,
      tool: {
        name: "post_projects_notes_by_id",
        method: "POST",
        path_template: type,
        record_ordinals: [128],
      },
    },
  );
  expect(result.kind).toBe("unknown");
  expect(scanned).toBe(0);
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
