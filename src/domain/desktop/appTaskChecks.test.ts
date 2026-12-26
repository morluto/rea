import { describe, expect, it } from "vitest";

import { ownedJsonObjectSchema, type JsonValue } from "../jsonValue.js";
import { parseDesktopTask } from "./appTask.js";
import {
  evaluateTaskChecks,
  type TaskCheckOutcome,
  type TaskFileView,
} from "./appTaskChecks.js";
import {
  CHECK_CASES,
  CHECK_VIEWS,
  valueCheck,
} from "./appTaskChecks.fixture.js";
import { textView, xmlView } from "./stateFormats.js";
import { elementText } from "./viewPointer.js";

import { redactSecretsInJson } from "./buildSecrets.js";

it("resolves a wide row check once and uses the first column with each name", () => {
  const columns = Array.from({ length: 128 }, (_, i) => `field_${String(i)}`);
  const where = Object.fromEntries(
    columns.map((name, i) => [name, i]).reverse(),
  );
  const row = columns.map((_, i) => i);
  columns.splice(1, 0, "field_0");
  row.splice(1, 0, -1);
  let reads = 0;
  Object.defineProperty(columns, 0, {
    get() {
      reads += 1;
      return "field_0";
    },
  });
  const views = new Map<string, TaskFileView>([
    [
      "data.db",
      {
        format: "sqlite",
        view: { tables: { entries: { columns, rows: [row] } } },
      },
    ],
  ]);
  const check = {
    id: "c",
    kind: "row_present" as const,
    file: "data.db",
    table: "entries",
    where,
  };
  expect(evaluateTaskChecks([check], views)[0]?.passed).toBe(true);
  expect(reads).toBe(1);
  expect(
    evaluateTaskChecks(
      [{ ...check, where: { ...where, missing: null } }],
      views,
    )[0]?.passed,
  ).toBe(false);
});

it("redacts full check values before shortening descriptions without changing the verdict", () => {
  const secret = "e-Plum7-Kite-Throwaway-42";
  const actual = `${"x".repeat(180)}${secret}`;
  const checks = [
    {
      id: "check-1",
      kind: "value_equals" as const,
      file: "data.json",
      pointer: "/value",
      value: "other",
    },
  ];
  const views = new Map<string, TaskFileView>([
    ["data.json", { format: "json", view: { value: actual } }],
  ]);
  const [result] = evaluateTaskChecks(checks, views, new Map(), (value) =>
    redactSecretsInJson(value, [{ handle: "master", value: secret }]),
  );
  expect(result?.passed).toBe(false);
  expect(result?.description).not.toContain(secret.slice(0, 8));
  expect(result?.description).toContain("<secret:master>");
});

it("compares only recorded members of the actual task view", () => {
  const actual = ownedJsonObjectSchema.parse(
    Object.defineProperty({ other: null }, "value", { value: null }),
  );
  const outcome = evaluateTaskChecks(
    [
      {
        id: "own-keys",
        kind: "value_equals",
        file: "data.json",
        pointer: "/actual",
        value: { value: null },
      },
    ],
    new Map([["data.json", { format: "json", view: { actual } }]]),
  );
  expect(outcome[0]?.passed).toBe(false);
});

const quoted = (value: unknown) => JSON.stringify(value);

const expectOutcome = (
  found: TaskCheckOutcome | undefined,
  decision: Omit<TaskCheckOutcome, "description">,
  facts: readonly string[],
) => {
  const { description, ...decided } = found ?? { description: undefined };
  expect(decided).toEqual(decision);
  for (const fact of facts) expect(description).toContain(fact);
};

const fixtureOutcome = (check: Record<string, unknown>) =>
  evaluateTaskChecks(
    [{ id: "c", ...check } as never],
    new Map(Object.entries(CHECK_VIEWS)),
  )[0];

const task = (checks: readonly unknown[]) =>
  parseDesktopTask({ name: "edit-notes", prompt: "Edit my notes.", checks });

