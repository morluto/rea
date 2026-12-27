import { describe, expect, it, vi } from "vitest";

import { passing, xml, xmlDraft } from "./appTaskDraft.fixture.js";
import { isPlacedItem, placedItemCheck } from "./appTaskDraftItems.js";
import { DRAFT_VIEW_CHARS } from "./valueCuts.js";

const FILE = "Documents/doc.xml";

const notebook = (preview: string, ...notes: (readonly [string, string])[]) =>
  `<xournal><preview>${preview}</preview><page><layer>${notes
    .map(
      ([y, text]) =>
        `<text font="Sans" size="12" x="88.28578" y="${y}" color="#000000ff">${text}</text>`,
    )
    .join("")}</layer></page></xournal>`;
const NOTES = [
  ["60.6", "Cell Biology - Week 3"],
  ["84.6", "Mitochondria make ATP"],
  ["108.5", "Ribosomes build proteins"],
] as const;
const PNG = (tail: string) =>
  `iVBORw0KGgoAAAANSUhEUgAAAFsAAACACAIAAADrrYIi${tail}`;
const LAYER = "/root/children/[name=page]/children/[name=layer]";

it("classifies a layer of notes without searching the list for each one", () => {
  const notes = Array.from({ length: 128 }, (_, index) => ({
    name: index === 0 ? "title" : "text",
    attributes: { x: "10", y: String(index) },
    children: [`Note ${String(index)}`],
  }));
  let reads = 0;
  const children = new Proxy(notes, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) reads += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const view = { root: { name: "layer", attributes: {}, children } };
  for (const [index, note] of notes.entries())
    expect(isPlacedItem(view, `/root/children/${String(index)}`)).toBe(
      note.name === "text",
    );
  expect(reads).toBeLessThanOrEqual(3 * notes.length);
});

