import { describe, expect, it } from "vitest";

import {
  evaluateQuery,
  explainLine,
  learnQuery,
  lineChoices,
  queryTotalCount,
  renderQueryList,
  type QueryLine,
} from "./environmentStateListQuery.js";
import { singleQueryValues } from "../recordedTransportUrl.js";
import type { JsonObject, StateEntity } from "./environmentStateRules.js";

const entity = (fields: JsonObject): StateEntity => ({
  type: "/api/books",
  collection: "/api/books",
  id: String(fields["id"]),
  fields,
  view_fields: [],
  record_ordinals: [],
});

const BOOKS = [
  {
    id: 1,
    name: "Tide Tables",
    shelf: "a",
    tags: ["sea"],
    url: "https://x/tide",
  },
  { id: 2, name: "Lamp Oil", shelf: "b", tags: [{ id: "t1", name: "oil" }] },
  { id: 3, name: "tidewater", shelf: "a", tags: [], url: "https://x/other" },
  {
    id: 4,
    name: "Kelp",
    shelf: null,
    tags: ["sea"],
    url: "https://x/kelp-tide",
  },
].map((book) => entity({ ...book, active: true }));

const line = (
  query: string,
  listed: readonly number[],
  ordinal = 0,
): QueryLine => {
  const values = singleQueryValues(query)!;
  const items = listed.map(
    (id) => BOOKS.find((book) => book.id === String(id))!.fields,
  );
  return {
    ordinal,
    values,
    listed: listed.map(String),
    choices: lineChoices(values, items),
    entities: BOOKS,
  };
};

const ids = (query: string, parameters: Parameters<typeof evaluateQuery>[0]) =>
  evaluateQuery(parameters, singleQueryValues(query)!, BOOKS)?.page.map(
    (book) => book.id,
  );

describe("explaining a recorded line", () => {
  it("learns a Unicode case-folded recorded search", () => {
    const row = entity({ id: "greek", name: "ΟΣ" });
    const values = singleQueryValues("?q=Σ")!;
    const recorded: QueryLine = {
      ordinal: 1,
      values,
      listed: ["greek"],
      choices: lineChoices(values, [row.fields]),
      entities: [row],
    };
    expect(learnQuery([recorded])).toEqual({
      parameters: { q: { role: "search", fields: ["name"] } },
      record_ordinals: [1],
    });
  });

  it("finds a filter on the field every listed item holds, scalar or in an array", () => {
    expect(explainLine(line("?shelf=a", [1, 3]))).toEqual({
      shelf: { role: "filter", field: "shelf" },
    });
    expect(explainLine(line("?tag=sea", [1, 4]))).toEqual({
      tag: { role: "filter", field: "tags" },
    });
    expect(explainLine(line("?tag=t1", [2]))).toEqual({
      tag: { role: "filter", field: "tags" },
    });
  });

  it("sorts by the field a value names, with a direction parameter, prefix or suffix", () => {
    const sortedIds = (query: string) => ids(query, { sort: { role: "sort" } });
    expect(
      explainLine(line("?orderBy=name&orderDirection=desc", [3, 1, 2, 4])),
    ).toEqual({
      orderBy: { role: "sort" },
      orderDirection: { role: "direction" },
    });
    expect(sortedIds("?sort=-name")).toEqual(["3", "1", "2", "4"]);
    expect(sortedIds("?sort=NAME-asc")).toEqual(["4", "2", "1", "3"]);
    expect(sortedIds("?sort=shelf")).toEqual(["1", "3", "2", "4"]);
    expect(
      ids("?sort=url&shelf=b", {
        sort: { role: "sort" },
        shelf: { role: "filter", field: "shelf" },
      }),
    ).toEqual(["2"]);
  });

  it("pages by limit and offset, or by page number from the first page it explains", () => {
    expect(explainLine(line("?limit=2&offset=1", [2, 3]))).toEqual({
      limit: { role: "limit" },
      offset: { role: "offset" },
    });
    expect(explainLine(line("?page=2&per_page=2", [3, 4]))).toEqual({
      page: { role: "page", first: 1 },
      per_page: { role: "limit" },
    });
    expect(ids("?per_page=-1", { per_page: { role: "limit" } })).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
  });

  it.each(["includeDeleted", "active"])(
    "treats %s as inert for its observed value when it excludes nothing",
    (parameter) => {
      const explained = explainLine(line(`?${parameter}=true`, [1, 2, 3, 4]));
      expect(explained).toEqual({
        [parameter]: { role: "inert", values: ["true"] },
      });
      expect(ids(`?${parameter}=false`, explained!)).toBeUndefined();
    },
  );

  it("leaves ambiguous page conventions unknown rather than preferring the first candidate", () => {
    expect(explainLine(line("?page=100&limit=1", []))).toBeUndefined();
    expect(explainLine(line("?page=0&limit=2", [1, 2]))).toEqual({
      page: { role: "page", first: 0 },
      limit: { role: "limit" },
    });
  });

  it.each(["title:Tide", "#sea", '"Tide Tables"', "Tide OR Oil", "+Tide"])(
    "does not infer a literal substring model for search syntax: %s",
    (term) => {
      expect(
        explainLine(line(`?q=${encodeURIComponent(term)}`, [1, 2, 3, 4])),
      ).toBeUndefined();
      expect(
        ids(`?q=${encodeURIComponent(term)}`, {
          q: { role: "search", fields: ["name"] },
        }),
      ).toBeUndefined();
    },
  );

  it("uses safe numeric precision rather than an arbitrary digit-count limit", () => {
    expect(ids("?offset=1000000000", { offset: { role: "offset" } })).toEqual(
      [],
    );
    expect(
      ids("?limit=9007199254740991", { limit: { role: "limit" } }),
    ).toEqual(["1", "2", "3", "4"]);
    expect(
      ids("?offset=9007199254740992", { offset: { role: "offset" } }),
    ).toBeUndefined();
    expect(explainLine(line("?offset=unknown", [1, 2, 3, 4]))).toBeUndefined();
  });

  it("explains nothing that the collection cannot reproduce", () => {
    expect(explainLine(line("?shelf=a", [3, 1]))).toBeUndefined();
  });
});

