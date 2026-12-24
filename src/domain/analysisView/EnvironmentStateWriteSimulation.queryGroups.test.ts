import { expect, it } from "vitest";
import { checkedLines, queryKey } from "./environmentStateCheckedLines.js";
import {
  timedCaptureEvidence,
  type TimedCaptureRow,
} from "../../../tests/fixtures/analysisView.js";
import {
  BOOK_INIT_ROWS,
  FIRST_BOOK,
  SECOND_BOOK,
  THIRD_BOOK,
  environmentStateViewOf,
} from "../../../tests/fixtures/environmentStateWrites.js";

it("preserves the create plan across interleaved query variants", () => {
  const before = [FIRST_BOOK, SECOND_BOOK];
  const after = [...before, THIRD_BOOK];
  const rows: TimedCaptureRow[] = [
    ...BOOK_INIT_ROWS,
    ["GET", "/api/books?offset=0&limit=10", before],
    ["GET", "/api/books?limit=10&offset=0", before],
    ["GET", "/api/books?offset=1&limit=1", [SECOND_BOOK]],
    ["POST", "/api/books", THIRD_BOOK, 201, { name: "Third Book" }],
    ["GET", "/api/books/3", THIRD_BOOK],
    ["GET", "/api/books?offset=0&limit=10", after],
    ["GET", "/api/books?offset=1&limit=1", [SECOND_BOOK]],
    ["GET", "/api/books?limit=10&offset=0", after],
    ["GET", "/api/books", after],
  ];
  const state = environmentStateViewOf(timedCaptureEvidence(rows));
  expect(state.writes).toEqual([
    {
      tool: "post_books",
      effect: "create",
      target: "/api/books",
      served: true,
      reason: null,
      exemplar_ordinal: 6,
      observation: { ordinal: 6, pointer: "" },
      response: { ordinal: 6, shape: "entity", pointer: "" },
      body: {
        accepted: ["name"],
        fixed: [],
        required: ["name"],
        identity: null,
        kinds: [],
      },
      rules: [
        { field: "id", rule: "identity", generator: "sequence" },
        { field: "name", rule: "echo" },
        { field: "slug", rule: "slug", from: "name" },
        {
          field: "created_at",
          rule: "clock",
          format: { kind: "iso", separator: "T", fraction: 0, zone: "Z" },
        },
        {
          field: "updated_at",
          rule: "clock",
          format: { kind: "iso", separator: "T", fraction: 0, zone: "Z" },
        },
      ],
      collection: null,
      insert: { rule: "sorted", field: "id", direction: "ascending" },
      merge: null,
      checked_record_ordinals: [7, 8],
      contradicted_by: null,
    },
  ]);
  expect(
    state.views.map((view) => ({
      tool: view.tool,
      checked_record_ordinals:
        "checked_record_ordinals" in view
          ? view.checked_record_ordinals
          : undefined,
    })),
  ).toEqual([
    { tool: "get_books", checked_record_ordinals: [0, 3, 4, 5] },
    { tool: "get_books_by_id", checked_record_ordinals: [1, 2] },
  ]);
});

it("retains every checked record in query-group order", () => {
  const queries = [
    "category=a&sort=id",
    "category=b&sort=id",
    "sort=id&category=a",
    undefined,
    "category=b&sort=id",
    "category=a&sort=id",
    undefined,
  ];
  const records = queries.map((query, ordinal) => ({
    ordinal,
    method: "GET",
    path: `/api/orgs/${ordinal}/books`,
    query,
    status: 200,
    timing: { start: undefined, end: undefined, endMs: undefined },
  }));
  const tool = {
    name: "get_orgs_books",
    method: "GET",
    path_template: "/api/orgs/{org}/books",
    record_ordinals: [0, 1, 2, 3, 4, 5, 6, 7],
  };
  const result = checkedLines({
    tools: [tool],
    records,
    views: new Map([
      [
        tool.name,
        {
          tool: tool.name,
          type: tool.path_template,
          shape: "list",
          pointer: "",
          fields: ["id"],
          required_fields: ["id"],
          checked_record_ordinals: [0, 1, 2, 3, 4, 6, 7],
          membership: "all",
          counters: [],
        },
      ],
    ]),
  });
  const line = (ordinal: number) => ({
    ordinal,
    segments: ["api", "orgs", String(ordinal), "books"],
    query: queries[ordinal],
  });
  expect(result).toEqual(
    new Map([
      [
        tool.name,
        {
          params: new Set([2]),
          byQuery: new Map([
            [queryKey(queries[0]), [line(0), line(2)]],
            [queryKey(queries[1]), [line(1), line(4)]],
            [queryKey(undefined), [line(3), line(6)]],
          ]),
          unfiltered: [line(3), line(6)],
        },
      ],
    ]),
  );
});
