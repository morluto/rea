import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  type JsonValue,
  countJsonValues,
  equalJsonValues,
  jsonObjectSchema,
  ownedJsonObjectSchema,
  jsonValueExceedsDepth,
  jsonValueSchema,
  jsonValueValidationIssue,
  jsonValueValidationSteps,
  MAX_JSON_DEPTH,
  serializedJsonValueSchema,
} from "./jsonValue.js";

const values = [
  "text",
  0,
  false,
  null,
  [],
  {},
  { nested: [{ deeper: [1, "two", null, { three: true }] }] },
];

it("projects JSON values without recursive definitions", () => {
  for (const io of ["input", "output"] as const) {
    const schema = z.toJSONSchema(
      z.object({ value: jsonValueSchema, map: jsonObjectSchema }),
      { io },
    );
    expect(JSON.stringify(schema)).not.toContain("$ref");
    expect(schema).not.toHaveProperty("$defs");
    const validate = new Ajv2020({ strict: false }).compile(schema);
    for (const value of values)
      expect(validate({ value, map: { value } })).toBe(true);
    expect(validate({ value: 1, map: [] })).toBe(false);
  }
});

it("still parses only JSON values at runtime", () => {
  for (const value of values)
    expect(jsonValueSchema.safeParse(value).success).toBe(true);
  for (const value of [undefined, Number.NaN, Infinity, () => 0, [undefined]])
    expect(jsonValueSchema.safeParse(value).success).toBe(false);
});

it("compares admitted values by JSON meaning and distinguishes an absent root", () => {
  const left = ownedJsonObjectSchema.parse(
    JSON.parse('{"__proto__":{"q":1},"value":[-0,"𐐷"],"nested":{"b":2,"a":1}}'),
  );
  const right = ownedJsonObjectSchema.parse(
    JSON.parse('{"nested":{"a":1,"b":2},"value":[0,"𐐷"],"__proto__":{"q":1}}'),
  );
  expect(equalJsonValues(left, right)).toBe(true);
  expect(equalJsonValues(left, { ...right, value: ["𐐷", 0] })).toBe(false);
  expect(equalJsonValues({ value: null }, { other: null })).toBe(false);
  expect(equalJsonValues(undefined, undefined)).toBe(true);
  expect(equalJsonValues(undefined, null)).toBe(false);
  expect(equalJsonValues({ value: true }, { value: 1 })).toBe(false);
  expect(equalJsonValues([0], { "0": 0 })).toBe(false);
  expect(equalJsonValues({ constructor: 1 }, { constructor: 2 })).toBe(false);
});

it("retains owned object identity while caller objects remain isolated", () => {
  const source = JSON.parse('{"__proto__":{"name":"recorded"},"items":[1]}');
  const owned = ownedJsonObjectSchema.parse(source);
  const copied = jsonObjectSchema.parse(source);
  expect(owned).toBe(source);
  expect(copied).not.toBe(source);
  expect(copied["__proto__"]).not.toBe(source["__proto__"]);
  expect(Object.hasOwn(owned, "__proto__")).toBe(true);
  expect(JSON.stringify(owned)).toBe(JSON.stringify(copied));
  for (const input of [null, [], { value: undefined }, { value: Infinity }])
    expect(ownedJsonObjectSchema.safeParse(input).success).toBe(false);
  for (const io of ["input", "output"] as const)
    expect(z.toJSONSchema(ownedJsonObjectSchema, { io })).toEqual(
      z.toJSONSchema(jsonObjectSchema, { io }),
    );
});

it("rejects sparse arrays and enumerable symbol-keyed object members", () => {
  const sparse = new Array(1);
  const symbolKeyed = { [Symbol("caller data")]: "retain or reject" };
  expect(jsonValueSchema.safeParse(sparse).success).toBe(false);
  expect(jsonValueSchema.safeParse(symbolKeyed).success).toBe(false);
});

const deepObject = (depth: number): unknown => {
  let value: unknown = 1;
  for (let index = 0; index < depth; index += 1) value = { nested: value };
  return value;
};