describe("learning a list's query", () => {
  it("joins lines into one role per parameter and answers the lines it reproduces", () => {
    const learned = learnQuery([
      line("?shelf=a", [1, 3], 10),
      line("?shelf=b", [2], 11),
      line("?q=TIDE", [1, 3], 12),
      line("?q=oil", [2], 13),
      line("?variant=green", [1, 2, 3, 4], 15),
      line("?variant=blue", [1, 2, 3, 4], 14),
    ]);
    expect(learned).toEqual({
      parameters: {
        shelf: { role: "filter", field: "shelf" },
        q: { role: "search", fields: ["name"] },
        variant: { role: "inert", values: ["blue", "green"] },
      },
      record_ordinals: [10, 11, 12, 13, 15, 14],
    });
    expect(ids("?q=tidew&shelf=a", learned!.parameters)).toEqual(["3"]);
  });

  it("refuses a value a parameter cannot apply, or a parameter it never learned", () => {
    const parameters = { limit: { role: "limit" } } as const;
    expect(ids("?limit=two", parameters)).toBeUndefined();
    expect(ids("?shelf=a", parameters)).toBeUndefined();
  });

  it("gives no two parameters one paging role, which would answer differently in serving's name order", () => {
    const both = { size: { role: "limit" }, limit: { role: "limit" } } as const;
    expect(ids("?size=2&limit=1", both)).toBeUndefined();
    const learned = learnQuery([line("?size=2&limit=1", [1], 40)]);
    expect(learned?.parameters).toEqual({
      size: { role: "inert", values: ["2"] },
      limit: { role: "limit" },
    });
  });

  it.each([
    ["作者", "分类"],
    ["作者ID", "分类ID"],
    ["著者名", "書名"],
    ["क", "का"],
    ["卷१", "卷२"],
    ["📚", "📖"],
    ["€", "¥"],
    ["€_id", "¥_id"],
    ["!", "?"],
  ])("requires two values to connect %s with %s", (field, key) => {
    const entities = ["red", "blue"].map((value, id) =>
      entity({ id, [field]: value }),
    );
    const recorded = (name: string, ordinal: number): QueryLine => {
      const row = entities[ordinal]!;
      const values = new Map([[name, String(row.fields[field])]]);
      return {
        ordinal,
        values,
        listed: [row.id],
        choices: lineChoices(values, [row.fields]),
        entities,
      };
    };
    const filter = { role: "filter", field };
    expect(learnQuery([recorded(key, 0)])?.parameters[key]).toBeUndefined();
    expect(
      learnQuery([recorded(key, 0), recorded(key, 1)])?.parameters[key],
    ).toEqual(filter);
    expect(learnQuery([recorded(field, 0)])?.parameters[field]).toEqual(filter);
    const alias = `${field}_id`;
    expect(learnQuery([recorded(alias, 0)])?.parameters[alias]).toEqual(filter);
  });

  it.each([
    ["作者", "分类"],
    ["!", "?"],
  ])("does not resolve a sort on %s to %s", (key, field) => {
    const books = [
      entity({ id: 1, [field]: "Z" }),
      entity({ id: 2, [field]: "A" }),
    ];
    const sorted = (name: string) =>
      evaluateQuery(
        { sort: { role: "sort" } },
        new Map([["sort", name]]),
        books,
      )?.page.map((row) => row.id);
    expect(sorted(field)).toEqual(["2", "1"]);
    expect(sorted(key)).toBeUndefined();
  });

  it("adopts a filter on a field named unlike its parameter only once lines with two values agree on it", () => {
    const owner = (...lines: QueryLine[]) =>
      learnQuery(lines)?.parameters["owner"];
    expect(owner(line("?owner=a", [1, 3], 50))).toBeUndefined();
    expect(
      owner(line("?owner=a", [1, 3], 50), line("?owner=b", [2], 51)),
    ).toEqual({ role: "filter", field: "shelf" });
    expect(learnQuery([line("?shelf_id=a", [1, 3], 52)])?.parameters).toEqual({
      shelf_id: { role: "filter", field: "shelf" },
    });
  });
});

