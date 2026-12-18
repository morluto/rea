import { createHash } from "node:crypto";
import { fc, it } from "@fast-check/vitest";
import { completeSteps } from "../../tests/support/completeSteps.js";
import { describe, expect } from "vitest";
import { canonicalJsonDigestSteps } from "./canonicalJsonDigestSteps.js";
import {
  CanonicalDigestError,
  digestCanonicalValue,
} from "./canonicalDigest.js";
import { jsonValueSchema, type JsonValue } from "./jsonValue.js";

describe("cooperative canonical JSON digest", () => {
  it.prop([fc.array(fc.double({ noNaN: true, noDefaultInfinity: true }))])(
    "hashes finite numbers exactly as native JSON",
    (generated) => {
      const values = [
        -0,
        Number.MIN_VALUE,
        Number.MAX_VALUE,
        1e-6,
        1e-7,
        1e20,
        1e21,
        ...generated,
      ];
      const native = JSON.stringify(values);
      const expected = createHash("sha256").update(native).digest("hex");
      expect(digestCanonicalValue(values)).toBe(expected);
      const counted = { bytes: 0 };
      expect(completeSteps(canonicalJsonDigestSteps(values, counted))).toBe(
        expected,
      );
      expect(counted.bytes).toBe(Buffer.byteLength(native));
    },
  );

  const values: readonly JsonValue[] = [
    null,
    [true, false, 0, -0, 1e-7, 1e21, "\ud800", '𐀀\n"'],
    { z: null, a: { b: 2, a: 1 } },
    { a: 1, 𐀀: 2, "\uE000": 3 },
    { "10": "ten", "2": "two", "\uE000": 3, 𐀀: 2 },
    jsonValueSchema.parse(
      JSON.parse('{"__proto__":{"x":1},"constructor":2,"toJSON":"text"}'),
    ),
    { payload: `${"x".repeat(8191)}𐀀${"\n\ud800".repeat(20_000)}` },
    { [`${"x".repeat(8191)}𐀀${"\n".repeat(20_000)}`]: "value" },
    Object.fromEntries(
      Array.from({ length: 512 }, (_, index) => [
        `escaped\n"\\𐀀${"x".repeat(32)}${index}`,
        { repeated: index },
      ]),
    ),
  ];
  it.each(values.map((value) => ({ value })))(
    "preserves complete canonical meaning (%#)",
    ({ value }) => {
      expect(
        completeSteps(canonicalJsonDigestSteps(jsonValueSchema.parse(value))),
      ).toBe(digestCanonicalValue(value));
    },
  );

  it.each(values.map((value) => ({ value })))(
    "counts the exact UTF-8 bytes it hashes (%#)",
    ({ value }) => {
      const parsed = jsonValueSchema.parse(value);
      const counted = { bytes: 0 };
      expect(completeSteps(canonicalJsonDigestSteps(parsed, counted))).toBe(
        digestCanonicalValue(value),
      );
      expect(counted.bytes).toBe(Buffer.byteLength(JSON.stringify(parsed)));
    },
  );

  it.prop([fc.jsonValue()])(
    "counts native serialization bytes across JSON values",
    (value) => {
      const parsed = jsonValueSchema.parse(value);
      const counted = { bytes: 0 };
      completeSteps(canonicalJsonDigestSteps(parsed, counted));
      expect(counted.bytes).toBe(Buffer.byteLength(JSON.stringify(parsed)));
    },
  );

  it("reuses canonical order only for matching row keys", () => {
    const rows: JsonValue[] = [
      { z: 1, a: 2 },
      { z: 3, a: 4 },
      { z: 5, b: 6 },
      { a: 7, z: 8 },
    ];
    const text = '[{"a":2,"z":1},{"a":4,"z":3},{"b":6,"z":5},{"a":7,"z":8}]';
    const counted = { bytes: 0 };
    expect(completeSteps(canonicalJsonDigestSteps(rows, counted))).toBe(
      createHash("sha256").update(text).digest("hex"),
    );
    expect(counted.bytes).toBe(Buffer.byteLength(text));
  });

  it("supports repeated references without treating them as cycles", () => {
    const shared = { nested: ["value"] };
    const value = { a: shared, b: shared };
    expect(completeSteps(canonicalJsonDigestSteps(value))).toBe(
      digestCanonicalValue(value),
    );
  });

  it.prop([fc.jsonValue()])(
    "matches the existing digest across JSON values",
    (value) => {
      expect(
        completeSteps(canonicalJsonDigestSteps(jsonValueSchema.parse(value))),
      ).toBe(digestCanonicalValue(value));
    },
  );

  it("permits abandoning a large string before completing its digest", () => {
    const steps = canonicalJsonDigestSteps("𐀀".repeat(100_000));
    expect(steps.next().done).toBe(false);
    steps.return("abandoned");
    expect(steps.next().done).toBe(true);
  });

  it("continues object hashing when a pending property is omitted", () => {
    const value: { [key: string]: JsonValue } = {
      a: "x".repeat(32_768),
      b: 1,
      c: { retained: true },
    };
    const steps = canonicalJsonDigestSteps(value);
    expect(steps.next().done).toBe(false);
    delete value.b;
    expect(completeSteps(steps)).toBe(digestCanonicalValue(value));
  });

  it("rejects sparse arrays, nonfinite numbers and cycles", () => {
    const sparse: JsonValue[] = [];
    sparse.length = 2;
    const cycle: { [key: string]: JsonValue } = {};
    cycle.self = cycle;
    expect(() => completeSteps(canonicalJsonDigestSteps(sparse))).toThrow(
      "Canonical JSON digest requires dense JSON arrays",
    );
    for (const [value, code] of [
      [Number.NaN, "nan"],
      [cycle, "circular"],
    ] as const) {
      let failure: unknown;
      try {
        completeSteps(canonicalJsonDigestSteps(value));
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toBeInstanceOf(CanonicalDigestError);
      expect(failure).toMatchObject({ code });
    }
  });
});
