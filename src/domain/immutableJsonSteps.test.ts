import { describe, expect, it, vi } from "vitest";
import { completeSteps } from "../../tests/support/completeSteps.js";
import {
  freezeOwnedJsonSnapshotSteps,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "./immutableJson.js";
import { proxySnapshotFixture } from "./immutableJson.fixture.js";
import { jsonValueValidationIssue, type JsonValue } from "./jsonValue.js";

describe("cooperative owned snapshot sealing", () => {
  it("yields before scanning every descriptor of a wide array", () => {
    const values = Array.from({ length: 20_000 }, (_, index) => index);
    const steps = freezeOwnedJsonSnapshotSteps(values);
    const inspect = vi.spyOn(Object, "getOwnPropertyDescriptor");
    let inspected: number;
    try {
      const first = steps.next();
      inspected = inspect.mock.calls.filter(
        ([target]) => target === values,
      ).length;
      expect(first.done).toBe(false);
    } finally {
      inspect.mockRestore();
    }
    expect(inspected).toBeLessThan(values.length);
    expect(Object.isFrozen(values)).toBe(true);
    expect(isImmutableJsonSnapshot(values)).toBe(false);
    expect(completeSteps(steps)).toBe(values);
    expect(isImmutableJsonSnapshot(values)).toBe(true);
  });

  it("rejects a deferred invalid scalar without registering the root", () => {
    const values = Array.from({ length: 20_000 }, (_, index) => index);
    values[0] = Number.NaN;
    const steps = freezeOwnedJsonSnapshotSteps(values);
    expect(steps.next().done).toBe(false);
    expect(() => completeSteps(steps)).toThrow(
      "Immutable JSON snapshots require JSON values",
    );
    expect(isImmutableJsonSnapshot(values)).toBe(false);
  });

  it("locks reachable edges before yielding and authenticates only completion", () => {
    const deferred: { [key: string]: JsonValue } = { value: 1 };
    const value = {
      deferred,
      many: Array.from({ length: 10_000 }, () => ({ value: 1 })),
    };
    const steps = freezeOwnedJsonSnapshotSteps(value);
    expect(steps.next().done).toBe(false);
    expect(Object.isFrozen(value)).toBe(true);
    expect(isImmutableJsonSnapshot(value)).toBe(false);
    expect(immutableJsonSnapshotMember(value, "deferred")).toBeUndefined();
    expect(Object.isFrozen(deferred)).toBe(false);
    const introduced = { value: 2 };
    deferred.child = introduced;
    expect(completeSteps(steps)).toBe(value);
    expect(Object.isFrozen(introduced)).toBe(true);
    expect(isImmutableJsonSnapshot(value)).toBe(true);
    expect(jsonValueValidationIssue(value)).toBeUndefined();
  });

  it("never authenticates abandoned or invalid provisional roots", () => {
    const deferred: { [key: string]: JsonValue } = { value: 1 };
    const value = {
      deferred,
      many: Array.from({ length: 10_000 }, () => ({ value: 1 })),
    };
    const steps = freezeOwnedJsonSnapshotSteps(value);
    expect(steps.next().done).toBe(false);
    expect(Object.isFrozen(deferred)).toBe(false);
    deferred.value = Number.NaN;
    expect(() => completeSteps(steps)).toThrow(
      "Immutable JSON snapshots require JSON values",
    );
    expect(isImmutableJsonSnapshot(value)).toBe(false);
    const cancelled = {
      values: Array.from({ length: 10_000 }, () => ({ value: 1 })),
    };
    const interrupted = freezeOwnedJsonSnapshotSteps(cancelled);
    expect(interrupted.next().done).toBe(false);
    interrupted.return(cancelled);
    expect(isImmutableJsonSnapshot(cancelled)).toBe(false);
    expect(immutableJsonSnapshotMember(cancelled, "values")).toBeUndefined();
  });

  it("preserves aliases and rejects accessors, sparse values and cycles", () => {
    const shared = { value: 1 };
    const value = { a: shared, b: shared };
    completeSteps(freezeOwnedJsonSnapshotSteps(value));
    expect(Object.isFrozen(shared)).toBe(true);
    const sparse: JsonValue[] = [];
    sparse.length = 2;
    sparse[1] = 1;
    Object.defineProperty(sparse, "extra", { value: 2 });
    const cycle: { [key: string]: JsonValue } = {};
    cycle.self = cycle;
    let accessed = false;
    const accessor = {
      get value() {
        accessed = true;
        return 1;
      },
    };
    for (const [malformed, refusal] of [
      [sparse, "Immutable JSON snapshots cannot contain sparse arrays"],
      [cycle, "Immutable JSON snapshots cannot contain circular references"],
      [accessor, "Immutable JSON snapshots cannot contain accessors"],
    ] as const) {
      expect(() =>
        completeSteps(freezeOwnedJsonSnapshotSteps(malformed)),
      ).toThrow(refusal);
      expect(isImmutableJsonSnapshot(malformed)).toBe(false);
    }
    expect(accessed).toBe(false);
  });

  it("does not cache validation of a caller's shallow freeze", () => {
    const value = Object.freeze({ child: { value: 1 } });
    expect(jsonValueValidationIssue(value)).toBeUndefined();
    value.child.value = Number.NaN;
    expect(jsonValueValidationIssue(value)).toBe("JSON numbers must be finite");
  });

  it("never authenticates roots containing proxies or invokes their traps", () => {
    const { proxy, reflected } = proxySnapshotFixture();
    const root = { child: proxy };
    for (const input of [proxy, root]) {
      expect(() => completeSteps(freezeOwnedJsonSnapshotSteps(input))).toThrow(
        "proxies",
      );
      expect(isImmutableJsonSnapshot(input)).toBe(false);
      expect(immutableJsonSnapshotMember(input, "child")).toBeUndefined();
    }
    expect(reflected()).toBe(false);
  });
});
