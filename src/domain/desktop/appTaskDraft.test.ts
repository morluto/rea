import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { parseDesktopTask } from "./appTask.js";
import { evaluateTaskChecks } from "./appTaskChecks.js";
import { draftTaskFiles, type TaskDraftFile } from "./appTaskDraft.js";
import {
  draftFile,
  draftOf,
  expectedValueCheck,
  passing as passingChecks,
  statePath,
  xml,
} from "./appTaskDraft.fixture.js";
import { innermost } from "./appTaskDraftNamed.js";
import { leftOutFiles } from "./appExportUnowned.js";
import type { DesktopStatePath } from "./desktopState.js";
import { textView, xmlView } from "./stateFormats.js";
import { locatePointer } from "./viewPointer.js";

describe("innermost draft pointers", () => {
  it("keeps empty and single-pointer inputs", () => {
    expect(innermost([])).toEqual([]);
    expect(innermost([""])).toEqual([""]);
  });

  it("drops listed containers and keeps duplicate leaves in input order", () => {
    expect(
      innermost(["/ab", "/a/x", "/a", "", "/a/x/deep", "/a/z", "/a/x/deep"]),
    ).toEqual(["/ab", "/a/x/deep", "/a/z", "/a/x/deep"]);
  });

  it("uses slash boundaries while preserving escaped separators", () => {
    expect(innermost(["/a~1b", "/a", "/a/b", "/a~0b", "/ab"])).toEqual([
      "/a~1b",
      "/a/b",
      "/a~0b",
      "/ab",
    ]);
  });
});

type Format = DesktopStatePath["format"];

const version = (
  index: number,
  format: Format,
  view: JsonValue | null,
  sha256: string | null = `${String(index)}`.repeat(64).slice(0, 64),
) => ({
  checkpoint_index: index,
  checkpoint: index === 0 ? "baseline" : "saved",
  present: view !== null,
  sha256: view === null ? null : sha256,
  format: view === null ? null : format,
  view,
  view_error: null,
});

const path = (
  role: DesktopStatePath["role"],
  format: Format,
  before: JsonValue | null,
  after: JsonValue | null,
): DesktopStatePath =>
  statePath(role, format, before, after, ["baseline", "saved"]);

const text = (...lines: string[]) => ({
  lines,
  line_count: lines.length,
  truncated: false,
});

const draft = (files: Record<string, DesktopStatePath>) =>
  draftOf(files, [], [], (home) => home !== "elsewhere");

it("omits checks for a lock left out of a selected folder but retains an explicitly selected lock", () => {
  const files = new Map(
    Object.entries({
      "Documents/plan.vym": path("document", "text", text("old"), text("new")),
      "Documents/plan.vym.lock": path(
        "document",
        "text",
        text("pid 1"),
        text("pid 2"),
      ),
    }),
  );
  const ends = { seed: 0, end: 1 };
  const fromFolder = draftTaskFiles(
    files,
    () => true,
    ends,
    leftOutFiles(files, [], ["Documents"]),
  );
  expect(
    fromFolder.find(({ file }) => file === "Documents/plan.vym")?.suggested
      .length,
  ).toBeGreaterThan(0);
  expect(
    fromFolder.find(({ file }) => file === "Documents/plan.vym.lock"),
  ).toMatchObject({ suggested: [], values: [], guards: [] });
  const explicit = draftTaskFiles(
    files,
    () => true,
    ends,
    leftOutFiles(files, [], ["Documents/plan.vym.lock"]),
  );
  expect(
    explicit.find(({ file }) => file === "Documents/plan.vym.lock")?.suggested
      .length,
  ).toBeGreaterThan(0);
});

it.each(["insert", "delete"])(
  "rejects a CSV %s that skips repeated readings in separate sensor groups",
  (edit) => {
    const file = "Documents/readings.csv";
    const readings = (copies: number, spike: boolean) =>
      text(
        "sensor,value",
        "1,0",
        ...Array<string>(copies).fill("1,0"),
        ...(spike ? ["1,1"] : []),
        "2,7",
        "3,0",
        ...Array<string>(copies).fill("3,0"),
      );
    const small = readings(0, false);
    const full = readings(125, true);
    const [before, after, partial, offByTwo] =
      edit === "insert"
        ? ([small, full, readings(0, true), readings(124, true)] as const)
        : ([full, small, readings(125, false), readings(1, false)] as const);
    const { suggested, guards } = draftFile(file, "text", before, after);
    const passes = (view: JsonValue) =>
      passingChecks(file, view, [...suggested, ...guards], "text").every(
        Boolean,
      );

    expect(passes(after)).toBe(true);
    expect(passes(partial)).toBe(false);
    expect(passes(offByTwo)).toBe(false);
  },
);

it.each(["insert", "delete"])(
  "rejects a bulk %s that updates the CSV total but skips the readings",
  (edit) => {
    const file = "Documents/readings.csv";
    const readings = (copies: number, total: number) =>
      text(
        "sensor,value",
        ...Array<string>(copies).fill("1,0"),
        "2,7",
        `Total,${String(total)}`,
      );
    const [start, end] =
      edit === "insert" ? ([1, 251] as const) : ([251, 1] as const);
    const before = readings(start, start + 1);
    const after = readings(end, end + 1);
    const { suggested, guards } = draftFile(file, "text", before, after);
    const passes = (view: JsonValue) =>
      passingChecks(file, view, [...suggested, ...guards], "text").every(
        Boolean,
      );

    expect(passes(after)).toBe(true);
    expect(passes(readings(start, end + 1))).toBe(false);
    expect(passes(readings(end + 1, end + 1))).toBe(false);
    expect(passes(readings(end, start + 1))).toBe(false);
  },
);

it("does not infer a bulk insertion when the retained rows changed order", () => {
  const before = text("sensor,value", "1,0", "2,7", "3,0");
  const after = text(
    "sensor,value",
    "2,7",
    ...Array<string>(250).fill("1,0"),
    "3,0",
  );
  const { suggested } = draftFile(
    "Documents/readings.csv",
    "text",
    before,
    after,
  );
  expect(suggested).not.toContainEqual(
    expect.objectContaining({ kind: "line_count", contains: "" }),
  );
});

it.each([
  [11, 11],
  [250, 250],
  [250, 251],
  [250, 249],
])("checks the new prices when replacing %i rows with %i", (before, count) => {
  const file = "Documents/prices.csv";
  const rows = (price: number, length = count) =>
    Array.from({ length }, (_, i) => `R${i},${price}`);
  const table = (items: string[]) => text("Product,Price", ...items);
  const old = rows(10, before);
  const updated = rows(20);
  const { suggested } = draftFile(file, "text", table(old), table(updated));
  const accepts = (items: string[]) =>
    passingChecks(file, table(items), suggested, "text").every(Boolean);
  expect(accepts(updated)).toBe(true);
  expect(accepts(old)).toBe(false);
  expect(accepts(rows(25))).toBe(false);
  expect(accepts(["R0,10", ...updated.slice(1)])).toBe(false);
  expect(accepts([...updated.slice(0, -1), old.at(-1)!])).toBe(false);
  expect(accepts([...updated, "extra,10"])).toBe(false);
  expect(suggested.length).toBeLessThanOrEqual(10);
  const sample = suggested.find((check) => check.kind === "lines_present");
  expect(sample?.lines).toHaveLength(9);
  const omitted = updated.find((line) => !sample?.lines.includes(line));
  expect(accepts(updated.filter((line) => line !== omitted))).toBe(false);
});

it.each(["rewrite", "create", "replace placeholder"])(
  "keeps the total when sampled prices repeat (%s)",
  (edit) => {
    const items = (price: number) =>
      Array.from({ length: 30 }, (_, i) => `R${i},${price}`);
    const file = "Documents/prices.csv";
    const before =
      edit === "create"
        ? null
        : edit === "rewrite"
          ? text(...items(10))
          : text("pending");
    const updated = items(20);
    const after = text(...updated, ...updated);
    const { suggested } = draftFile(file, "text", before, after);
    const passes = (view: JsonValue) =>
      passingChecks(file, view, suggested, "text").every(Boolean);

    expect(suggested.length).toBeLessThanOrEqual(10);
    expect(passes(after)).toBe(true);
    expect(passes(text(...after.lines, "extra,10"))).toBe(false);
    expect(passes(text("R0,10", ...after.lines.slice(1)))).toBe(false);
    if (edit === "create")
      expect(suggested).toContainEqual({ kind: "file_present", file });
    if (edit === "replace placeholder")
      expect(suggested).toContainEqual({
        kind: "lines_absent",
        file,
        lines: ["pending"],
      });
  },
);

