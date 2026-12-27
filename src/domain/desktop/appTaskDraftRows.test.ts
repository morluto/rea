import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { evaluateTaskChecks } from "./appTaskChecks.js";
import { draftOf, passing, statePath } from "./appTaskDraft.fixture.js";

const FILE = "Documents/notes.db";
const table = (body: string, truncated = false) => ({
  columns: ["id", "body"],
  primary_key: ["id"],
  rows: [[1, body]],
  truncated,
});
const database = (tables: JsonValue, tables_truncated = false) => ({
  tables,
  tables_truncated,
});
const draft = (before: JsonValue, after: JsonValue) =>
  draftOf({ [FILE]: statePath("document", "sqlite", before, after) })[0];

describe("clearing a SQLite table", () => {
  it.each([1, 24])(
    "requires the empty table after clearing %i rows",
    (count) => {
      const name = "saved/notes~1";
      const sibling = table("kept", true);
      const notes = (rows: JsonValue[][]) =>
        database({
          [name]: {
            ...table(""),
            rows,
            primary_key: count === 1 ? ["id"] : [],
          },
          sibling,
        });
      const before = notes(
        Array.from({ length: count }, (_, id) => [id, "old"]),
      );
      const after = notes([]);
      const checks = draft(before, after)?.suggested ?? [];
      const passes = (view: JsonValue) =>
        passing(FILE, view, checks, "sqlite").every(Boolean);
      expect(passes(after)).toBe(true);
      expect(passes(before)).toBe(false);
      expect.soft(passes(database({ sibling }))).toBe(false);
      expect.soft(passes(notes([[99, "unrelated"]]))).toBe(false);
      expect(passes(database({ [name]: table("partial", true) }))).toBe(false);
      expect(checks).toHaveLength(2);
    },
  );

  it("never sends just one half of a clear when one suggestion slot remains", () => {
    const state = (saved: boolean) =>
      database({
        first: {
          ...table(""),
          rows: Array.from({ length: 9 }, (_, id) => [
            id,
            saved ? "new" : "old",
          ]),
        },
        notes: { ...table(""), rows: saved ? [] : [[1, "old"]] },
        last: table(saved ? "changed" : "old"),
      });
    const checks = draft(state(false), state(true))?.suggested;
    expect(checks).toHaveLength(10);
    expect(checks?.at(-1)).toMatchObject({
      kind: "row_present",
      table: "last",
    });
  });
});

