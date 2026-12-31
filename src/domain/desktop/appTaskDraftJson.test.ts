import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import {
  draftFile,
  draftOf,
  expectedValueCheck as expectedFileValueCheck,
  jsonStateArchive,
  passing as passingChecks,
  pointerOf,
  statePath,
} from "./appTaskDraft.fixture.js";
import { evaluateTaskChecks, type TaskFileView } from "./appTaskChecks.js";
import { isLikeDefault, jsonCounts } from "./appTaskDraftJson.js";
import { pairRecordsById } from "./jsonRecordPairing.js";
import type { DesktopTaskCheckInput } from "./appTask.js";

const FILE = "Documents/reading-list.trln";

const expectedValueCheck = expectedFileValueCheck.bind(undefined, FILE);

const outline = (
  books: readonly (readonly [string, string])[],
  title = "The Guns of August",
) => {
  const history = {
    children: books.map(([uid]) => uid),
    data: { NAME: "History" },
    format: "CATEGORY",
    uid: "7584d494d9f511f1a873edd4f1920549",
  };
  const nodes = [
    history,
    ...books.map(([uid, name]) => ({
      children: [],
      data: {
        Title: name === "Guns" ? title : name,
        Year: name === "Guns" ? "1962" : "2015",
      },
      format: "BOOK",
      uid,
    })),
  ].toSorted((left, right) => (left.uid < right.uid ? -1 : 1));
  return { nodes } as unknown as JsonValue;
};
const GUNS = ["812403bed9f511f19fc4edd4f1920549", "Guns"] as const;
const SPQR = ["84f27625d9f511f188ededd4f1920549", "SPQR"] as const;
const drafted = (before: JsonValue, after: JsonValue) =>
  draftFile(FILE, "json", before, after);
const passing = (view: JsonValue, checks: readonly DesktopTaskCheckInput[]) =>
  passingChecks(FILE, view, checks, "json");

it("guards the count of a top-level JSON array when a member is edited", () => {
  const before = [
    { name: "one", done: false },
    { name: "two", done: false },
  ];
  const after = [{ name: "one", done: true }, before[1]!];
  const file = drafted(before, after);
  expect(file.guards).toContainEqual({
    kind: "member_count",
    file: FILE,
    pointer: "",
    equals: 2,
  });
  expect(passing(after, file.guards).every(Boolean)).toBe(true);
});

describe("defaults for an added JSON record", () => {
  const added = new Set(["/entries/0"]);
  const agrees = (...peers: JsonValue[]) =>
    isLikeDefault(
      {
        baseline: { entries: [{ kind: "note", done: true }] },
        final: { entries: [{ kind: "note", done: false }, ...peers] },
      },
      added,
      "/entries/0/done",
      false,
    );
  it("requires an actual sibling of the same kind", () => {
    expect(agrees()).toBe(false);
    expect(agrees({ kind: "folder", done: false })).toBe(false);
    expect(
      agrees({ kind: "folder", done: true }, { kind: "note", done: false }),
    ).toBe(true);
  });
  it("keeps a distinguishing value when a later sibling disagrees or lacks the field", () => {
    const first = { kind: "note", done: false };
    expect(agrees(first, { kind: "note", done: true })).toBe(false);
    expect(agrees(first, { kind: "note" })).toBe(false);
  });
});

describe("draftTaskFiles for a root JSON array of records", () => {
  it("retains the original ID spelling and ignores unrelated words ending in id", () => {
    const before = [
      { paid: "yes", ID: "a", done: false },
      { paid: "no", ID: "b", done: false },
    ];
    const after = [before[1]!, { ...before[0]!, done: true }];
    const { suggested } = drafted(before, after);
    expect(suggested).toEqual([expectedValueCheck("/[ID=a]/done", true)]);
    expect(passing(after.toReversed(), suggested)).toEqual([true]);
    expect(
      pairRecordsById([{ paid: "yes", valid: "yes" }], []),
    ).toBeUndefined();
  });

  it("keeps distinct id and ID fields when both are present", () => {
    const before = [{ ID: "draft", id: "one", account_id: "old" }];
    const after = [{ ID: "final", id: "one", account_id: "new" }];
    const { suggested } = drafted(before, after);
    expect(suggested).toEqual([
      expectedValueCheck("/[id=one]/ID", "final"),
      expectedValueCheck("/[id=one]/account_id", "new"),
    ]);
  });

  it("counts additions to a root array and guards edits to its named members", () => {
    const before = [
      { name: "one", done: false },
      { name: "two", done: false },
    ];
    const after = [...before, { name: "three", done: false }];
    const count = jsonCounts(
      FILE,
      {
        added: ["/[name=three]"],
        changed: [],
        removed: [],
      },
      { baseline: before, final: after },
    );
    expect(count.checks).toEqual([
      { kind: "member_count", file: FILE, pointer: "", equals: 3 },
    ]);
    expect(passing(before, count.checks)).toEqual([false]);
    expect(passing(after, count.checks)).toEqual([true]);
    expect(drafted(before, after).suggested).toContainEqual(count.checks[0]);
    expect(
      jsonCounts(
        FILE,
        { added: [], changed: [], removed: ["/[name=three]"] },
        { baseline: after, final: before },
      ).checks,
    ).toEqual([{ kind: "member_count", file: FILE, pointer: "", equals: 2 }]);

    const edited = [{ name: "one", done: true }, before[1]!];
    const guard = jsonCounts(
      FILE,
      {
        added: [],
        changed: ["/[name=one]/done"],
        removed: [],
      },
      { baseline: before, final: edited },
    );
    expect(guard.guards).toEqual([
      { kind: "member_count", file: FILE, pointer: "", equals: 2 },
    ]);
    expect(passing(edited, guard.guards)).toEqual([true]);
  });
});

