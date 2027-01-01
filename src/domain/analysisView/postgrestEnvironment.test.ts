import { describe, expect, it } from "vitest";

import { analysisViewCaptureFixture } from "../../../tests/fixtures/analysisView.js";
import { EnvironmentManifestAccumulator } from "./EnvironmentManifestAccumulator.js";
import { EnvironmentStateAccumulator } from "./EnvironmentStateAccumulator.js";
import { summarizeEnvironmentCoverage } from "./environmentCoverageView.js";
import {
  evaluatePostgrestFilter,
  parsePostgrestFilter,
  parsePostgrestOrder,
  postgrestFilterTargets,
} from "./postgrestQuery.js";
import {
  evaluateQuery,
  learnQuery,
  lineChoices,
} from "./environmentStateListQuery.js";
import type { JsonValue } from "../jsonValue.js";
import type { WebNetworkCaptureRecord } from "../webNetworkCapture.js";

const ORIGIN = "https://proj123.supabase.co";
const BASE_RECORD = analysisViewCaptureFixture().records[0]!;

interface ExchangeSpec {
  readonly method: string;
  readonly path: string;
  readonly status?: number;
  readonly requestBody?: JsonValue;
  readonly responseBody?: JsonValue;
  readonly startMs: number;
  readonly durationMs?: number;
}

const makeRecord = (
  ordinal: number,
  spec: ExchangeSpec,
): WebNetworkCaptureRecord => {
  const requestText =
    spec.requestBody === undefined
      ? undefined
      : JSON.stringify(spec.requestBody);
  const responseText =
    spec.responseBody === undefined
      ? undefined
      : JSON.stringify(spec.responseBody);
  return {
    ...BASE_RECORD,
    ordinal,
    limitations: [],
    reported: {
      startedDateTime: new Date(spec.startMs).toISOString(),
      time: spec.durationMs ?? 5,
      request: {
        method: spec.method,
        url: `${ORIGIN}${spec.path}`,
        bodySize:
          requestText === undefined ? 0 : Buffer.byteLength(requestText),
        ...(requestText === undefined
          ? {}
          : {
              postData: {
                mimeType: "application/json",
                text: requestText,
              },
            }),
      },
      response: {
        status: spec.status ?? 200,
        content: {
          mimeType: "application/json",
          ...(responseText === undefined
            ? {}
            : { text: responseText, size: Buffer.byteLength(responseText) }),
        },
      },
    },
  };
};

const extractState = (exchanges: readonly ExchangeSpec[]) => {
  const accumulator = new EnvironmentStateAccumulator(undefined, [
    "after-uid-literal",
    "opaque-token",
    "sibling-variance",
    "prefix-variance",
  ]);
  for (const [ordinal, spec] of exchanges.entries()) {
    const added = accumulator.add(makeRecord(ordinal, spec));
    if (!added.ok) throw added.error;
  }
  const state = accumulator.finishState();
  if (!state.ok) throw state.error;
  return state.value;
};