describe("SQLite draft row boundaries", () => {
  it.each([
    database({ notes: table("kept", true) }),
    database({ notes: { error: "permission denied" } }),
    database({}, true),
  ])(
    "keeps unknown baseline rows separate from known empty tables: %j",
    (before) => {
      const after = database({ notes: table("kept"), other: table("new") });
      const file = draft(before, after);
      expect(file).toBeDefined();
      expect(
        file?.suggested.some(
          (check) => "table" in check && check.table === "notes",
        ),
      ).toBe(false);
      expect(
        file?.suggested.some(
          (check) => "table" in check && check.table === "other",
        ),
      ).toBe(before.tables_truncated === false);
    },
  );

  it("retains checks for changes in fully read sibling tables", () => {
    const before = database({
      notes: table("kept", true),
      other: table("old"),
    });
    const after = database({ notes: table("kept"), other: table("new") });
    const checks = draft(before, after)?.suggested ?? [];
    expect(checks).toEqual([
      {
        kind: "row_present",
        file: FILE,
        table: "other",
        where: { id: 1, body: "new" },
      },
    ]);
    for (const [view, passed] of [
      [before, false],
      [after, true],
    ] as const)
      expect(
        evaluateTaskChecks(
          checks.map((check) => ({ ...check, id: "changed" })),
          new Map([[FILE, { format: "sqlite", view }]]),
        ).map((result) => result.passed),
      ).toEqual([passed]);
  });

  it("suggests only predicates that distinguish keyed rows after timestamp omission", () => {
    const saved = (stamp: string) =>
      database({
        notes: {
          columns: ["id", "body", "saved"],
          primary_key: ["id"],
          rows: [[1, "kept", stamp]],
          truncated: false,
        },
      });
    expect(
      draft(saved("2026-11-04 09:00:00"), saved("2026-11-04 10:00:00"))
        ?.suggested ?? [],
    ).toEqual([]);
  });

  it("compares projected predicates against siblings when timestamp keys are omitted", () => {
    const rows = (first: string) =>
      database({
        notes: {
          columns: ["stamp", "body"],
          primary_key: ["stamp"],
          rows: [
            ["2026-11-04 09:00:00", first],
            ["2026-11-04 10:00:00", "new"],
          ],
          truncated: false,
        },
      });
    const before = rows("old");
    const after = rows("new");
    expect(draft(before, after)?.suggested ?? []).toEqual([]);
  });

  it("keeps a newly created SQLite file's presence check", () => {
    const after = database({ notes: table("new") });
    const file = draftOf({
      [FILE]: statePath("document", "sqlite", null, after),
    })[0];
    expect(file?.suggested).toEqual([{ kind: "file_present", file: FILE }]);
  });

  it("retains changed cells when a rebuild leaves the row array identical", () => {
    const notes = (columns: string[], row: JsonValue[]) =>
      database({
        notes: { ...table(""), columns, rows: [row] },
      });
    const before = notes(["id", "title", "body"], [1, "A", "B"]);
    const reordered = ["id", "body", "title"];
    const after = notes(reordered, [1, "A", "B"]);
    const file = draft(before, after);
    expect(file?.change).toMatchObject({ changed: ["notes:[1]"] });
    const checks = file?.suggested ?? [];
    expect(passing(FILE, before, checks, "sqlite")).toEqual([false]);
    expect(passing(FILE, after, checks, "sqlite")).toEqual([true]);
  });

  it("compares keyed rows by column names through a table rebuild", () => {
    const before = database({ notes: table("kept") });
    const reordered = (body: string) =>
      database({
        notes: {
          columns: ["body", "id"],
          primary_key: ["id"],
          rows: [[body, 1]],
          truncated: false,
        },
      });
    expect(draft(before, reordered("kept"))).toBeUndefined();
    const after = reordered("edited");
    const checks = draft(before, after)?.suggested ?? [];
    expect(checks).toEqual([
      {
        kind: "row_present",
        file: FILE,
        table: "notes",
        where: { body: "edited", id: 1 },
      },
    ]);
    for (const [view, passed] of [
      [before, false],
      [after, true],
    ] as const)
      expect(
        evaluateTaskChecks(
          checks.map((check) => ({ ...check, id: "changed" })),
          new Map([[FILE, { format: "sqlite", view }]]),
        ).map((result) => result.passed),
      ).toEqual([passed]);
  });
});

it.each([{ primary_key: [] }, { primary_key: ["id"] }])(
  "counts duplicate removals after a reorder with primary key $primary_key",
  ({ primary_key }) => {
    const notes = (columns: string[], rows: JsonValue[][]) =>
      database({
        notes: { columns, primary_key, rows, truncated: false },
      });
    const row = [null, "A", "B"];
    const before = notes(["id", "title", "body"], [row, row]);
    const after = notes(["body", "id", "title"], [["B", null, "A"]]);
    const file = draft(before, after);
    expect(file?.change).toMatchObject({
      removed_count: 1,
      removed: ['notes:["B",null,"A"]#1'],
      added_count: 0,
      changed_count: 0,
    });
    expect(file?.suggested).toEqual([
      {
        kind: "row_count",
        file: FILE,
        table: "notes",
        where: { body: "B", id: null, title: "A" },
        equals: 1,
      },
      { kind: "row_count", file: FILE, table: "notes", equals: 1 },
    ]);
  },
);