it("omits an unchanged total if no short new line can distinguish the rewrite", () => {
  const batch = (prefix: string) =>
    text(...Array.from({ length: 11 }, (_, i) => `${prefix.repeat(2001)}${i}`));
  const { suggested } = draftFile(
    "Documents/orders.csv",
    "text",
    batch("A"),
    batch("B"),
  );
  expect(suggested).toEqual([]);
});

it("does not sample a partial rewrite or replace an existing count", () => {
  const file = "Documents/orders.csv";
  const batch = (prefix: string) =>
    Array.from({ length: 11 }, (_, i) => `${prefix}${i},20`);
  const seed = text(...batch("A"), "Fee", "old");
  const end = text(...batch("B"), "Fee", "Fee");
  expect(draftFile(file, "text", seed, end).suggested).toEqual([
    { kind: "line_count", file, contains: "", equals: 13 },
    { kind: "line_count", file, exact: "Fee", equals: 2 },
  ]);
  const cut = { ...end, truncated: true, line_count: 100 };
  expect(draftFile(file, "text", seed, cut).suggested).toEqual([]);
});

it("does not freeze generated IDs when sampling an XML text fallback", () => {
  const map = (prefix: string) =>
    text(
      '<!DOCTYPE map [<!ENTITY label "Trip">]>',
      "<map>",
      ...Array.from(
        { length: 12 },
        (_, i) => `<node TEXT="Trip" ID="ID_${prefix}${i}"/>`,
      ),
      "</map>",
    );
  const { suggested } = draftFile(
    "Documents/trip.mm",
    "text",
    map("123456"),
    map("654321"),
  );
  expect(suggested).toEqual([]);
});

describe("draftTaskFiles for bulk text exports", () => {
  it.each([
    { scenario: "creating a file", before: null },
    { scenario: "appending rows", before: text("Order,Total") },
    {
      scenario: "replacing a placeholder",
      before: text("Order,Total", "pending"),
    },
    {
      scenario: "replacing the same number of pending rows",
      before: text("Order,Total", ...Array<string>(11).fill("pending")),
    },
    {
      scenario: "replacing more pending rows than orders",
      before: text("Order,Total", ...Array<string>(20).fill("pending")),
    },
  ])("rejects incomplete bulk exports when $scenario", ({ before }) => {
    const file = "Documents/orders.csv";
    const rows = Array.from({ length: 11 }, (_, i) => `A${String(i)},5`);
    const after = text("Order,Total", ...rows);
    const { suggested } = draftFile(file, "text", before, after);
    const passes = (view: JsonValue) =>
      passingChecks(file, view, suggested, "text").every(Boolean);
    expect(passes(after)).toBe(true);
    const wrong = rows.map((line) => line.replace("A", "B"));
    expect(passes(text("Order,Total", ...wrong))).toBe(false);
    expect(passes(text("Order,Total", ...rows.with(-1, "B10,5")))).toBe(false);
    expect(passes(text("Order,Total"))).toBe(false);
    expect(passes(text())).toBe(false);
    expect(passes(text("Order,Total", ...rows.slice(1)))).toBe(false);
    expect(passes(text("Order,Total", ...rows, "extra"))).toBe(false);
    if (before?.lines.includes("pending"))
      expect(passes(text("Order,Total", "pending", ...rows.slice(1)))).toBe(
        false,
      );
  });

  it.each([0, 2, 11, 12, 13, 250])(
    "rejects a replay that removes %i placeholders and adds only the repeated fee",
    (placeholders) => {
      const file = "Documents/orders.csv";
      const header = "Order,Total";
      const fee = "Shipping,5";
      const orders = Array.from({ length: 11 }, (_, i) => `A${String(i)},20`);
      const before = text(
        header,
        fee,
        ...Array<string>(placeholders).fill("pending"),
      );
      const after = text(header, fee, ...orders, fee);
      const { suggested, guards } = draftFile(file, "text", before, after);
      const passes = (view: JsonValue) =>
        passingChecks(file, view, [...suggested, ...guards], "text").every(
          Boolean,
        );

      expect(passes(after)).toBe(true);
      expect(passes(text(header, fee, fee))).toBe(false);
      expect(passes(text(header, fee, ...orders, "extra,20"))).toBe(false);
      if (placeholders > 0)
        expect(
          passes(text(header, fee, "pending", ...orders.slice(1), fee)),
        ).toBe(false);
    },
  );

  it.each([null, 0, 1])(
    "rejects a shortened batch of identical readings with %s seed rows",
    (seed) => {
      const file = "Documents/readings.csv";
      const readings = (count: number) =>
        textView(["x,y", ...Array<string>(count).fill("0,0")].join("\r\n"));
      const before = seed === null ? null : readings(seed);
      const after = readings(250);
      const { suggested, guards } = draftFile(file, "text", before, after);
      const passes = (count: number) =>
        passingChecks(
          file,
          readings(count),
          [...suggested, ...guards],
          "text",
        ).every(Boolean);

      expect(passes(250)).toBe(true);
      expect(passes(1)).toBe(false);
      expect(passes(249)).toBe(false);
      expect(passes(251)).toBe(false);
    },
  );

  it.each(["insert", "delete"])(
    "rejects a CSV %s that skips the repeated readings before the last row",
    (edit) => {
      const file = "Documents/readings.csv";
      const readings = (...batch: string[]) =>
        text("x,y", "0,0", ...batch, "2,2");
      const repeated = Array<string>(249).fill("0,0");
      const full = readings(...repeated, "1,1");
      const [before, after, partial, substituted] =
        edit === "insert"
          ? ([
              readings(),
              full,
              readings("1,1"),
              readings(...repeated, "0,0"),
            ] as const)
          : ([
              full,
              readings(),
              readings(...repeated),
              text("x,y", "1,1", "2,2"),
            ] as const);
      const { suggested, guards } = draftFile(file, "text", before, after);
      const passes = (view: JsonValue) =>
        passingChecks(file, view, [...suggested, ...guards], "text").every(
          Boolean,
        );

      expect(passes(after)).toBe(true);
      expect(passes(partial)).toBe(false);
      expect(passes(substituted)).toBe(false);
    },
  );

  it("keeps all ten exact counts when no slot remains for a total", () => {
    const file = "Documents/orders.csv";
    const fees = Array.from({ length: 10 }, (_, i) => `Fee${String(i)},5`);
    const orders = Array.from({ length: 11 }, (_, i) => `A${String(i)},20`);
    const after = text(...fees, ...orders, ...fees);
    const { suggested } = draftFile(file, "text", text(...fees), after);
    expect(suggested).toEqual(
      fees.map((exact) => ({ kind: "line_count", file, exact, equals: 2 })),
    );
  });

  it("does not infer an export total from a truncated list", () => {
    const file = "Documents/orders.csv";
    const lines = Array.from({ length: 11 }, (_, i) => String(i));
    const after = { lines, line_count: 250, truncated: true };
    expect(draftFile(file, "text", null, after).suggested).toEqual([
      { kind: "file_present", file },
    ]);
  });

  it("does not infer growth from a truncated baseline", () => {
    const file = "Documents/orders.csv";
    const before = { lines: ["Shipping,5"], line_count: 250, truncated: true };
    const orders = Array.from({ length: 11 }, (_, i) => `A${String(i)},20`);
    const after = text("Shipping,5", ...orders, "Shipping,5");
    expect(draftFile(file, "text", before, after).suggested).not.toContainEqual(
      expect.objectContaining({ kind: "line_count", contains: "" }),
    );
  });
});

