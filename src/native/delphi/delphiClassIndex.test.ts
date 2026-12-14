import { describe, expect, it, vi } from "vitest";
import type { DelphiClass } from "../../domain/native/delphiVmt.js";
import { DelphiClassIndex } from "./delphiClassIndex.js";

/**
 * Runs `run` while counting Map and Set lookups and insertions, the steps a
 * repeated walk multiplies. Unlike elapsed time, the count does not depend on
 * how loaded the host is; past `allowed` each further step throws, so a
 * quadratic walk stops at the bound instead of running on.
 */
const lookupsDuring = <T>(allowed: number, run: () => T) => {
  let lookups = 0;
  const counted = (original: (...args: never[]) => unknown) =>
    function (this: unknown, ...args: never[]) {
      if (++lookups > allowed)
        throw new Error(`more than ${allowed.toString()} lookups`);
      return original.apply(this, args);
    } as never;
  const { get, has, set } = Map.prototype;
  const { has: setHas, add } = Set.prototype;
  const spies = [
    vi.spyOn(Map.prototype, "get").mockImplementation(counted(get)),
    vi.spyOn(Map.prototype, "has").mockImplementation(counted(has)),
    vi.spyOn(Map.prototype, "set").mockImplementation(counted(set)),
    vi.spyOn(Set.prototype, "has").mockImplementation(counted(setHas)),
    vi.spyOn(Set.prototype, "add").mockImplementation(counted(add)),
  ];
  try {
    const result = run();
    return { result, lookups };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};

type Spec = readonly [
  name: string,
  parent: string | null,
  methods: Readonly<Record<string, number>>,
];

/** Classes at VMT RVA 0x1000 + 0x100 * index; a parent name not listed is unresolved. */
const classes = (specs: readonly Spec[]): DelphiClass[] => {
  const rva = new Map(
    specs.map(([name], index) => [name, 0x1000 + 0x100 * index]),
  );
  return specs.map(([name, parent, methods]) => ({
    name,
    layout: "win32-22-slot",
    vmt_rva: rva.get(name)!,
    vmt_offset: rva.get(name)!,
    instance_size: 8,
    parent:
      parent === null
        ? { status: "none" }
        : rva.has(parent)
          ? { status: "resolved", name: parent, vmt_rva: rva.get(parent)! }
          : { status: "unresolved", cell_rva: 0x10 },
    unit_name: null,
    published_methods: Object.entries(methods).map(([method, at]) => ({
      name: method,
      rva: at,
    })),
    published_fields: [],
    tables: { methods: "decoded", fields: "absent" },
  }));
};

const lookup = (
  specs: readonly Spec[],
  queries: readonly (readonly [root: string, names: readonly string[]])[],
) => {
  const index = new DelphiClassIndex(classes(specs));
  return index
    .nearestDeclarations(
      queries.map(([root, names]) => ({
        root: index.formClass(root)!,
        names: new Set(names),
      })),
    )
    .map((answer) => Object.fromEntries(answer));
};

/** The parent walk the index replaces: nearest declaration, stopping at a repeat. */
const walk = (list: readonly DelphiClass[], root: DelphiClass, key: string) => {
  const byRva = new Map(list.map((entry) => [entry.vmt_rva, entry]));
  const seen = new Set<DelphiClass>();
  for (
    let current: DelphiClass | undefined = root;
    current !== undefined && !seen.has(current);
    current =
      current.parent.status === "resolved"
        ? byRva.get(current.parent.vmt_rva)
        : undefined
  ) {
    seen.add(current);
    const method = current.published_methods.find(
      (entry) => entry.name.toLowerCase() === key,
    );
    if (method !== undefined) return method.rva;
  }
  return undefined;
};

describe("DelphiClassIndex", () => {
  it("binds each name to the nearest declaring ancestor", () => {
    expect(
      lookup(
        [
          ["TObject", null, { Shared: 0x10 }],
          ["TBase", "TObject", { FormCreate: 0x20, Shared: 0x21 }],
          ["TForm1", "TBase", { formcreate: 0x30, FormCreate: 0x31 }],
          ["TPackaged", "Vcl.Forms.TForm", { Click: 0x40 }],
        ],
        [
          ["TForm1", ["formcreate", "shared", "missing"]],
          ["TBase", ["formcreate", "shared"]],
          ["TPackaged", ["click", "shared"]],
        ],
      ),
    ).toEqual([
      { formcreate: 0x30, shared: 0x21 },
      { formcreate: 0x20, shared: 0x21 },
      { click: 0x40 },
    ]);
  });

  it("follows a parent cycle from each class until it returns", () => {
    // TA -> TB -> TC -> TA, TD -> TB, and TE its own parent.
    expect(
      lookup(
        [
          ["TA", "TB", { X: 0xa0 }],
          ["TB", "TC", { Y: 0xb0 }],
          ["TC", "TA", { X: 0xc0 }],
          ["TD", "TB", {}],
          ["TE", "TE", { Z: 0xe0 }],
        ],
        [
          ["TA", ["x", "y"]],
          ["TB", ["x", "y"]],
          ["TC", ["x", "y"]],
          ["TD", ["x", "y"]],
          ["TE", ["z", "x"]],
        ],
      ),
    ).toEqual([
      { x: 0xa0, y: 0xb0 },
      { x: 0xc0, y: 0xb0 },
      { x: 0xc0, y: 0xb0 },
      { x: 0xc0, y: 0xb0 },
      { z: 0xe0 },
    ]);
  });

  it("agrees with the parent walk on random hierarchies with cycles", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % limit;
    };
    for (let round = 0; round < 50; round += 1) {
      const count = 1 + random(30);
      const specs: Spec[] = Array.from({ length: count }, (_, index) => [
        `T${index.toString()}`,
        random(5) === 0 ? null : `T${random(count + 2).toString()}`,
        Object.fromEntries(
          Array.from({ length: random(4) }, () => [
            `M${random(6).toString()}`,
            0x100 + random(1000),
          ]),
        ),
      ]);
      const list = classes(specs);
      const index = new DelphiClassIndex(list);
      const names = Array.from({ length: 7 }, (_, key) => `m${key.toString()}`);
      const answers = index.nearestDeclarations(
        list.map((root) => ({ root, names: new Set(names) })),
      );
      for (const [position, root] of list.entries())
        for (const key of names)
          expect(answers[position]?.get(key)).toBe(walk(list, root, key));
    }
  });

  it("binds many forms over many declaring classes in one pass", () => {
    // 16,000 classes that all publish the same 16 names and 8,000 forms that
    // use them: scanning each name's declarers per form would take about two
    // billion checks; one pass over the tree answers every form in about 1.5
    // million lookups.
    const names = Array.from({ length: 16 }, (_, key) => `H${key.toString()}`);
    const specs: Spec[] = [
      ["TObject", null, {}],
      ...Array.from({ length: 16_000 }, (_, index): Spec => [
        `TF${index.toString()}`,
        "TObject",
        Object.fromEntries(names.map((name, key) => [name, index * 16 + key])),
      ]),
    ];
    const list = classes(specs);
    const index = new DelphiClassIndex(list);
    const keys = new Set(names.map((name) => name.toLowerCase()));
    const queries = Array.from({ length: 8_000 }, (_, form) => ({
      root: list[1 + form * 2]!,
      names: keys,
    }));
    // Linear in the published methods and the names the forms look up.
    const allowed = 8 * names.length * (specs.length + queries.length);
    const { result: answers, lookups } = lookupsDuring(allowed, () =>
      index.nearestDeclarations(queries),
    );
    expect(lookups).toBeLessThanOrEqual(allowed);
    expect(answers[7_999]?.get("h3")).toBe(7_999 * 2 * 16 + 3);
  });
});