it("reuses keyless row counts after a column reorder", () => {
  const rows = Array.from({ length: 128 }, (_, i) => [i, "note"]);
  const reordered = rows.map((row) => row.toReversed());
  let reads = 0;
  Object.defineProperty(rows[0]!, 0, {
    get() {
      reads += 1;
      return 0;
    },
  });
  const notes = (columns: string[], entries: JsonValue[][]) =>
    database({
      notes: { columns, primary_key: [], rows: entries, truncated: false },
    });
  const before = notes(["seq", "body"], rows);
  const after = notes(["body", "seq"], [...reordered, ["note", 0]]);
  expect(draft(before, after)?.suggested).toEqual([
    {
      kind: "row_count",
      file: FILE,
      table: "notes",
      where: { body: "note", seq: 0 },
      equals: 2,
    },
    { kind: "row_count", file: FILE, table: "notes", equals: 129 },
  ]);
  expect(reads).toBeLessThan(rows.length);
});

it.each(["same columns", "added column", "omitted timestamp"] as const)(
  "indexes SQLite row counts after a primary key migration with %s",
  (layout) => {
    const addedColumn = layout === "added column";
    const timestamp = layout === "omitted timestamp";
    const columns = ["id", "rank", "body", ...(timestamp ? ["saved"] : [])];
    const rows: JsonValue[][] = Array.from({ length: 128 }, (_, id) => [
      id,
      128 - id,
      { blob_hex: id.toString(16).padStart(2, "0") },
      ...(timestamp ? ["2026-11-04 09:00:00"] : []),
    ]);
    rows[0]![2] = { text: "\uFFFD", bytes_hex: "80" };
    const afterRows = rows.map((row) => [
      ...row,
      ...(addedColumn ? ["new column"] : []),
    ]);
    afterRows[0]![2] = { bytes_hex: "80", text: "\uFFFD" };
    let reads = 0;
    Object.defineProperty(rows[0]!, 0, {
      get() {
        reads++;
        return 0;
      },
    });
    const before = database({
      notes: {
        columns,
        primary_key: ["id"],
        rows,
        truncated: false,
      },
      other: table("old"),
    });
    const after = database({
      notes: {
        columns: [...columns, ...(addedColumn ? ["extra"] : [])],
        primary_key: ["rank"],
        rows: afterRows,
        truncated: false,
      },
      other: table("new"),
    });
    const checks = draft(before, after)?.suggested ?? [];
    if (addedColumn) {
      expect(checks[0]).toMatchObject({
        kind: "row_present",
        table: "notes",
        where: { id: 0, rank: 128, extra: "new column" },
      });
      expect(checks).toHaveLength(10);
    } else {
      expect(checks).toEqual([
        {
          kind: "row_present",
          file: FILE,
          table: "other",
          where: { id: 1, body: "new" },
        },
      ]);
    }
    expect(reads).toBeLessThan(10);
    expect(passing(FILE, after, checks, "sqlite").every(Boolean)).toBe(true);
    expect(passing(FILE, before, checks, "sqlite").some(Boolean)).toBe(false);
  },
);

it("compares wide reordered rows with a newly added field", () => {
  const names = Array.from({ length: 512 }, (_, i) => "field" + String(i));
  const values = names.map((_, i) => i);
  const before = database({
    notes: { ...table(""), columns: ["id", ...names], rows: [[1, ...values]] },
  });
  const after = database({
    notes: {
      ...table(""),
      columns: [...names.toReversed(), "id", "extra"],
      rows: [[...values.toReversed(), 1, "new"]],
    },
  });
  expect(draft(before, after)?.suggested).toEqual([
    {
      kind: "row_present",
      file: FILE,
      table: "notes",
      where: { id: 1, extra: "new" },
    },
  ]);
});