describe("draftTaskFiles", () => {
  it.each([
    ["text", text("milk", "bread"), text("milk")],
    ["json", { theme: "dark", wrap: true }, { theme: "dark" }],
    ["keyfile", { groups: { ui: { wrap: "1" } } }, { groups: { ui: {} } }],
  ] as const)(
    "keeps the %s document when only its contents were removed",
    (format, before, after) => {
      const file = "Documents/list";
      const { suggested } = draftFile(file, format, before, after);
      expect(passingChecks(file, before, suggested, format)).toContain(false);
      expect(passingChecks(file, after, suggested, format)).not.toContain(
        false,
      );
      const missing = evaluateTaskChecks(
        suggested.map((check, index) => ({ ...check, id: String(index) })),
        new Map(),
      );
      expect(missing.some(({ passed }) => !passed)).toBe(true);
    },
  );

  it.each([2, 100])(
    "requires a text file to remain empty after clearing %i lines",
    (count) => {
      const file = "Documents/notes.txt";
      const before = textView(
        Array.from({ length: count }, (_, i) => `note ${String(i)}`).join("\n"),
      );
      const after = textView("");
      const { suggested } = draftFile(file, "text", before, after);
      const task = parseDesktopTask({
        name: "notes",
        prompt: "Clear the notes file.",
        checks: suggested,
      });
      if (!task.ok) throw new Error(task.error);
      const passes = (view?: JsonValue) =>
        evaluateTaskChecks(
          task.value.checks,
          view === undefined
            ? new Map()
            : new Map([[file, { format: "text", view }]]),
        ).every(({ passed }) => passed);
      expect(passes(after)).toBe(true);
      expect(passes(before)).toBe(false);
      expect(passes(textView("unrelated"))).toBe(false);
      expect(passes(textView("\n"))).toBe(false);
      expect(passes()).toBe(false);
    },
  );

  it.each([{ added: [] }, { added: ["closed"] }])(
    "rejects a partial bulk text deletion with added lines $added",
    ({ added }) => {
      const file = "Documents/queue.txt";
      const old = Array.from({ length: 11 }, (_, i) => `job ${String(i)}`);
      const before = text("header", ...old);
      const after = text("header", ...added);
      const { suggested } = draftFile(file, "text", before, after);
      const passes = (view: JsonValue) =>
        passingChecks(file, view, suggested, "text").every(Boolean);
      expect(passes(after)).toBe(true);
      expect(passes(text("header", ...added, "job 0"))).toBe(false);
      expect(passes(text(...added))).toBe(false);
      expect(passes(before)).toBe(false);
      if (added.length > 0) expect(passes(text("header", "job 0"))).toBe(false);
    },
  );

  it("retains the file check within a full page of removals", () => {
    const file = "Documents/settings.json";
    const before = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [String(index), true]),
    );
    const { suggested } = draftFile(file, "json", before, {});
    expect(suggested).toHaveLength(10);
    expect(suggested).toContainEqual({ kind: "file_present", file });
    expect(passingChecks(file, before, suggested, "json")).toContain(false);
  });

  it("suggests the lines a document gained and lost, and leaves the app's state without views", () => {
    const [state, document] = draft({
      "Documents/todo.txt": path(
        "document",
        "text",
        text("buy bread"),
        text("buy milk"),
      ),
      ".config/app/state.txt": path(
        "application_state",
        "text",
        text("a"),
        text("b"),
      ),
      elsewhere: path("document", "text", text("a"), text("b")),
    });

    expect(document).toMatchObject({
      file: "Documents/todo.txt",
      change: { kind: "lines", added: ["buy milk"], removed: ["buy bread"] },
      suggested: [
        {
          kind: "lines_present",
          file: "Documents/todo.txt",
          lines: ["buy milk"],
        },
        {
          kind: "lines_absent",
          file: "Documents/todo.txt",
          lines: ["buy bread"],
        },
      ],
    });
    expect(state?.suggested).toEqual([]);
    expect(state?.final).not.toHaveProperty("view");
  });

  it("keeps the worded line count alongside the total for a large rewrite", () => {
    const file = "Documents/plate.dxf";
    const before = ["0", "CIRCLE", "0", "CIRCLE"];
    const after = [
      ...Array.from({ length: 20 }, (_, index) => `  ${String(index)}`),
      "0",
      "CIRCLE",
      "CIRCLE",
      "CIRCLE",
    ];
    const plate = draftFile(file, "text", text(...before), text(...after));
    const partial = text("0", "CIRCLE", "CIRCLE", "CIRCLE");

    expect(plate.suggested).toEqual([
      { kind: "line_count", file, contains: "", equals: after.length },
      { kind: "line_count", file, exact: "CIRCLE", equals: 3 },
    ]);
    expect(passingChecks(file, partial, plate.suggested, "text")).toEqual([
      false,
      true,
    ]);
    expect(plate.change).toMatchObject({
      line_counts: [
        { line: "0", baseline: 2, final: 1 },
        { line: "CIRCLE", baseline: 2, final: 3 },
      ],
    });
  });
});

describe("draftTaskFiles for structured views", () => {
  it("suggests key file values by pointer, leaving out times the app stamps", () => {
    const [settings] = draft({
      ".config/app/app.ini": path(
        "application_state",
        "keyfile",
        { groups: { "ui/main": { wrap: "false", old: "1" } } },
        {
          groups: {
            "ui/main": { wrap: "true", saved: "2026-11-04T10:00:00Z" },
          },
        },
      ),
    });

    expect(settings?.suggested).toEqual([
      expectedValueCheck(
        ".config/app/app.ini",
        "/groups/ui~1main/wrap",
        "true",
      ),
      {
        kind: "value_absent",
        file: ".config/app/app.ini",
        pointer: "/groups/ui~1main/old",
      },
    ]);
  });

  it("finds a key holding / and suggests an added JSON container through its members", () => {
    const [settings, document] = draft({
      ".config/app/app.ini": path(
        "application_state",
        "keyfile",
        { groups: { ui: { "size/w": "1" } } },
        { groups: { ui: { "size/w": "2" } } },
      ),
      ".config/app/state.json": path(
        "application_state",
        "json",
        {},
        { recent: [{ name: "a.txt" }], items: [] },
      ),
    });

    expect(settings?.suggested).toEqual([
      expectedValueCheck(".config/app/app.ini", "/groups/ui/size~1w", "2"),
    ]);
    expect(document?.suggested).toEqual([
      expectedValueCheck(
        ".config/app/state.json",
        "/recent/[name=a.txt]/name",
        "a.txt",
      ),
      expectedValueCheck(".config/app/state.json", "/items", []),
    ]);
  });

  it("suggests rows added, changed and removed, and the new row count", () => {
    const table = (rows: JsonValue[][]) => ({
      tables: {
        notes: {
          columns: ["id", "body", "done", "at"],
          primary_key: ["id"],
          rows,
          truncated: false,
        },
      },
      tables_truncated: false,
    });
    const [database] = draft({
      ".local/share/app/notes.db": path(
        "application_state",
        "sqlite",
        table([
          [1, "a", 0, "2026-11-04 09:00:00"],
          [2, "b", 0, "2026-11-04 09:00:00"],
          [3, "c", 0, "2026-11-04 09:00:00"],
        ]),
        table([
          [1, "a", 1, "2026-11-04 10:00:00"],
          [3, "c", 0, "2026-11-04 09:00:00"],
          [4, "d", 0, "2026-11-04 10:00:00"],
          [5, "e", 0, "2026-11-04 10:00:00"],
        ]),
      ),
    });
    const file = ".local/share/app/notes.db";

    expect(database?.suggested).toEqual([
      { kind: "row_present", file, table: "notes", where: { id: 1, done: 1 } },
      {
        kind: "row_present",
        file,
        table: "notes",
        where: { body: "d", done: 0 },
      },
      {
        kind: "row_present",
        file,
        table: "notes",
        where: { body: "e", done: 0 },
      },
      { kind: "row_absent", file, table: "notes", where: { id: 2 } },
      { kind: "row_count", file, table: "notes", equals: 4 },
    ]);
  });
});

it("suggests changes from known presence or comparable views", () => {
  const milk = text("milk");
  const created = path("document", "text", null, milk);
  const converted = path("document", "text", null, milk);
  converted.versions[0] = version(0, "json", { text: "milk" });
  const unchanged = path("document", "text", milk, milk);
  unchanged.versions[1] = {
    ...unchanged.versions[1]!,
    sha256: unchanged.versions[0]!.sha256,
  };
  const files = draft({
    "Documents/created.txt": created,
    "Documents/deleted.txt": path("document", "text", milk, null),
    "Documents/converted.txt": converted,
    "Documents/unchanged.txt": unchanged,
  });

  expect(
    files.map(({ file, change, suggested }) => ({ file, change, suggested })),
  ).toEqual([
    {
      file: "Documents/converted.txt",
      change: { kind: "format" },
      suggested: [],
    },
    {
      file: "Documents/created.txt",
      change: { kind: "created" },
      suggested: [
        { kind: "file_present", file: "Documents/created.txt" },
        {
          kind: "lines_present",
          file: "Documents/created.txt",
          lines: ["milk"],
        },
      ],
    },
    {
      file: "Documents/deleted.txt",
      change: { kind: "deleted" },
      suggested: [{ kind: "file_absent", file: "Documents/deleted.txt" }],
    },
  ]);
  expect(files[0]).toMatchObject({
    values: [],
    guards: [],
    notes: [{ code: "unreadable_view", file: "Documents/converted.txt" }],
  });
});