const REFUSALS: readonly (readonly [Record<string, unknown>, string])[] = [
  [{ name: "Add Milk" }, 'name "Add Milk" must be a portable bundle name'],
  [{ name: "smoke" }, "other than smoke"],
  [{ name: "com0" }, "excluding Windows device names"],
  [{ name: "lpt0" }, "excluding Windows device names"],
  [
    {
      prompt:
        "REPLACE: what the user asks to have done in the app, in their own words.",
    },
    "placeholder",
  ],
  [{ checks: [{ kind: "lines_exist", file: "a" }] }, "at checks.0.kind"],
  [{ checks: [{ kind: "file_present", file: "a", extra: 1 }] }, "at checks.0"],
  [
    {
      checks: [
        { id: "x", kind: "file_present", file: "a" },
        { id: "x", kind: "file_absent", file: "b" },
      ],
    },
    'two checks have the id "x"',
  ],
  [
    { checks: [{ kind: "file_present", file: "/home/ada/a" }] },
    "without a leading slash",
  ],
  [
    { checks: [{ kind: "file_present", file: "Documents/../a" }] },
    "without a leading slash",
  ],
  [
    { checks: [{ kind: "lines_present", file: "a", lines: ["x", "x"] }] },
    "lists a line twice",
  ],
  [
    { checks: [{ kind: "lines_present", file: "a", lines: ["x\ny"] }] },
    "line break",
  ],
  [
    {
      checks: [
        {
          kind: "line_count",
          file: "a",
          exact: "x",
          contains: "x",
          equals: 1,
        },
      ],
    },
    "exactly one of exact and contains",
  ],
  [
    { checks: [{ kind: "line_count", file: "a", exact: "x" }] },
    "exactly one of equals, at_least and at_most",
  ],
  [
    {
      checks: [
        { kind: "row_count", file: "a", table: "t", equals: 1, at_most: 2 },
      ],
    },
    "exactly one of equals, at_least and at_most",
  ],
  [
    { checks: [{ kind: "line_count", file: "a", regex: "(a+)+$", equals: 1 }] },
    "regex",
  ],
  [
    { checks: [valueCheck("value_equals", "a", "", 1)] },
    "the empty pointer names the whole file",
  ],
  [
    { checks: [{ kind: "value_absent", file: "a", pointer: "wrap" }] },
    "must start with /",
  ],
  [
    {
      checks: [
        valueCheck("value_equals", "a", "/saved", "2026-11-04T10:12:00Z"),
      ],
    },
    "looks like a time the app stamps",
  ],
  [
    {
      checks: [
        valueCheck("text_equals", "a", "/m", "Thu Nov  5 22:03:14 2026\n"),
      ],
    },
    "looks like a time the app stamps",
  ],
  [
    {
      checks: [
        {
          kind: "row_present",
          file: "a",
          table: "t",
          where: { saved: "Mon Jan 12 07:00:00 2026" },
        },
      ],
    },
    "looks like a time the app stamps",
  ],
  [
    {
      checks: [
        {
          kind: "row_present",
          file: "a",
          table: "t",
          where: { at: "2026-11-04 10:12:00.123" },
        },
      ],
    },
    "looks like a time the app stamps",
  ],
  [
    { checks: [{ kind: "row_present", file: "a", table: "t", where: {} }] },
    "name at least one column",
  ],
  [
    {
      checks: [
        {
          kind: "value_equals",
          file: "a",
          pointer: "/x",
          value: "5",
          tolerance: 0.1,
        },
      ],
    },
    "tolerance compares numbers, so value must be a number",
  ],
  [
    {
      checks: [
        {
          kind: "value_equals",
          file: "a",
          pointer: "/x",
          value: 5,
          tolerance: -1,
        },
      ],
    },
    "at checks.0.tolerance",
  ],
  [
    { checks: [valueCheck("text_equals", "a", "", "x")] },
    "the empty pointer names the whole file",
  ],
  [
    {
      checks: [valueCheck("text_contains", "a", "p", "x")],
    },
    "must start with /",
  ],
  [
    {
      checks: [valueCheck("text_contains", "a", "/p", "")],
    },
    "at checks.0.value",
  ],
  [
    {
      checks: [
        {
          kind: "text_contains",
          file: "a",
          pointer: "/p",
          value: " \n",
          normalize_whitespace: true,
        },
      ],
    },
    "text_contains",
  ],
  [
    {
      checks: [valueCheck("text_equals", "a", "/p", "2026-11-04T10:12:00Z")],
    },
    "looks like a time the app stamps",
  ],
  [
    {
      checks: [
        {
          kind: "text_equals",
          file: "a",
          pointer: "/p",
          value: "x",
          normalize_whitespace: "yes",
        },
      ],
    },
    "at checks.0.normalize_whitespace",
  ],
  [
    {
      checks: [
        {
          kind: "text_equals",
          file: "a",
          pointer: "/p",
          value: "x",
          text_attribute: "",
        },
      ],
    },
    "at checks.0.text_attribute",
  ],
  [
    { checks: [{ kind: "member_count", file: "a", pointer: "/x" }] },
    "exactly one of equals, at_least and at_most",
  ],
  [
    {
      checks: [
        {
          kind: "member_count",
          file: "a",
          pointer: "/x",
          equals: 1,
          at_least: 1,
        },
      ],
    },
    "exactly one of equals, at_least and at_most",
  ],
  [
    {
      checks: [{ kind: "member_count", file: "a", pointer: "/x", equals: -1 }],
    },
    "at checks.0.equals",
  ],
  [
    { checks: [{ kind: "member_count", file: "a", pointer: "x", equals: 1 }] },
    "must start with /",
  ],
  ...[
    "[>first_name]",
    "first_name=x",
    "[name=a]x",
    "[>data/info/label/x=Deep]",
    "[>data//Title=x]",
    "[>/Title=x]",
  ].map(
    (matching) =>
      [
        {
          checks: [
            {
              kind: "member_count",
              file: "a",
              pointer: "/x",
              matching,
              equals: 1,
            },
          ],
        },
        `matching ${JSON.stringify(matching)}`,
      ] as const,
  ),
];