describe("postgrestQuery syntax parser and evaluator", () => {
  it("parses filters, quoted lists and targets", () => {
    expect(parsePostgrestFilter("eq.list-1")).toEqual({
      operator: "eq",
      value: "list-1",
      negated: false,
    });
    expect(parsePostgrestFilter('in.(a,"b,c","d""e")')).toEqual({
      operator: "in",
      values: ["a", "b,c", 'd"e'],
      negated: false,
    });
    expect(
      postgrestFilterTargets("?select=*&list_id=eq.list-2&id=in.(a,b)"),
    ).toEqual([
      { parameter: "list_id", operator: "eq", values: ["list-2"] },
      { parameter: "id", operator: "in", values: ["a", "b"] },
    ]);
  });

  it.each([
    ["created_at.desc.nullslast", true, "last"],
    ["created_at.asc.nullsfirst", false, "first"],
  ])("parses the order %s", (order, descending, nulls) => {
    expect(parsePostgrestOrder(order)).toEqual({
      column: "created_at",
      descending,
      nulls,
    });
  });

  it.each<[string, JsonValue | undefined, boolean | undefined]>([
    ["eq.list-1", "list-1", true],
    ["eq.list-1", "list-2", false],
    ['eq.["sea"]', ["sea"], true],
    ['eq.["sea"]', ["other"], false],
    ["eq.sea", ["sea"], undefined],
    ["eq.{}", [], undefined],
    ["neq.{}", [], undefined],
    ["not.eq.{}", [], undefined],
    ["in.({})", [], undefined],
    ["eq.{ }", [], undefined],
    ["eq.{}", ["sea"], false],
    ["neq.{}", ["sea"], true],
    ["eq.[]", [], true],
    ["eq.{}", {}, true],
    ["eq.{}", { name: "sea" }, false],
    ["eq.sea", { name: "sea" }, undefined],
    ['in.(a,"b,c","d""e")', "b,c", true],
    ['in.(a,"b,c","d""e")', 'd"e', true],
    ['in.(a,"b,c","d""e")', "other", false],
    ["not.is.null", "present", true],
    ["not.is.null", null, false],
    ["gte.10", 12, true],
    ["gte.10", 9, false],
    ["gt.10", 10, false],
    ["lt.10", 9, true],
    ["lt.10", 10, false],
    ["lte.10", 10, true],
    ["lte.10", 11, false],
    ["ilike.*bread*", "Sourdough Bread", true],
    ["ilike.*bread*", "Milk", false],
    ["neq.closed", null, false],
    ["neq.closed", undefined, false],
    ["neq.closed", "open", true],
    ["not.eq.closed", null, false],
    ["not.eq.closed", "open", true],
    ["not.in.(closed,archived)", null, false],
    ["not.in.(closed,archived)", "open", true],
    ["not.gt.5", null, false],
    ["not.gt.5", 3, true],
    ["not.is.true", null, true],
    ["not.is.true", false, true],
    ["not.is.true", true, false],
    ["eq.1.0", 1, true],
    ["eq.1.0", "1", false],
    ["in.(1.0)", 1, true],
    ["eq.9007199254740993", 9007199254740992, false],
    ["eq.9007199254740992.0", 9007199254740992, true],
  ])("evaluates %s against %j as %s", (filter, value, expected) => {
    expect(evaluatePostgrestFilter(parsePostgrestFilter(filter)!, value)).toBe(
      expected,
    );
  });

  it("learns filter syntax only from a PostgREST collection", () => {
    const ordinaryEntities = [
      {
        type: "tickets",
        collection: "/api/tickets",
        id: "1",
        fields: { id: "1", status: "neq.closed" },
        view_fields: [],
        record_ordinals: [0],
      },
      {
        type: "tickets",
        collection: "/api/tickets",
        id: "2",
        fields: { id: "2", status: "open" },
        view_fields: [],
        record_ordinals: [0],
      },
    ];
    const queryValues = new Map([["status", "neq.closed"]]);
    const learnedOrdinary = learnQuery([
      {
        ordinal: 1,
        values: queryValues,
        listed: ["1"],
        choices: lineChoices(queryValues, [{ id: "1", status: "neq.closed" }]),
        entities: ordinaryEntities,
      },
    ]);
    expect(learnedOrdinary?.parameters).toEqual({
      status: { role: "filter", field: "status" },
    });
    const learnedPostgrest = learnQuery([
      {
        ordinal: 1,
        values: queryValues,
        listed: ["1"],
        choices: lineChoices(
          queryValues,
          [{ id: "1", status: "neq.closed" }],
          new Set(["id", "status"]),
        ),
        entities: [
          { ...ordinaryEntities[0]!, collection: "/rest/v1/tickets" },
          {
            ...ordinaryEntities[1]!,
            collection: "/rest/v1/tickets",
            fields: { id: "2", status: "closed" },
          },
        ],
      },
    ]);
    expect(learnedPostgrest?.parameters).toEqual({
      status: { role: "filter", field: "status", syntax: "postgrest" },
    });
  });

  it("sorts null scores where the order asks", () => {
    const scoredEntities = [
      {
        type: "items",
        collection: "/rest/v1/items",
        id: "a",
        fields: { id: "a", score: 10 },
        view_fields: [],
        record_ordinals: [0],
      },
      {
        type: "items",
        collection: "/rest/v1/items",
        id: "b",
        fields: { id: "b", score: null },
        view_fields: [],
        record_ordinals: [0],
      },
      {
        type: "items",
        collection: "/rest/v1/items",
        id: "c",
        fields: { id: "c", score: 20 },
        view_fields: [],
        record_ordinals: [0],
      },
    ];
    expect(
      evaluateQuery(
        { order: { role: "sort" } },
        new Map([["order", "score.desc.nullslast"]]),
        scoredEntities,
      )?.page.map((e) => e.id),
    ).toEqual(["c", "a", "b"]);
    expect(
      evaluateQuery(
        { order: { role: "sort" } },
        new Map([["order", "score.asc.nullsfirst"]]),
        scoredEntities,
      )?.page.map((e) => e.id),
    ).toEqual(["b", "a", "c"]);
  });

  it("accepts PostgREST order values that omit the ascending direction", () => {
    expect(parsePostgrestOrder("score")).toEqual({
      column: "score",
      descending: false,
    });
    expect(parsePostgrestOrder("score.nullsfirst")).toEqual({
      column: "score",
      descending: false,
      nulls: "first",
    });
    expect(parsePostgrestOrder("score.nullslast")).toEqual({
      column: "score",
      descending: false,
      nulls: "last",
    });
    const rows = [
      {
        type: "items",
        collection: "/rest/v1/items",
        id: "a",
        fields: { id: "a", score: 10 },
        view_fields: [],
        record_ordinals: [0],
      },
      {
        type: "items",
        collection: "/rest/v1/items",
        id: "b",
        fields: { id: "b", score: null },
        view_fields: [],
        record_ordinals: [0],
      },
      {
        type: "items",
        collection: "/rest/v1/items",
        id: "c",
        fields: { id: "c", score: 20 },
        view_fields: [],
        record_ordinals: [0],
      },
    ];
    const parameters = {
      order: { role: "sort", syntax: "postgrest" },
    } as const;
    const idsFor = (order: string) =>
      evaluateQuery(parameters, new Map([["order", order]]), rows)?.page.map(
        (row) => row.id,
      );
    expect(idsFor("score")).toEqual(["a", "c", "b"]);
    expect(idsFor("score.nullsfirst")).toEqual(["b", "a", "c"]);
    expect(idsFor("score.nullslast")).toEqual(["a", "c", "b"]);
  });

  it("parses and evaluates is.not_null as the negation of is.null", () => {
    for (const value of ["is.not_null", "is.NOT_NULL", "not.is.null"])
      expect(parsePostgrestFilter(value)).toEqual({
        operator: "is",
        value: "null",
        negated: true,
      });
    for (const value of ["not.is.not_null", "is.null"])
      expect(parsePostgrestFilter(value)).toEqual({
        operator: "is",
        value: "null",
        negated: false,
      });
    for (const value of ["IS.not_null", "is.notnull"])
      expect(parsePostgrestFilter(value)).toBeUndefined();

    const rows = [null, "2026-01-02", 0, false].map((done, index) => ({
      type: "items",
      collection: "/rest/v1/items",
      id: String(index),
      fields: { done },
      view_fields: [],
      record_ordinals: [0],
    }));
    const parameters = {
      done: { role: "filter", field: "done", syntax: "postgrest" },
    } as const;
    const idsFor = (filter: string) =>
      evaluateQuery(parameters, new Map([["done", filter]]), rows)?.page.map(
        (row) => row.id,
      );
    expect(idsFor("is.not_null")).toEqual(["1", "2", "3"]);
    expect(idsFor("not.is.not_null")).toEqual(["0"]);
  });

  it("learns a filter from a recorded is.not_null list read", () => {
    const items = [
      { id: "item-a1", title: "Bread", done: null },
      { id: "item-b2", title: "Milk", done: "2026-01-02" },
      { id: "item-c3", title: "Eggs", done: "2026-01-03" },
    ];
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items",
        responseBody: items,
        startMs: 1000,
      },
      {
        method: "GET",
        path: "/rest/v1/items?done=is.not_null",
        responseBody: items.slice(1),
        startMs: 2000,
      },
      {
        method: "GET",
        path: "/rest/v1/items?id=eq.item-a1",
        responseBody: items.slice(0, 1),
        startMs: 3000,
      },
    ]);
    const list = state.views.find((view) => view.shape === "list");
    expect(list?.query?.parameters["done"]).toMatchObject({
      role: "filter",
      field: "done",
      syntax: "postgrest",
    });
    expect(list?.query?.record_ordinals).toEqual([1, 2]);
  });

  it("keeps PostgREST tables, RPCs, and edge functions as distinct manifest tools under default template rules", () => {
    const manifest = new EnvironmentManifestAccumulator(undefined, true, [
      "after-uid-literal",
      "opaque-token",
      "sibling-variance",
      "prefix-variance",
    ]);
    const specs: ExchangeSpec[] = [
      {
        method: "GET",
        path: "/rest/v1/items_v1?select=*",
        responseBody: [],
        startMs: 1000,
      },
      {
        method: "GET",
        path: "/rest/v1/items_v2?select=*",
        responseBody: [],
        startMs: 1100,
      },
      {
        method: "POST",
        path: "/rest/v1/rpc/create_item_v1",
        requestBody: {},
        responseBody: {},
        startMs: 1200,
      },
      {
        method: "POST",
        path: "/rest/v1/rpc/create_item_v2",
        requestBody: {},
        responseBody: {},
        startMs: 1300,
      },
      {
        method: "POST",
        path: "/functions/v1/notify-user-1",
        requestBody: {},
        responseBody: {},
        startMs: 1400,
      },
      {
        method: "POST",
        path: "/functions/v1/notify-user-2",
        requestBody: {},
        responseBody: {},
        startMs: 1500,
      },
    ];
    for (const [ordinal, spec] of specs.entries()) {
      const added = manifest.add(makeRecord(ordinal, spec));
      if (!added.ok) throw added.error;
    }
    const built = manifest.finish();
    if (!built.ok) throw built.error;
    expect(built.value.tools.map((tool) => tool.path_template).sort()).toEqual([
      "/functions/v1/notify-user-1",
      "/functions/v1/notify-user-2",
      "/rest/v1/items_v1",
      "/rest/v1/items_v2",
      "/rest/v1/rpc/create_item_v1",
      "/rest/v1/rpc/create_item_v2",
    ]);
  });
});