describe("draftTaskFiles for records in a JSON array, as TreeLine saves its nodes", () => {
  it("names kept records by name fields of at most 64 kinds, each a pass over the records, and those past them by their uid", () => {
    const items = (edited: (index: number) => boolean) =>
      ({
        items: Array.from({ length: 70 }, (_, index) => ({
          [`n${String(index)}name`]: `Item ${String(index)}`,
          done: edited(index),
          uid: `${String(index).padStart(8, "0")}da2511f1a0ba3971baf6a808`,
        })),
      }) as unknown as JsonValue;
    const file = drafted(
      items(() => false),
      items((index) => index === 0 || index === 69),
    );

    expect(file.suggested.map(pointerOf)).toEqual([
      "/items/[n0name=Item 0]/done",
      "/items/[uid=00000069da2511f1a0ba3971baf6a808]/done",
    ]);
  });

  it("names a kept record by its uid, so the edit's check holds in whatever order the app saves the records, and guards their count", () => {
    const file = drafted(
      outline([GUNS, SPQR]),
      outline([GUNS, SPQR], "The Guns of August, revised"),
    );

    const guns = "/nodes/[uid=812403bed9f511f19fc4edd4f1920549]";
    expect(file.suggested).toEqual([
      expectedValueCheck(`${guns}/data/Title`, "The Guns of August, revised"),
    ]);
    expect(file.guards).toEqual([
      { kind: "member_count", file: FILE, pointer: "/nodes", equals: 3 },
    ]);
    const reordered = outline([SPQR, GUNS], "The Guns of August, revised");
    expect(passing(reordered, file.suggested)).toEqual([true]);
  });

  it("counts the records a new one joins, of its kind, never suggests the uid the app generated, and names the new record by its kind and title, checking its other fields through that", () => {
    const book = [
      "fc11808dd9f511f181b7edd4f1920549",
      "The Silk Roads",
    ] as const;
    const seed = outline([GUNS, SPQR]);
    const file = drafted(seed, outline([GUNS, SPQR, book]));

    const silk = "/nodes/[format=BOOK][>data~1Title=The Silk Roads]";
    expect(file.suggested).toEqual([
      expectedValueCheck(`${silk}/data/Year`, "2015"),
      {
        kind: "member_count",
        file: FILE,
        pointer: "/nodes",
        matching: "[format=BOOK]",
        equals: 3,
      },
      {
        kind: "member_count",
        file: FILE,
        pointer: "/nodes/[format=CATEGORY][>data~1NAME=History]/children",
        equals: 3,
      },
    ]);
    expect(file.notes).toEqual([
      expect.objectContaining({ code: "generated_reference" }),
    ]);
    const rerun = outline([
      GUNS,
      SPQR,
      ["0a11808dd9f511f181b7edd4f1920549", "The Silk Roads"],
    ]);
    expect(passing(seed, file.suggested)).toEqual([false, false, false]);
    expect(passing(rerun, file.suggested)).toEqual([true, true, true]);
  });

  it("checks a removed record with a generated uid is gone by its kind and title, and keeps position and its note where a title another record shares names nothing", () => {
    const book = [
      "fc11808dd9f511f181b7edd4f1920549",
      "The Silk Roads",
    ] as const;
    const removed = drafted(outline([GUNS, SPQR, book]), outline([GUNS, SPQR]));
    const twin = drafted(
      outline([GUNS, SPQR]),
      outline([GUNS, SPQR, ["fc11808dd9f511f181b7edd4f1920549", "SPQR"]]),
    );

    expect(removed.suggested).toContainEqual({
      kind: "value_absent",
      file: FILE,
      pointer: "/nodes/[format=BOOK][>data~1Title=The Silk Roads]",
    });
    const positional = twin.suggested
      .map(pointerOf)
      .filter((pointer) => pointer?.startsWith("/nodes/3"));
    expect(positional).toContain("/nodes/3/data/Title");
    expect(twin.notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "by_position",
          pointers: expect.arrayContaining(positional),
        }),
      ]),
    );
  });

  it("checks nothing the seed already holds, nor a removed record's place another record takes, when position alone reaches the records", () => {
    const seed = outline([GUNS, SPQR]);
    const middle = ["830000aad9f511f19fc4edd4f1920549", "Silk"] as const;
    const added = drafted(seed, outline([GUNS, middle, SPQR]));
    const removed = drafted(outline([GUNS, middle, SPQR]), seed);

    for (const [file, before, after] of [
      [added, seed, outline([GUNS, middle, SPQR])],
      [removed, outline([GUNS, middle, SPQR]), seed],
    ] as const) {
      expect(file.suggested.length).toBeGreaterThan(0);
      expect(passing(before, file.suggested).filter(Boolean)).toEqual([]);
      expect(passing(after, file.suggested).every(Boolean)).toBe(true);
    }
    expect(added.suggested.map(pointerOf)).not.toContain("/nodes/2/format");
    expect(
      removed.suggested
        .map(pointerOf)
        .filter((pointer) => pointer?.startsWith("/nodes/2")),
    ).toEqual([]);
  });
});

