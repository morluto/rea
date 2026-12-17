import { describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { pairMembers } from "./memberPairing.js";
import {
  locatePointer,
  memberLookup,
  withPointerCache,
} from "./viewPointer.js";

const element = (
  name: string,
  attributes: Record<string, string> = {},
  children: JsonValue[] = [],
): JsonValue => ({ name, attributes, children });

const VIEW: JsonValue = {
  root: element("Objects", {}, [
    "text between",
    element("Object", { name: "Plate", type: "Part::Box" }),
    element("Object", { name: "Hole", type: "Part::Cylinder" }),
    element("Object", { name: "Pad", type: "Part::Box" }),
    element("Note", { "odd]key": "x" }),
  ]),
  entries: [
    { name: "a/b.xml", size: 1 },
    { name: "x][y", size: 2 },
    { name: 3, size: 3 },
  ],
};

describe("locatePointer", () => {
  const locateInView = (pointer: string) => locatePointer(VIEW, pointer, "xml");

  it("decodes an escaped tilde once rather than treating the result as another escape", () => {
    expect(
      locatePointer({ "~1": "literal", "/": "slash" }, "/~01", "json"),
    ).toMatchObject({ kind: "value", value: "literal" });
  });

  it("selects the one member a selector names, by field, by attribute, or both", () => {
    expect(
      locateInView("/root/children/[name=Object][@name=Hole]/attributes/type"),
    ).toMatchObject({ kind: "value", value: "Part::Cylinder" });
    expect(locateInView("/root/children/[@name=Pad]/name")).toMatchObject({
      kind: "value",
      value: "Object",
    });
    expect(locateInView("/entries/[name=a~1b.xml]/size")).toMatchObject({
      kind: "value",
      value: 1,
    });
    expect(locateInView("/root/children/0")).toMatchObject({
      kind: "value",
      value: "text between",
    });
  });

  it("reports the arrays a selector searched, and those it entered by position at an object", () => {
    expect(
      locateInView("/root/children/[name=Object][@name=Hole]/attributes/type"),
    ).toMatchObject({ searched: ["/root/children"], byPosition: [] });
    expect(locateInView("/root/children/1/name")).toMatchObject({
      searched: [],
      byPosition: ["/root/children"],
    });
    expect(locateInView("/root/children/0")).toMatchObject({
      byPosition: [],
    });
    expect(locateInView("/root/children/[@type=Part::Box]")).toMatchObject({
      kind: "unresolved",
      searched: ["/root/children"],
    });
  });

  it("names no value when the last selector matches nothing, and is unresolved otherwise", () => {
    expect(
      locateInView("/root/children/[name=Object][@name=Gone]"),
    ).toMatchObject({
      kind: "none",
      reason: "[name=Object][@name=Gone] matches no member",
    });
    expect(
      locateInView("/root/children/[name=Object][@name=Gone]/name"),
    ).toMatchObject({
      kind: "unresolved",
      problem: "[name=Object][@name=Gone] matches no member",
    });
    expect(locateInView("/root/children/[@type=Part::Box]")).toMatchObject({
      kind: "unresolved",
      problem: "[@type=Part::Box] matches 2 members, not one",
    });
    expect(locateInView("/root/children/[Object]")).toMatchObject({
      kind: "unresolved",
      problem: "[Object] is not a selector of the form [KEY=VALUE]",
    });
    expect(locateInView("/root/children/[=x]")).toMatchObject({
      kind: "unresolved",
    });
  });

  it("compares strings only and keeps an ordinary key on an object", () => {
    expect(locateInView("/entries/[name=3]")).toMatchObject({
      kind: "none",
      reason: "[name=3] matches no member",
    });
    expect(locatePointer({ "[a=b]": 1 }, "/[a=b]", "xml")).toMatchObject({
      kind: "value",
      value: 1,
    });
    expect(locateInView("/root/children/01")).toMatchObject({
      kind: "none",
    });
    expect(locatePointer(null, "/x", "xml")).toMatchObject({ kind: "none" });
  });

  it("names a member by a child element's text, its whitespace collapsed, alike in locatePointer and memberLookup", () => {
    const ada = element("contact", {}, [
      element("first", {}, ["Ada"]),
      element("first", {}, ["\n Ann  Lee "]),
    ]);
    const bob = element("contact", {}, [element("first", {}, ["Bob"])]);
    const members: JsonValue[] = [
      "Ada",
      { ">first": "Ada", name: "first" },
      ada,
      bob,
      element("group", {}, [element("first", {}, ["Bob"])]),
    ];
    const named = (token: string) => [
      locatePointer({ members }, `/members/${token}`, "xml"),
      memberLookup(members, [token], "xml")(token),
    ];

    expect(named("[>first=Ann Lee]")).toEqual([
      expect.objectContaining({ kind: "value", value: ada }),
      ada,
    ]);
    expect(named("[>first=Ada][>first=Ann Lee]")[1]).toBe(ada);
    expect(named("[name=contact][>first=Bob]")[1]).toBe(bob);
    expect(named("[>first=Bob]")).toEqual([
      expect.objectContaining({ kind: "unresolved" }),
      undefined,
    ]);
    expect(named("[>first=Zed]")).toEqual([
      expect.objectContaining({ kind: "none" }),
      undefined,
    ]);
    expect(named("[>=Ada]")).toEqual([
      expect.objectContaining({ kind: "unresolved" }),
      undefined,
    ]);
  });
});

describe("selector field matching", () => {
  it("checks selector fields by value before asking whether a member owns the key", () => {
    const rows = Array.from({ length: 200 }, (_, index) =>
      element("row", { id: `r${String(index)}`, x: String(index) }),
    );
    const wide: JsonValue = { root: element("data", {}, rows) };
    const hasOwn = Object.hasOwn;
    let checks = 0;
    const spy = vi
      .spyOn(Object, "hasOwn")
      .mockImplementation(function (target, key) {
        checks += 1;
        return hasOwn(target, key);
      });
    let located: ReturnType<typeof locatePointer>;
    try {
      located = locatePointer(
        wide,
        "/root/children/[name=row][@id=r199]",
        "xml",
      );
    } finally {
      spy.mockRestore();
    }
    expect(located).toMatchObject({ kind: "value", value: rows[199] });
    expect(checks).toBeLessThan(300);
  });

  it("requires matching fields and their attributes container to be own properties", () => {
    const match = (member: JsonValue, selector: string) =>
      locatePointer({ members: [member] }, `/members/${selector}`, "xml").kind;
    const inheritedId = {};
    Object.setPrototypeOf(inheritedId, { id: "x" });
    const inheritedAttributes = {};
    Object.setPrototypeOf(inheritedAttributes, { attributes: { id: "x" } });

    expect(match(inheritedId, "[id=x]")).toBe("none");
    expect(match({ attributes: inheritedId }, "[@id=x]")).toBe("none");
    expect(match(inheritedAttributes, "[@id=x]")).toBe("none");
    expect(
      match(element("row", { id: "constructor" }), "[@id=constructor]"),
    ).toBe("value");
    expect(match({ id: "x", attributes: { id: "x" } }, "[id=x][@id=x]")).toBe(
      "value",
    );
  });
});

describe("locatePointer and memberLookup by a path inside a member", () => {
  const named = (
    members: JsonValue[],
    format: "json" | "xml",
    selector: string,
  ) => {
    const pointer = `/members/${selector.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    const located = locatePointer({ members }, pointer, format);
    const looked = memberLookup(members, [selector], format)(selector);
    return located.kind === "value" && located.value === looked
      ? looked
      : [located.kind, looked];
  };
  it("reads paths in JSON records", () => {
    const silk = {
      data: { Title: "The Silk Roads", Year: "2015" },
      format: "BOOK",
    };
    const spqr = { data: { Title: "SPQR", Year: 2015 }, format: "BOOK" };
    const nested = {
      data: { Title: { text: "SPQR" }, Year: "1999" },
      format: "BOOK",
    };
    const members: JsonValue[] = [silk, spqr, nested];
    const find = (selector: string) => named(members, "json", selector);
    expect(find("[format=BOOK][>data/Title=The Silk Roads]")).toBe(silk);
    expect(find("[>data/Year=2015]")).toBe(silk);
    expect(find("[>data/Title/text=SPQR]")).toBe(nested);
    expect(find("[>format=BOOK][>data/Title=SPQR]")).toBe(spqr);
    expect(find("[>data/Title=Missing]")).toEqual(["none", undefined]);
    expect(find("[>data/Title/text/x=SPQR]")).toEqual([
      "unresolved",
      undefined,
    ]);
    expect(find("[>data//Title=SPQR]")).toEqual(["unresolved", undefined]);
  });
  it("reads XML child text and attributes", () => {
    const button = (id: string, label: string) =>
      element("child", {}, [
        element("object", { id }, [element("property", {}, [label])]),
      ]);
    const submit = button("submit_button", "\n Send ");
    const cancel = button("cancel_button", "Cancel");
    const find = (selector: string) => named([submit, cancel], "xml", selector);
    expect(find("[>object@id=submit_button]")).toBe(submit);
    expect(find("[>object/property=Send]")).toBe(submit);
    expect(find("[name=child][>object/property=Cancel]")).toBe(cancel);
    expect(find("[>object@id/property=Cancel]")).toEqual(["none", undefined]);
    expect(find("[>object/property@id=x]")).toEqual(["none", undefined]);
  });
});

const pairXmlMembers = (
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
) => pairMembers(newer, older, undefined, "xml");

describe("pairMembers", () => {
  it("keys each member by the most general selector naming it alone, else by position", () => {
    const children = (VIEW as { root: { children: JsonValue[] } }).root
      .children;
    const entries = (VIEW as { entries: JsonValue[] }).entries;

    expect(pairXmlMembers(children, []).newer.keys).toEqual([
      "0",
      "[name=Object][@name=Plate]",
      "[name=Object][@name=Hole]",
      "[name=Object][@name=Pad]",
      "[name=Note]",
    ]);
    expect(pairXmlMembers(entries, []).newer.keys).toEqual([
      "[name=a/b.xml]",
      "1",
      "2",
    ]);
  });

  it("pairs one to one, so a member another selector also names is not paired twice", () => {
    const item = (attributes: Record<string, string>) =>
      element("item", attributes);

    expect(
      pairXmlMembers(
        [item({ b: "y" }), item({ a: "x" })],
        [item({ a: "x", b: "y" })],
      ),
    ).toEqual({
      newer: { keys: ["[name=item][@b=y]", "1"], partners: [0, undefined] },
      older: { keys: ["[name=item][@b=y]"], partners: [0] },
    });
  });

  it("passes over a selector that names several members of the other version", () => {
    const pairing = pairXmlMembers(
      [
        element("Object", { name: "Plate" }),
        element("Object", { name: "Hole" }),
      ],
      [element("Object", { name: "Plate" })],
    );

    expect(pairing).toEqual({
      newer: {
        keys: ["[name=Object][@name=Plate]", "[name=Object][@name=Hole]"],
        partners: [0, undefined],
      },
      older: { keys: ["[name=Object][@name=Plate]"], partners: [0] },
    });
  });

  it("pairs an element by its identifier, so another attribute that changed is an edit", () => {
    const pairing = pairXmlMembers(
      [
        element("item", { color: "green", id: "1" }),
        element("item", { id: "2" }),
      ],
      [
        element("item", { color: "red", id: "1" }),
        element("item", { id: "2" }),
      ],
    );

    const keys = ["[name=item][@id=1]", "[name=item][@id=2]"];
    expect(pairing).toEqual({
      newer: { keys, partners: [0, 1] },
      older: { keys, partners: [0, 1] },
    });
  });

  it("counts an identified sibling's other attributes, keying a group by its label rather than a fill both share", () => {
    const note = (transform: string) =>
      element("g", { fill: "red", "inkscape:label": "note", transform });
    const layer = element("g", { fill: "red", id: "layer" });

    const keys = ["[name=g][@inkscape:label=note]", "[name=g][@id=layer]"];
    expect(
      pairXmlMembers([note("scale(2)"), layer], [note("scale(1)"), layer]),
    ).toEqual({
      newer: { keys, partners: [0, 1] },
      older: { keys, partners: [0, 1] },
    });
  });

  it("pairs an element with identifiers by those alone, so one replaced by another of its type is removed and added", () => {
    const object = (name: string, id: string) =>
      element("Object", { type: "Part::Cylinder", name, id });
    const plate = element("Object", { type: "Part::Box", name: "Plate" });

    expect(
      pairXmlMembers(
        [plate, object("Hole001", "3")],
        [plate, object("Hole", "2")],
      ),
    ).toEqual({
      newer: {
        keys: ["[name=Object][@name=Plate]", "[name=Object][@name=Hole001]"],
        partners: [0, undefined],
      },
      older: {
        keys: ["[name=Object][@name=Plate]", "[name=Object][@name=Hole]"],
        partners: [0, undefined],
      },
    });
  });

  it("pairs members no selector names by position", () => {
    expect(pairXmlMembers(["a", "b", "c"], ["a", "x"])).toEqual({
      newer: { keys: ["0", "1", "2"], partners: [0, 1, undefined] },
      older: { keys: ["0", "1"], partners: [0, 1] },
    });
  });

  it("leaves out values a selector cannot carry and times an app stamps", () => {
    expect(
      pairXmlMembers(
        [
          element("Save", { at: "2026-11-04T10:12:00Z", id: "1" }),
          element("Save", { at: "2026-11-04T10:13:00Z", id: "2" }),
        ],
        [],
      ).newer.keys,
    ).toEqual(["[name=Save][@id=1]", "[name=Save][@id=2]"]);
  });
});

describe("pairMembers by ranked attributes", () => {
  it("keys a member by two attributes together where no single one names it, spelled in canonical order whatever order the app wrote them in", () => {
    const cell = (row: string, col: string) =>
      element("Cell", { Row: row, Col: col, ValueType: "40" });
    const later = (row: string, col: string) =>
      element("Cell", { Col: col, Row: row, ValueType: "40" });

    const pairing = pairXmlMembers(
      [later("2", "3"), later("2", "4"), later("3", "3"), later("3", "4")],
      [cell("3", "4"), cell("2", "4"), cell("2", "3"), cell("3", "3")],
    );

    expect(pairing.newer).toEqual({
      keys: [
        "[name=Cell][@Col=3][@Row=2]",
        "[name=Cell][@Col=4][@Row=2]",
        "[name=Cell][@Col=3][@Row=3]",
        "[name=Cell][@Col=4][@Row=3]",
      ],
      partners: [2, 1, 3, 0],
    });
  });

  it("counts a pair over identified siblings too, while an identified member keeps its identity and a pair whose values changed pairs nothing", () => {
    const cell = (row: string, col: string, id?: string) =>
      element("Cell", {
        ...(id === undefined ? {} : { id }),
        Row: row,
        Col: col,
      });
    const cells = [
      cell("1", "1", "x"),
      cell("1", "1"),
      cell("1", "2"),
      cell("2", "1"),
      cell("2", "2"),
    ];

    expect(pairXmlMembers(cells, cells).newer.keys).toEqual([
      "[name=Cell][@id=x]",
      "1",
      "[name=Cell][@Col=2][@Row=1]",
      "[name=Cell][@Col=1][@Row=2]",
      "[name=Cell][@Col=2][@Row=2]",
    ]);
    const moved = pairXmlMembers([...cells.slice(0, 4), cell("2", "3")], cells);
    expect(moved.newer.partners[4]).toBeUndefined();
    expect(moved.newer.keys[4]).toBe("[name=Cell][@Col=3]");
  });

  it("counts a pair over every sibling holding both values, though one ranks six other attributes before them", () => {
    const styled = element("Cell", {
      Row: "1",
      Col: "1",
      Font: "Sans",
      Style: "bold",
      Align: "left",
      Wrap: "word",
      Color: "red",
      Border: "thin",
    });
    const plain = element("Cell", { Row: "1", Col: "1", X: "12.75" });
    const cells = [plain, styled];

    const { newer } = pairXmlMembers(cells, cells);
    expect(newer).toEqual({
      keys: ["[name=Cell][@X=12.75]", "[name=Cell][@Font=Sans]"],
      partners: [0, 1],
    });
    for (const [index, key] of newer.keys.entries())
      expect(locatePointer(cells, `/${key}`, "xml")).toMatchObject({
        kind: "value",
        value: cells[index],
      });
    const others = [
      element("Cell", { Row: "1", Col: "2" }),
      element("Cell", { Row: "2", Col: "1" }),
    ];
    expect(
      pairXmlMembers([plain, ...others], [styled, ...others]).newer.keys[0],
    ).toBe("[name=Cell][@X=12.75]");
  });

  it("keys a member by a name-like attribute before a coordinate the app writes first", () => {
    const frame = (x: string, name: string) =>
      element("PAGEOBJECT", { XPOS: x, YPOS: "12.5", ANNAME: name });

    expect(
      pairXmlMembers(
        [frame("146.83", "Headline"), frame("20.5", "Details")],
        [],
      ).newer.keys,
    ).toEqual([
      "[name=PAGEOBJECT][@ANNAME=Headline]",
      "[name=PAGEOBJECT][@ANNAME=Details]",
    ]);
  });
});

describe("withPointerCache", () => {
  it("reuses one located result for repeated lookups inside the callback and drops the cache after it", () => {
    const first = locatePointer(
      VIEW,
      "/root/children/[name=Object][@name=Hole]/attributes/type",
      "xml",
    );
    const cached = withPointerCache(() => {
      const before = locatePointer(
        VIEW,
        "/root/children/[name=Object][@name=Hole]/attributes/type",
        "xml",
      );
      const again = locatePointer(
        VIEW,
        "/root/children/[name=Object][@name=Hole]/attributes/type",
        "xml",
      );
      expect(again).toBe(before);
      return before;
    });
    expect(cached).toMatchObject({ kind: "value", value: "Part::Cylinder" });
    expect(cached).not.toBe(first);
  });

  it("does not cache across formats or pointers in the same view", () => {
    const pointer = "/root/children/[>name=Object]";
    expect(locatePointer(VIEW, pointer, "xml")).toMatchObject({
      kind: "none",
      reason: "[>name=Object] matches no member",
    });
    expect(locatePointer(VIEW, pointer, "json")).toMatchObject({
      kind: "unresolved",
    });
    withPointerCache(() => {
      expect(locatePointer(VIEW, pointer, "xml")).toMatchObject({
        kind: "none",
        reason: "[>name=Object] matches no member",
      });
      expect(locatePointer(VIEW, pointer, "json")).toMatchObject({
        kind: "unresolved",
      });
      expect(locatePointer(VIEW, "/root/children/0", "xml")).toMatchObject({
        kind: "value",
        value: "text between",
      });
      expect(
        locatePointer(VIEW, "/root/children/missing", "xml"),
      ).toMatchObject({ kind: "none" });
    });
  });

  it("looks the pointer up again after its scope ends instead of returning the cached object", () => {
    const pointer = "/root/children/0";
    const inside = withPointerCache(() => locatePointer(VIEW, pointer, "xml"));
    const outside = locatePointer(VIEW, pointer, "xml");
    expect(outside).toMatchObject({ kind: "value", value: "text between" });
    expect(outside).not.toBe(inside);
  });

  it("restores the outer cache after a nested call returns", () => {
    const outer = withPointerCache(() => {
      const first = locatePointer(VIEW, "/root/children/0", "xml");
      const nested = withPointerCache(() =>
        locatePointer(VIEW, "/root/children/0", "xml"),
      );
      const again = locatePointer(VIEW, "/root/children/0", "xml");
      expect(nested).not.toBe(first);
      expect(again).toBe(first);
      return first;
    });
    expect(outer).toMatchObject({ kind: "value", value: "text between" });
  });

  it("scans a selector once per sibling array inside one scope and again in the next scope", () => {
    const reads = vi.fn();
    const watched = (name: string, attributes: Record<string, string>) => ({
      name,
      attributes: new Proxy(attributes, {
        get: (target, key) => {
          reads();
          return Reflect.get(target, key) as unknown;
        },
      }),
      children: [],
    });
    const view: JsonValue = {
      root: element("Objects", {}, [
        watched("Object", { name: "Hole", type: "Part::Cylinder" }),
        watched("Object", { name: "Pad", type: "Part::Box" }),
      ]),
    };
    const namePointer = "/root/children/[name=Object][@name=Hole]/name";
    const typePointer =
      "/root/children/[name=Object][@name=Hole]/attributes/type";
    const run = () => {
      reads.mockClear();
      return withPointerCache(() => {
        const name = locatePointer(view, namePointer, "xml");
        const afterName = reads.mock.calls.length;
        const type = locatePointer(view, typePointer, "xml");
        return {
          name,
          type,
          scanAndName: afterName,
          typeOnly: reads.mock.calls.length - afterName,
        };
      });
    };
    const first = run();
    const second = run();
    expect(first.name).toMatchObject({ kind: "value", value: "Object" });
    expect(first.type).toMatchObject({
      kind: "value",
      value: "Part::Cylinder",
    });
    expect(second.name).toMatchObject({ kind: "value", value: "Object" });
    expect(second.type).toMatchObject({
      kind: "value",
      value: "Part::Cylinder",
    });
    expect(first.scanAndName).toBe(2);
    expect(first.typeOnly).toBe(1);
    expect(second.scanAndName).toBe(2);
    expect(second.typeOnly).toBe(1);
  });
});