describe("PostgREST RPC and edge-function write linking in environment export", () => {
  it("links and serves a POST /rest/v1/rpc/<fn> create read back via GET /rest/v1/<table>?list_id=eq.<id>", () => {
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*&list_id=eq.list-1",
        responseBody: [{ id: "item-0001", list_id: "list-1", title: "Milk" }],
        startMs: 1000,
      },
      {
        method: "POST",
        path: "/rest/v1/rpc/create_item",
        requestBody: { list_id: "list-1", title: "Bread" },
        responseBody: { id: "item-0002", list_id: "list-1", title: "Bread" },
        startMs: 1100,
      },
      {
        method: "GET",
        path: "/rest/v1/items?select=*&list_id=eq.list-1",
        responseBody: [
          { id: "item-0001", list_id: "list-1", title: "Milk" },
          { id: "item-0002", list_id: "list-1", title: "Bread" },
        ],
        startMs: 1200,
      },
    ]);

    const itemsView = state.views.find(
      (view) => view.shape === "list" && view.type === "/rest/v1/items",
    );
    expect(itemsView).toBeDefined();
    if (itemsView?.shape !== "list") throw new Error("Expected list view");
    expect(itemsView.query?.parameters.list_id).toEqual({
      role: "filter",
      field: "list_id",
      syntax: "postgrest",
      observed_types: ["string"],
    });

    const rpcPlan = state.writes.find(
      (write) => write.tool === "post_rest_rpc_create_item",
    );
    expect(rpcPlan).toMatchObject({
      effect: "create",
      target: "/rest/v1/items",
      served: true,
      reason: null,
    });

    const coverage = summarizeEnvironmentCoverage(state);
    expect(coverage.writes.served).toContainEqual({
      tool: "post_rest_rpc_create_item",
      effect: "create",
    });
    expect(coverage.writes.withheld).toEqual([]);

    const queried = evaluateQuery(
      itemsView.query!.parameters,
      new Map([
        ["select", "*"],
        ["list_id", "eq.list-1"],
      ]),
      state.entities,
    );
    expect(queried?.page.map((e) => e.id)).toEqual(["item-0001"]);
  });

  it("links and serves an RPC returning a single-element array read back with a new PostgREST filter value", () => {
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*&list_id=eq.list-1",
        responseBody: [{ id: "item-0001", list_id: "list-1", title: "Milk" }],
        startMs: 1000,
      },
      {
        method: "POST",
        path: "/rest/v1/rpc/create_item",
        requestBody: { p_list_id: "list-2", p_title: "Eggs" },
        responseBody: [{ id: "item-0002", list_id: "list-2", title: "Eggs" }],
        startMs: 1100,
      },
      {
        method: "GET",
        path: "/rest/v1/items?select=*&list_id=eq.list-2",
        responseBody: [{ id: "item-0002", list_id: "list-2", title: "Eggs" }],
        startMs: 1200,
      },
    ]);

    const rpcPlan = state.writes.find(
      (write) => write.tool === "post_rest_rpc_create_item",
    );
    expect(rpcPlan).toMatchObject({
      effect: "create",
      target: "/rest/v1/items",
      served: true,
      reason: null,
    });
  });

  it("links and serves a POST /functions/v1/<name> create read back via PostgREST in.(...) filter", () => {
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*&id=in.(item-0001)",
        responseBody: [{ id: "item-0001", list_id: "list-1", title: "Milk" }],
        startMs: 1000,
      },
      {
        method: "POST",
        path: "/functions/v1/create-item",
        requestBody: { list_id: "list-1", title: "Butter" },
        responseBody: { id: "item-0002", list_id: "list-1", title: "Butter" },
        startMs: 1100,
      },
      {
        method: "GET",
        path: "/rest/v1/items?select=*&id=in.(item-0001,item-0002)",
        responseBody: [
          { id: "item-0001", list_id: "list-1", title: "Milk" },
          { id: "item-0002", list_id: "list-1", title: "Butter" },
        ],
        startMs: 1200,
      },
    ]);

    const fnPlan = state.writes.find(
      (write) => write.tool === "post_functions_create_item",
    );
    expect(fnPlan).toMatchObject({
      effect: "create",
      target: "/rest/v1/items",
      served: true,
      reason: null,
    });
  });

  it("explains precisely when an RPC or edge-function write cannot be linked to a modelled PostgREST read", () => {
    const filterOnly = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*&list_id=eq.list-1",
        responseBody: [{ id: "item-0001", list_id: "list-1", title: "Milk" }],
        startMs: 1000,
      },
      {
        method: "POST",
        path: "/rest/v1/rpc/create_list",
        requestBody: { name: "Work" },
        responseBody: { id: "list-2", name: "Work" },
        startMs: 1100,
      },
      {
        method: "GET",
        path: "/rest/v1/items?select=*&list_id=eq.list-2",
        responseBody: [],
        startMs: 1200,
      },
    ]);
    const filterCoverage = summarizeEnvironmentCoverage(filterOnly);
    expect(filterCoverage.writes.withheld).toContainEqual(
      expect.objectContaining({
        tool: "post_rest_rpc_create_list",
        reason: "no-state-target",
        detail: expect.stringContaining("list_id=eq.<id> on /rest/v1/items"),
      }),
    );

    const noId = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*",
        responseBody: [{ id: "item-0001", list_id: "list-1", title: "Milk" }],
        startMs: 1000,
      },
      {
        method: "POST",
        path: "/functions/v1/send-digest",
        requestBody: { list_id: "list-1" },
        responseBody: { ok: true },
        startMs: 1100,
      },
    ]);
    const noIdCoverage = summarizeEnvironmentCoverage(noId);
    expect(noIdCoverage.writes.withheld).toContainEqual(
      expect.objectContaining({
        tool: "post_functions_send_digest",
        reason: "no-state-target",
        detail: expect.stringContaining("no candidate entity identity"),
      }),
    );

    const recordedOnly = extractState([
      {
        method: "POST",
        path: "/rest/v1/rpc/create_list",
        requestBody: { name: "Work" },
        responseBody: { id: "list-2", name: "Work" },
        startMs: 1100,
      },
      {
        method: "GET",
        path: "/rest/v1/lists?select=*&id=eq.list-2",
        responseBody: [{ id: "list-2", name: "Work" }],
        startMs: 1200,
      },
    ]);
    const recordedCoverage = summarizeEnvironmentCoverage(recordedOnly);
    expect(recordedCoverage.writes.withheld).toContainEqual(
      expect.objectContaining({
        tool: "post_rest_rpc_create_list",
        reason: "no-state-target",
        detail: expect.stringContaining("recorded-only (no-init-recording)"),
      }),
    );
  });
});