describe("queries the state can always answer", () => {
  it("models only reproducible total representations, without losing their source type", () => {
    for (const value of [
      0,
      3,
      "0",
      "3",
      Number.MAX_SAFE_INTEGER,
      String(Number.MAX_SAFE_INTEGER),
    ])
      expect(queryTotalCount(value)).toBe(Number(value));
    for (const value of [
      null,
      "unknown",
      "03",
      "3.0",
      " 3",
      "-1",
      -1,
      1.5,
      "9007199254740992",
    ])
      expect(queryTotalCount(value)).toBeUndefined();
    const view = {
      pointer: "/items",
      counters: ["numberOfElements"],
      query: { totals: ["total"] },
    };
    const items = [{ id: 1 }];
    for (const [recorded, rendered] of [
      [{}, {}],
      [{ total: null }, { total: null }],
      [{ total: 3 }, { total: 7 }],
      [{ total: "3" }, { total: "7" }],
      [{ total: "03" }, { total: "03" }],
    ] as const)
      expect(
        renderQueryList(
          view,
          { ...recorded, items: [], numberOfElements: 0 },
          items,
          7,
        ),
      ).toEqual({ ...rendered, items, numberOfElements: 1 });
  });

  it("sorts names and preserves state order and positional evidence for case-only ties", () => {
    const first = entity({ id: 10, name: "alpha" });
    const second = entity({ id: 11, name: "Alpha" });
    const later = entity({ id: 12, name: "Beta" });
    for (const ties of [
      [first, second],
      [second, first],
    ]) {
      const input = [later, ...ties];
      expect(
        evaluateQuery(
          { sort: { role: "sort" } },
          singleQueryValues("?sort=name")!,
          input,
        ),
      ).toEqual({ page: [...ties, later], total: 3, positional: ties });
      expect(input).toEqual([later, ...ties]);
    }
  });

  it("orders mixed numeric and text keys as text regardless of the input order", () => {
    const a = entity({ id: 1, rank: 2 });
    const b = entity({ id: 2, rank: 10 });
    const c = entity({ id: 3, rank: "11" });
    const parameters = {
      sort: { role: "sort" },
      limit: { role: "limit" },
    } as const;
    for (const rows of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]) {
      const sorted = (query: string) =>
        evaluateQuery(parameters, singleQueryValues(query)!, rows)?.page;
      expect(sorted("?sort=rank")).toEqual([b, c, a]);
      expect(sorted("?sort=-rank")).toEqual([a, c, b]);
      expect(sorted("?sort=rank&limit=1")).toEqual([b]);
    }
  });

  it("keeps mixed ties together and in their original order", () => {
    const a = entity({ id: 1, rank: 2 });
    const b = entity({ id: 2, rank: 10 });
    const c = entity({ id: 3, rank: "2" });
    for (const [first, last] of [
      [a, c],
      [c, a],
    ] as const) {
      expect(
        evaluateQuery(
          { sort: { role: "sort" } },
          singleQueryValues("?sort=rank")!,
          [first, b, last],
        ),
      ).toEqual({
        page: [b, first, last],
        total: 3,
        positional: [first, last],
      });
    }
  });

  it("uses numeric order when the filter excludes all text keys", () => {
    const a = entity({ id: 1, rank: 2, shelf: "a" });
    const b = entity({ id: 2, rank: 10, shelf: "a" });
    const c = entity({ id: 3, rank: "11", shelf: "b" });
    expect(
      evaluateQuery(
        {
          shelf: { role: "filter", field: "shelf" },
          sort: { role: "sort" },
          limit: { role: "limit" },
        },
        singleQueryValues("?shelf=a&sort=rank&limit=1")!,
        [c, b, a],
      )?.page,
    ).toEqual([a]);
  });

  it("keeps numeric page offsets when other keys are null", () => {
    const a = entity({ id: 1, rank: 2 });
    const b = entity({ id: 2, rank: 10 });
    const c = entity({ id: 3, rank: null });
    expect(
      evaluateQuery(
        {
          sort: { role: "sort" },
          limit: { role: "limit" },
          offset: { role: "offset" },
        },
        singleQueryValues("?sort=rank&offset=1&limit=1")!,
        [c, b, a],
      ),
    ).toEqual({ page: [b], total: 3, positional: [] });
  });

  it("keeps numeric ties and case-insensitive text ties positional after sorting", () => {
    const rows = [
      entity({ id: 1, rank: 2, name: "delta" }),
      entity({ id: 2, rank: 1, name: "Echo" }),
      entity({ id: 3, rank: 2, name: "echo" }),
      entity({ id: 4, rank: 1, name: "Foxtrot" }),
    ];
    const byRank = evaluateQuery(
      { sort: { role: "sort" } },
      singleQueryValues("?sort=rank")!,
      rows,
    );
    expect(byRank?.page.map((row) => row.id)).toEqual(["2", "4", "1", "3"]);
    expect(
      byRank?.positional === "all"
        ? []
        : byRank?.positional.map((row) => row.id),
    ).toEqual(["2", "4", "1", "3"]);
    const byName = evaluateQuery(
      { sort: { role: "sort" } },
      singleQueryValues("?sort=name")!,
      rows,
    );
    expect(byName?.page.map((row) => row.id)).toEqual(["1", "2", "3", "4"]);
    expect(
      byName?.positional === "all"
        ? []
        : byName?.positional.map((row) => row.id),
    ).toEqual(["2", "3"]);
  });

  it("answers a sort of an emptied collection with no entities rather than giving up", () => {
    expect(
      evaluateQuery(
        { sort: { role: "sort" } },
        singleQueryValues("?sort=-id")!,
        [],
      ),
    ).toEqual({ page: [], total: 0, positional: "all" });
  });

  it("learns no search from a term that matched no field, keeping it inert", () => {
    const learned = learnQuery([line("?q=", [1, 2, 3, 4], 20)]);
    expect(learned?.parameters["q"]).toEqual({ role: "inert", values: [""] });
  });

  it("explains no line with more query names than it can search, without exhausting the stack", () => {
    const values = new Map(
      Array.from({ length: 5_000 }, (_, index) => [`p${String(index)}`, "x"]),
    );
    const choices = lineChoices(
      values,
      BOOKS.map((entry) => entry.fields),
    );
    expect(choices).toEqual([]);
    expect(
      explainLine({ ordinal: 0, values, listed: [], choices, entities: BOOKS }),
    ).toBeUndefined();
  });
});