describe("jsonValueSchema depth bound", () => {
  it("accepts values nested to the maximum depth", () => {
    expect(jsonValueSchema.safeParse(deepObject(MAX_JSON_DEPTH)).success).toBe(
      true,
    );
    expect(jsonValueExceedsDepth({}, 0)).toBe(false);
    expect(jsonValueExceedsDepth([], 0)).toBe(false);
    expect(jsonValueExceedsDepth({ a: 1 }, 0)).toBe(true);
    expect(jsonValueExceedsDepth([1], 0)).toBe(true);
    expect(jsonValueExceedsDepth({ a: [1] }, 2)).toBe(false);
    expect(jsonValueExceedsDepth({ a: [1] }, 1)).toBe(true);
    expect(
      jsonValueExceedsDepth(
        deepObject(MAX_JSON_DEPTH) as Record<string, never>,
        MAX_JSON_DEPTH,
      ),
    ).toBe(false);
    expect(
      jsonValueExceedsDepth(
        deepObject(MAX_JSON_DEPTH + 1) as Record<string, never>,
        MAX_JSON_DEPTH,
      ),
    ).toBe(true);
  });

  it("rejects values nested past the maximum depth without throwing", () => {
    const result = jsonValueSchema.safeParse(deepObject(MAX_JSON_DEPTH + 1));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.message).toBe(
      `JSON value exceeds maximum nesting depth of ${MAX_JSON_DEPTH}. This release has no runtime override.`,
    );
  });

  it.each(["object", "array"])(
    "rejects the original 10000-level %s crash without throwing",
    (kind) => {
      let value: unknown = 1;
      for (let index = 0; index < 10_000; index += 1)
        value = kind === "object" ? { nested: value } : [value];
      const result = jsonValueSchema.safeParse(value);
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.issues[0]?.message).toContain(
        "maximum nesting depth",
      );
    },
  );

  it("stops enclosing refinements before rejected JSON reaches consumers", () => {
    let consumed = 0;
    const envelope = z.object({ value: jsonValueSchema }).superRefine(() => {
      consumed += 1;
    });
    const result = envelope.safeParse({ value: deepObject(10_000) });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.message).toContain("maximum nesting depth");
    expect(consumed).toBe(0);
  });

  it("rejects cyclic values instead of recursing forever", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const result = jsonValueSchema.safeParse(cyclic);
    expect(result.success).toBe(false);
  });

  it("keeps json semantics for non-JSON values", () => {
    expect(jsonValueSchema.safeParse(undefined).success).toBe(false);
    expect(jsonValueSchema.safeParse({ a: Number.NaN }).success).toBe(false);
    expect(
      jsonValueSchema.safeParse({ a: Number.POSITIVE_INFINITY }).success,
    ).toBe(false);
    expect(jsonValueSchema.safeParse({ a: 1n }).success).toBe(false);
  });
});