it.each([
  ["like.a\\_b", "a_b", true],
  ["like.a\\_b", "axb", false],
  ["like.a\\%b", "a%b", true],
  ["like.a\\%b", "axxb", false],
  ["like.a\\\\b", "a\\b", true],
  ["like.a\\*b", "a%b", true],
  ["like._", "😀", true],
  ["like._", "ab", false],
  ["ilike.A\\_B", "a_b", true],
  ["not.like._", "ab", true],
] as const)(
  "preserves SQL wildcard meaning for %s on %s",
  (pattern, value, expected) => {
    const filter = parsePostgrestFilter(pattern);
    expect(filter).toBeDefined();
    expect(evaluatePostgrestFilter(filter!, value)).toBe(expected);
  },
);

it.each<[string, readonly JsonValue[], readonly string[] | undefined]>([
  ["eq.{}", [[], ["sea"], null], undefined],
  ["neq.{}", [[], ["sea"], null], undefined],
  ["eq.{}", [["sea"], null], []],
  ["neq.{}", [["sea"], null], ["0"]],
  ['eq.["sea"]', [[], ["sea"], null], ["1"]],
  ["not.is.null", [[], ["sea"], null], ["0", "1"]],
  ["eq.{}", [{}, { name: "sea" }], ["0"]],
])("lists the rows selected by tags=%s from %j", (filter, tags, expected) => {
  const rows = tags.map((value, index) => ({
    type: "items",
    collection: "/rest/v1/items",
    id: String(index),
    fields: { tags: value },
    view_fields: [],
    record_ordinals: [0],
  }));
  expect(
    evaluateQuery(
      { tags: { role: "filter", field: "tags", syntax: "postgrest" } },
      new Map([["tags", filter]]),
      rows,
    )?.page.map((row) => row.id),
  ).toEqual(expected);
});