it("checks several added notes without rescanning the layer for each one", () => {
  const note = (text: string, y: number) => ({
    name: "text",
    attributes: { x: "10", y: String(y) },
    children: [text],
  });
  const seeded = Array.from({ length: 512 }, (_, index) =>
    note(`Seed note ${String(index)}`, 60 + index),
  );
  const added = Array.from({ length: 64 }, (_, index) =>
    note(`Added note ${String(index)}`, 1000 + index),
  );
  let reads = 0;
  const children = new Proxy([...seeded, ...added], {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) reads += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const ends = {
    baseline: { root: { name: "layer", attributes: {}, children: seeded } },
    final: { root: { name: "layer", attributes: {}, children } },
  };
  const additions = vi.spyOn(Set.prototype, "add");
  let seedTextAdds: number;
  try {
    for (const [index] of added.entries())
      expect(
        placedItemCheck(
          { file: FILE, ends, name: (pointer) => pointer, chars: 200 },
          `/root/children/${String(seeded.length + index)}`,
        )?.check,
      ).toMatchObject({
        kind: "member_count",
        matching: `[name=text][>text()=Added note ${String(index)}]`,
      });
    seedTextAdds = additions.mock.calls.filter(
      ([value]) => value === "Seed note 0",
    ).length;
  } finally {
    additions.mockRestore();
  }
  expect(reads).toBeLessThanOrEqual(3 * added.length + seeded.length + 8);
  expect(seedTextAdds).toBeLessThanOrEqual(1);
});

describe("draftTaskFiles for items placed by their own position", () => {
  it("checks a moved note and the count, keeping stable sibling text within the draft limit", () => {
    const kept = [...NOTES, ["120.5", "P".repeat(DRAFT_VIEW_CHARS)]] as const;
    const tooLong = ["130.5", "Q".repeat(DRAFT_VIEW_CHARS + 1)] as const;
    const saveTime = ["150.5", "2026-11-07T10:12:00Z"] as const;
    const note = "Quiz on Friday: bring a calculator";
    const before = notebook(PNG("AAAA"), ...kept, tooLong, saveTime);
    const after = notebook(PNG("BBBB"), ...kept, tooLong, saveTime, [
      "156.5",
      note,
    ]);
    const file = xmlDraft(before, after);

    expect(file.suggested).toEqual([
      {
        kind: "member_count",
        file: FILE,
        pointer: `${LAYER}/children`,
        matching: `[name=text][>text()=${note}]`,
        at_least: 1,
      },
      {
        kind: "member_count",
        file: FILE,
        pointer: `${LAYER}/children`,
        matching: "[name=text]",
        equals: 7,
      },
    ]);
    expect(file.guards).toEqual(
      kept.map(([, value]) => ({
        kind: "member_count",
        file: FILE,
        pointer: `${LAYER}/children`,
        matching: `[name=text][>text()=${value}]`,
        at_least: 1,
      })),
    );
    expect(
      file.values.find(({ pointer }) => pointer.includes("[name=preview]"))
        ?.note,
    ).toBe("view_state");
    const resaved = (text: string) =>
      notebook(PNG("CCCC"), ["300.2", text], ...kept, tooLong, [
        "150.5",
        "2026-11-07T11:12:00Z",
      ]);
    expect(
      passing(FILE, xml(resaved(note)), [...file.suggested, ...file.guards]),
    ).toEqual([true, true, true, true, true, true]);
    expect(passing(FILE, xml(before), file.suggested)).toEqual([false, false]);
    expect(
      passing(FILE, xml(resaved(`Do not ${note}`)), file.suggested),
    ).toEqual([false, true]);
  });

  it("checks a text whose runs carry x and y by the text, not as notes placed on the page", () => {
    const poster = (headline: string) =>
      `<svg><text id="title" x="10" y="20"><tspan x="10" y="20">${headline}</tspan><tspan x="10" y="40">Saturday</tspan></text></svg>`;
    const file = xmlDraft(poster("Spring Fair"), poster("Summer Fair"));

    expect(file.suggested).toEqual([
      {
        kind: "text_equals",
        file: FILE,
        pointer:
          "/root/children/[name=text][@id=title]/children/[name=tspan][@y=20]",
        value: "Summer Fair",
      },
    ]);
    expect(passing(FILE, xml(poster("Spring Fair")), file.suggested)).toEqual([
      false,
    ]);
    expect(passing(FILE, xml(poster("Summer Fair")), file.suggested)).toEqual([
      true,
    ]);
  });
});

it("keeps the layer total when placed notes fill the suggestion limit", () => {
  const layer = (length: number) =>
    notebook(
      PNG("AAAA"),
      ...Array.from(
        { length },
        (_, i) => [String(60 + i), `Note number ${String(i)}`] as const,
      ),
    );
  const { suggested, guards } = xmlDraft(layer(1), layer(16));
  const accepts = (length: number) =>
    passing(FILE, xml(layer(length)), [...suggested, ...guards]).every(Boolean);
  expect(accepts(16)).toBe(true);
  expect(accepts(15)).toBe(false);
  expect(accepts(17)).toBe(false);
  expect(suggested).toHaveLength(10);
  expect(suggested).toContainEqual(
    expect.objectContaining({ kind: "member_count", equals: 16 }),
  );
  expect(suggested).toContainEqual(
    expect.objectContaining({ kind: "member_count", at_least: 1 }),
  );
});

it("keeps every seeded note as a guard when several notes are added to the layer", () => {
  const notes = (
    count: number,
    prefix: string,
  ): (readonly [string, string])[] =>
    Array.from({ length: count }, (_, index) => [
      String(60 + index),
      `${prefix} note number ${String(index)}`,
    ]);
  const seeded = notes(4, "Seed");
  const before = notebook(PNG("AAAA"), ...seeded);
  const after = notebook(PNG("BBBB"), ...seeded, ...notes(3, "Added"));
  const file = xmlDraft(before, after);
  expect(file.suggested).toEqual([
    ...[
      "Added note number 0",
      "Added note number 1",
      "Added note number 2",
    ].map((note) => ({
      kind: "member_count",
      file: FILE,
      pointer: `${LAYER}/children`,
      matching: `[name=text][>text()=${note}]`,
      at_least: 1,
    })),
    {
      kind: "member_count",
      file: FILE,
      pointer: `${LAYER}/children`,
      matching: "[name=text]",
      equals: 7,
    },
  ]);
  expect(file.guards).toEqual(
    seeded.map(([, value]) => ({
      kind: "member_count",
      file: FILE,
      pointer: `${LAYER}/children`,
      matching: `[name=text][>text()=${value}]`,
      at_least: 1,
    })),
  );
  expect(passing(FILE, xml(after), file.suggested)).toEqual([
    true,
    true,
    true,
    true,
  ]);
});