describe("evaluateTaskChecks", () => {
  it("decides every kind of check by its own rule, an absent file reading as empty", () => {
    expect(
      CHECK_CASES.filter(([check]) => !task([check]).ok).map(
        ([check]) => check,
      ),
    ).toEqual([]);
    const checks = CHECK_CASES.map(([check], index) => ({
      ...check,
      id: `check-${String(index + 1)}`,
    }));

    const outcomes = evaluateTaskChecks(
      checks,
      new Map(Object.entries(CHECK_VIEWS)),
    );

    expect(outcomes.map(({ id, passed }) => [id, passed])).toEqual(
      CHECK_CASES.map(([, expected], index) => [
        `check-${String(index + 1)}`,
        expected,
      ]),
    );
    expect(outcomes[11]?.description).toBe(
      "the view of Documents/long.txt is truncated, so what it leaves out is unknown",
    );
    expect(outcomes[15]?.description).toBe(
      '2 line(s) of Documents/todo.txt match "buy milk", expected at least 3',
    );
  });

  it("counts only string lines and preserves duplicate and empty lines", () => {
    const file = "state.log";
    const checks = [
      { id: "whole", kind: "line_count", file, exact: "log", equals: 2 },
      { id: "part", kind: "line_count", file, contains: "log", equals: 3 },
      { id: "blank", kind: "line_count", file, exact: "", equals: 1 },
      { id: "miss", kind: "line_count", file, exact: "other", equals: 0 },
    ] as const;
    const lines = ["log", "", "logs", "log"];
    for (const input of [lines, [null, ...lines, 3, ["log"]]]) {
      const views = new Map([
        [file, { format: "text", view: { lines: input } }],
      ]);
      expect(
        evaluateTaskChecks(checks, views).map(({ passed }) => passed),
      ).toEqual([true, true, true, true]);
    }
  });

  it("reports the first mismatched request in wide line checks", () => {
    const file = "state.log";
    const prefix = ["first", "second", "third", "fourth"];
    const filler = Array.from({ length: 16 }, (_, index) => `filler-${index}`);
    const view = textView(
      [...prefix, "early hit", ...filler, "late hit"].join("\n"),
    );
    const outcomes = evaluateTaskChecks(
      [
        {
          id: "present",
          kind: "lines_present",
          file,
          lines: [...prefix, "missing-B", "missing-A", ...filler],
        },
        {
          id: "absent",
          kind: "lines_absent",
          file,
          lines: ["a", "b", "c", "d", "late hit", "early hit", ...filler],
        },
      ],
      new Map([[file, { format: "text", view }]]),
    );
    expect(outcomes).toEqual([
      {
        id: "present",
        passed: false,
        description: 'state.log has no line "missing-B"',
      },
      {
        id: "absent",
        passed: false,
        description: 'state.log still has the line "late hit"',
      },
    ]);
  });

  it("marks a failure for want of a readable or whole view as undecided, apart from what a view shows", () => {
    const outcomes = evaluateTaskChecks(
      [
        {
          id: "unread",
          kind: "lines_absent",
          file: "Documents/huge.txt",
          lines: ["x"],
        },
        {
          id: "table",
          kind: "row_present",
          file: ".local/share/notes/notes.db",
          table: "broken",
          where: { id: 1 },
        },
        {
          id: "cut",
          kind: "lines_absent",
          file: "Documents/long.txt",
          lines: ["z"],
        },
        {
          id: "shown",
          kind: "lines_present",
          file: "Documents/todo.txt",
          lines: ["x"],
        },
        {
          id: "binary",
          kind: "lines_present",
          file: "Documents/photo.png",
          lines: ["x"],
        },
        {
          id: "gzip",
          kind: "value_absent",
          file: "Documents/bomb.gnumeric",
          pointer: "/root/attributes/x",
        },
      ] as never,
      new Map(Object.entries(CHECK_VIEWS)),
    );
    expect(
      outcomes.map(({ id, passed, undecided }) => [id, passed, undecided]),
    ).toEqual([
      ["unread", false, true],
      ["table", false, true],
      ["cut", false, true],
      ["shown", false, undefined],
      ["binary", false, undefined],
      ["gzip", false, true],
    ]);
  });
});