describe("draftTaskFiles generated record ids", () => {
  it.each(["ID", "Uuid", "UID"])(
    "accepts a new generated %s on the next save",
    (field) => {
      const notes = (id: string, title: string) => ({
        notes: [{ [field]: id, data: { title } }],
      });
      const { suggested } = drafted({ notes: [] }, notes(GUNS[0], "Meeting"));
      expect(passing(notes(SPQR[0], "Meeting"), suggested)).toEqual([true]);
      expect(passing(notes(SPQR[0], "Other"), suggested)).toEqual([false]);
    },
  );

  it("checks an account reference while omitting only the chosen generated record id", () => {
    const oldId = "550e8400-e29b-41d4-a716-446655440000";
    const selected = "550e8400-e29b-41d4-a716-446655440001";
    const before = { selectedAccount: oldId, nodes: [] };
    const after = {
      selectedAccount: selected,
      nodes: [{ uid: "ID_329023692", name: "New", selectedAccount: selected }],
    };
    const file = drafted(before, after);
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pointer: "/selectedAccount",
          value: selected,
        }),
        expect.objectContaining({
          pointer: "/nodes/[name=New]/selectedAccount",
          value: selected,
        }),
      ]),
    );
    expect(file.suggested.map(pointerOf)).not.toContain(
      "/nodes/[name=New]/uid",
    );
    expect(
      passing(
        { ...after, nodes: [{ ...after.nodes[0]!, uid: "ID_999999999" }] },
        file.suggested,
      ).every(Boolean),
    ).toBe(true);
  });

  it("keeps a keyfile setting containing a selected profile id", () => {
    const selected = "550e8400-e29b-41d4-a716-446655440001";
    const [file] = draftOf({
      "Documents/profile.ini": statePath(
        "document",
        "keyfile",
        {
          groups: {
            profile: { selected: "550e8400-e29b-41d4-a716-446655440000" },
          },
        },
        { groups: { profile: { selected } } },
      ),
    });
    expect(file?.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "value_equals", value: selected }),
      ]),
    );
  });

  it("keeps a scalar reference even when it equals a newly added generated id", () => {
    const file = drafted(
      { selectedAccount: "old", nodes: [] },
      {
        selectedAccount: "ID_329023692",
        nodes: [{ uid: "ID_329023692", name: "New" }],
      },
    );
    expect(file.suggested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pointer: "/selectedAccount",
          value: "ID_329023692",
        }),
      ]),
    );
  });
});

it.each([
  ["json", 96],
  ["json", 110],
  ["zip", 0],
] as const)(
  "keeps regenerated references out of %s checks with %i metadata entries",
  (format, count) => {
    const archive = format === "zip";
    const file = archive ? "Documents/state.zip" : FILE;
    const seed = archive
      ? { entries: [], entry_count: 0, truncated: false }
      : { links: [], nodes: [] };
    const state = (uid: string, title = "Meeting") => {
      const document = {
        links: [uid],
        title,
        ...(!archive && {
          metadata: Array.from({ length: count }, () => "2026-01-01T16:00"),
        }),
        nodes: [{ name: "Note", uid }],
      };
      return archive ? jsonStateArchive(document) : document;
    };
    const { suggested, notes } = draftFile(file, format, seed, state(GUNS[0]));
    const accepts = (view: JsonValue) =>
      passingChecks(file, view, suggested, format).every(Boolean);
    expect(accepts(state(SPQR[0]))).toBe(true);
    expect(accepts(state(SPQR[0], "Wrong"))).toBe(false);
    expect(accepts(seed)).toBe(false);
    expect(notes).toContainEqual(
      expect.objectContaining({
        code: "generated_reference",
        pointers: [
          archive ? "/entries/[name=state.json]/view/links/0" : "/links/0",
        ],
      }),
    );
  },
);

it.each(["json", "zip"] as const)(
  "keeps regenerated IDs out of changed %s containers while checking independent selections",
  (format) => {
    const file = format === "zip" ? "Documents/state.zip" : FILE;
    const wrap = (view: JsonValue) =>
      format === "zip" ? jsonStateArchive(view) : view;
    const seed = wrap({
      nodes: null,
      links: null,
      group: null,
      parents: null,
      choices: null,
    });
    const metadata = Object.fromEntries(
      Array.from({ length: 110 }, (_, index) => [
        `meta${String(index)}`,
        "2026-01-01T16:00",
      ]),
    );
    const state = (uid: string, selected: string) =>
      wrap({
        ...metadata,
        nodes: [{ name: "Note", uid }],
        links: [uid],
        group: { children: [uid] },
        parents: [{ name: "Parent", uid: "ID_329023692", children: [uid] }],
        choices: [{ selected }],
      });
    const { suggested, notes } = draftFile(
      file,
      format,
      seed,
      state(GUNS[0], GUNS[0]),
    );
    const accepts = (view: JsonValue) =>
      passingChecks(file, view, suggested, format).every(Boolean);
    expect(accepts(state(SPQR[0], GUNS[0]))).toBe(true);
    expect(accepts(state(SPQR[0], SPQR[0]))).toBe(false);
    expect(accepts(seed)).toBe(false);
    const root = format === "zip" ? "/entries/[name=state.json]/view" : "";
    expect(notes).toContainEqual(
      expect.objectContaining({
        code: "generated_reference",
        pointers: [`${root}/links`, `${root}/group`, `${root}/parents`],
      }),
    );
  },
);