describe("draftTaskFiles for XML that uses namespaces", () => {
  it("suggests an element's whole text where its text changed, named by selector", () => {
    const poster = (headline: string): JsonValue => ({
      root: {
        name: "svg",
        attributes: {
          xmlns: "http://www.w3.org/2000/svg",
          "sodipodi:docname": "poster.svg",
        },
        children: [
          {
            name: "text",
            attributes: { id: "headline" },
            children: [headline],
          },
        ],
      },
      truncated: false,
    });

    const [document] = draft({
      "Pictures/poster.svg": path(
        "document",
        "xml",
        poster("Spring Bake Sale"),
        poster("Summer Bake Sale"),
      ),
    });

    expect(document?.suggested).toEqual([
      {
        kind: "text_equals",
        file: "Pictures/poster.svg",
        pointer: "/root/children/[name=text]",
        value: "Summer Bake Sale",
      },
    ]);
  });
});

describe("draftTaskFiles for an AbiWord document", () => {
  const FIXTURES = join(import.meta.dirname, "../../../tests/fixtures");
  const PARAGRAPH =
    "/root/children/[name=section][@xid=1]/children/[name=p][@xid=3]";

  it("suggests an AbiWord paragraph's whole text first, no save time, and nothing by position", async () => {
    const [before, after] = await Promise.all(
      ["before", "after"].map(async (end) =>
        xmlView(
          await readFile(join(FIXTURES, "abiword", end, "meeting.abw"), "utf8"),
        ),
      ),
    );
    if (before === undefined || after === undefined) throw new Error("fixture");

    const [document] = draft({
      "Documents/meeting.abw": path("document", "xml", before, after),
    });
    const suggested = document?.suggested ?? [];

    expect(suggested[0]).toEqual({
      kind: "text_equals",
      file: "Documents/meeting.abw",
      pointer: PARAGRAPH,
      value: "The team meeting starts at 3:30 in room 4.",
    });
    const pointers = suggested.flatMap((check) =>
      "pointer" in check ? [check.pointer] : [],
    );
    expect(pointers).toHaveLength(suggested.length);
    expect(
      suggested.filter(
        (check) =>
          "value" in check &&
          typeof check.value === "string" &&
          check.value.includes("09:20:31"),
      ),
    ).toEqual([]);
    for (const pointer of pointers) {
      const located = locatePointer(after, pointer, "xml");
      expect([pointer, located.byPosition]).toEqual([pointer, []]);
    }
    expect(
      pointers.filter((pointer) => pointer.startsWith(`${PARAGRAPH}/`)),
    ).toEqual([]);
  });
});

const meetingParagraph =
  "/root/children/[name=section][@xid=1]/children/[name=p][@xid=6]";
const meetingNote = (paragraph: JsonValue[]): JsonValue => ({
  root: xmlElement("abiword", {}, [
    xmlElement("section", { xid: "1" }, [
      xmlElement("p", { style: "Normal", xid: "5" }, ["Agenda"]),
      xmlElement("p", { style: "Normal", xid: "6" }, paragraph),
    ]),
  ]),
  truncated: false,
});
const abiWordRun = (text: string) =>
  xmlElement("c", { props: "lang:en-US" }, [text]);

describe("draftTaskFiles for text split into runs", () => {
  it("checks the paragraph's edit across different run boundaries", () => {
    const file = "Documents/note.abw";
    const edits: readonly (readonly [JsonValue[], JsonValue[]])[] = [
      [["Meeting at 2:00"], [abiWordRun("Meeting at 3:30")]],
      [[abiWordRun("Meeting at 2:00")], [abiWordRun("Meeting at 3:30")]],
      [
        ["Meeting at ", abiWordRun("2:00")],
        ["Meeting at ", abiWordRun("3:30")],
      ],
    ];
    for (const [old, edited] of edits) {
      const [document] = draft({
        [file]: path("document", "xml", meetingNote(old), meetingNote(edited)),
      });
      const checks = document?.suggested;
      expect(checks).toEqual([
        {
          kind: "text_equals",
          file,
          pointer: meetingParagraph,
          value: "Meeting at 3:30",
        },
      ]);
      expect(passing(file, checks, meetingNote(edited))).toEqual([true]);
      expect(
        passing(
          file,
          checks,
          meetingNote([
            abiWordRun("Meeting at "),
            abiWordRun("3"),
            ":",
            abiWordRun("30"),
          ]),
        ),
      ).toEqual([true]);
      expect(passing(file, checks, meetingNote(old))).toEqual([false]);
    }
  });

  it("keeps a text check through reflow when a nested marker contains selector-like text", () => {
    const file = "Documents/headline.xml";
    const note = (runs: readonly string[], marker = "Headline[@draft=first") =>
      xml(
        `<body><section id="headline"><p><marker id="${marker}"/>${runs
          .map((run) => `<span>${run}</span>`)
          .join(
            "",
          )}</p><p><marker id="Empty continuation"/></p></section><section id="details"><p>Saturday at 7 PM</p></section></body>`,
      );
    const seed = note(["Spring ", "Market"]);
    const saved = note(["Summer ", "Fair"]);
    const [document] = draft({ [file]: path("document", "xml", seed, saved) });

    const checks = document?.suggested;
    expect(checks).toEqual([
      {
        kind: "text_equals",
        file,
        pointer: "/root/children/[name=section][@id=headline]",
        value: "Summer Fair",
      },
    ]);
    expect(
      passing(file, checks, note(["Summer Fair"], "Updated style")),
    ).toEqual([true]);
    expect(passing(file, checks, seed)).toEqual([false]);
  });

  it("checks a rewritten archive paragraph and ignores formatting-only changes beside it", () => {
    const file = "Documents/list.odt";
    const span = (text: string) =>
      xmlElement("text:span", { "text:style-name": "T1" }, [text]);
    const list = (paragraph: JsonValue[], whitespace: string[]) =>
      listing([
        zipEntry("content.xml", "xml", {
          root: xmlElement("office:text", {}, [
            xmlElement("text:p", { "text:style-name": "Body" }, paragraph),
            xmlElement("text:list", {}, [
              xmlElement("text:list-item"),
              ...whitespace,
            ]),
          ]),
          truncated: false,
        }),
      ]);
    const before = list(["Buy bread"], ["\n"]);
    const after = list(
      [span("Buy "), span("oat"), " ", span("milk")],
      ["\n", "\n"],
    );
    const [document] = draft({
      [file]: path("document", "zip", before, after),
    });
    const checks = document?.suggested;
    expect(checks).toEqual([
      {
        kind: "text_equals",
        file,
        pointer: "/entries/[name=content.xml]/view/root/children/[name=text:p]",
        value: "Buy oat milk",
      },
    ]);
    expect(
      passing(file, checks, list(["Buy oat milk"], ["\n"]), "zip"),
    ).toEqual([true]);
    expect(passing(file, checks, before, "zip")).toEqual([false]);
  });
});

describe("draftTaskFiles for runs with attributes", () => {
  it("keeps a check on a changed attribute of a run both versions have when the paragraph's text check replaces the run's, whatever the attribute is called", () => {
    for (const key of ["xlink:href", "name", "attributes"]) {
      const note = (target: string, label: string): JsonValue => ({
        root: xmlElement("abiword", {}, [
          xmlElement("p", { xid: "6" }, [
            "Visit ",
            xmlElement("a", { [key]: target }, [label]),
          ]),
        ]),
        truncated: false,
      });

      const [file] = draft({
        "Documents/note.abw": path(
          "document",
          "xml",
          note("old-target", "Old"),
          note("new-target", "New"),
        ),
      });

      const paragraph = "/root/children/[name=p]";
      expect(file?.suggested).toEqual([
        expect.objectContaining({
          kind: "text_equals",
          pointer: paragraph,
          value: "Visit New",
        }),
        expect.objectContaining({
          kind: "value_equals",
          pointer: `${paragraph}/children/[name=a]/attributes/${key}`,
          value: "new-target",
        }),
      ]);
    }
  });
});

const passing = (
  file: string,
  suggested: TaskDraftFile["suggested"] | undefined,
  view: JsonValue,
  format: Format = "xml",
) => passingChecks(file, view, suggested ?? [], format);

