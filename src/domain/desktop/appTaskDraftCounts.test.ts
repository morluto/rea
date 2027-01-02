import { describe, expect, it } from "vitest";

import {
  draftFile,
  jsonStateArchive,
  passing,
  pointerOf,
  xml,
  xmlDraft,
} from "./appTaskDraft.fixture.js";
import { jsonCounts } from "./appTaskDraftJson.js";
import { diffNamedMembers } from "./stateChanges.js";

it("reads a JSON kind column once for all its counts", () => {
  let reads = 0;
  const cards = Array.from({ length: 100 }, (_, i) => ({
    get type() {
      reads++;
      return String(i);
    },
  }));
  const { checks } = jsonCounts(
    "board.json",
    {
      added: cards.map((_, i) => `/cards/${String(i)}`),
      removed: [],
      changed: [],
    },
    { baseline: { cards: [] }, final: { cards } },
  );
  expect(checks).toHaveLength(2);
  expect(reads).toBeLessThanOrEqual(3 * cards.length);
});

it.each(["json", "zip"] as const)(
  "reserves a count for a second %s list after 201 distinct kinds",
  (format) => {
    const file = `Documents/board.${format}`;
    const cards = Array.from({ length: 201 }, (_, i) => ({
      id: String(i),
      type: `kind${i}`,
    }));
    const seed = ["seed"];
    const saved = [...seed, "two", "three"];
    const view = (state: { cards?: typeof cards; saved?: string[] }) =>
      format === "zip" ? jsonStateArchive(state) : state;
    const small = view({ cards: [], saved: seed });
    const large = view({ cards, saved });
    for (const [before, after, wrong] of [
      [small, large, view({ cards, saved: seed })],
      [view({}), large, view({ cards, saved: seed })],
      [large, small, view({ cards: [], saved })],
      [
        view({ saved: seed, cards: [] }),
        view({ saved, cards }),
        view({ saved: [...saved, "extra"], cards }),
      ],
    ] as const) {
      const { suggested, guards } = draftFile(file, format, before, after);
      const accepts = (state: typeof after) =>
        passing(file, state, [...suggested, ...guards], format).every(Boolean);
      expect(accepts(after)).toBe(true);
      expect(accepts(wrong)).toBe(false);
      expect(
        suggested.filter(({ kind }) => kind === "member_count"),
      ).toHaveLength(2);
      expect(suggested.length).toBeLessThanOrEqual(10);
      const change = diffNamedMembers(before, after, format);
      for (const direction of ["added", "removed"] as const)
        expect(
          change.forCounts[direction].length - change[direction].length,
        ).toBeLessThanOrEqual(100);
    }
  },
);

it("preserves direct list counts when added settings contain over 100 arrays", () => {
  const styles = Object.fromEntries(
    Array.from({ length: 101 }, (_, i) => [String(i), [1, 2, 3]]),
  );
  const saved = { styles, nodes: ["a", "b", "c"], edges: ["ab", "bc"] };
  const change = diffNamedMembers({}, saved, "json");
  expect(change.added).toEqual(["/styles", "/nodes", "/edges"]);
  expect(change.forCounts.added).toHaveLength(103);
  expect(change.forCounts.added).toEqual(
    expect.arrayContaining(["/nodes/0", "/edges/0"]),
  );
});