it.each<[string, JsonValue, JsonValue]>([
  ["in.({},[])", [], ["sea"]],
  ["neq.{}", [], {}],
  ["eq.{sea}", ["sea"], ["lake"]],
])(
  "does not learn the undecided filter tags=%s as inert",
  (filter, recorded, written) => {
    const items = ["item-0001", "item-0002"].map((id) => ({
      id,
      tags: recorded,
    }));
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*",
        responseBody: items,
        startMs: 0,
      },
      {
        method: "GET",
        path: `/rest/v1/items?select=*&tags=${filter}`,
        responseBody: items,
        startMs: 10,
      },
    ]);
    const view = state.views.find((entry) => entry.tool === "get_rest_items");
    if (view?.shape !== "list" || view.query === undefined)
      throw new Error("Expected a list view with a query");
    expect(view.query.parameters.tags).toEqual({
      role: "filter",
      field: "tags",
      syntax: "postgrest",
      observed_types: ["array"],
    });
    const rows = [recorded, written].map((tags, index) => ({
      type: "/rest/v1/items",
      collection: "/rest/v1/items",
      id: items[index]!.id,
      fields: { id: items[index]!.id, tags },
      view_fields: [],
      record_ordinals: [0],
    }));
    expect(
      evaluateQuery(
        view.query.parameters,
        new Map([
          ["select", "*"],
          ["tags", filter],
        ]),
        rows,
      ),
    ).toBeUndefined();
  },
);