describe("SQLite rebuilds that change the key columns", () => {
  const notes = (primary_key: string[], body = "alpha") =>
    database({
      notes: {
        columns: ["id", "rank", "body"],
        primary_key,
        rows: [
          [1, 2, body],
          [2, 1, "beta"],
        ],
        truncated: false,
      },
    });

  it.each([
    { before: ["id"], after: ["rank"] },
    { before: ["id"], after: [] },
    { before: [], after: ["id"] },
    { before: ["id"], after: ["id", "rank"] },
  ])(
    "keeps unchanged rows when the key goes from $before to $after",
    ({ before, after }) => {
      expect(draft(notes(before), notes(after))).toBeUndefined();
    },
  );

  it("distinguishes the edited row from a neighbor with a matching former key", () => {
    const before = notes(["id"]);
    const after = notes(["rank"], "beta");
    const file = draft(before, after);
    const checks = file?.suggested ?? [];
    expect(passing(FILE, before, checks, "sqlite")).toContain(false);
    expect(passing(FILE, after, checks, "sqlite").every(Boolean)).toBe(true);
    expect(file?.change).toMatchObject({
      added: ['notes:[1,2,"beta"]'],
      removed: ['notes:[1,2,"alpha"]'],
      changed: [],
    });
  });

  it("keeps an edit to a shared column when a new layout has the same row array", () => {
    const view = (columns: string[], key: string) =>
      database({
        notes: {
          columns,
          primary_key: [key],
          rows: [[1, 2, "alpha"]],
          truncated: false,
        },
      });
    const before = view(["id", "rank", "body"], "id");
    const after = view(["rank", "seq", "body"], "rank");
    const file = draft(before, after);
    expect(file?.change).toMatchObject({ changed_count: 1 });
    const checks = file?.suggested ?? [];
    expect(passing(FILE, before, checks, "sqlite")).toContain(false);
    expect(passing(FILE, after, checks, "sqlite").every(Boolean)).toBe(true);
  });
});

describe("SQLite rebuilds that reorder composite keys", () => {
  const notes = (key: string[], rows: JsonValue[][]) =>
    database({
      notes: {
        columns: ["parent", "item", "body"],
        primary_key: key,
        rows,
        truncated: false,
      },
    });
  const rows = [
    [1, 2, "alpha"],
    [2, 1, "beta"],
  ];
  const seed = notes(["parent", "item"], rows);
  const reversed = ["item", "parent"];

  it("does not turn a new key order into row edits", () => {
    expect(draft(seed, notes(reversed, rows))).toBeUndefined();
  });

  it("checks the edited body even if it now equals the other row's body", () => {
    const end = notes(reversed, [
      [1, 2, "beta"],
      [2, 1, "beta"],
    ]);
    const file = draft(seed, end);
    const checks = file?.suggested ?? [];
    expect(passing(FILE, seed, checks, "sqlite")).toContain(false);
    expect(file?.change).toMatchObject({
      changed: ["notes:[2,1]"],
      added: [],
      removed: [],
    });
    expect(checks).toEqual([
      {
        kind: "row_present",
        file: FILE,
        table: "notes",
        where: { parent: 1, item: 2, body: "beta" },
      },
    ]);
    expect(passing(FILE, end, checks, "sqlite")).toEqual([true]);
  });

  it("reports removed keys in the same order as added keys", () => {
    const end = notes(reversed, [
      [1, 2, "alpha"],
      [3, 4, "gamma"],
    ]);
    expect(draft(seed, end)?.change).toMatchObject({
      added: ["notes:[4,3]"],
      removed: ["notes:[1,2]"],
      changed: [],
    });
  });
});