it.each([false, true])(
  "keeps the XML total and checks late connectors in a free slot (typed boxes: %s)",
  (typed) => {
    const file = "Documents/diagram.xml";
    const boxes = Array.from(
      { length: 100 },
      (_, i) => `<object id="b${i}"${typed ? ' type="Box"' : ""}/>`,
    ).join("");
    const diagram = (content: string) => xml(`<layer>${content}</layer>`);
    const line = '<object id="first" type="Line"/>';
    const next = '<object id="next" type="Line"/>';
    const circle = '<object id="other" type="Circle"/>';
    const small = line;
    const large = line + boxes + next;
    for (const [before, after, wrong] of [
      [small, large, line + boxes + circle],
      [large, small, circle],
    ] as const) {
      const { suggested, guards } = draftFile(
        file,
        "xml",
        diagram(before),
        diagram(after),
      );
      const accepts = (content: string) =>
        passing(file, diagram(content), [...suggested, ...guards]).every(
          Boolean,
        );
      expect(accepts(after)).toBe(true);
      expect(accepts(after + circle)).toBe(false);
      if (!typed) expect(accepts(wrong)).toBe(false);
      expect(suggested.length).toBeLessThanOrEqual(10);
    }
  },
);

it("reserves a sample for a different XML tag after 201 object kinds", () => {
  const objects = Array.from(
    { length: 201 },
    (_, i) => `<object id="o${i}" type="kind${i}"/>`,
  ).join("");
  const small = xml("<layer/>");
  const large = xml(
    `<layer>${objects}<label id="first"/><label id="second"/></layer>`,
  );
  for (const [before, after, expected] of [
    [small, large, 2],
    [large, small, 0],
  ] as const) {
    const { suggested } = draftFile(
      "Documents/layer.xml",
      "xml",
      before,
      after,
    );
    expect(suggested).toContainEqual(
      expect.objectContaining({
        kind: "member_count",
        matching: "[name=label]",
        equals: expected,
      }),
    );
    const change = diffNamedMembers(before, after);
    for (const direction of ["added", "removed"] as const)
      expect(
        change.forCounts[direction].length -
          change[direction].length +
          change.xmlKinds[direction].length,
      ).toBeLessThanOrEqual(100);
  }
});

it.each(["json", "zip", "xml"] as const)(
  "rejects %s imports that omit the unclassified replacement",
  (format) => {
    const file = `Documents/board.${format}`;
    const view = (types: string[], links: string[]) => {
      const cards = types.map((type, i) => ({ id: `n${i}`, type }));
      if (format === "xml") {
        const typed = cards.map(
          ({ id, type }) => `<card id="${id}" type="${type}"/>`,
        );
        const untyped = links.map((id) => `<card id="${id}"/>`);
        return xml(`<board>${[...typed, ...untyped].join("")}</board>`);
      }
      const board = {
        cards: [
          ...cards,
          ...links.map((id) => ({ id, category: "reference", type: "link" })),
        ],
      };
      return format === "zip" ? jsonStateArchive(board) : board;
    };
    const seed = view(["note"], ["old"]);
    const notes = Array<string>(13).fill("note");
    for (const types of [notes, [...notes, "task", "task"]]) {
      const after = view(types, ["new"]);
      const { suggested, guards } = draftFile(file, format, seed, after);
      const accepts = (state: typeof after) =>
        passing(file, state, [...suggested, ...guards], format).every(Boolean);
      expect(accepts(after)).toBe(true);
      expect(accepts(view(types, []))).toBe(false);
      expect(accepts(view(types, ["new", "extra"]))).toBe(false);
      expect(accepts(view(types.slice(1), ["new", "extra"]))).toBe(false);
      expect(
        suggested.filter(({ kind }) => kind === "member_count"),
      ).toHaveLength(2);
      expect(suggested.length).toBeLessThanOrEqual(10);
    }
  },
);