it.each<[string, readonly string[] | undefined]>([
  ["eq.{}", undefined],
  ['eq.["sea"]', ["item-0002"]],
])(
  "keeps tags=%s a filter when its recorded page is empty",
  (filter, expected) => {
    const items = [
      { id: "item-0001", tags: [] },
      { id: "item-0002", tags: ["sea"] },
    ];
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*",
        responseBody: items,
        startMs: 0,
      },
      {
        method: "GET",
        path: `/rest/v1/items?select=*&tags=${encodeURIComponent(filter)}&offset=2`,
        responseBody: [],
        startMs: 10,
      },
    ]);
    const view = state.views.find((entry) => entry.tool === "get_rest_items");
    if (view?.shape !== "list" || view.query === undefined)
      throw new Error("Expected a list view with a query");
    expect(view.query.parameters.tags).toMatchObject({
      role: "filter",
      field: "tags",
      syntax: "postgrest",
    });
    expect(
      evaluateQuery(
        {
          select: view.query.parameters.select!,
          tags: view.query.parameters.tags!,
        },
        new Map([
          ["select", "*"],
          ["tags", filter],
        ]),
        items.map((fields) => ({
          type: "/rest/v1/items",
          collection: "/rest/v1/items",
          id: fields.id,
          fields,
          view_fields: [],
          record_ordinals: [0],
        })),
      )?.page.map((row) => row.id),
    ).toEqual(expected);
  },
);