it("warns when the added reference list itself is the last listed JSON addition", () => {
  const { notes } = drafted(
    { nodes: [] },
    {
      metadata: Array.from({ length: 98 }, () => "2026-01-01T16:00"),
      links: [GUNS[0]],
      nodes: [{ name: "Note", uid: GUNS[0] }],
    },
  );
  expect(notes).toContainEqual(
    expect.objectContaining({
      code: "generated_reference",
      pointers: ["/links"],
    }),
  );
});

it("lists the visible archive reference once without also listing its changed container", () => {
  const { notes } = draftFile(
    "Documents/state.zip",
    "zip",
    jsonStateArchive({ nodes: null, links: null }),
    jsonStateArchive({
      nodes: [{ name: "Note", uid: GUNS[0] }],
      links: [GUNS[0]],
    }),
  );
  expect(notes).toContainEqual(
    expect.objectContaining({
      code: "generated_reference",
      pointers: ["/entries/[name=state.json]/view/links/0"],
    }),
  );
});

describe("draftTaskFiles generated record ids in archives", () => {
  it("omits a generated record id in JSON inside an archive while keeping its account reference", () => {
    const selected = "550e8400-e29b-41d4-a716-446655440001";
    const [file] = draftOf({
      "Documents/state.zip": statePath(
        "document",
        "zip",
        jsonStateArchive({ nodes: [] }),
        jsonStateArchive({
          nodes: [
            { uid: "ID_329023692", name: "New", selectedAccount: selected },
          ],
        }),
      ),
    });
    expect(file?.suggested).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: selected })]),
    );
    expect(
      file?.suggested
        .map(pointerOf)
        .some((pointer) => pointer?.endsWith("/uid")),
    ).toBe(false);
  });

  it("does not require a newly generated record id in an archive's reference array", () => {
    const before = { nodes: [{ uid: "old", name: "Parent", children: [] }] };
    const after = {
      nodes: [
        { uid: "old", name: "Parent", children: ["ID_329023692"] },
        { uid: "ID_329023692", name: "New", children: [] },
      ],
    };
    const [file] = draftOf({
      "Documents/state.zip": statePath(
        "document",
        "zip",
        jsonStateArchive(before),
        jsonStateArchive(after),
      ),
    });
    expect(
      file?.suggested.some(
        (check) => "value" in check && check.value === "ID_329023692",
      ),
    ).toBe(false);
    expect(file?.notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "generated_reference" }),
      ]),
    );
  });
});

describe("draftTaskFiles for a new JSON record named by a field inside it", () => {
  it("checks a new record by the field that names it when nothing else reads it, so a wrong title fails however many records the list holds", () => {
    const note = (uid: string, title: string) => ({
      data: { Title: title },
      uid,
    });
    const NEW = note("fc11808dd9f511f181b7edd4f1920549", "New");
    const OLD = note("812403bed9f511f19fc4edd4f1920549", "Old");
    const nodes = (...members: unknown[]) =>
      ({ nodes: members }) as unknown as JsonValue;
    const titled = expectedValueCheck(
      "/nodes/[>data~1Title=New]/data/Title",
      "New",
    );
    const first = drafted(nodes(), nodes(NEW));
    const joined = drafted(nodes(OLD), nodes(OLD, NEW));

    expect(first.suggested).toEqual([titled]);
    expect(joined.suggested).toEqual([
      titled,
      { kind: "member_count", file: FILE, pointer: "/nodes", equals: 2 },
    ]);
    const rerun = note("0a11808dd9f511f181b7edd4f1920549", "New");
    expect(passing(nodes(rerun), first.suggested)).toEqual([true]);
    expect(passing(nodes(OLD, note(NEW.uid, "Nwe")), joined.suggested)).toEqual(
      [false, true],
    );
  });

  it("names a new record by a later name-like field when the first three name another record too", () => {
    const item = (uid: string, last: string, done: boolean) => ({
      aname: "Shared",
      bname: "Shared",
      cname: "Shared",
      dname: last,
      done,
      uid,
    });
    const FIRST = "00000001da2511f1a0ba3971baf6a808";
    const items = (...members: unknown[]) =>
      ({ items: members }) as unknown as JsonValue;
    const file = drafted(
      items(item(FIRST, "First", false)),
      items(
        item(FIRST, "First", false),
        item("00000002da2511f1a0ba3971baf6a808", "Second", true),
      ),
    );

    expect(file.suggested.map(pointerOf)).toEqual([
      "/items/[dname=Second]/dname",
      "/items/[dname=Second]/done",
      "/items",
    ]);
    expect(file.notes).toEqual([]);
  });
});