describe("jsonValueSchema width", () => {
  const WIDTH = 300_000;

  it("validates wide containers member by member, including a late defect", () => {
    const wide = Array.from({ length: WIDTH }, (_, index) => index);
    const keyed = Object.fromEntries(
      wide.slice(0, 50_000).map((index) => [`k${String(index)}`, index]),
    );
    expect(jsonValueValidationIssue({ wide, keyed })).toBeUndefined();
    const holed = Array.from({ length: WIDTH }, (_, index) => index);
    delete holed[WIDTH - 1];
    expect(jsonValueValidationIssue(holed)).toBe(
      "JSON arrays require dense data properties without accessors",
    );
    const lateAccessor: Record<string, unknown> = { ...keyed };
    Object.defineProperty(lateAccessor, "zz", {
      enumerable: true,
      get: () => 1,
    });
    expect(jsonValueValidationIssue(lateAccessor)).toBe(
      "JSON objects cannot contain accessors",
    );
  });

  it("reports the first defect in member order, descending before moving on", () => {
    const holed: unknown[] = [[Number.NaN], 1, 2];
    delete holed[2];
    expect(jsonValueValidationIssue(holed)).toBe("JSON numbers must be finite");
    expect(jsonValueValidationIssue([Number.NaN, () => 1])).toBe(
      "JSON numbers must be finite",
    );
    expect(jsonValueValidationIssue([() => 1, Number.NaN])).toBe(
      "Invalid JSON value",
    );
  });

  it("reuses an owned shared subtree without overlooking its depth at another reference", () => {
    const values = Array.from({ length: 5000 }, () => true);
    const items = [values];
    const shared = new WeakSet<object>([items]);
    const steps = jsonValueValidationSteps([items, items, items], {
      sharedContainers: shared,
    });
    expect(steps.next().done).toBe(false);
    expect(steps.next()).toEqual({ done: true, value: undefined });

    let nested: unknown = items;
    for (let level = 0; level < MAX_JSON_DEPTH - 1; level++) nested = [nested];
    const depthSteps = jsonValueValidationSteps([items, nested], {
      sharedContainers: shared,
    });
    let result = depthSteps.next();
    while (!result.done) result = depthSteps.next();
    expect(result.value).toContain("maximum nesting depth");
  });

  it("still yields cooperatively while walking a wide array", () => {
    const steps = jsonValueValidationSteps(
      Array.from({ length: WIDTH }, () => true),
    );
    let yields = 0;
    for (;;) {
      const step = steps.next();
      if (step.done) {
        expect(step.value).toBeUndefined();
        break;
      }
      yields += 1;
    }
    expect(yields).toBeGreaterThanOrEqual(Math.floor(WIDTH / 4097) - 1);
  });
});

it("preserves prototype-named members without prototype mutation", () => {
  const input: unknown = JSON.parse(
    '{"__proto__":{"preserved":7},"constructor":"ordinary","prototype":[1],"nested":{"\\u005f\\u005fproto\\u005f\\u005f":"escaped"},"list":[{"__proto__":null}]}',
  );
  const parsed = jsonObjectSchema.parse(input);
  expect(parsed).toEqual(input);
  expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
  expect(parsed["__proto__"]).toEqual({ preserved: 7 });
  expect(parsed["constructor"]).toBe("ordinary");
  expect(parsed["prototype"]).toEqual([1]);
  expect(parsed["nested"]).toEqual({ ["__proto__"]: "escaped" });
  expect(parsed["list"]).toEqual([{ ["__proto__"]: null }]);
  expect(Object.getPrototypeOf(parsed["nested"])).toBe(Object.prototype);
  expect(Reflect.get(Object.prototype, "preserved")).toBeUndefined();
  expect(JSON.parse(JSON.stringify(parsed))).toEqual(input);
});

it.each([undefined, Number.NaN, Infinity, 1n, () => 0, new Date(0)])(
  "rejects non-JSON values in prototype-named members (%s)",
  (value) => {
    for (const input of [
      { ["__proto__"]: value },
      { nested: [{ ["__proto__"]: value }] },
    ]) {
      expect(jsonValueSchema.safeParse(input).success).toBe(false);
      expect(jsonObjectSchema.safeParse(input).success).toBe(false);
    }
  },
);

describe("inert JSON data boundaries", () => {
  it.each(["member", "constructor", "array"])(
    "rejects an accessor at %s without invoking it",
    (kind) => {
      let accessed = false;
      const value = kind === "array" ? [] : {};
      Object.defineProperty(value, kind === "array" ? "0" : kind, {
        enumerable: true,
        get() {
          accessed = true;
          throw new Error("caller accessor must remain inert");
        },
      });
      expect(jsonValueSchema.safeParse(value).success).toBe(false);
      expect(accessed).toBe(false);
    },
  );

  it("rejects proxies before reflection can invoke traps", () => {
    let observed = false;
    const value = new Proxy(
      {},
      {
        getPrototypeOf() {
          observed = true;
          throw new Error("caller trap must remain inert");
        },
      },
    );
    expect(jsonValueSchema.safeParse(value).success).toBe(false);
    expect(observed).toBe(false);
    const revoked = Proxy.revocable([], {});
    revoked.revoke();
    expect(jsonValueSchema.safeParse(revoked.proxy).success).toBe(false);
  });

  it("projects array data without invoking caller iteration or map methods", () => {
    const value = [1, { nested: "preserved" }];
    Object.defineProperty(value, Symbol.iterator, {
      value() {
        throw new Error("caller iterator must remain inert");
      },
    });
    Object.defineProperty(value, "map", {
      value() {
        throw new Error("caller map must remain inert");
      },
    });
    expect(jsonValueSchema.parse(value)).toEqual([1, { nested: "preserved" }]);
  });
});