describe("evaluateTaskChecks on cut views", () => {
  const note = (index: number) => `note ${String(index + 1)}`;
  const notes = Array.from({ length: 6000 }, (_, index) => note(index));
  const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => [index + 1, note(index)]);
  const views = new Map<string, TaskFileView>([
    ["notes.txt", { format: "text", view: textView(notes.join("\n")) }],
    [
      "notes.db",
      {
        format: "sqlite",
        view: {
          tables: {
            entries: {
              columns: ["id", "body"],
              primary_key: ["id"],
              rows: rows(500),
              truncated: true,
            },
          },
          tables_truncated: false,
        },
      },
    ],
    [
      "page.xml",
      {
        format: "xml",
        view: {
          root: { name: "doc", attributes: {}, children: ["kept"] },
          truncated: true,
        },
      },
    ],
    [
      "notes.zip",
      {
        format: "zip",
        view: { entries: [], entry_count: 1200, truncated: true },
      },
    ],
  ]);
  const outcome = (check: Record<string, unknown>) =>
    evaluateTaskChecks([{ id: "c", ...check } as never], views)[0];

  it("leaves lines_present undecided on a line past the 5,000 a text view keeps, and decided on one it keeps", () => {
    expectOutcome(
      outcome({
        kind: "lines_present",
        file: "notes.txt",
        lines: ["note 5500"],
      }),
      { id: "c", passed: false, undecided: true },
      ["notes.txt", quoted("note 5500")],
    );
    expectOutcome(
      outcome({
        kind: "lines_present",
        file: "notes.txt",
        lines: ["note 5000"],
      }),
      { id: "c", passed: true },
      ["notes.txt", quoted("note 5000")],
    );
  });

  it("leaves row_present undecided on a row past those a table's view keeps, and decided on one it keeps", () => {
    expectOutcome(
      outcome({
        kind: "row_present",
        file: "notes.db",
        table: "entries",
        where: { id: 501 },
      }),
      { id: "c", passed: false, undecided: true },
      ["notes.db", "entries", quoted({ id: 501 })],
    );
    expectOutcome(
      outcome({
        kind: "row_present",
        file: "notes.db",
        table: "entries",
        where: { id: 500 },
      }),
      { id: "c", passed: true },
      ["notes.db", "entries", quoted({ id: 500 })],
    );
  });

  it("leaves value_equals undecided where its pointer names nothing in a cut view, and decided on a value it keeps", () => {
    for (const [file, pointer] of [
      ["notes.txt", "/lines/5499"],
      ["notes.db", "/tables/entries/rows/500/1"],
      ["page.xml", "/root/children/1"],
      ["notes.zip", "/entries/1100/name"],
    ] as const)
      expectOutcome(
        outcome(valueCheck("value_equals", file, pointer, "note 5500")),
        { id: "c", passed: false, undecided: true },
        [file, pointer],
      );
    expectOutcome(
      outcome(valueCheck("value_equals", "notes.txt", "/lines/0", "note 2")),
      { id: "c", passed: false },
      ["notes.txt", "/lines/0", quoted("note 1"), quoted("note 2")],
    );
  });
});