describe("new SQLite links", () => {
  const playlists = (...rows: number[][]) =>
    database({
      tracks: {
        columns: ["playlist", "track"],
        primary_key: ["playlist", "track"],
        rows: [[1, 10], [2, 20], ...rows],
        truncated: false,
      },
    });

  it("distinguishes a new link from another link of the same size", () => {
    const before = playlists();
    const after = playlists([1, 20]);
    const checks = draft(before, after)?.suggested ?? [];
    expect(passing(FILE, playlists([2, 10]), checks, "sqlite")).toContain(
      false,
    );
    expect(passing(FILE, before, checks, "sqlite")).toEqual([false, false]);
    expect(passing(FILE, after, checks, "sqlite")).toEqual([true, true]);
    expect(checks[0]).toEqual({
      kind: "row_present",
      file: FILE,
      table: "tracks",
      where: { playlist: 1, track: 20 },
    });
  });

  it("counts shared content when a replacement and an insert reuse it", () => {
    const notes = (...rows: JsonValue[][]) =>
      database({
        notes: {
          columns: ["parent", "id", "body"],
          primary_key: ["parent", "id"],
          rows,
          truncated: false,
        },
      });
    const kept = [2, 20, "beta"];
    const before = notes([1, 10, "alpha"], kept);
    const replay = (id: number, body: string, parent = 2) =>
      notes([1, id, body], kept, [parent, 40, "alpha"]);
    const checks = draft(before, replay(30, "alpha"))?.suggested ?? [];
    const accepts = (view: JsonValue) =>
      passing(FILE, view, checks, "sqlite").every(Boolean);
    expect(accepts(replay(50, "alpha"))).toBe(true);
    expect(accepts(replay(50, "wrong"))).toBe(false);
    expect(accepts(replay(50, "alpha", 1))).toBe(false);
    expect(checks).toContainEqual({
      kind: "row_count",
      file: FILE,
      table: "notes",
      where: { body: "alpha" },
      equals: 2,
    });
  });

  it("accepts a regenerated part while counting only the selected playlist", () => {
    const checks = draft(playlists(), playlists([1, 30]))?.suggested ?? [];
    expect(passing(FILE, playlists([1, 40]), checks, "sqlite")).toEqual([
      true,
      true,
    ]);
    expect(passing(FILE, playlists([2, 40]), checks, "sqlite")).toEqual([
      false,
      true,
    ]);
    expect(checks[0]).toMatchObject({
      kind: "row_count",
      where: { playlist: 1 },
      equals: 2,
    });
  });
});

describe("new rows with generated keys", () => {
  const notes = (bodies: string[], firstId = 1) =>
    database({
      notes: {
        ...table(""),
        rows: bodies.map((body, index) => [firstId + index, body]),
      },
    });
  const matches = (equals: number) => ({
    kind: "row_count",
    file: FILE,
    table: "notes",
    where: { body: "alpha" },
    equals,
  });
  const total = (equals: number) => ({
    kind: "row_count",
    file: FILE,
    table: "notes",
    equals,
  });

  it.each([0, 1])(
    "checks multiplicity with %i existing matches",
    (existing) => {
      const before = notes(["alpha"].slice(0, existing));
      const after = notes(["alpha", "alpha"]);
      const checks = draft(before, after)?.suggested ?? [];
      expect(passing(FILE, notes(["alpha", "beta"]), checks, "sqlite")).toEqual(
        [false, true],
      );
      expect(
        passing(FILE, notes(["alpha", "alpha"], 40), checks, "sqlite"),
      ).toEqual([true, true]);
      expect(checks).toEqual([matches(2), total(2)]);
    },
  );

  it("counts retained matches after omitting a timestamp", () => {
    const saved = (rows: JsonValue[][]) =>
      database({
        notes: { ...table(""), columns: ["id", "body", "saved"], rows },
      });
    const kept = [1, "alpha", null];
    const before = saved([kept]);
    const after = saved([kept, [2, "alpha", "2026-11-04 09:00:00"]]);
    expect(draft(before, after)?.suggested).toEqual([matches(2), total(2)]);
  });

  it("keeps a distinct insert beyond the suggestion limit of repeated rows", () => {
    const after = notes([...Array.from({ length: 12 }, () => "alpha"), "beta"]);
    expect(draft(notes([]), after)?.suggested).toEqual([
      matches(12),
      {
        kind: "row_present",
        file: FILE,
        table: "notes",
        where: { body: "beta" },
      },
      total(13),
    ]);
  });
});