describe("countJsonValues", () => {
  it.each([
    ["{}", 1],
    ['{"a":[1,-2.5e+3,true,null,"x"]}', 8],
    ['["{[\\"]", "\\\\", {"k":"v"}]', 6],
    ["  [ 0 , 1 ]  ", 3],
  ])("counts the values JSON.parse allocates in %s", (text, expected) => {
    expect(countJsonValues(text, 100)).toBe(expected);
  });

  it("stops one value past the limit", () => {
    expect(countJsonValues(`[${"0,".repeat(10)}0]`, 4)).toBe(5);
  });
});

describe("serialized JSON values", () => {
  it("omits undefined object members as JSON.stringify does", () => {
    const shared = { unchanged: [1, { kept: true }] };
    const value = {
      kept: "a",
      absent: undefined,
      nested: { absent: undefined, value: 2 },
      list: [{ absent: undefined }, shared],
    };
    const parsed = serializedJsonValueSchema.parse(value);
    expect(parsed).toEqual(JSON.parse(JSON.stringify(value)));
    expect(Object.keys(parsed as object)).toEqual(["kept", "nested", "list"]);
    expect(value.nested).toHaveProperty("absent");
  });

  it("judges every other member without running caller code", () => {
    let calls = 0;
    const array: unknown[] = [{ absent: undefined }];
    Object.defineProperty(array, 1, {
      enumerable: true,
      get: () => {
        calls += 1;
        return 1;
      },
    });
    Object.defineProperty(array, Symbol.iterator, {
      value: () => {
        throw new Error("iterated");
      },
    });
    expect(serializedJsonValueSchema.safeParse(array).success).toBe(false);
    expect(calls).toBe(0);
    expect(
      serializedJsonValueSchema.safeParse({
        absent: undefined,
        [Symbol("fact")]: 1,
      }).success,
    ).toBe(false);
    const cyclic: Record<string, unknown> = { absent: undefined };
    cyclic.left = cyclic;
    cyclic.right = cyclic;
    expect(serializedJsonValueSchema.safeParse(cyclic).success).toBe(false);
  });

  it("still rejects values JSON cannot carry", () => {
    for (const rejected of [
      [undefined],
      { count: Number.NaN },
      { at: new Date(0) },
      {
        get computed() {
          return 1;
        },
      },
    ])
      expect(serializedJsonValueSchema.safeParse(rejected).success).toBe(false);
  });
});

it("compares shared JSON pairs without expanding every path", () => {
  const make = (leaf: JsonValue): JsonValue => {
    let value = leaf;
    for (let i = 0; i < 12; i++) value = { branches: [value, value] };
    return value;
  };
  const leaf = { id: 1 };
  const left = make(leaf);
  const right = make({ id: 1 });
  const keys = vi.spyOn(Object, "keys");
  let visits: number;
  try {
    const equal = equalJsonValues(left, right);
    visits = keys.mock.calls.filter(([object]) => object === leaf).length;
    expect(equal).toBe(true);
  } finally {
    keys.mockRestore();
  }
  expect(visits).toBe(1);
});

it("distinguishes different partners and does not reuse a previous comparison", () => {
  const left = { id: 1 };
  const right = { id: 1 };
  const other = { id: 1 };
  const shared = [left, left, left];
  const split = [right, other, right];
  expect(equalJsonValues(shared, split)).toBe(true);
  other.id = 2;
  expect(equalJsonValues(shared, split)).toBe(false);
  expect(equalJsonValues(split, shared)).toBe(false);
});