describe("evaluateTaskChecks text on a cut view", () => {
  const nested = (before: string, dropped: string, after: string) =>
    `<p id="t">${before}${"<b>".repeat(65)}${dropped}${"</b>".repeat(65)}${after}</p>`;
  const views = new Map<string, TaskFileView>([
    [
      "page.xml",
      {
        format: "xml",
        view: {
          root: { name: "doc", attributes: {}, children: ["kept"] },
          truncated: true,
        },
      },
    ],
    [
      "time.xml",
      {
        format: "xml",
        view: xmlView(nested("at 3", "WRONG", ":30 PM")) ?? null,
      },
    ],
    [
      "word.xml",
      { format: "xml", view: xmlView(nested("alpha", "zzz", "beta")) ?? null },
    ],
  ]);
  const text = (kind: string, file: string, pointer: string, value: string) =>
    evaluateTaskChecks(
      [{ id: "c", kind, file, pointer, value } as never],
      views,
    )[0];
  const cut = { id: "c", passed: false, undecided: true } as const;

  it("leaves both text checks of an element in a cut view undecided, even where the runs it kept hold the value", () => {
    const keptText = (file: string) =>
      elementText(
        (views.get(file)?.view as { root: JsonValue } | undefined)?.root ??
          null,
      );
    expect(keptText("time.xml")).toBe("at 3:30 PM");
    expect(keptText("word.xml")).toBe("alphabeta");

    for (const [file, value] of [
      ["time.xml", "at 3:30 PM"],
      ["word.xml", "alphabeta"],
      ["page.xml", "kept"],
      ["page.xml", "gone"],
    ] as const)
      for (const kind of ["text_contains", "text_equals"])
        expectOutcome(text(kind, file, "/root", value), cut, [file]);
  });

  it("decides a text node or an attribute value in a cut view, and leaves a pointer naming nothing there undecided", () => {
    expectOutcome(
      text("text_equals", "time.xml", "/root/children/0", "at 3"),
      { id: "c", passed: true },
      ["time.xml", "/root/children/0", quoted("at 3")],
    );
    expectOutcome(
      text("text_contains", "time.xml", "/root/attributes/id", "t"),
      { id: "c", passed: true },
      ["time.xml", "/root/attributes/id", quoted("t")],
    );
    expectOutcome(
      text("text_equals", "page.xml", "/root/children/0", "gone"),
      { id: "c", passed: false },
      ["page.xml", "/root/children/0", quoted("kept"), quoted("gone")],
    );
    expectOutcome(
      text("text_equals", "page.xml", "/root/children/1", "kept"),
      cut,
      ["page.xml", "/root/children/1"],
    );
  });
});

describe("evaluateTaskChecks numeric element text", () => {
  const grade = (file: string, pointer: string, value: number) =>
    fixtureOutcome({
      kind: "value_equals",
      file,
      pointer,
      value,
      tolerance: 0.001,
    });

  it("accepts an equivalent or split decimal on a whole cell, and refuses a cut cell or a JSON object", () => {
    const cell = (row: string) =>
      `/root/children/[name=Cell][@Row=${row}][@Col=3]`;
    expect(grade("Documents/budget.xml", cell("2"), 437.8)?.passed).toBe(true);
    expect(grade("Documents/budget.xml", cell("5"), 437.8)?.passed).toBe(true);
    expect(grade("Documents/budget.xml", cell("5"), 437.89)?.passed).toBe(
      false,
    );
    expect(
      grade("Documents/budget.xml", cell("6"), 400)?.undecided,
    ).toBeUndefined();
    expect(grade("Documents/cut-number.xml", "/root", 437.8)).toMatchObject({
      passed: false,
      undecided: true,
    });
    const shaped = grade(".config/notes/settings.json", "/shaped", 437.8);
    expect(shaped?.passed).toBe(false);
    expect(shaped?.undecided).toBeUndefined();
    expect(shaped?.description).toContain("not a number");
  });

  it("decides a numeral text node in a cut view, because that node was kept whole", () => {
    const [outcome] = evaluateTaskChecks(
      [
        {
          id: "c",
          kind: "value_equals",
          file: "n.xml",
          pointer: "/root/children/0",
          value: 437.8,
          tolerance: 0.001,
        } as never,
      ],
      new Map([
        [
          "n.xml",
          {
            format: "xml",
            view: {
              root: {
                name: "Cell",
                attributes: {},
                children: ["437.80"],
              },
              truncated: true,
            },
          },
        ],
      ]),
    );
    expect(outcome?.passed).toBe(true);
    expect(outcome?.undecided).toBeUndefined();
  });
});