describe("parameters that ask for an order", () => {
  it("cannot apply a direction without a sort field, even when the recorded order happens to match", () => {
    expect(explainLine(line("?direction=desc", [1, 2, 3, 4]))).toBeUndefined();
    const parameters = { direction: { role: "direction" } } as const;
    expect(ids("?direction=asc", parameters)).toBeUndefined();
    expect(ids("?direction=desc", parameters)).toBeUndefined();
    expect(
      ids("?sort=id&direction=desc", { ...parameters, sort: { role: "sort" } }),
    ).toEqual(["4", "3", "2", "1"]);
  });

  it("reads a sort field in any spelling as a sort, never as a parameter without effect", () => {
    expect(explainLine(line("?_sort=id&_order=DESC", [4, 3, 2, 1]))).toEqual({
      _sort: { role: "sort" },
      _order: { role: "direction" },
    });
    expect(
      explainLine(line("?sortKey=id&sortDirection=descending", [4, 3, 2, 1])),
    ).toEqual({
      sortKey: { role: "sort" },
      sortDirection: { role: "direction" },
    });
    expect(explainLine(line("?_sort=newest", [1, 2, 3, 4]))).toBeUndefined();
  });

  it("reads a direction name given no direction as an ordinary parameter", () => {
    expect(explainLine(line("?direction=shared-by", [1, 2, 3, 4]))).toEqual({
      direction: { role: "inert", values: ["shared-by"] },
    });
    expect(explainLine(line("?reverse=false", [1, 2, 3, 4]))).toEqual({
      reverse: { role: "inert", values: ["false"] },
    });
    expect(explainLine(line("?reverse=true", [1, 2, 3, 4]))).toBeUndefined();
  });
});

