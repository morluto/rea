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
    { kind: "row_absent", where: { body: "alpha", saved: 0 } },
  ]);
});