type Book = readonly [
  uid: string,
  title: string,
  author: string,
  copyright: string,
  plot?: string,
];
const SEED: readonly (readonly [uid: string, name: string, books: Book[]])[] = [
  [
    "0b7bfb76959211e7a8357054d2175f18",
    "Fiction",
    [
      [
        "2d4390ceda2511f195a23971baf6a808",
        "The Cartographer's Daughter",
        "Lena Whitcombe",
        "2016",
        "A mapmaker's heir follows her mother's unfinished charts north.",
      ],
      [
        "4eb3fbd2da2511f188893971baf6a808",
        "Winter at Marrow Bay",
        "Joel Ashby",
        "2012",
        "A lighthouse keeper spends a last season on a fading island.",
      ],
    ],
  ],
  [
    "53f0d9c3da2511f1a8913971baf6a808",
    "History",
    [
      [
        "60e26394da2511f198393971baf6a808",
        "The Salt Caravans",
        "Mira Okonkwo",
        "2014",
        "How desert trade routes carried salt, gold and news across centuries.",
      ],
      [
        "668660d1da2511f1b0ee3971baf6a808",
        "Lanterns of the Old Port",
        "Tomas Reyes",
        "2009",
        "A harbor town told through its lamplighters and their ledgers.",
      ],
    ],
  ],
  [
    "75201b5ada2511f1a0ba3971baf6a808",
    "Science",
    [
      [
        "76cbaf8fda2511f1b9343971baf6a808",
        "The Quiet Glacier",
        "Ines Halvorsen",
        "2018",
        "A field season spent measuring a retreating ice sheet.",
      ],
      [
        "7be27d14da2511f1afb93971baf6a808",
        "Small Engines of Life",
        "Dev Ramanathan",
        "2021",
        "A tour of the molecular machines inside every cell.",
      ],
    ],
  ],
];
const CLOCKWORK: Book = [
  "ae23424ada2511f1bbd43971baf6a808",
  "The Clockwork Ocean",
  "Priya Lindqvist",
  "2020",
];
const outlineOf = (
  added: readonly Book[] = [],
  rename: Readonly<Record<string, string>> = {},
) => {
  const categories = SEED.map(([uid, name, books]) => ({
    uid,
    name: rename[name] ?? name,
    books: name === "Science" ? [...books, ...added] : books,
  }));
  const nodes = [
    ...categories.map(({ uid, name, books }) => ({
      children: books.map(([id]) => id),
      data: { NAME: name },
      format: "CATEGORY",
      uid,
    })),
    ...categories.flatMap(({ books }) =>
      books.map(([uid, title, author, copyright, plot]) => ({
        children: [],
        data: {
          Author: author,
          Copyright: copyright,
          ...(plot === undefined ? {} : { Plot: plot }),
          Title: title,
        },
        format: "BOOK",
        uid,
      })),
    ),
  ].toSorted((left, right) => (left.uid < right.uid ? -1 : 1));
  return { nodes } as unknown as JsonValue;
};
const book = (title: string) => `/nodes/[format=BOOK][>data~1Title=${title}]`;