describe("draftTaskFiles for runs added or removed whole", () => {
  it("suggests the paragraph's text where an edit adds or removes a run holding text, which other text in the run fails", () => {
    const edits = [
      {
        old: ["Meeting at "],
        edited: ["Meeting at ", abiWordRun("3:30")],
        text: "Meeting at 3:30",
        split: [abiWordRun("Meeting at 3"), ":30"],
        wrong: ["Meeting at ", abiWordRun("13:30")],
      },
      {
        old: ["Meeting at ", abiWordRun("3:30")],
        edited: ["Meeting at "],
        text: "Meeting at ",
        split: [abiWordRun("Meeting "), "at "],
        wrong: ["Meeting at ", abiWordRun("3:30")],
      },
    ];

    for (const { old, edited, text, split, wrong } of edits) {
      const [file] = draft({
        "Documents/note.abw": path(
          "document",
          "xml",
          meetingNote(old),
          meetingNote(edited),
        ),
      });

      expect(file?.suggested).toEqual([
        {
          kind: "text_equals",
          file: "Documents/note.abw",
          pointer:
            "/root/children/[name=section][@xid=1]/children/[name=p][@xid=6]",
          value: text,
        },
      ]);
      expect(
        [edited, split, wrong].map((saved) =>
          passing("Documents/note.abw", file?.suggested, meetingNote(saved)),
        ),
      ).toEqual([[true], [true], [false]]);
    }
  });

  it("suggests the paragraph's text where an edit adds a run, however deep in it the text sits, in the document's root too", () => {
    const inBody = (paragraph: JsonValue[]): JsonValue => ({
      root: xmlElement("body", {}, [xmlElement("p", {}, paragraph)]),
      truncated: false,
    });
    const asRoot = (paragraph: JsonValue[]): JsonValue => ({
      root: xmlElement("p", {}, paragraph),
      truncated: false,
    });
    const shapes = [
      [inBody, "/root/children/[name=p]"],
      [asRoot, "/root"],
    ] as const;
    const runs = [
      xmlElement("span", {}, [" world"]),
      xmlElement("span", {}, [xmlElement("b", {}, [" world"])]),
    ];

    for (const [document, pointer] of shapes)
      for (const added of runs) {
        const [file] = draft({
          "Documents/hello.xml": path(
            "document",
            "xml",
            document(["Hello"]),
            document(["Hello", added]),
          ),
        });

        expect(file?.suggested).toEqual([
          {
            kind: "text_equals",
            file: "Documents/hello.xml",
            pointer,
            value: "Hello world",
          },
        ]);
        expect(
          [
            ["Hello", added],
            ["Hello", xmlElement("span", {}, ["WRONG"])],
            ["Hello"],
          ].map((paragraph) =>
            passing(
              "Documents/hello.xml",
              file?.suggested,
              document(paragraph),
            ),
          ),
        ).toEqual([[true], [false], [false]]);
      }
  });
});

describe("draftTaskFiles for text in an element its tag names alone", () => {
  const LAYER = "/root/children/[name=g][@inkscape:label=Layer 1]";
  const BODY = "The bake sale opens at nine in the school hall. ".repeat(50);
  const poster = (
    attributes: Record<string, string>,
    headline: JsonValue[],
    body = BODY,
  ): JsonValue => ({
    root: xmlElement("svg", {}, [
      xmlElement("g", { "inkscape:label": "Layer 1" }, [
        xmlElement("text", attributes, headline),
        xmlElement("g", { id: "details" }, [
          xmlElement("text", { id: "body" }, [xmlElement("tspan", {}, [body])]),
        ]),
      ]),
      xmlElement("g", { "inkscape:label": "Layer 2" }),
    ]),
    truncated: false,
  });
  const tspan = (text: string, attributes: Record<string, string> = {}) =>
    xmlElement("tspan", attributes, [text]);

  it("names the text by its own unchanged attribute, an identifier first, where the layer is too long to check, so a save splitting it into runs passes", () => {
    const headline = { "xml:space": "preserve", id: "headline" };
    const [file] = draft({
      "Pictures/poster.svg": path(
        "document",
        "xml",
        poster(headline, [tspan("Spring Bake Sale")]),
        poster(headline, [tspan("Summer Bake Sale")]),
      ),
    });

    expect(file?.suggested).toEqual([
      {
        kind: "text_equals",
        file: "Pictures/poster.svg",
        pointer: `${LAYER}/children/[name=text][@id=headline]`,
        value: "Summer Bake Sale",
      },
    ]);
    expect(
      [
        [tspan("Summer Bake Sale")],
        [tspan("Summer "), tspan("Bake Sale")],
        [tspan("Spring Bake Sale")],
      ].map((saved) =>
        passing(
          "Pictures/poster.svg",
          file?.suggested,
          poster(headline, saved),
        ),
      ),
    ).toEqual([[true], [true], [false]]);

    const [renamed] = draft({
      "Pictures/poster.svg": path(
        "document",
        "xml",
        poster({ id: "headline" }, [tspan("Spring Bake Sale")]),
        poster({ id: "title" }, [tspan("Summer Bake Sale")]),
      ),
    });
    expect(
      renamed?.suggested.filter(({ kind }) => kind === "text_equals"),
    ).toEqual([]);
  });

  it("names the text by its own identifier ahead of a short layer, the outermost such first, and only by another attribute where the layer cannot take the check", async () => {
    const check = (pointer: string, value: string) => [
      { kind: "text_equals", file: "Pictures/poster.svg", pointer, value },
    ];
    const headline = { "xml:space": "preserve", id: "headline" };
    const short = (text: string) =>
      poster(headline, [tspan(text, { id: "tspan1" })], "Saturday");
    const [identified] = draft({
      "Pictures/poster.svg": path(
        "document",
        "xml",
        short("Spring Bake Sale"),
        short("Summer Bake Sale"),
      ),
    });
    expect(identified?.suggested).toEqual(
      check(`${LAYER}/children/[name=text][@id=headline]`, "Summer Bake Sale"),
    );

    const spaced = (body: string) => (text: string) =>
      poster({ "xml:space": "preserve" }, [tspan(text)], body);
    const [shortLayer, longLayer] = ["Saturday", BODY].map((body) =>
      draft({
        "Pictures/poster.svg": path(
          "document",
          "xml",
          spaced(body)("Spring Bake Sale"),
          spaced(body)("Summer Bake Sale"),
        ),
      }),
    );
    expect(shortLayer?.[0]?.suggested).toEqual(
      check(LAYER, "Summer Bake SaleSaturday"),
    );
    expect(longLayer?.[0]?.suggested).toEqual(
      check(
        `${LAYER}/children/[name=text][@xml:space=preserve]`,
        "Summer Bake Sale",
      ),
    );

    const [before, after] = await Promise.all(
      ["before", "after"].map(async (end) =>
        xmlView(
          await readFile(
            join(
              import.meta.dirname,
              "../../../tests/fixtures/inkscape",
              end,
              "poster.svg",
            ),
            "utf8",
          ),
        ),
      ),
    );
    if (before === undefined || after === undefined) throw new Error("fixture");
    const [saved] = draft({
      "Pictures/poster.svg": path("document", "xml", before, after),
    });
    expect(saved?.suggested).toEqual(
      check(
        "/root/children/[name=g][@id=layer1]/children/[name=text][@id=headline]",
        "Summer Bake Sale",
      ),
    );
  });
});

describe("draftTaskFiles for elements added whole holding text", () => {
  const section = (paragraphs: JsonValue[]): JsonValue => ({
    root: xmlElement("abiword", {}, [
      xmlElement("section", { xid: "1" }, paragraphs),
    ]),
    truncated: false,
  });

  it("checks a run added to a paragraph made only of runs at the paragraph, though an attribute of its own names the run", () => {
    const run = (props: string, text: string) =>
      xmlElement("c", { props }, [text]);
    const note = (runs: JsonValue[]) =>
      section([
        xmlElement("p", { xid: "5" }, ["Agenda"]),
        xmlElement("p", { xid: "6" }, runs),
      ]);
    const meeting = run("lang:en-US", "Meeting at ");

    const [file] = draft({
      "Documents/note.abw": path(
        "document",
        "xml",
        note([meeting]),
        note([meeting, run("font-weight:bold", "3:30")]),
      ),
    });

    expect(file?.suggested).toEqual([
      {
        kind: "text_equals",
        file: "Documents/note.abw",
        pointer:
          "/root/children/[name=section][@xid=1]/children/[name=p][@xid=6]",
        value: "Meeting at 3:30",
      },
    ]);
    expect(
      [
        [meeting, run("font-weight:bold", "3:30")],
        [run("lang:en-US", "Meeting at 3:30")],
        [meeting, run("font-weight:bold", "13:30")],
      ].map((runs) =>
        passing("Documents/note.abw", file?.suggested, note(runs)),
      ),
    ).toEqual([[true], [true], [false]]);
  });

  it("checks a new paragraph's text at a section short enough to check, and otherwise its own, rather than that it is there", () => {
    const sections = [
      [
        "Agenda",
        "/root/children/[name=section][@xid=1]",
        "AgendaBring the minutes",
      ],
      [
        "Agenda. ".repeat(300),
        "/root/children/[name=section][@xid=1]/children/[name=p][@xid=7]",
        "Bring the minutes",
      ],
    ] as const;

    for (const [agenda, pointer, value] of sections) {
      const note = (added: JsonValue[]) =>
        section([xmlElement("p", { xid: "5" }, [agenda]), ...added]);
      const minutes = (text: string) =>
        xmlElement("p", { xid: "7" }, [xmlElement("c", {}, [text])]);

      const [file] = draft({
        "Documents/note.abw": path(
          "document",
          "xml",
          note([]),
          note([minutes("Bring the minutes")]),
        ),
      });

      expect(file?.suggested[0]).toEqual({
        kind: "text_equals",
        file: "Documents/note.abw",
        pointer,
        value,
      });
      expect(file?.suggested.slice(1)).toEqual(
        pointer.endsWith("[@xid=7]")
          ? [
              {
                kind: "member_count",
                file: "Documents/note.abw",
                pointer: "/root/children/[name=section][@xid=1]/children",
                matching: "[name=p]",
                equals: 2,
              },
            ]
          : [],
      );
      expect(
        [[minutes("Bring the minutes")], [minutes("Bring the agenda")], []].map(
          (added) =>
            passing(
              "Documents/note.abw",
              file?.suggested.slice(0, 1),
              note(added),
            ),
        ),
      ).toEqual([[true], [false], [false]]);
    }
  });
});