it.each(["type", "kind", "shape"])(
  "keeps the XML tag total when retained cards lack %s",
  (key) => {
    const file = "Documents/board.xml";
    const board = (n: number, other: number) => {
      const notes = Array.from(
        { length: n },
        (_, i) => `<card id="n${i}" ${key}="note"/>`,
      );
      const untyped = Array.from(
        { length: other },
        (_, i) => `<card id="u${i}"/>`,
      );
      return xml(`<board>${untyped.join("")}${notes.join("")}</board>`);
    };
    for (const [from, to] of [
      [1, 13],
      [13, 1],
    ] as const) {
      const after = board(to, 1);
      const { suggested, guards } = draftFile(
        file,
        "xml",
        board(from, 1),
        after,
      );
      const accepts = (view: typeof after) =>
        passing(file, view, [...suggested, ...guards]).every(Boolean);
      expect(accepts(after)).toBe(true);
      expect(accepts(board(to, 2))).toBe(false);
      expect(accepts(board(to, 0))).toBe(false);
      expect(accepts(board(to - 1, 2))).toBe(false);
      expect(suggested.length).toBeLessThanOrEqual(10);
    }
  },
);

describe("counts across kinds of records", () => {
  it.each(["json", "zip"] as const)(
    "checks a new %s kind after another kind fills the displayed paths",
    (format) => {
      const file = `Documents/board.${format}`;
      const view = (cards: { id: string; type: string }[]) =>
        format === "zip" ? jsonStateArchive({ cards }) : { cards };
      const notes = Array.from({ length: 100 }, (_, i) => ({
        id: String(i),
        type: "note",
      }));
      const after = view([...notes, { id: "last", type: "task" }]);
      for (const before of [
        view([]),
        format === "zip" ? jsonStateArchive({}) : {},
      ]) {
        const { suggested, guards } = draftFile(file, format, before, after);
        const accepts = (state: typeof after) =>
          passing(file, state, [...suggested, ...guards], format).every(
            Boolean,
          );
        expect(accepts(after)).toBe(true);
        expect(accepts(view([...notes, { id: "last", type: "link" }]))).toBe(
          false,
        );
        expect(accepts(view(notes))).toBe(false);
        expect(suggested.length).toBeLessThanOrEqual(10);
      }
    },
  );

  it("bounds count samples in both directions and keeps one per JSON kind", () => {
    const notes = Array.from({ length: 115 }, (_, i) => ({
      id: String(i),
      type: "note",
    }));
    const cards = [
      ...notes,
      { id: "later", type: "task" },
      { id: "last", type: "task" },
    ];
    const many = [
      ...cards,
      ...Array.from({ length: 110 }, (_, i) => ({
        id: `x${i}`,
        type: `kind${i}`,
      })),
    ];
    for (const [rows, length] of [
      [cards, 101],
      [many, 200],
    ] as const) {
      const added = diffNamedMembers([], rows, "json");
      const removed = diffNamedMembers(rows, [], "json");
      expect(added.added).toHaveLength(100);
      expect(removed.removed).toHaveLength(100);
      expect(added.forCounts.added).toHaveLength(length);
      expect(removed.forCounts.removed).toHaveLength(length);
      expect(added.forCounts.added[100]).toContain("later");
      expect(removed.forCounts.removed[100]).toContain("later");
    }
  });

  it.each(["json", "zip", "xml"] as const)(
    "keeps both changed %s kinds when another kind is replaced in place",
    (format) => {
      const file = `Documents/board.${format}`;
      const view = (cards: { id: string; type: string }[]) => {
        if (format === "json") return { cards };
        if (format === "zip") return jsonStateArchive({ cards });
        return xml(
          `<board>${cards.map(({ id, type }) => `<card id="${id}" type="${type}"/>`).join("")}</board>`,
        );
      };
      const base = [
        { id: "a", type: "A" },
        { id: "b", type: "B" },
      ];
      const seed = view([{ id: "old", type: "memo" }, ...base]);
      const replay = (type: string) =>
        view([
          { id: "new", type: "memo" },
          ...base,
          ...Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, type: "A" })),
          { id: "extra", type },
        ]);
      const { suggested, guards } = draftFile(file, format, seed, replay("B"));
      const accepts = (type: string) =>
        passing(file, replay(type), [...suggested, ...guards], format).every(
          Boolean,
        );
      expect(accepts("B")).toBe(true);
      expect(accepts("C")).toBe(false);
    },
  );

  it("keeps the total when two more kinds have opposite deltas", () => {
    const file = "Documents/board.json";
    const notes = Array.from({ length: 12 }, (_, i) => ({
      id: String(i),
      type: "note",
    }));
    const before = [{ id: "old", type: "memo" }];
    const after = [
      ...notes,
      { id: "b", type: "task" },
      { id: "c", type: "link" },
    ];
    const { suggested, guards } = draftFile(file, "json", before, after);
    const accepts = (cards: typeof after) =>
      passing(file, cards, [...suggested, ...guards], "json").every(Boolean);
    expect(accepts(after)).toBe(true);
    expect(accepts(after.slice(0, -1))).toBe(false);
    expect(
      suggested.filter(({ kind }) => kind === "member_count"),
    ).toHaveLength(2);
  });
});