describe("draftTaskFiles for a book added under a category, as TreeLine saved one on a real run", () => {
  it("checks the new book's author and copyright, not the empty children every book holds, guards the nearest books' same fields named by their titles, and names Science by its name", () => {
    const seed = outlineOf();
    const end = outlineOf([CLOCKWORK]);
    const file = drafted(seed, end);

    expect(file.suggested).toEqual([
      expectedValueCheck(
        `${book("The Clockwork Ocean")}/data/Author`,
        "Priya Lindqvist",
      ),
      expectedValueCheck(
        `${book("The Clockwork Ocean")}/data/Copyright`,
        "2020",
      ),
      {
        kind: "member_count",
        file: FILE,
        pointer: "/nodes",
        matching: "[format=BOOK]",
        equals: 7,
      },
      {
        kind: "member_count",
        file: FILE,
        pointer: "/nodes/[format=CATEGORY][>data~1NAME=Science]/children",
        equals: 3,
      },
    ]);
    expect(file.guards).toEqual([
      expectedValueCheck(
        `${book("Small Engines of Life")}/data/Author`,
        "Dev Ramanathan",
      ),
      expectedValueCheck(
        `${book("The Quiet Glacier")}/data/Author`,
        "Ines Halvorsen",
      ),
      expectedValueCheck(
        `${book("Small Engines of Life")}/data/Copyright`,
        "2021",
      ),
      expectedValueCheck(`${book("The Quiet Glacier")}/data/Copyright`, "2018"),
    ]);
    expect(passing(seed, file.suggested)).toEqual([false, false, false, false]);
    expect(passing(end, file.suggested)).toEqual([true, true, true, true]);
    expect(passing(seed, file.guards)).toEqual([true, true, true, true]);
    expect(passing(end, file.guards)).toEqual([true, true, true, true]);
  });

  it("guards the nearest books and skips the children every book holds where the nodes are the file's top level", () => {
    const top = (view: JsonValue) => (view as { nodes: JsonValue }).nodes;
    const at = (title: string) => book(title).replace(/^\/nodes/u, "");
    const seed = top(outlineOf());
    const end = top(outlineOf([CLOCKWORK]));
    const file = drafted(seed, end);

    expect(file.suggested.map(pointerOf)).not.toContain(
      `${at("The Clockwork Ocean")}/children`,
    );
    expect(file.guards.map(pointerOf)).toEqual([
      `${at("Small Engines of Life")}/data/Author`,
      `${at("The Quiet Glacier")}/data/Author`,
      `${at("Small Engines of Life")}/data/Copyright`,
      `${at("The Quiet Glacier")}/data/Copyright`,
    ]);
    expect(passing(seed, file.guards)).toEqual([true, true, true, true]);
    expect(passing(end, file.guards)).toEqual([true, true, true, true]);
  });

  it("names a kept category by its uid where its name changed or another category holds it", () => {
    const children = (file: ReturnType<typeof drafted>) =>
      file.suggested
        .map(pointerOf)
        .filter((pointer) => pointer?.endsWith("/children"));
    const renamed = drafted(
      outlineOf(),
      outlineOf([CLOCKWORK], { Science: "Natural Science" }),
    );
    const shared = drafted(
      outlineOf([], { Science: "History" }),
      outlineOf([CLOCKWORK], { Science: "History" }),
    );

    for (const file of [renamed, shared])
      expect(children(file)).toEqual([
        "/nodes/[uid=75201b5ada2511f1a0ba3971baf6a808]/children",
      ]);
  });

  it("reads at most the 16 nearest like books for a guard, so none further out guards the new one", () => {
    const shelf = (author: (index: number) => string, added: boolean) =>
      ({
        nodes: [
          ...Array.from({ length: 40 }, (_, index) => ({
            data: { Author: author(index), Title: `Volume ${String(index)}` },
            format: "BOOK",
            uid: `${String(index).padStart(8, "0")}da2511f1a0ba3971baf6a808`,
          })),
          ...(added
            ? [
                {
                  data: { Author: CLOCKWORK[2], Title: CLOCKWORK[1] },
                  format: "BOOK",
                  uid: CLOCKWORK[0],
                },
              ]
            : []),
        ],
      }) as unknown as JsonValue;
    const author = (index: number) => `Author ${String(index)}`;
    const file = drafted(
      shelf(author, false),
      shelf(
        (index) => `${author(index)}${index > 24 ? ", revised" : ""}`,
        true,
      ),
    );

    expect(file.guards).toEqual([
      expectedValueCheck(`${book("Volume 24")}/data/Author`, "Author 24"),
    ]);
  });
});

describe("draftTaskFiles for records a JSON array names by a field", () => {
  const board = (lists: readonly string[]) =>
    ({
      lists: lists.map((id) => ({
        id,
        title: `${id[0]?.toUpperCase() ?? ""}${id.slice(1)}`,
        done: false,
      })),
    }) as unknown as JsonValue;

  it("checks a removed record is gone by its own selector, which the end resolves to nothing, never its fields through it", () => {
    const seed = board(["groceries", "chores", "work"]);
    const end = board(["groceries", "work"]);
    const file = drafted(seed, end);

    expect(file.suggested).toEqual([
      { kind: "value_absent", file: FILE, pointer: "/lists/[id=chores]" },
      { kind: "member_count", file: FILE, pointer: "/lists", equals: 2 },
    ]);
    expect(passing(seed, file.suggested)).toEqual([false, false]);
    expect(passing(end, file.suggested)).toEqual([true, true]);
  });
});