describe("draftTaskFiles for elements without text beside a text edit", () => {
  it("checks an image added or removed in an archive's paragraph whose text changed, which its text check never reads", () => {
    const file = "Documents/notes.odt";
    const content = (paragraph: JsonValue[]) =>
      listing([
        zipEntry("content.xml", "xml", {
          root: xmlElement("office:text", {}, [
            xmlElement("text:p", { n: "a" }, paragraph),
            xmlElement("text:p", { n: "b" }, ["Agenda"]),
          ]),
          truncated: false,
        }),
      ]);
    const image = xmlElement("draw:frame", { "draw:name": "Image1" }, [
      xmlElement("draw:image", { "xlink:href": "Pictures/1.png" }),
    ]);
    const paragraph =
      "/entries/[name=content.xml]/view/root/children/[name=text:p][@n=a]";
    const edits = [
      {
        old: ["Hello"],
        edited: ["Hello there", image],
        imageCheck: {
          kind: "value_equals",
          pointer: `${paragraph}/children/[name=draw:frame]/name`,
          value: "draw:frame",
        },
        textOnly: ["Hello there"],
      },
      {
        old: ["Hello", image],
        edited: ["Hello there"],
        imageCheck: {
          kind: "value_absent",
          pointer:
            "/entries/[name=content.xml][format=xml]/view/root/children/[name=text:p][@n=a]/children/[name=draw:frame]",
        },
        textOnly: ["Hello there", image],
      },
    ];

    for (const { old, edited, imageCheck, textOnly } of edits) {
      const [draftFile] = draft({
        [file]: path("document", "zip", content(old), content(edited)),
      });

      expect(draftFile?.suggested).toEqual([
        {
          kind: "text_equals",
          file,
          pointer: paragraph,
          value: "Hello there",
        },
        { ...imageCheck, file },
      ]);
      expect(
        [edited, textOnly].map((saved) =>
          passing(file, draftFile?.suggested, content(saved), "zip"),
        ),
      ).toEqual([
        [true, true],
        [true, false],
      ]);
    }
  });

  it("checks an image or break added or removed in an XML paragraph whose text changed, while a run holding text stays covered", () => {
    const file = "Documents/note.abw";
    const image = xmlElement("image", { dataid: "image_1" });
    const brk = xmlElement("br");
    const edits = [
      {
        old: ["Meeting at 2:00"],
        edited: ["Meeting at 3:30", image],
        others: [
          {
            kind: "value_equals",
            pointer: `${meetingParagraph}/children/[name=image]/name`,
            value: "image",
          },
        ],
        textOnly: ["Meeting at 3:30"],
      },
      {
        old: ["Meeting at 2:00", brk],
        edited: ["Meeting at 3:30"],
        others: [
          {
            kind: "value_absent",
            pointer: `${meetingParagraph}/children/[name=br]`,
          },
        ],
        textOnly: ["Meeting at 3:30", brk],
      },
      {
        old: ["Meeting at 2:00"],
        edited: ["Meeting at ", xmlElement("c", {}, ["3:30"]), brk],
        others: [
          {
            kind: "value_equals",
            pointer: `${meetingParagraph}/children/[name=br]/name`,
            value: "br",
          },
        ],
        textOnly: ["Meeting at 3:30"],
      },
    ];

    for (const { old, edited, others, textOnly } of edits) {
      const [draftFile] = draft({
        [file]: path("document", "xml", meetingNote(old), meetingNote(edited)),
      });

      expect(draftFile?.suggested).toEqual([
        {
          kind: "text_equals",
          file,
          pointer: meetingParagraph,
          value: "Meeting at 3:30",
        },
        ...others.map((check) => ({ ...check, file })),
      ]);
      expect(
        [edited, textOnly].map((saved) =>
          passing(file, draftFile?.suggested, meetingNote(saved)),
        ),
      ).toEqual([
        [true, true],
        [true, false],
      ]);
    }
  });
});

describe("draftTaskFiles for a whitespace-only run", () => {
  it("covers a whitespace-only run with the paragraph text check and does not require that run", () => {
    const file = "Documents/note.abw";
    const note = (sixth: JsonValue[]): JsonValue => ({
      root: xmlElement("abiword", {}, [
        xmlElement("section", { xid: "1" }, [
          xmlElement("p", { xid: "6" }, sixth),
        ]),
      ]),
      truncated: false,
    });
    const edited = ["Hello", xmlElement("c", {}, [" "]), "there"];
    const [draftFile] = draft({
      [file]: path("document", "xml", note(["Hello"]), note(edited)),
    });
    const paragraph = "/root/children/[name=section]/children/[name=p]";
    expect(draftFile?.suggested).toEqual([
      {
        kind: "text_equals",
        file,
        pointer: paragraph,
        value: "Hello there",
      },
    ]);
    expect(
      [edited, ["Hello", " ", "there"]].map((saved) =>
        passing(file, draftFile?.suggested, note(saved)),
      ),
    ).toEqual([[true], [true]]);
  });
});

describe("draftTaskFiles with nullable SQLite keys", () => {
  it("suggests checks for distinct NULL-key rows and ignores a reorder", () => {
    const file = ".local/share/app/items.db";
    const table = (rows: (string | null)[][]) => ({
      tables: {
        items: {
          columns: ["id", "body"],
          primary_key: ["id"],
          rows,
          truncated: false,
        },
      },
      tables_truncated: false,
    });
    expect(
      draft({
        [file]: path(
          "application_state",
          "sqlite",
          table([
            [null, "alpha"],
            [null, "beta"],
          ]),
          table([
            [null, "beta"],
            [null, "alpha"],
          ]),
        ),
      }),
    ).toEqual([]);
    const [database] = draft({
      [file]: path(
        "application_state",
        "sqlite",
        table([
          [null, "alpha"],
          [null, "beta"],
        ]),
        table([
          [null, "gamma"],
          [null, "beta"],
        ]),
      ),
    });
    expect(database?.suggested).toEqual([
      {
        kind: "row_present",
        file,
        table: "items",
        where: { id: null, body: "gamma" },
      },
      {
        kind: "row_absent",
        file,
        table: "items",
        where: { id: null, body: "alpha" },
      },
    ]);
  });
});