describe("counts across independently edited lists", () => {
  it("checks a cleared list inside a ZIP even when ten fields change", () => {
    const file = "Documents/notes.zip";
    const archive = (value: string, inbox: string[]) =>
      jsonStateArchive({
        ...Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`field${String(i)}`, value]),
        ),
        inbox,
      });
    const after = archive("new", []);
    const { suggested, guards } = draftFile(
      file,
      "zip",
      archive("old", ["a"]),
      after,
    );
    const accepts = (view: typeof after) =>
      passing(file, view, [...suggested, ...guards], "zip").every(Boolean);
    expect(accepts(after)).toBe(true);
    expect(accepts(archive("new", ["a"]))).toBe(false);
    expect(accepts(archive("old", []))).toBe(false);
    expect(suggested).toHaveLength(10);
  });

  it("keeps the count of a cleared list when another list grows", () => {
    const file = "Documents/notes.json";
    const fields = (value: string) =>
      Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [`field${String(i)}`, value]),
      );
    const before = { ...fields("old"), inbox: ["a"], saved: ["b"] };
    const after = { ...fields("new"), inbox: [], saved: ["b", "a"] };
    const { suggested, guards } = draftFile(file, "json", before, after);
    const accepts = (view: typeof before) =>
      passing(file, view, [...suggested, ...guards], "json").every(Boolean);
    expect(accepts(after)).toBe(true);
    expect(accepts({ ...after, inbox: before.inbox })).toBe(false);
    expect(accepts({ ...after, saved: ["b", "a", "extra"] })).toBe(false);
    expect(suggested).toHaveLength(10);
  });

  it.each(["json", "zip", "xml"] as const)(
    "checks a growing %s list alongside a change of kinds in another list",
    (format) => {
      const file = `Documents/board.${format}`;
      const board = (types: string[], links: number) => {
        const cards = types.map((type, i) => ({ id: type + String(i), type }));
        const saved = Array.from({ length: links }, () => ({ type: "link" }));
        if (format === "json") return { cards, saved };
        if (format === "zip") return jsonStateArchive({ cards, saved });
        return xml(
          `<board><cards>${cards.map(({ id, type }) => `<item id="${id}" type="${type}"/>`).join("")}</cards><saved>${'<item type="link"/>'.repeat(links)}</saved></board>`,
        );
      };
      const before = ["note", "note", "task", "task"];
      const after = ["note", "note", "note", "task"];
      const { suggested, guards } = draftFile(
        file,
        format,
        board(before, 1),
        board(after, 3),
      );
      const accepts = (types: string[], links: number) =>
        passing(
          file,
          board(types, links),
          [...suggested, ...guards],
          format,
        ).every(Boolean);
      expect(accepts(after, 3)).toBe(true);
      expect(accepts(after, 1)).toBe(false);
      expect(accepts(before, 3)).toBe(false);
    },
  );

  it("keeps a changed total when two kinds share a slot, but both kinds when they fit", () => {
    const file = "Documents/board.json";
    const note = { type: "note" };
    const task = { type: "task" };
    const before = { cards: [note, note, task, task], saved: [] };
    const cards = [...before.cards, note, task];
    const replay = (saved: string[]) => {
      const { suggested, guards } = draftFile(file, "json", before, {
        cards,
        saved,
      });
      return (items: typeof cards) =>
        passing(
          file,
          { cards: items, saved },
          [...suggested, ...guards],
          "json",
        ).every(Boolean);
    };
    const both = replay(["one", "two"]);
    expect(both(cards)).toBe(true);
    expect(both([...before.cards, note])).toBe(false);
    expect(both([...before.cards, task])).toBe(false);
    const alone = replay(["one"]);
    expect(alone(cards)).toBe(true);
    expect(alone([...before.cards, note, note])).toBe(false);
    expect(alone([...before.cards, task, task])).toBe(false);
  });
});