it("declines unsupported PostgREST filters before selecting rows", () => {
  const parameters = {
    id: { role: "filter", field: "id", syntax: "postgrest" },
    other: { role: "filter", field: "id", syntax: "postgrest" },
  } as const;
  const rows = [entity({ id: 1 }), entity({ id: 2 }), entity({ id: null })];
  for (const bad of [
    "eq.otherBad",
    "neq.otherBad",
    "in.(1,otherBad)",
    "gt.otherBad",
    "not.eq.otherBad",
  ])
    for (const prefix of [[], [["other", "eq.99"]]] as const)
      expect(
        evaluateQuery(parameters, new Map([...prefix, ["id", bad]]), rows),
      ).toBeUndefined();
  expect(
    evaluateQuery(parameters, new Map([["id", "eq.1"]]), rows)?.page.map(
      (row) => row.fields["id"],
    ),
  ).toEqual([1]);
  expect(
    evaluateQuery(parameters, new Map([["id", "is.null"]]), rows)?.page,
  ).toEqual([rows[2]]);
  expect(
    evaluateQuery(parameters, new Map([["id", "eq.otherBad"]]), [
      entity({ id: null }),
    ]),
  ).toBeUndefined();
});

it("keeps PostgREST numeric ordering without guessing text collation", () => {
  const parameters = { order: { role: "sort", syntax: "postgrest" } } as const;
  const rows = [
    entity({ id: 1, title: "a" }),
    entity({ id: 2, title: "B" }),
    entity({ id: null, title: "c" }),
  ];
  expect(
    evaluateQuery(parameters, new Map([["order", "title.asc"]]), rows),
  ).toBeUndefined();
  expect(
    evaluateQuery(parameters, new Map([["order", "id.asc"]]), rows)?.page.map(
      (row) => row.fields["id"],
    ),
  ).toEqual([1, 2, null]);
  expect(
    evaluateQuery(parameters, new Map([["order", "id.desc"]]), rows)?.page.map(
      (row) => row.fields["id"],
    ),
  ).toEqual([null, 2, 1]);
  expect(
    evaluateQuery(
      parameters,
      new Map([["order", "id.desc.nullslast"]]),
      rows,
    )?.page.map((row) => row.fields["id"]),
  ).toEqual([2, 1, null]);
  expect(
    evaluateQuery(
      { order: { role: "sort" } },
      new Map([["order", "title:asc"]]),
      rows,
    )?.page.map((row) => row.fields["title"]),
  ).toEqual(["a", "B", "c"]);
});