describe("jsonCounts over many edited records", () => {
  it("reads the edits only until one gives the count guard, not every edited record", () => {
    const rows = (bump: number) =>
      ({
        rows: Array.from({ length: 1000 }, (_, index) => ({
          name: `r${String(index)}`,
          n: index + bump,
        })),
      }) as unknown as JsonValue;
    let read = 0;
    const changed = new Proxy(
      Array.from(
        { length: 1000 },
        (_, index) => `/rows/[name=r${String(index)}]/n`,
      ),
      {
        get: (target, key, receiver) => {
          if (typeof key === "string" && /^\d+$/u.test(key)) read += 1;
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );

    const { guards } = jsonCounts(
      FILE,
      { added: [], changed, removed: [] },
      { baseline: rows(0), final: rows(1) },
    );

    expect(guards).toEqual([
      { kind: "member_count", file: FILE, pointer: "/rows", equals: 1000 },
    ]);
    expect(read).toBe(1);
  });

  it("does not count a JSON array that was removed, and counts a top-level array", () => {
    const removed = drafted({ items: ["a", "b"] }, {});
    expect(
      removed.suggested.some(
        (check) => check.kind === "member_count" && check.equals === 0,
      ),
    ).toBe(false);

    const added = drafted(
      [
        { uid: "a", name: "Ada" },
        { uid: "b", name: "Lin" },
      ],
      [
        { uid: "a", name: "Ada" },
        { uid: "b", name: "Lin" },
        { uid: "c", name: "Kai" },
      ],
    );
    expect(added.suggested).toContainEqual({
      kind: "member_count",
      file: FILE,
      pointer: "",
      equals: 3,
    });
    const graded = (view: TaskFileView["view"]) =>
      evaluateTaskChecks(
        added.suggested.map((check, index) => ({
          ...check,
          id: `c${String(index)}`,
        })),
        new Map([[FILE, { format: "json", view }]]),
      ).map(({ passed }) => passed);
    expect(
      graded([
        { uid: "a", name: "Ada" },
        { uid: "b", name: "Lin" },
      ]),
    ).toContain(false);
    expect(
      graded([
        { uid: "a", name: "Ada" },
        { uid: "b", name: "Lin" },
        { uid: "c", name: "Kai" },
      ]).every(Boolean),
    ).toBe(true);
  });

  it("pairs records by uid when parent_id also names each", () => {
    const before = [
      { parent_id: "root", uid: "a", name: "Ada" },
      { parent_id: "root", uid: "b", name: "Lin" },
    ];
    const after = [
      { parent_id: "moved", uid: "a", name: "Ada" },
      { parent_id: "root", uid: "b", name: "Lin" },
    ];
    const paired = pairRecordsById(after, before);

    expect(paired?.newer.keys).toEqual(["[uid=a]", "[uid=b]"]);
  });

  it("pairs XML-shaped JSON records by their JSON ids", () => {
    const records = (title: string) => [
      {
        uid: "one",
        name: "node",
        attributes: {},
        children: [],
        data: { Title: title },
      },
      {
        uid: "two",
        name: "node",
        attributes: {},
        children: [],
        data: { Title: "Other" },
      },
    ];
    const paired = pairRecordsById(records("New"), records("Old"));
    expect(paired?.newer.keys).toEqual(["[uid=one]", "[uid=two]"]);
    expect(paired?.newer.partners).toEqual([0, 1]);
  });

  it("keeps an _id record when its unique parent changes and the array is reordered", () => {
    const before = {
      items: [
        { parent_id: "p1", _id: "one", name: "First", done: false },
        { parent_id: "p2", _id: "two", name: "Second", done: false },
      ],
    };
    const after = {
      items: [
        before.items[1]!,
        { parent_id: "p3", _id: "one", name: "First", done: true },
      ],
    };
    const file = drafted(before, after);

    expect(file.change).toMatchObject({
      added: [],
      removed: [],
      changed: ["/items/[_id=one]/parent_id", "/items/[_id=one]/done"],
      changed_count: 2,
    });
    expect(file.suggested).toEqual([
      expectedValueCheck("/items/[_id=one]/parent_id", "p3"),
      expectedValueCheck("/items/[_id=one]/done", true),
    ]);
    expect(passing(before, file.suggested)).toEqual([false, false]);
    expect(passing(after, file.suggested)).toEqual([true, true]);
    expect(
      passing({ items: after.items.toReversed() }, file.suggested),
    ).toEqual([true, true]);
  });

  it("does not pair records through a field whose name is a selector mark", () => {
    const records = (name: string) => [
      { "@record_id": "one", name },
      { "@record_id": "two", name: "Lin" },
    ];

    expect(
      pairRecordsById(records("Ada Lane"), records("Ada")),
    ).toBeUndefined();
  });
});

it.each(["json", "zip"] as const)(
  "checks a cleared %s list even when another kind of record replaces its members",
  (format) => {
    const file = format === "zip" ? "Documents/state.zip" : FILE;
    const wrap = (view: JsonValue) =>
      format === "zip" ? jsonStateArchive(view) : view;
    const tasks = Array.from({ length: 15 }, (_, index) => ({
      kind: "task",
      id: String(index),
    }));
    const before = wrap({ tasks, selected: "first" });
    const after = wrap({ tasks: [], selected: "none" });
    const { suggested } = draftFile(file, format, before, after);
    const accepts = (view: JsonValue) =>
      passingChecks(file, wrap(view), suggested, format).every(Boolean);
    expect(accepts({ tasks: [], selected: "none" })).toBe(true);
    expect(
      accepts({ tasks: [{ kind: "note", id: "new" }], selected: "none" }),
    ).toBe(false);
    expect(accepts({ selected: "none" })).toBe(false);
    expect(accepts({ tasks: [], selected: "first" })).toBe(false);
    expect(suggested).toHaveLength(2);
  },
);

it.each(["json", "zip"] as const)(
  "requires a cleared %s object to exist and contain no keys",
  (format) => {
    const file = format === "zip" ? "Documents/state.zip" : FILE;
    const wrap = (view: JsonValue) =>
      format === "zip" ? jsonStateArchive(view) : view;
    const shortcuts = Object.fromEntries(
      Array.from({ length: 15 }, (_, i) => [`key${i}`, `Ctrl+${i}`]),
    );
    const { suggested } = draftFile(
      file,
      format,
      wrap({ shortcuts }),
      wrap({ shortcuts: {} }),
    );
    const accepts = (view: JsonValue) =>
      passingChecks(file, wrap(view), suggested, format).every(Boolean);
    expect(accepts({ shortcuts: {} })).toBe(true);
    expect(accepts({ shortcuts: { other: "Alt+X" } })).toBe(false);
    expect(accepts({ shortcuts: { key14: "Ctrl+14" } })).toBe(false);
    expect(accepts({ shortcuts: [] })).toBe(false);
    expect(accepts({})).toBe(false);
    expect(suggested).toHaveLength(1);
  },
);

it.each(["json", "zip"] as const)(
  "rejects a %s reset that changes ten fields but keeps keyboard shortcuts",
  (format) => {
    const file = `Documents/settings.${format}`;
    const settings = (color: string, shortcuts: JsonValue) => {
      const state = {
        ...Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`color${i}`, color]),
        ),
        shortcuts,
      };
      return format === "zip" ? jsonStateArchive(state) : state;
    };
    const old = { save: "Ctrl+S", undo: "Ctrl+Z" };
    const after = settings("blue", {});
    const { suggested, guards } = draftFile(
      file,
      format,
      settings("red", old),
      after,
    );
    const accepts = (view: JsonValue) =>
      passingChecks(file, view, [...suggested, ...guards], format).every(
        Boolean,
      );
    expect(suggested).toHaveLength(10);
    expect(accepts(after)).toBe(true);
    expect(accepts(settings("blue", old))).toBe(false);
    expect(accepts(settings("blue", { other: "Alt+X" }))).toBe(false);
    expect(accepts(settings("red", {}))).toBe(false);
  },
);