it.each(["json", "zip", "xml"] as const)(
  "checks both %s lists when the first fills the listed paths",
  (format) => {
    const file = `Documents/board.${format}`;
    const cards = Array.from({ length: 101 }, (_, index) => ({
      id: String(index),
      title: `Card ${String(index)}`,
      done: false,
    }));
    const links = Array.from({ length: 16 }, (_, index) => String(index));
    type Board = { cards: typeof cards; links: typeof links };
    const view = (data: Board) => {
      if (format === "json") return data;
      if (format === "zip") return jsonStateArchive(data);
      return xml(
        `<board>${data.cards.map(({ id }) => `<card id="${id}"/>`).join("")}${data.links.map((id) => `<link id="${id}"/>`).join("")}</board>`,
      );
    };
    for (const length of [41, 101]) {
      const large = { cards: cards.slice(0, length), links };
      const small = { cards: cards.slice(0, 1), links: links.slice(0, 1) };
      const edits: [Board, Board][] = [
        [small, large],
        [large, small],
        [large, { ...small, links: [] }],
      ];
      for (const [before, after] of edits) {
        const { suggested, guards } = draftFile(
          file,
          format,
          view(before),
          view(after),
        );
        const accepts = (data: Board) =>
          passing(file, view(data), [...suggested, ...guards], format).every(
            Boolean,
          );
        expect(accepts(after)).toBe(true);
        expect(accepts({ ...after, links: before.links })).toBe(false);
        expect(accepts({ ...after, cards: before.cards })).toBe(false);
        expect(suggested.length).toBeLessThanOrEqual(10);
      }
    }
  },
);

it.each([
  ["json", "existing board"],
  ["zip", "existing board"],
  ["json", "new board"],
  ["zip", "new board"],
] as const)(
  "checks the nodes and edges of a %s import into a %s",
  (format, scenario) => {
    const file =
      format === "json" ? "Documents/board.canvas" : "Documents/board.zip";
    const nodes = Array.from({ length: 101 }, (_, i) => ({
      id: String(i),
      type: "text",
      text: `Step ${String(i)}`,
      x: i * 200,
      y: 0,
      width: 180,
      height: 80,
    }));
    const edges = Array.from({ length: 100 }, (_, i) => ({
      id: `edge-${String(i)}`,
      fromNode: String(i),
      toNode: String(i + 1),
    }));
    const view = (items: typeof nodes, connections?: typeof edges) => {
      const board = {
        nodes: items,
        ...(connections && { edges: connections }),
      };
      const data =
        scenario === "existing board"
          ? board
          : { "maps/active": { "~canvas": board } };
      return format === "json" ? data : jsonStateArchive(data);
    };
    const after = view(nodes, edges);
    const { suggested, guards } = draftFile(
      file,
      format,
      scenario === "existing board"
        ? view(nodes.slice(0, 1))
        : format === "json"
          ? {}
          : jsonStateArchive({}),
      after,
    );
    const accepts = (saved: typeof after) =>
      passing(file, saved, [...suggested, ...guards], format).every(Boolean);
    expect(accepts(after)).toBe(true);
    expect(accepts(view(nodes))).toBe(false);
    expect(accepts(view(nodes, edges.slice(1)))).toBe(false);
    expect(accepts(view(nodes.slice(1), edges))).toBe(false);
    expect(accepts(view(nodes, edges.slice(0, -1)))).toBe(false);
    expect(accepts(view(nodes.slice(0, -1), edges))).toBe(false);
    expect(suggested.length).toBeLessThanOrEqual(10);
  },
);