describe("draftTaskFiles with unkeyed row conditions", () => {
  const file = "Documents/items.db";
  const table = (rows: JsonValue[][]) => ({
    tables: {
      items: {
        columns: ["id", "body", "at"],
        primary_key: ["id"],
        rows,
        truncated: false,
      },
    },
    tables_truncated: false,
  });

  it("does not contradict itself when only a NULL-key row timestamp changes", () => {
    const [database] = draft({
      [file]: path(
        "document",
        "sqlite",
        table([[null, "alpha", "2026-11-04 09:00:00"]]),
        table([[null, "alpha", "2026-11-04 10:00:00"]]),
      ),
    });
    expect(database?.suggested).toEqual([]);
  });

  it("counts repeated row conditions even when the total row count stays equal", () => {
    const before = table([
      [null, "alpha", null],
      [null, "alpha", null],
      [null, "beta", null],
    ]);
    const after = table([
      [null, "alpha", null],
      [null, "beta", null],
      [null, "beta", null],
    ]);
    const [database] = draft({
      [file]: path("document", "sqlite", before, after),
    });
    expect(database?.suggested).toEqual([
      {
        kind: "row_count",
        file,
        table: "items",
        where: { id: null, body: "alpha", at: null },
        equals: 1,
      },
      {
        kind: "row_count",
        file,
        table: "items",
        where: { id: null, body: "beta", at: null },
        equals: 2,
      },
    ]);
    expect(passing(file, database?.suggested, after, "sqlite")).toEqual([
      true,
      true,
    ]);
    expect(passing(file, database?.suggested, before, "sqlite")).toEqual([
      false,
      false,
    ]);
  });

  it.each([
    {
      name: "counts all rows matching an overlapping predicate",
      before: [
        [null, "alpha", "2026-11-04 09:00:00"],
        [null, "alpha", null],
      ],
      after: [
        [null, "alpha", "2026-11-04 09:00:00"],
        [null, "alpha", null],
        [null, "alpha", "2026-11-04 10:00:00"],
      ],
      expected: [
        { kind: "row_count", where: { id: null, body: "alpha" }, equals: 3 },
        { kind: "row_count", equals: 3 },
      ],
    },
    {
      name: "does not suggest absence when a broader predicate still matches",
      before: [
        [null, "alpha", "2026-11-04 09:00:00"],
        [null, "alpha", null],
      ],
      after: [[null, "alpha", null]],
      expected: [
        { kind: "row_count", where: { id: null, body: "alpha" }, equals: 1 },
        { kind: "row_count", equals: 1 },
      ],
    },
    {
      name: "keeps the surviving broad predicate when a timestamp becomes NULL",
      before: [[null, "alpha", "2026-11-04 09:00:00"]],
      after: [[null, "alpha", null]],
      expected: [
        { kind: "row_present", where: { id: null, body: "alpha", at: null } },
      ],
    },
  ])("$name", ({ before, after, expected }) => {
    for (const key of [["id"], []]) {
      const baseline = table(before);
      const final = table(after);
      baseline.tables.items.primary_key = key;
      final.tables.items.primary_key = key;
      const [database] = draft({
        [file]: path("document", "sqlite", baseline, final),
      });
      expect(database?.suggested).toEqual(
        expected.map((check) => ({ ...check, file, table: "items" })),
      );
      expect(passing(file, database?.suggested, final, "sqlite")).toEqual(
        expected.map(() => true),
      );
      expect(passing(file, database?.suggested, baseline, "sqlite")).toEqual(
        expected.map(() => false),
      );
    }
  });
});

describe("draftTaskFiles with partial evidence", () => {
  const notes = (...rows: JsonValue[][]) => ({
    tables: {
      notes: {
        columns: ["id", "body"],
        primary_key: ["id"],
        rows,
        truncated: false,
      },
    },
    tables_truncated: false,
  });

  it("lists a database whose rows changed in its sidecar while its own hash stayed", () => {
    const same = "a".repeat(64);
    const [database] = draft({
      "Documents/notes.db": {
        ...path("document", "sqlite", null, null),
        versions: [
          version(0, "sqlite", notes([1, "a"]), same),
          version(1, "sqlite", notes([1, "a"], [2, "b"]), same),
        ],
      },
    });

    expect(database).toMatchObject({
      file: "Documents/notes.db",
      change: { kind: "rows", added_count: 1 },
    });
  });

  it("leaves out a database with one version, so a changed state file keeps its suggestions", () => {
    const cut = {
      tables: {
        notes: {
          columns: ["id"],
          primary_key: ["id"],
          rows: [[1]],
          truncated: true,
        },
      },
      tables_truncated: false,
    };
    const files = draft({
      "Documents/notes.db": {
        ...path("document", "sqlite", null, null),
        versions: [version(0, "sqlite", cut)],
      },
      ".config/app/state.txt": path(
        "application_state",
        "text",
        text("a"),
        text("b"),
      ),
    });

    expect(files).toMatchObject([
      {
        file: ".config/app/state.txt",
        suggested: [
          { kind: "lines_present", lines: ["b"] },
          { kind: "lines_absent", lines: ["a"] },
        ],
      },
    ]);
  });

  it("lists a file whose views match only because both leave its change out", () => {
    const cut = { lines: ["a"], line_count: 6000, truncated: true };
    const [long] = draft({
      "Documents/long.txt": path("document", "text", cut, cut),
    });

    expect(long).toMatchObject({
      file: "Documents/long.txt",
      change: { kind: "content" },
      suggested: [],
    });
  });
});

const xmlElement = (
  name: string,
  attributes: Record<string, string> = {},
  children: JsonValue[] = [],
): JsonValue => ({ name, attributes, children });

const zipEntry = (
  name: string,
  format: string,
  view: JsonValue,
): JsonValue => ({
  name,
  size: 1,
  sha256: name,
  format,
  view,
  view_error: null,
});

const listing = (entries: JsonValue[]): JsonValue => ({
  entries,
  entry_count: entries.length,
  truncated: false,
});

describe("draftTaskFiles archives added to whole", () => {
  it("checks JSON values that resemble XML elements using the entry format", () => {
    const file = "Documents/a.zip";
    const before = listing([zipEntry("a.json", "json", {})]);
    const saved = (label: string) =>
      listing([
        zipEntry("a.json", "json", {
          element: { name: "Cell", attributes: {}, children: [], label },
        }),
      ]);
    const [result] = draft({
      [file]: path("document", "zip", before, saved("keep")),
    });
    const checks = result?.suggested ?? [];
    expect(checks).toContainEqual(
      expectedValueCheck(
        file,
        "/entries/[name=a.json][format=json]/view/element/label",
        "keep",
      ),
    );
    expect(passing(file, checks, saved("keep"), "zip").every(Boolean)).toBe(
      true,
    );
    expect(passing(file, checks, saved("wrong"), "zip").every(Boolean)).toBe(
      false,
    );
  });

  it("suggests checks inside a JSON value or a readable entry added whole", () => {
    const [file] = draft({
      "Documents/a.zip": path(
        "document",
        "zip",
        listing([zipEntry("a.json", "json", { a: 1 })]),
        listing([
          zipEntry("a.json", "json", { a: 1, added: { x: 1 } }),
          zipEntry("new.json", "json", { y: [2] }),
          zipEntry("new.xml", "xml", {
            root: xmlElement("doc"),
            truncated: false,
          }),
          zipEntry("new.png", "binary", null),
        ]),
      ),
    });

    expect(file?.suggested).toEqual([
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=new.xml]/view/root/name",
        "doc",
      ),
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=a.json][format=json]/view/added/x",
        1,
      ),
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=new.json][format=json]/view/y/0",
        2,
      ),
    ]);
  });

  it("checks an empty array or object added as a value, and nothing absent that a type change keeps", () => {
    const [file] = draft({
      "Documents/a.zip": path(
        "document",
        "zip",
        listing([zipEntry("a.json", "json", { a: 1, kept: [1] })]),
        listing([
          zipEntry("a.json", "json", {
            a: 1,
            kept: { "0": 1 },
            items: [],
            meta: {},
          }),
        ]),
      ),
    });

    expect(file?.suggested).toEqual([
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=a.json][format=json]/view/items",
        [],
      ),
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=a.json][format=json]/view/meta",
        {},
      ),
    ]);
  });

  it("suggests no element by its position, even at the last step, and counts the paragraphs instead", () => {
    const page = (paragraphs: string[]) =>
      listing([
        zipEntry("page.xml", "xml", {
          root: xmlElement(
            "page",
            {},
            paragraphs.map((text) => xmlElement("p", {}, [text])),
          ),
          truncated: false,
        }),
      ]);

    const [file] = draft({
      "Documents/page.zip": path(
        "document",
        "zip",
        page(["a"]),
        page(["a", "b"]),
      ),
    });

    expect(file).toMatchObject({
      change: { kind: "values" },
      suggested: [
        {
          kind: "member_count",
          pointer: "/entries/[name=page.xml]/view/root/children",
          matching: "[name=p]",
          equals: 2,
        },
      ],
    });
  });
});