it.each(["json", "zip"] as const)(
  "checks later %s object resets beyond the removal sample",
  (format) => {
    const file = `Documents/settings.${format}`;
    const wrap = (view: JsonValue) =>
      format === "zip" ? jsonStateArchive(view) : view;
    const shortcuts = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`key${i}`, i]),
    );
    const bindings = { save: "Ctrl+S" };
    const after = wrap({ shortcuts: {}, bindings: {} });
    const { change, suggested } = draftFile(
      file,
      format,
      wrap({ shortcuts, bindings }),
      after,
    );
    const accepts = (view: JsonValue) =>
      passingChecks(file, view, suggested, format).every(Boolean);
    expect(change).toMatchObject({
      removed_count: 102,
      removed: { length: 100 },
    });
    expect(accepts(after)).toBe(true);
    expect(accepts(wrap({ shortcuts: {}, bindings }))).toBe(false);
    expect(accepts(wrap({ shortcuts, bindings: {} }))).toBe(false);
    expect(accepts(wrap({ shortcuts: {}, bindings: { other: 1 } }))).toBe(
      false,
    );
    expect(suggested).toHaveLength(2);
  },
);

it.each(["json", "zip"] as const)(
  "keeps the first ten %s resets when more objects are cleared",
  (format) => {
    const file = `Documents/settings.${format}`;
    const profiles = (retained: "all" | "none" | number) => {
      const state = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `profile${i}`,
          retained === "all" || retained === i ? { save: "Ctrl+S" } : {},
        ]),
      );
      return format === "zip" ? jsonStateArchive(state) : state;
    };
    const { suggested } = draftFile(
      file,
      format,
      profiles("all"),
      profiles("none"),
    );
    expect(suggested).toHaveLength(10);
    for (const index of [0, 9])
      expect(
        passingChecks(file, profiles(index), suggested, format).every(Boolean),
      ).toBe(false);
  },
);

it("addresses the cleared parent of a single key with escaped pointer tokens", () => {
  const { suggested } = draftFile(
    FILE,
    "json",
    { "a/b~": { "c/d": 1 } },
    { "a/b~": {} },
  );
  expect(suggested).toEqual([expectedValueCheck("/a~1b~0", {})]);
});

it("retains individual removals for a partial edit and for the JSON root", () => {
  const partial = draftFile(
    FILE,
    "json",
    { shortcuts: { old: 1, kept: 2 } },
    { shortcuts: { kept: 2 } },
  );
  expect(partial.suggested).toEqual([
    { kind: "file_present", file: FILE },
    { kind: "value_absent", file: FILE, pointer: "/shortcuts/old" },
  ]);
  const root = draftFile(FILE, "json", { old: 1 }, {});
  expect(root.suggested).toEqual([
    { kind: "file_present", file: FILE },
    { kind: "value_absent", file: FILE, pointer: "/old" },
  ]);
});

it("requires an empty root array after removing its only record", () => {
  const { suggested } = draftFile(FILE, "json", [{ id: "old" }], []);
  expect(suggested).toEqual([
    { kind: "member_count", file: FILE, pointer: "", equals: 0 },
  ]);
  expect(passingChecks(FILE, [], suggested, "json")).toEqual([true]);
  expect(passingChecks(FILE, [{ id: "other" }], suggested, "json")).toEqual([
    false,
  ]);
});

it("counts a large named array and preserves an unchanged sibling guard", () => {
  const items = Array.from({ length: 100000 }, (_, i) => i);
  const stable = [1, 2];
  const result = jsonCounts(
    "data.json",
    { added: ["/items/100000"], removed: [], changed: ["/stable/1"] },
    {
      baseline: { items, stable },
      final: { items: [...items, 100000], stable: [1, 3] },
    },
  );
  expect(result).toMatchObject({
    checks: [{ pointer: "/items", equals: 100001 }],
    guards: [{ pointer: "/stable", equals: 2 }],
  });
});