describe("bulk edits beyond the draft's suggestion limit", () => {
  const board = (format: "json" | "zip" | "xml", types: string[]) => {
    const cards = types.map((type, i) => ({ id: `card-${String(i)}`, type }));
    if (format === "zip") return jsonStateArchive(cards);
    if (format === "json") return cards;
    return xml(
      `<board>${cards.map(({ id, type }) => `<card id="${id}" type="${type}"/>`).join("")}</board>`,
    );
  };

  it("counts imported notes when one new task fills the listed JSON paths", () => {
    const file = "Documents/board.json";
    const seed = [{ id: "first", type: "note" }];
    const task = {
      id: "task",
      type: "task",
      ...Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [`field${String(i)}`, i]),
      ),
    };
    const partial = [...seed, task];
    const imported = [
      ...partial,
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `note-${String(i)}`,
        type: "note",
      })),
    ];
    const { suggested, guards } = draftFile(file, "json", seed, imported);
    const accepts = (cards: typeof imported) =>
      passing(file, cards, [...suggested, ...guards], "json").every(Boolean);
    expect(accepts(imported)).toBe(true);
    expect(accepts(partial)).toBe(false);
    expect(accepts(imported.slice(0, -1))).toBe(false);
    expect(suggested).toHaveLength(10);
  });

  it.each(["json", "zip", "xml"] as const)(
    "checks %s imports and removals beyond the listed paths",
    (format) => {
      const file = `Documents/board.${format}`;
      const tasks = Array.from({ length: 20 }, () => "task");
      const notes = Array.from({ length: 101 }, () => "note");
      const seed = board(format, ["note"]);
      const imported = board(format, [...notes, ...tasks]);
      for (const [before, after, wrong] of [
        [seed, imported, board(format, notes)],
        [imported, seed, board(format, ["note", ...tasks])],
      ] as const) {
        const { suggested, guards } = draftFile(file, format, before, after);
        const accepts = (view: typeof after) =>
          passing(file, view, [...suggested, ...guards], format).every(Boolean);
        expect(accepts(after)).toBe(true);
        expect(accepts(wrong)).toBe(false);
        expect(suggested.length).toBeLessThanOrEqual(10);
      }
    },
  );

  it.each(["json", "zip", "xml"] as const)(
    "keeps a %s total when an import spans more kinds than count slots",
    (format) => {
      const file = `Documents/board.${format}`;
      const cards = (length: number) =>
        board(
          format,
          Array.from({ length }, (_, i) => ["note", "task", "link"][i % 3]!),
        );
      const { suggested, guards } = draftFile(
        file,
        format,
        cards(1),
        cards(16),
      );
      const accepts = (n: number) =>
        passing(file, cards(n), [...suggested, ...guards], format).every(
          Boolean,
        );
      expect(accepts(16)).toBe(true);
      expect(accepts(15)).toBe(false);
      expect(accepts(17)).toBe(false);
      expect(suggested.length).toBeLessThanOrEqual(10);
    },
  );

  it.each([
    ["json", 1, 16, 15],
    ["json", 16, 1, 0],
    ["zip", 1, 16, 15],
    ["zip", 16, 1, 0],
    ["xml", 1, 16, 15],
    ["xml", 16, 1, 0],
  ] as const)(
    "checks a %s list edited from %i to %i notes against a replay with %i",
    (format, seed, end, wrong) => {
      const file = `Documents/notes.${format}`;
      const notes = (length: number) => {
        const records = Array.from({ length }, (_, i) => ({
          id: `note-${String(i)}`,
          title: `Note ${String(i)}`,
        }));
        if (format === "zip") return jsonStateArchive({ notes: records });
        return format === "json"
          ? { notes: records }
          : xml(
              `<notes>${records.map(({ id, title }) => `<note id="${id}" title="${title}"/>`).join("")}</notes>`,
            );
      };
      const { suggested, guards } = draftFile(
        file,
        format,
        notes(seed),
        notes(end),
      );
      const accepts = (n: number) =>
        passing(file, notes(n), [...suggested, ...guards], format).every(
          Boolean,
        );
      expect(accepts(end)).toBe(true);
      expect(accepts(seed)).toBe(false);
      expect(accepts(wrong)).toBe(false);
      expect(suggested).toHaveLength(10);
      expect(suggested).toContainEqual(
        expect.objectContaining({ kind: "member_count", equals: end }),
      );
    },
  );
});

