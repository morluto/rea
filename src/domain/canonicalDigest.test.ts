import { createHash } from "node:crypto";

import { fc, it } from "@fast-check/vitest";
import canonicalize from "canonicalize";
import { describe, expect, vi } from "vitest";

import {
  CanonicalDigestError,
  createCanonicalKeyEncoder,
  digestCanonicalValue,
  serializeCanonicalValue,
} from "./canonicalDigest.js";
import { JsonKeyEncoder } from "./jsonSerialization.js";

const strictDigest = (value: unknown): string => {
  const encoded = canonicalize(value);
  if (encoded === undefined) throw new TypeError("Unserializable fixture");
  return createHash("sha256").update(encoded).digest("hex");
};

describe("incremental canonical digest", () => {
  it("reuses encoded member keys across independent digests", () => {
    const value = {
      sharedAlpha: "one",
      sharedBeta: "two",
      sharedGamma: "three",
      sharedDelta: "four",
    };
    const digests: string[] = [];
    const serialized: (string | undefined)[] = [];
    let stringifyCalls = 0;
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      for (let index = 0; index < 50; index += 1) {
        digests.push(digestCanonicalValue(value));
        serialized.push(serializeCanonicalValue(value));
      }
      stringifyCalls = stringify.mock.calls.length;
    } finally {
      stringify.mockRestore();
    }
    expect(new Set(digests)).toEqual(new Set([strictDigest(value)]));
    expect(new Set(serialized)).toEqual(new Set([canonicalize(value)]));
    // Re-encoding the four member keys on every call would double the
    // stringify count from about 404 to about 800.
    expect(stringifyCalls).toBeLessThan(600);
  });

  it.prop([fc.jsonValue()])(
    "preserves canonicalize digests for JSON values",
    (value) => {
      expect(digestCanonicalValue(value)).toBe(strictDigest(value));
      expect(serializeCanonicalValue(value)).toBe(canonicalize(value));
    },
  );

  it("preserves Unicode ordering, escaping, numeric forms and non-JSON normalization", () => {
    const shared = { key: "value" };
    const sparse: unknown[] = [undefined, Symbol("omit"), () => undefined];
    sparse.length = 6;
    const fixtures: [unknown, string][] = [
      [
        { "\uE000": "BMP", "\u{10000}": "supplementary" },
        '{"𐀀":"supplementary","":"BMP"}',
      ],
      [{ "\ud800": "\udc00" }, '{"\\ud800":"\\udc00"}'],
      [
        {
          "€": "\ud800",
          "😀": "\udc00",
          "\r": '\n\t"\\',
          number: -0,
          exponent: 1e30,
        },
        '{"\\r":"\\n\\t\\"\\\\","exponent":1e+30,"number":0,"€":"\\ud800","😀":"\\udc00"}',
      ],
      [
        { omitted: undefined, symbol: Symbol("omit"), fn: () => undefined },
        '{"fn":undefined}',
      ],
      [sparse, "[null,null,,,,]"],
      [[shared, shared], '[{"key":"value"},{"key":"value"}]'],
      [new Date("2026-10-06T00:00:00Z"), '"2026-10-06T00:00:00.000Z"'],
      [{ toJSON: () => ({ b: 2, a: [1, null] }) }, '{"a":[1,null],"b":2}'],
      [{ nested: { toJSON: () => undefined } }, '{"nested":undefined}'],
    ];
    const keys = createCanonicalKeyEncoder();
    const ordinaryKeys = new JsonKeyEncoder();
    for (const [value, expected] of fixtures) {
      expect(serializeCanonicalValue(value)).toBe(expected);
      const digest = createHash("sha256").update(expected).digest("hex");
      expect(digestCanonicalValue(value)).toBe(digest);
      expect(digestCanonicalValue(value, "Fixture", keys)).toBe(digest);
      expect(digestCanonicalValue(value, "Fixture", ordinaryKeys)).toBe(digest);
    }
  });

  it("reuses ordering only for rows with matching keys", () => {
    const rows = [
      { z: 1, a: 2, "😀": { c: 1, a: 2, b: 3 } },
      { z: 3, a: 4, "😀": { c: 3, a: 2, b: 1 } },
      { a: 5, "😀": 6, z: 7 },
      { d: 8, a: 9, "": 10 },
      ...Array.from({ length: 2 }, () =>
        Object.fromEntries(
          Array.from({ length: 65 }, (_, key) => [`field${64 - key}`, key]),
        ),
      ),
    ];
    expect(serializeCanonicalValue(rows)).toBe(canonicalize(rows));
    expect(digestCanonicalValue(rows)).toBe(strictDigest(rows));
  });

  it("keeps a cached row layout independent of the caller's keys", () => {
    const encoder = createCanonicalKeyEncoder();
    const keys = ["z", "a", "b"];
    encoder.order(keys);
    keys.splice(0, keys.length, "y", "x", "w");

    const row = { y: 1, x: 2, w: 3 };
    expect(digestCanonicalValue(row, "Fixture", encoder)).toBe(
      strictDigest(row),
    );
  });

  it("does not retain oversized row layouts", () => {
    const encoder = createCanonicalKeyEncoder();
    const keys = ["x".repeat(16_384), "c", "b"];
    const first = encoder.order([...keys]);
    const second = encoder.order([...keys]);

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it("rejects unsupported roots, non-finite numbers, BigInt and ancestor cycles", () => {
    for (const value of [undefined, Symbol("root"), () => undefined])
      expect(() => digestCanonicalValue(value, "Fixture")).toThrow(
        "Fixture could not canonicalize data",
      );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const recursiveJson = { toJSON: (): unknown => recursiveJson };
    for (const [value, code] of [
      [Number.NaN, "nan"],
      [Number.POSITIVE_INFINITY, "infinity"],
      [Number.NEGATIVE_INFINITY, "infinity"],
      [cyclic, "circular"],
      [recursiveJson, "circular"],
    ] as const) {
      let failure: unknown;
      try {
        digestCanonicalValue(value);
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toBeInstanceOf(CanonicalDigestError);
      expect(failure).toMatchObject({ _tag: "CanonicalDigestError", code });
    }
    expect(() => digestCanonicalValue(1n)).toThrow(
      new TypeError("Do not know how to serialize a BigInt"),
    );
  });

  it("preserves UTF-8 digests around the buffered encoding boundary", () => {
    for (const length of [8179, 8180, 8181]) {
      const value = { value: "€".repeat(length) };
      expect(digestCanonicalValue(value)).toBe(strictDigest(value));
    }
  });

  it("preserves canonical bytes across large keys, repeated leaves and buffer flushes", () => {
    const manyKeys: Record<string, unknown> = {};
    for (let i = 0; i < 2000; i += 1) manyKeys[`k${i}`] = i;
    const value = {
      keys: manyKeys,
      rows: [
        { 'escaped"key': 1 },
        manyKeys,
        { ["k".repeat(9000)]: 2 },
        { 'escaped"key': 3 },
      ],
      payload: Array.from({ length: 64 }, () => "x".repeat(16_384)),
      tail: ["€", "😀", "x".repeat(9000)],
    };
    expect(digestCanonicalValue(value)).toBe(strictDigest(value));
    expect(serializeCanonicalValue(value)).toBe(canonicalize(value));
  });

  it("preserves canonicalize property access and toJSON cycle behavior", () => {
    const createAccessor = () => {
      let reads = 0;
      return {
        get value() {
          reads += 1;
          return reads;
        },
      };
    };
    expect(digestCanonicalValue(createAccessor())).toBe(
      createHash("sha256").update('{"value":3}').digest("hex"),
    );
    const shared = { toJSON: () => ({ answer: 42 }) };
    expect(digestCanonicalValue([shared, shared])).toBe(
      strictDigest([shared, shared]),
    );
  });
});