it("requires Boolean evidence for Boolean IS predicates and decimal evidence for decimal operands", () => {
  const parameters = {
    id: { role: "filter", field: "id", syntax: "postgrest" },
  } as const;
  for (const value of [
    "is.true",
    "is.false",
    "is.unknown",
    "not.is.false",
    "eq.1.0",
    "eq.1e0",
    "in.(1,2e0)",
  ])
    expect(
      evaluateQuery(parameters, new Map([["id", value]]), [
        entity({ id: 1 }),
        entity({ id: 2 }),
      ]),
    ).toBeUndefined();
  for (const value of ["is.true", "is.false", "is.unknown"])
    for (const id of ["text", null])
      expect(
        evaluateQuery(parameters, new Map([["id", value]]), [entity({ id })]),
      ).toBeUndefined();
  const booleans = [
    entity({ id: true }),
    entity({ id: false }),
    entity({ id: null }),
  ];
  for (const [value, index] of [
    ["is.true", 0],
    ["is.false", 1],
    ["is.unknown", 2],
  ] as const)
    expect(
      evaluateQuery(parameters, new Map([["id", value]]), booleans)?.page,
    ).toEqual([booleans[index]]);
  expect(
    evaluateQuery(parameters, new Map([["id", "eq.1.50"]]), [
      entity({ id: 1.5 }),
      entity({ id: 2 }),
    ])?.page.map((row) => row.fields["id"]),
  ).toEqual([1.5]);
});

it("retains PostgREST operand evidence after the final row disappears", () => {
  const filter = (
    observed_types: readonly ("string" | "integer" | "decimal" | "boolean")[],
  ) =>
    ({
      field: {
        role: "filter",
        field: "field",
        syntax: "postgrest",
        observed_types: Array.from(observed_types),
      },
    }) as const;
  for (const [types, value] of [
    [["string"], "eq.new"],
    [["string"], "like.*new*"],
    [["integer"], "eq.2"],
    [["boolean"], "is.true"],
    [["decimal"], "eq.1.5"],
  ] as const)
    expect(
      evaluateQuery(filter(types), new Map([["field", value]]), [])?.page,
    ).toEqual([]);
  for (const [types, value] of [
    [["integer"], "eq.1.5"],
    [["integer"], "in.(1,2e0)"],
    [["integer"], "is.true"],
    [["boolean"], "eq.not-a-boolean"],
  ] as const)
    expect(
      evaluateQuery(filter(types), new Map([["field", value]]), []),
    ).toBeUndefined();
  expect(
    evaluateQuery(filter(["integer"]), new Map([["field", "eq.2"]]), [
      entity({ field: "new-type" }),
    ])?.page,
  ).toEqual([]);
  expect(
    evaluateQuery(filter(["boolean"]), new Map([["field", "is.true"]]), [
      entity({ field: "new-type" }),
    ]),
  ).toBeUndefined();
  expect(
    evaluateQuery(
      {
        field: { role: "filter", field: "field", syntax: "postgrest" },
      },
      new Map([["field", "eq.new"]]),
      [],
    ),
  ).toBeUndefined();
});