const flowchart = (
  checked: { text: string; corner: string; width: string },
  { reopened = false } = {},
) => {
  const box = (id: string, text: string, corner: string, width: string) =>
    `<dia:object type="Flowchart - Box" version="0" id="${id}"><dia:attribute name="obj_pos"><dia:point val="${corner}"/></dia:attribute><dia:attribute name="obj_bb"><dia:rectangle val="${corner};12.5,8.15"/></dia:attribute><dia:attribute name="elem_width"><dia:real val="${width}"/></dia:attribute><dia:attribute name="text"><dia:composite type="text"><dia:attribute name="string"><dia:string>${text}</dia:string></dia:attribute></dia:composite></dia:attribute></dia:object>`;
  const empty = reopened
    ? '<dia:layer name="Background" visible="true" connectable="false"/>'
    : "";
  return `<dia:diagram xmlns:dia="http://www.lysator.liu.se/~alla/dia/">${empty}<dia:layer name="Background" visible="true" active="true">${[
    box("O0", "#Receive order#", "6.695,1.7", "5.51"),
    box("O1", checked.text, checked.corner, checked.width),
    box("O2", "#Pack items#", "7.175,10.7", "4.55"),
  ].join(
    "",
  )}<dia:object type="Standard - Line" version="0" id="O3"><dia:attribute name="obj_pos"><dia:point val="9.45,3.6"/></dia:attribute></dia:object></dia:layer></dia:diagram>`;
};
const SEED = { text: "#Check stock#", corner: "6.96625,6.2", width: "4.9675" };
const END = {
  text: "#Verify inventory#",
  corner: "6.3725,6.2",
  width: "6.155",
};

const LAYER = "/root/children/[name=dia:layer][>dia:object=#Receive order#]";
const box = (id: string) =>
  `${LAYER}/children/[name=dia:object][@id=${id}]/children/[name=dia:attribute]`;