describe("evaluateTaskChecks selectors and tolerance", () => {
  const plate = "Documents/plate.FCStd";
  const objects = "/entries/[name=Document.xml]/view/root/children";
  const outcome = (check: Record<string, unknown>) =>
    fixtureOutcome({ file: plate, ...check });

  it("leaves a selector undecided where the array it searches may be cut short, and a position decided", () => {
    const listing = "Documents/listing.zip";
    const cut = { id: "c", passed: false, undecided: true } as const;

    expectOutcome(
      outcome(
        valueCheck("value_equals", listing, "/entries/[name=a.json]/view/x", 1),
      ),
      cut,
      [listing],
    );
    expectOutcome(
      outcome(
        valueCheck(
          "value_equals",
          listing,
          "/entries/1/view/root/children/[name=p]/attributes/id",
          "1",
        ),
      ),
      cut,
      [listing],
    );
    expect(
      outcome(valueCheck("value_equals", listing, "/entries/0/view/x", 1))
        ?.passed,
    ).toBe(true);
  });

  it("fails a check into an entry's view that could not be read, where JSON null passes", () => {
    expectOutcome(
      outcome({
        kind: "value_equals",
        pointer: "/entries/[name=huge.brp]/view",
        value: null,
      }),
      { id: "c", passed: false, undecided: true },
      [plate, "huge.brp", "larger than the 16 MiB an entry's view reads"],
    );
    expect(
      outcome({
        kind: "value_equals",
        pointer: "/entries/[name=empty.json]/view",
        value: null,
      })?.passed,
    ).toBe(true);
    expectOutcome(
      outcome({
        kind: "value_equals",
        pointer: "/entries/[name=thumbnails~1Thumbnail.png]/view",
        value: null,
      }),
      { id: "c", passed: false },
      [plate, "thumbnails/Thumbnail.png", "binary"],
    );
  });

  it("fails a selector that matches several members or, on the way, none, and says which", () => {
    const boxes = `${objects}/[name=Object][@type=Part::Box]/attributes/name`;

    expectOutcome(
      outcome({ kind: "value_equals", pointer: boxes, value: "Plate" }),
      { id: "c", passed: false },
      [plate, boxes, "2"],
    );
    expect(
      outcome({
        kind: "value_absent",
        pointer: `${objects}/[name=Object][@name=Gone]/attributes/type`,
      })?.description,
    ).toMatch(/: \[name=Object\]\[@name=Gone\] matches no member$/u);
    expect(
      outcome({
        kind: "value_equals",
        pointer: `${objects}/[name=Object][@name=Gone]`,
        value: 1,
      })?.description,
    ).toMatch(/matches no member$/u);
    expect(
      outcome({
        kind: "value_equals",
        pointer: `${objects}/[Object]`,
        value: 1,
      })?.description,
    ).toMatch(/: \[Object\] is not a selector of the form \[KEY=VALUE\]$/u);
  });

  it("compares numbers and numeral strings within a tolerance, and nothing else", () => {
    const radius = `${objects}/[name=Object][@name=Hole]/children/[name=Property][@name=Radius]/children/[name=Float]/attributes/value`;

    expectOutcome(
      outcome({
        kind: "value_equals",
        pointer: radius,
        value: 5.1,
        tolerance: 0.01,
      }),
      { id: "c", passed: false },
      [plate, radius, quoted("5.0000000000000000"), "0.01", "5.1"],
    );
    expect(
      outcome({
        kind: "value_equals",
        pointer: `${objects}/[name=Object][@name=Hole]/attributes/type`,
        value: 5,
        tolerance: 1,
      })?.description,
    ).toMatch(/is "Part::Cylinder", not a number$/u);
  });
});