it.each(["stopped", "malformed"] as const)(
  "does not inherit across a %s method table, but keeps nearer validated methods",
  (status) => {
    const list = classes([
      ["Base", "Child", { AncestorOnly: 0x10, Override: 0x11 }],
      ["Child", "Base", { Prefix: 0x20 }],
      ["Near", "Child", { Override: 0x30 }],
    ]);
    list[1] = { ...list[1]!, tables: { methods: status, fields: "absent" } };
    const index = new DelphiClassIndex(list);
    const answers = index
      .nearestDeclarations(
        list.map((root) => ({
          root,
          names: new Set(["ancestoronly", "override", "prefix"]),
        })),
      )
      .map((answer) => Object.fromEntries(answer));
    expect(answers).toEqual([
      { ancestoronly: 0x10, override: 0x11, prefix: 0x20 },
      { prefix: 0x20 },
      { prefix: 0x20, override: 0x30 },
    ]);
    expect(list[1]!.parent.status).toBe("resolved");
  },
);

it.each(["absent", "decoded"] as const)(
  "inherits through a %s method table even when fields are incomplete",
  (status) => {
    const list = classes([
      ["Base", null, { FormCreate: 0x10 }],
      ["Child", "Base", {}],
    ]);
    list[1] = { ...list[1]!, tables: { methods: status, fields: "malformed" } };
    const index = new DelphiClassIndex(list);
    expect(
      index
        .nearestDeclarations([
          {
            root: list[1]!,
            names: new Set(["formcreate"]),
          },
        ])[0]
        ?.get("formcreate"),
    ).toBe(0x10);
  },
);