describe("draftTaskFiles for a box renamed in a diagram the app resizes", () => {
  it("checks the renamed box, keeps sibling text and the box count, and treats new geometry as layout", () => {
    const doc = "Documents/doc.xml";
    const seed = flowchart(SEED);
    const edited = flowchart(END);
    const reopened = flowchart(END, { reopened: true });
    const file = xmlDraft(seed, edited);

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: "Documents/doc.xml",
        pointer: `${box("O1")}[@name=text]`,
        value: "#Verify inventory#",
      },
    ]);
    expect(
      file.values.map(({ pointer, note }) => [
        pointer.slice(box("O1").length),
        note,
      ]),
    ).toEqual([
      [
        "[@name=text]/children/[name=dia:composite]/children/[name=dia:attribute]/children/[name=dia:string]/children/0",
        undefined,
      ],
      ["[@name=obj_pos]/children/[name=dia:point]/attributes/val", "layout"],
      ["[@name=obj_bb]/children/[name=dia:rectangle]/attributes/val", "layout"],
      ["[@name=elem_width]/children/[name=dia:real]/attributes/val", "layout"],
    ]);
    expect(file.guards.map(pointerOf)).toEqual([
      `${box("O0")}[@name=text]`,
      `${box("O2")}[@name=text]`,
      `${LAYER}/children`,
    ]);
    expect(file.guards.at(-1)).toEqual({
      kind: "member_count",
      file: "Documents/doc.xml",
      pointer: `${LAYER}/children`,
      matching: "[name=dia:object][@type=Flowchart - Box]",
      equals: 3,
    });
    const extra = (type: string) =>
      reopened.replace(
        "</dia:layer>",
        `<dia:object id="O4" type="${type}"/></dia:layer>`,
      );
    const checks = [...file.suggested, ...file.guards];
    expect(passing(doc, xml(seed), checks)).toEqual([false, true, true, true]);
    for (const saved of [edited, reopened])
      expect(passing(doc, xml(saved), checks)).toEqual([
        true,
        true,
        true,
        true,
      ]);
    expect(passing(doc, xml(extra("Standard - Line")), checks)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(passing(doc, xml(extra("Flowchart - Box")), checks)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("keeps geometry that changed with no text beside it as the suggestion, since moving a box may be the task", () => {
    const moved = { ...SEED, corner: "8,6.2" };

    const file = xmlDraft(flowchart(SEED), flowchart(moved));

    expect(file.suggested.map(pointerOf)).toEqual([
      `${box("O1")}[@name=obj_pos]/children/[name=dia:point]/attributes/val`,
      `${box("O1")}[@name=obj_bb]/children/[name=dia:rectangle]/attributes/val`,
    ]);
    expect(file.values.every(({ note }) => note === undefined)).toBe(true);
  });
});

describe("draftTaskFiles counts of a list's members", () => {
  const library = (...titles: string[]) =>
    `<library>${titles.map((title) => `<book><title>${title}</title></book>`).join("")}</library>`;

  it("counts the members of a list an edit added to, at the end's number, which fails at the seed", () => {
    const seed = library("Salt Roads");
    const edited = library("Salt Roads", "Quiet Rivers");
    const file = xmlDraft(seed, edited);

    const count = file.suggested.filter(({ kind }) => kind === "member_count");
    expect(count).toEqual([
      {
        kind: "member_count",
        file: "Documents/doc.xml",
        pointer: "/root/children",
        matching: "[name=book]",
        equals: 2,
      },
    ]);
    expect(passing("Documents/doc.xml", xml(seed), count)).toEqual([false]);
    expect(passing("Documents/doc.xml", xml(edited), count)).toEqual([true]);
  });

  it("counts no lone member an edit added, as a style an app adds for a run", () => {
    const file = xmlDraft(
      "<doc><styles/><body><p>Plan</p></body></doc>",
      '<doc><styles><style name="T1"/></styles><body><p>Plan</p></body></doc>',
    );

    expect(file.suggested.map(({ kind }) => kind)).not.toContain(
      "member_count",
    );
  });
});

describe("draftTaskFiles count guards", () => {
  it("guards no count of runs a text check reads, nor one the end does not hold", () => {
    const before = "<doc><p><c>First</c><c>Second</c></p></doc>";
    const after = "<doc><p><c>Changed</c><c>Second</c><c>Third</c></p></doc>";

    const file = xmlDraft(before, after);

    expect(file.suggested.map(({ kind }) => kind)).toEqual(["text_equals"]);
    expect(file.guards.map(({ kind }) => kind)).not.toContain("member_count");
    const checks = [...file.suggested, ...file.guards];
    for (const saved of [after, "<doc><p><c>ChangedSecondThird</c></p></doc>"])
      expect(passing("Documents/doc.xml", xml(saved), checks)).not.toContain(
        false,
      );
  });
});