describe("evaluateTaskChecks attribute text, child-text selectors and member counts", () => {
  const contacts = ".local/share/osmo/contacts_records.xml";
  const cut = { id: "c", passed: false, undecided: true } as const;
  const failed = { id: "c", passed: false } as const;

  it("leaves each failure that a cut view may cause undecided", () => {
    for (const check of [
      {
        kind: "member_count",
        file: "Documents/cut.xml",
        pointer: "/root/children",
        at_least: 1,
      },
      {
        kind: "member_count",
        file: "Documents/many.zip",
        pointer: "/entries",
        at_least: 1,
      },
      {
        kind: "member_count",
        file: "Documents/listing.zip",
        pointer: "/entries/1/view/root/children",
        equals: 1,
      },
      {
        kind: "text_contains",
        file: "Documents/cut.xml",
        pointer: "/root",
        value: "1",
        text_attribute: "id",
      },
      {
        kind: "value_absent",
        file: "Documents/cut.xml",
        pointer: "/root/children/[name=p][>q=x]",
      },
    ])
      expectOutcome(fixtureOutcome(check), cut, [check.file]);
  });

  it("explains that a missing array in a cut view is undecided", () => {
    for (const [file, pointer] of [
      ["Documents/cut.xml", "/root/missing"],
      ["Documents/listing.zip", "/entries/1/view/root/missing"],
    ] as const) {
      const result = fixtureOutcome({
        kind: "member_count",
        file,
        pointer,
        equals: 0,
      });
      expect(result).toEqual({
        id: "c",
        passed: false,
        undecided: true,
        description: `the view of ${file} is truncated, so what it leaves out is unknown`,
      });
    }
  });

  it("decides a failure on what the view holds, and says what it found", () => {
    expectOutcome(
      fixtureOutcome({
        kind: "member_count",
        file: contacts,
        pointer: "/root/children",
        matching: "[>first_name=Delphine]",
        at_most: 2,
      }),
      failed,
      [contacts, "/root/children", "[>first_name=Delphine]", "3 ", " 2"],
    );
    expectOutcome(
      fixtureOutcome({
        kind: "member_count",
        file: ".config/notes/settings.json",
        pointer: "/size",
        equals: 0,
      }),
      failed,
      ["/size", quoted(12)],
    );
    expectOutcome(
      fixtureOutcome({
        kind: "text_equals",
        file: "Documents/flyer.sla",
        pointer:
          "/root/children/[name=DOCUMENT]/children/[name=PAGEOBJECT][@ANNAME=Headline]",
        value: "Spring Fete",
        text_attribute: "CH",
      }),
      failed,
      [quoted("Spring Fair"), quoted("Spring Fete"), "CH"],
    );
    expectOutcome(
      fixtureOutcome(
        valueCheck(
          "value_equals",
          contacts,
          "/root/children/[name=contact][>first_name=Delphine]/name",
          "contact",
        ),
      ),
      failed,
      ["[name=contact][>first_name=Delphine]", "2"],
    );
  });
});