it.each([{ primary_key: [] }, { primary_key: ["id"] }])(
  "counts newly added identical rows with primary key $primary_key",
  ({ primary_key }) => {
    const notes = (...bodies: string[]) =>
      database({
        notes: {
          columns: ["id", "body"],
          primary_key,
          rows: bodies.map((body) => [null, body]),
          truncated: false,
        },
      });
    const after = notes("alpha", "alpha");
    const checks = draft(notes(), after)?.suggested ?? [];
    expect(passing(FILE, after, checks, "sqlite")).toEqual([true, true]);
    expect(passing(FILE, notes("alpha", "beta"), checks, "sqlite")).toEqual([
      false,
      true,
    ]);
    expect(checks).toEqual([
      {
        kind: "row_count",
        file: FILE,
        table: "notes",
        where: { id: null, body: "alpha" },
        equals: 2,
      },
      { kind: "row_count", file: FILE, table: "notes", equals: 2 },
    ]);
  },
);

it("distinguishes full keyless row counts from projected matches", () => {
  const notes = (rows: JsonValue[][]) =>
    database({
      notes: {
        columns: ["body", "saved"],
        primary_key: [],
        rows,
        truncated: false,
      },
    });
  const repeated = ["alpha", null];
  const stamp = ["alpha", "2026-11-04 09:00:00"];
  const before = notes([repeated, ["alpha", 0]]);
  const after = notes([repeated, repeated]);
  expect(draft(before, after)?.suggested).toMatchObject([
    { kind: "row_count", where: { body: "alpha", saved: null }, equals: 2 },
    { kind: "row_absent", where: { body: "alpha", saved: 0 } },
  ]);
  expect(draft(before, notes([repeated, stamp]))?.suggested).toMatchObject([
    { kind: "file_present", file: FILE },
    { kind: "row_absent", where: { body: "alpha", saved: 0 } },
  ]);
});

it.each([{ primary_key: [] }, { primary_key: ["id"] }])(
  "requires the retained rows after a bulk deletion with primary key $primary_key",
  ({ primary_key }) => {
    const notes = (rows: JsonValue[][]) =>
      database({ notes: { ...table(""), primary_key, rows } });
    const rows = Array.from({ length: 11 }, (_, id) => [id, "note"]);
    const after = notes(rows.slice(0, 1));
    const checks = draft(notes(rows), after)?.suggested ?? [];
    const passes = (view: JsonValue) =>
      passing(FILE, view, checks, "sqlite").every(Boolean);
    expect(passes(after)).toBe(true);
    expect.soft(passes(database({}))).toBe(false);
    expect.soft(passes(notes([]))).toBe(false);
    expect.soft(passes(notes([rows[0]!, rows[10]!]))).toBe(false);
    expect(passes(notes([rows[1]!]))).toBe(false);
    expect(checks).toHaveLength(10);
  },
);

it.each(["insert", "delete"] as const)(
  "stops matching rows once a bulk %s fills the draft",
  (operation) => {
    const deleting = operation === "delete";
    const rows = Array.from({ length: 128 }, (_, id) => [
      id,
      "2026-11-04 09:00:00",
    ]);
    let reads = 0;
    Object.defineProperty(rows[0]!, 0, {
      get() {
        reads += 1;
        return 0;
      },
    });
    const notes = (entries: JsonValue[][]) =>
      database({
        notes: {
          columns: ["id", "saved"],
          primary_key: deleting ? ["id"] : [],
          rows: entries,
          truncated: false,
        },
      });
    const before = notes(deleting ? rows : []);
    const after = notes(deleting ? rows.slice(0, 1) : rows);
    const checks = draft(before, after)?.suggested ?? [];
    expect(checks).toHaveLength(10);
    expect(checks.at(-2)).toEqual({
      kind: deleting ? "row_absent" : "row_present",
      file: FILE,
      table: "notes",
      where: { id: deleting ? 9 : 8 },
    });
    expect(checks.at(-1)).toEqual({
      kind: "row_count",
      file: FILE,
      table: "notes",
      equals: deleting ? 1 : rows.length,
    });
    const replay = notes(deleting ? [] : rows.slice(0, -1));
    expect(passing(FILE, replay, checks, "sqlite")).toContain(false);
    expect(reads).toBeLessThan(rows.length);
    expect(passing(FILE, after, checks, "sqlite").every(Boolean)).toBe(true);
    expect(passing(FILE, before, checks, "sqlite").every(Boolean)).toBe(false);
  },
);