describe("draftTaskFiles archive elements by identity", () => {
  it("checks an element replaced by another of its type as one added and one gone, not renamed", () => {
    const document = (name: string, id: string) =>
      listing([
        zipEntry("Document.xml", "xml", {
          root: xmlElement("Objects", {}, [
            xmlElement("Object", { type: "Part::Box", name: "Plate" }),
            xmlElement("Object", { type: "Part::Cylinder", name, id }),
          ]),
          truncated: false,
        }),
      ]);

    const [file] = draft({
      "Documents/plate.zip": path(
        "document",
        "zip",
        document("Hole", "2"),
        document("Hole001", "3"),
      ),
    });

    const objects = "/entries/[name=Document.xml]/view/root/children";
    expect(file?.suggested).toEqual([
      expectedValueCheck(
        "Documents/plate.zip",
        `${objects}/[name=Object][@name=Hole001]/attributes/type`,
        "Part::Cylinder",
      ),
      {
        kind: "value_absent",
        file: "Documents/plate.zip",
        pointer:
          "/entries/[name=Document.xml][format=xml]/view/root/children/[name=Object][@name=Hole]",
      },
    ]);
  });

  it("checks an edit to an element its identifier still names, not a replacement", () => {
    const list = (color: string) =>
      listing([
        zipEntry("list.xml", "xml", {
          root: xmlElement("list", {}, [
            xmlElement("item", { color, id: "1" }),
            xmlElement("item", { id: "2" }),
          ]),
          truncated: false,
        }),
      ]);

    const [file] = draft({
      "Documents/list.zip": path("document", "zip", list("red"), list("green")),
    });

    expect(file?.suggested).toEqual([
      expectedValueCheck(
        "Documents/list.zip",
        "/entries/[name=list.xml]/view/root/children/[name=item][@id=1]/attributes/color",
        "green",
      ),
    ]);
  });
});

const itemChecks = (before: JsonValue[], after: JsonValue[]) => {
  const list = (items: JsonValue[]) =>
    listing([
      zipEntry("list.xml", "xml", {
        root: xmlElement("list", {}, items),
        truncated: false,
      }),
    ]);
  const [file] = draft({
    "Documents/list.zip": path("document", "zip", list(before), list(after)),
  });
  return file?.suggested;
};

const ITEMS = "/entries/[name=list.xml]/view/root/children";

describe("draftTaskFiles archive elements beside identified ones", () => {
  it("counts an identified element's other attributes, so a selector it shares is not taken for absent", () => {
    expect(
      itemChecks(
        [
          xmlElement("item", { id: "1", color: "red" }),
          xmlElement("item", { color: "blue" }),
        ],
        [
          xmlElement("item", { id: "1", color: "blue" }),
          xmlElement("item", { color: "red" }),
        ],
      ),
    ).toEqual([
      expectedValueCheck(
        "Documents/list.zip",
        `${ITEMS}/[name=item][@id=1]/attributes/color`,
        "blue",
      ),
    ]);
  });

  it("keys an element by a selector naming it alone, not one an identified sibling also matches", () => {
    const body = (text: string) =>
      xmlElement("item", { color: "red", role: "body" }, [text]);
    const id = xmlElement("item", { id: "1", color: "red" });

    expect(itemChecks([id, body("old")], [id, body("new")])).toEqual([
      {
        kind: "text_equals",
        file: "Documents/list.zip",
        pointer: `${ITEMS}/[name=item][@role=body]`,
        value: "new",
      },
    ]);
  });

  it("passes over a selector an identified sibling shares for one naming the element alone", () => {
    const second = (color: string) =>
      xmlElement("item", { class: "common", role: "second", color });
    const id = xmlElement("item", { id: "1", class: "common" });

    expect(itemChecks([id, second("red")], [id, second("blue")])).toEqual([
      expectedValueCheck(
        "Documents/list.zip",
        `${ITEMS}/[name=item][@role=second]/attributes/color`,
        "blue",
      ),
    ]);
  });
});

describe("draftTaskFiles archive entries without a view, and type changes", () => {
  it("checks no entry whose view could not be read, though JSON null is a value", () => {
    const [file] = draft({
      "Documents/a.zip": path(
        "document",
        "zip",
        listing([]),
        listing([
          {
            name: "big.json",
            size: 1,
            sha256: "big.json",
            format: "json",
            view: null,
            view_error:
              "a number in it cannot be read exactly, such as an integer above 2^53",
          },
          zipEntry("null.json", "json", null),
        ]),
      ),
    });

    expect(file?.suggested).toEqual([
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=null.json][format=json]/view",
        null,
      ),
    ]);
  });

  it("suggests no absence inside an entry that ends with no view, such as one now binary", () => {
    const [file] = draft({
      "Documents/a.zip": path(
        "document",
        "zip",
        listing([zipEntry("a.json", "json", { a: 1 })]),
        listing([zipEntry("a.json", "binary", null)]),
      ),
    });

    expect(file).toMatchObject({ change: { kind: "values" }, suggested: [] });
  });

  it("suggests no absence of a value a selector still names after a type change", () => {
    const [file] = draft({
      "Documents/a.zip": path(
        "document",
        "zip",
        listing([zipEntry("a.json", "json", { items: { "[name=x]": 1 } })]),
        listing([zipEntry("a.json", "json", { items: [{ name: "x" }] })]),
      ),
    });

    expect(file?.suggested).toEqual([
      expectedValueCheck(
        "Documents/a.zip",
        "/entries/[name=a.json][format=json]/view/items/[name=x]/name",
        "x",
      ),
    ]);
  });
});

describe("draftTaskFiles archives", () => {
  it("suggests checks inside an archive's XML by name: elements added or removed whole, then values", () => {
    const element = (
      name: string,
      attributes: Record<string, string>,
      children: JsonValue[] = [],
    ): JsonValue => ({ name, attributes, children });
    const archive = (objects: JsonValue[], saved: string): JsonValue => ({
      entries: [
        {
          name: "Document.xml",
          size: 1,
          sha256: saved,
          format: "xml",
          view: {
            root: element("Document", { saved }, [
              element("Objects", {}, objects),
            ]),
            truncated: false,
          },
          view_error: null,
        },
        {
          name: "thumb.png",
          size: 1,
          sha256: saved,
          format: "binary",
          view: null,
          view_error: null,
        },
      ],
      entry_count: 2,
      truncated: false,
    });
    const plate = { name: "Plate", type: "Part::Box" };
    const box = element("Object", { ...plate, count: "1" });
    const sketch = element("Object", { name: "Sketch", type: "Sketcher" });
    const hole = element("Object", { name: "Hole", type: "Part::Cylinder" }, [
      element("Property", { name: "Radius" }, [
        element("Float", { value: "5.0" }),
      ]),
    ]);

    const [document] = draft({
      "Documents/plate.FCStd": path(
        "document",
        "zip",
        archive([box, sketch], "2026-11-04T10:12:00Z"),
        archive(
          [element("Object", { ...plate, count: "2" }), hole],
          "2026-11-04T10:13:00Z",
        ),
      ),
    });

    const objects =
      "/entries/[name=Document.xml]/view/root/children/[name=Objects]/children";
    expect(document?.suggested).toEqual([
      expectedValueCheck(
        "Documents/plate.FCStd",
        `${objects}/[name=Object][@name=Hole]/attributes/type`,
        "Part::Cylinder",
      ),
      {
        kind: "value_absent",
        file: "Documents/plate.FCStd",
        pointer:
          "/entries/[name=Document.xml][format=xml]/view/root/children/[name=Objects]/children/[name=Object][@name=Sketch]",
      },
      expectedValueCheck(
        "Documents/plate.FCStd",
        `${objects}/[name=Object][@name=Plate]/attributes/count`,
        "2",
      ),
    ]);
  });

  it("suggests checks inside XML that uses namespaces, by its prefixed names", () => {
    const paragraph = (style: string, text: string): JsonValue => ({
      name: "text:p",
      attributes: { "text:style-name": style },
      children: [text],
    });
    const odt = (date: string): JsonValue => ({
      entries: [
        {
          name: "content.xml",
          size: 1,
          sha256: date,
          format: "xml",
          view: {
            root: {
              name: "office:text",
              attributes: {
                "xmlns:text": "urn:oasis:names:tc:opendocument:xmlns:text:1.0",
              },
              children: [
                paragraph("Title", "Summer Bake Sale"),
                paragraph("Subtitle", date),
              ],
            },
            truncated: false,
          },
          view_error: null,
        },
      ],
      entry_count: 1,
      truncated: false,
    });

    const [flyer] = draft({
      "Documents/flyer.odt": path(
        "document",
        "zip",
        odt("Monday 17 November"),
        odt("Monday 24 November"),
      ),
    });

    expect(flyer?.suggested).toEqual([
      {
        kind: "text_equals",
        file: "Documents/flyer.odt",
        pointer:
          "/entries/[name=content.xml]/view/root/children/[name=text:p][@text:style-name=Subtitle]",
        value: "Monday 24 November",
      },
    ]);
  });
});