describe("evaluateTaskChecks whole text", () => {
  const meeting = "Documents/meeting.xml";
  const plate = "Documents/plate.FCStd";
  const time = "/root/children/[name=p][@id=time]";
  const failed = { id: "c", passed: false } as const;

  it("reports the text an element has, its runs joined, beside the value it was compared with", () => {
    expectOutcome(
      fixtureOutcome(
        valueCheck("text_equals", meeting, time, "Starts at 3:45 today."),
      ),
      failed,
      [
        meeting,
        time,
        quoted("Starts at 3:30 today."),
        quoted("Starts at 3:45 today."),
      ],
    );
    expectOutcome(
      fixtureOutcome(valueCheck("text_contains", meeting, time, "3:45")),
      failed,
      [quoted("Starts at 3:30 today."), quoted("3:45")],
    );
    const collapsed = fixtureOutcome({
      kind: "text_contains",
      file: meeting,
      pointer: "/root/children/[name=p][@id=spaced]",
      value: "Doors  open",
      normalize_whitespace: true,
    });
    expectOutcome(collapsed, { id: "c", passed: true }, [quoted("Doors open")]);
    expect(collapsed?.description).not.toContain(quoted("Doors  open"));
  });

  it("reads only an XML element, a text node or an attribute value, and names what it reached instead", () => {
    const refused: readonly (readonly [Record<string, unknown>, string[]])[] = [
      [
        { file: ".config/notes/settings.json", pointer: "/tags/0", value: "a" },
        [".config/notes/settings.json", "json"],
      ],
      [
        { file: meeting, pointer: "/root/attributes", value: "en" },
        ["/root/attributes", quoted({ lang: "en" })],
      ],
      [
        { file: meeting, pointer: "/root/name", value: "doc" },
        ["/root/name", quoted("doc")],
      ],
      [
        { file: meeting, pointer: "/doctype/system_id", value: "meeting.dtd" },
        ["/doctype/system_id", quoted("meeting.dtd")],
      ],
      [
        {
          file: plate,
          pointer: "/entries/[name=empty.json]/view/x",
          value: "x",
        },
        ["empty.json", "json"],
      ],
      [
        { file: plate, pointer: "/entries/0/name", value: "Document.xml" },
        ["/entries/0/name"],
      ],
    ];

    for (const [check, facts] of refused)
      expectOutcome(
        fixtureOutcome({ kind: "text_equals", ...check }),
        failed,
        facts,
      );
  });

  it("leaves an element of a truncated view undecided as a value check is, while a text node there is decided", () => {
    const cut = "Documents/cut.xml";

    expect(
      fixtureOutcome(valueCheck("text_equals", cut, "/root/children/0", "")),
    ).toEqual(
      fixtureOutcome({
        kind: "value_absent",
        file: cut,
        pointer: "/root/attributes/x",
      }),
    );
    expect(
      fixtureOutcome({
        kind: "value_absent",
        file: cut,
        pointer: "/root/attributes/x",
      })?.passed,
    ).toBe(false);
    expect(
      fixtureOutcome(valueCheck("text_equals", cut, "/root/children/1", "kept"))
        ?.passed,
    ).toBe(true);
    const missing = fixtureOutcome(
      valueCheck("text_contains", cut, "/root/children/2", "later"),
    );
    expect(missing?.passed).toBe(false);
    expect(missing?.undecided).toBe(true);
    expect(missing?.description).toBe(
      "the view of Documents/cut.xml is truncated, so what it leaves out is unknown (/root/children/2)",
    );
    const zipped = fixtureOutcome(
      valueCheck(
        "text_equals",
        "Documents/listing.zip",
        "/entries/1/view/root/children/2",
        "later",
      ),
    );
    expect(zipped?.passed).toBe(false);
    expect(zipped?.undecided).toBe(true);
  });
});

describe("parseDesktopTask", () => {
  it.each(["/value~2", "/tail~", "/[name=London~Bridge]/value"])(
    "rejects an invalid JSON pointer escape in %s",
    (pointer) => {
      expect(
        task([{ kind: "value_absent", file: "a", pointer }]),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining("~0 or ~1"),
      });
    },
  );

  it.each<{ pointer: string; view: JsonValue }>([
    { pointer: "/value~02", view: { "value~2": "found" } },
    { pointer: "/tail~0", view: { "tail~": "found" } },
    {
      pointer: "/[name=London~0Bridge]/a~1b",
      view: [{ name: "London~Bridge", "a/b": "found" }],
    },
  ])(
    "resolves a valid JSON pointer escape in $pointer",
    ({ pointer, view }) => {
      const parsed = task([valueCheck("value_equals", "a", pointer, "found")]);
      if (!parsed.ok) throw new Error(parsed.error);
      const views = new Map<string, TaskFileView>([
        ["a", { format: "json", view }],
      ]);
      expect(evaluateTaskChecks(parsed.value.checks, views, new Map())).toEqual(
        [expect.objectContaining({ passed: true })],
      );
    },
  );

  it("settles ids and keeps the prompt trimmed", () => {
    const parsed = parseDesktopTask({
      name: "add-milk",
      prompt: "  Add milk.\n",
      checks: [
        { kind: "file_present", file: "Documents/todo.txt" },
        {
          id: "milk",
          kind: "lines_present",
          file: "Documents/todo.txt",
          lines: ["milk"],
        },
      ],
    });

    expect(parsed).toMatchObject({
      ok: true,
      value: {
        prompt: "Add milk.",
        checks: [{ id: "check-1" }, { id: "milk" }],
      },
    });
  });

  it.each(REFUSALS)("refuses %j", (change, message) => {
    const parsed = parseDesktopTask({
      name: "add-milk",
      prompt: "Add milk.",
      checks: [{ kind: "file_present", file: "a" }],
      ...change,
    });

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(message);
  });
});
