import assert from "node:assert/strict";

import { describe, expect, it, vi } from "vitest";

import type { JsonValue } from "./jsonValue.js";
import {
  cachedImmutableJsonIndex,
  freezeJsonSnapshot,
  freezeOwnedJsonSnapshotSteps,
  freezeOwnedJsonTreeSnapshot,
  canBorrowParsedJsonSnapshot,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "./immutableJson.js";
import { proxySnapshotFixture } from "./immutableJson.fixture.js";

describe("owned immutable JSON snapshots", () => {
  it("yields during wide owned snapshots and authenticates only after completion", () => {
    const entries = Array.from({ length: 12_000 }, (_, id) => ({ id }));
    const steps = freezeOwnedJsonSnapshotSteps(entries);
    expect(steps.next().done).toBe(false);
    expect(isImmutableJsonSnapshot(entries)).toBe(false);
    steps.return(undefined as never);
    expect(isImmutableJsonSnapshot(entries)).toBe(false);

    const fresh = Array.from({ length: 12_000 }, (_, id) => ({ id }));
    const complete = freezeOwnedJsonSnapshotSteps(fresh);
    let current = complete.next();
    while (!current.done) current = complete.next();
    expect(isImmutableJsonSnapshot(fresh)).toBe(true);
    expect(Object.isFrozen(fresh[11_999])).toBe(true);
  });

  it("rejects cycles and accessors in cooperative snapshots", () => {
    const cycle: { child?: unknown } = {};
    cycle.child = cycle;
    expect(() => [...freezeOwnedJsonSnapshotSteps(cycle as JsonValue)]).toThrow(
      "circular",
    );
    const accessor = Object.defineProperty({}, "value", { get: () => 1 });
    expect(() => [
      ...freezeOwnedJsonSnapshotSteps(accessor as JsonValue),
    ]).toThrow("accessors");
  });

  it("builds an index only for sealed snapshots and retries thrown builds", () => {
    const failure = new Error("index build failed");
    const build = vi.fn((snapshot: { value: number }) => ({ snapshot }));
    build.mockImplementationOnce(() => {
      throw failure;
    });
    const index = cachedImmutableJsonIndex(build);
    expect(index(Object.freeze({ value: 1 }))).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
    const first = freezeOwnedJsonTreeSnapshot({ value: 1 });
    const second = freezeOwnedJsonTreeSnapshot({ value: 1 });
    assert.throws(
      () => index(first),
      (cause) => cause === failure,
    );
    expect(index(first)).toBe(index(first));
    expect(index(second)).not.toBe(index(first));
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("never borrows a member that sealing did not visit", () => {
    const hidden = { mutable: true };
    const named = { mutable: true };
    const items: JsonValue[] = [1];
    Object.defineProperty(items, "named", { value: named, enumerable: true });
    const record: Record<string, JsonValue> = { items };
    Object.defineProperty(record, "hidden", { value: hidden });
    const sealed = freezeOwnedJsonTreeSnapshot(record);
    expect(immutableJsonSnapshotMember(sealed, "hidden")).toBeUndefined();
    const borrowed = immutableJsonSnapshotMember(sealed, "items");
    expect(borrowed).toBe(items);
    expect(immutableJsonSnapshotMember(borrowed, "named")).toBeUndefined();
    expect(immutableJsonSnapshotMember(borrowed, "0")).toBe(1);
    expect(isImmutableJsonSnapshot(hidden)).toBe(false);
    expect(isImmutableJsonSnapshot(named)).toBe(false);
    expect(Object.isFrozen(named)).toBe(false);
  });

  it("seals a shared subtree once rather than once per path", () => {
    const sharingDepth = 60;
    let level: JsonValue = { leaf: true };
    for (let depth = 0; depth < sharingDepth; depth += 1)
      level = [level, level];
    const inspectionBudget = sharingDepth * 2 + 1;
    const describeProperty = Object.getOwnPropertyDescriptor;
    let inspections = 0;
    const observed = vi
      .spyOn(Object, "getOwnPropertyDescriptor")
      .mockImplementation((target, property) => {
        inspections += 1;
        if (inspections > inspectionBudget)
          throw Object.assign(
            new Error("Shared JSON sealing exceeded its inspection budget"),
            {
              code: "inspection_budget_exceeded" as const,
              inspections,
              budget: inspectionBudget,
            },
          );
        return describeProperty(target, property);
      });
    let sealed: JsonValue;
    try {
      sealed = freezeOwnedJsonTreeSnapshot(level);
    } finally {
      observed.mockRestore();
    }
    expect(inspections).toBe(inspectionBudget);
    expect(isImmutableJsonSnapshot(sealed)).toBe(true);
    let cursor: JsonValue = sealed;
    for (let depth = 0; depth < sharingDepth; depth += 1) {
      expect(Array.isArray(cursor)).toBe(true);
      const pair = cursor as readonly JsonValue[];
      expect(pair).toHaveLength(2);
      expect(pair[0]).toBe(pair[1]);
      expect(Object.isFrozen(pair)).toBe(true);
      cursor = pair[0] as JsonValue;
    }
    expect(cursor).toEqual({ leaf: true });
    expect(Object.isFrozen(cursor)).toBe(true);
  });

  it("borrows only the selected own child of a completed sealed root", () => {
    const value = freezeJsonSnapshot({
      selected: { values: [1, 2] },
      other: { value: 3 },
      absent: null,
    });
    expect(isImmutableJsonSnapshot(value.selected)).toBe(false);
    expect(immutableJsonSnapshotMember(value, "selected")).toBe(value.selected);
    expect(isImmutableJsonSnapshot(value.selected)).toBe(true);
    expect(isImmutableJsonSnapshot(value.other)).toBe(false);
    expect(immutableJsonSnapshotMember(value.selected, "values")).toBe(
      value.selected.values,
    );
    expect(isImmutableJsonSnapshot(value.selected.values)).toBe(true);
    expect(immutableJsonSnapshotMember(value, "absent")).toBeNull();
    expect(immutableJsonSnapshotMember(value, "missing")).toBeUndefined();
    expect(immutableJsonSnapshotMember(value, "toString")).toBeUndefined();
    expect(Reflect.set(value.selected.values, 0, 9)).toBe(false);
  });

  it("does not borrow children from unowned roots or invoke their accessors", () => {
    let accessed = false;
    const child = Object.freeze({ value: 1 });
    const root = Object.freeze({ child });
    expect(immutableJsonSnapshotMember(root, "child")).toBeUndefined();
    expect(isImmutableJsonSnapshot(child)).toBe(false);
    expect(
      immutableJsonSnapshotMember(
        {
          get child() {
            accessed = true;
            return child;
          },
        },
        "child",
      ),
    ).toBeUndefined();
    expect(accessed).toBe(false);
    expect(immutableJsonSnapshotMember(null, "child")).toBeUndefined();
  });

  it("seals reachable data and preserves repeated references", () => {
    const shared = { values: [1, "observed"] };
    const value = { left: shared, right: shared };
    const encoded = JSON.stringify(value);
    expect(freezeJsonSnapshot(value)).toBe(value);
    expect(value.left).toBe(value.right);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(shared.values)).toBe(true);
    expect(Reflect.set(shared.values, 0, 9)).toBe(false);
    expect(JSON.stringify(value)).toBe(encoded);
    expect(isImmutableJsonSnapshot(value)).toBe(true);
  });

  it("does not mistake a shallow freeze for validated immutable data", () => {
    const value = Object.freeze({ nested: { value: 1 } });
    expect(isImmutableJsonSnapshot(value)).toBe(false);
    freezeJsonSnapshot(value);
    expect(Object.isFrozen(value.nested)).toBe(true);
    expect(isImmutableJsonSnapshot(value)).toBe(true);
  });

  it("composes sealed roots without changing the nested data or authenticating a shallow freeze", () => {
    const nested = freezeJsonSnapshot({ values: [1, "observed"] });
    const outer = freezeJsonSnapshot({ nested });
    expect(outer.nested).toBe(nested);
    expect(Object.isFrozen(outer)).toBe(true);
    expect(Object.isFrozen(nested.values)).toBe(true);
    expect(isImmutableJsonSnapshot(outer)).toBe(true);
    expect(isImmutableJsonSnapshot(nested)).toBe(true);
    const unowned = Object.freeze({ nested: { value: 1 } });
    expect(isImmutableJsonSnapshot(unowned)).toBe(false);
  });

  it("rejects cycles without registering or partially freezing the snapshot", () => {
    const value: Record<string, JsonValue> = {};
    value.self = value;
    expect(() => freezeJsonSnapshot(value)).toThrow("circular");
    expect(isImmutableJsonSnapshot(value)).toBe(false);
    expect(Object.isFrozen(value)).toBe(false);
  });

  it("rejects mutable accessor behavior and sparse arrays", () => {
    const accessor = {
      get value() {
        return 1;
      },
    };
    expect(() => freezeJsonSnapshot(accessor)).toThrow("accessors");
    expect(isImmutableJsonSnapshot(accessor)).toBe(false);
    expect(() => freezeJsonSnapshot(new Array<number>(2))).toThrow("sparse");
    expect(() => freezeJsonSnapshot({ number: Number.NaN })).toThrow(
      "JSON values",
    );
  });

  it("rejects proxy snapshots before reflecting on their mutable behavior", () => {
    const { proxy, reflected } = proxySnapshotFixture();
    const root = { child: proxy };
    for (const input of [proxy, root]) {
      expect(() => freezeJsonSnapshot(input)).toThrow("proxies");
      expect(isImmutableJsonSnapshot(input)).toBe(false);
    }
    expect(Object.isFrozen(root)).toBe(false);
    expect(reflected()).toBe(false);
  });
});

describe("borrowing a parsed JSON snapshot", () => {
  it("accepts reordered object fields but preserves arrays and exact scalars", () => {
    const source = freezeJsonSnapshot({ second: [true, null], first: -0 });
    expect(
      canBorrowParsedJsonSnapshot(source, { first: -0, second: [true, null] }),
    ).toBe(true);
    expect(
      canBorrowParsedJsonSnapshot(source, { first: 0, second: [true, null] }),
    ).toBe(false);
    expect(
      canBorrowParsedJsonSnapshot(source, { first: -0, second: [null, true] }),
    ).toBe(false);
    expect(
      canBorrowParsedJsonSnapshot(Object.freeze({ value: 1 }), { value: 1 }),
    ).toBe(false);
  });

  it("preserves parser defaults, hidden-field removal and enumerability changes", () => {
    const source = freezeJsonSnapshot({ observed: 1 });
    const optional: { observed: number; optional?: string | undefined } = {
      observed: 1,
    };
    expect(canBorrowParsedJsonSnapshot(source, optional)).toBe(true);
    optional.optional = undefined;
    expect(canBorrowParsedJsonSnapshot(source, optional)).toBe(false);
    expect(
      canBorrowParsedJsonSnapshot(source, { observed: 1, defaulted: 0 }),
    ).toBe(false);
    const hidden = { observed: 1 };
    Object.defineProperty(hidden, "unmodeled", { value: 2, enumerable: false });
    freezeJsonSnapshot(hidden);
    expect(canBorrowParsedJsonSnapshot(hidden, { observed: 1 })).toBe(false);
    const nonenumerable = { observed: 1 };
    Object.defineProperty(nonenumerable, "observed", { enumerable: false });
    freezeJsonSnapshot(nonenumerable);
    expect(canBorrowParsedJsonSnapshot(nonenumerable, { observed: 1 })).toBe(
      false,
    );
  });

  it("does not evaluate accessors introduced by a parsed representation", () => {
    let accessed = false;
    const source = freezeJsonSnapshot({ observed: 1 });
    expect(
      canBorrowParsedJsonSnapshot(source, {
        get observed() {
          accessed = true;
          return 1;
        },
      }),
    ).toBe(false);
    expect(accessed).toBe(false);
  });

  it("declines parser-introduced proxies without reflecting on them", () => {
    const { proxy: parsed, reflected } = proxySnapshotFixture();
    expect(
      canBorrowParsedJsonSnapshot(freezeJsonSnapshot({ value: 1 }), parsed),
    ).toBe(false);
    expect(reflected()).toBe(false);
  });

  it("compares deeply nested snapshots without depending on the call stack", () => {
    let source: JsonValue = 1;
    let parsed: JsonValue = 1;
    for (let depth = 0; depth < 6_000; depth += 1) {
      source = { child: source };
      parsed = { child: parsed };
    }
    freezeJsonSnapshot(source);
    expect(canBorrowParsedJsonSnapshot(source, parsed)).toBe(true);
  });

  it("compares shared snapshot graphs without repeatedly expanding their paths", () => {
    let source: JsonValue = { value: 1 };
    for (let depth = 0; depth < 26; depth += 1)
      source = { left: source, right: source };
    const parsed = structuredClone(source);
    freezeJsonSnapshot(source);
    const ownKeys = Reflect.ownKeys;
    let inspections = 0;
    const observed = vi
      .spyOn(Reflect, "ownKeys")
      .mockImplementation((value) => {
        if (++inspections > 10_000)
          throw new Error("Shared JSON comparison exceeded inspection budget");
        return ownKeys(value);
      });
    let borrowed: boolean;
    try {
      borrowed = canBorrowParsedJsonSnapshot(source, parsed);
    } finally {
      observed.mockRestore();
    }
    expect(borrowed).toBe(true);
  });

  it("keeps the parsed result when a parser splits shared source nodes", () => {
    const shared = { value: 1 };
    const source = freezeJsonSnapshot({ left: shared, right: shared });
    expect(
      canBorrowParsedJsonSnapshot(source, {
        left: { value: 1 },
        right: { value: 1 },
      }),
    ).toBe(false);
  });

  it.each(["direct", "nested"])(
    "detects shared-node splits across a %s preserved subtree",
    (kind) => {
      const shared = { value: 1 };
      const source = freezeJsonSnapshot({
        preserved: kind === "direct" ? shared : { nested: shared },
        cloned: shared,
      });
      expect(
        canBorrowParsedJsonSnapshot(source, {
          preserved: source.preserved,
          cloned: { value: 1 },
        }),
      ).toBe(false);
      expect(canBorrowParsedJsonSnapshot(source, source)).toBe(true);
    },
  );

  it("keeps the parsed result when a parser merges distinct source nodes", () => {
    const source = freezeJsonSnapshot({
      left: { value: 1 },
      right: { value: 1 },
    });
    const shared = { value: 1 };
    expect(
      canBorrowParsedJsonSnapshot(source, { left: shared, right: shared }),
    ).toBe(false);
  });
});

it("keeps a parsed object even if it inherits the array prototype and copies all descriptors", () => {
  const source = freezeJsonSnapshot({ rows: [1, 2] });
  const rows: unknown = Object.create(Array.prototype, {
    0: { value: 1, enumerable: true },
    1: { value: 2, enumerable: true },
    length: { value: 2 },
  });
  expect(JSON.stringify(rows)).toBe('{"0":1,"1":2}');
  expect(canBorrowParsedJsonSnapshot(source, { rows })).toBe(false);
  expect(canBorrowParsedJsonSnapshot(source, { rows: [1, 2] })).toBe(true);
});