it("refuses a terminal LIKE escape before evaluating a learned query", () => {
  expect(parsePostgrestFilter("like.a\\")).toBeUndefined();
  const fields = [
    { id: "underscore", name: "a_b" },
    { id: "unicode", name: "😀" },
    { id: "ordinary", name: "axb" },
  ];
  const entities = fields.map((fields) => ({
    type: "items",
    collection: "/rest/v1/items",
    id: fields.id,
    fields,
    view_fields: [],
    record_ordinals: [0],
  }));
  const values = new Map([["name", "like.*"]]);
  const learned = learnQuery([
    {
      ordinal: 1,
      values,
      listed: fields.map((value) => value.id),
      choices: lineChoices(values, fields, new Set(["id", "name"])),
      entities,
    },
  ]);
  expect(learned?.parameters.name).toMatchObject({ syntax: "postgrest" });
  expect(
    evaluateQuery(
      learned!.parameters,
      new Map([["name", "like.a\\_b"]]),
      entities,
    )?.page.map((row) => row.id),
  ).toEqual(["underscore"]);
  expect(
    evaluateQuery(
      learned!.parameters,
      new Map([["name", "like._"]]),
      entities,
    )?.page.map((row) => row.id),
  ).toEqual(["unicode"]);
  expect(
    evaluateQuery(
      learned!.parameters,
      new Map([["name", "like.a\\"]]),
      entities,
    ),
  ).toBeUndefined();
});

it.each([
  [400, [{ id: "item-0001", amount: 1 }], false],
  [200, { message: "invalid filter" }, false],
  [200, undefined, false],
  [200, [{ id: "item-0001", amount: 1 }], true],
  [200, [], true],
] satisfies [number, JsonValue | undefined, boolean][])(
  "learns later PostgREST filters only from usable successful lists (%s, %j)",
  (status, body, learns) => {
    const state = extractState([
      {
        method: "GET",
        path: "/rest/v1/items?select=*",
        responseBody: [
          { id: "item-0001", amount: 1 },
          { id: "item-0002", amount: 2 },
        ],
        startMs: 0,
      },
      {
        method: "GET",
        path:
          Array.isArray(body) && body.length === 0
            ? "/rest/v1/items?select=*&amount=eq.3"
            : "/rest/v1/items?select=*&amount=eq.1",
        status,
        ...(body === undefined ? {} : { responseBody: body }),
        startMs: 10,
      },
    ]);
    const view = state.views.find((entry) => entry.tool === "get_rest_items");
    expect(view).toBeDefined();
    expect(
      view?.shape === "list" && view.query?.parameters.amount !== undefined,
    ).toBe(learns);
  },
);

it("retains numeric field observations independently of PostgREST query text", () => {
  const state = extractState([
    {
      method: "GET",
      path: "/rest/v1/items?select=*&list_id=eq.7",
      responseBody: [{ id: "item-0001", list_id: 7, title: "Milk" }],
      startMs: 1000,
    },
  ]);
  const view = state.views.find(
    (entry) => entry.shape === "list" && entry.type === "/rest/v1/items",
  );
  if (view?.shape !== "list") throw new Error("Expected list view");
  expect(view.query?.parameters.list_id).toEqual({
    role: "filter",
    field: "list_id",
    syntax: "postgrest",
    observed_types: ["integer"],
  });
});
