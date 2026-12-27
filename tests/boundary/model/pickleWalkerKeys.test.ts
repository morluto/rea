import { describe, expect, it } from "vitest";
import {
  PickleWalker,
  PickleWork,
  type PickleNode,
} from "../../../src/domain/pickle/PickleWalker.js";
import {
  MODEL_FORMAT,
  ModelReportBudget,
} from "../../../src/model/ModelFormat.js";

const walk = (...parts: Buffer[]): PickleNode => {
  const walker = new PickleWalker(
    { fileOffset: 0, member: null },
    new PickleWork(
      {
        max_pickle_opcodes: 10000,
        max_pickle_memo_entries: 10000,
      },
      MODEL_FORMAT,
      new ModelReportBudget(),
    ),
  );
  expect(walker.feed(Buffer.concat(parts), true)).toBe(true);
  return walker.result!;
};

const text = (line: string) => Buffer.from(`${line}\n`, "latin1");

const binfloat = (value: number) => {
  const bytes = Buffer.alloc(9);
  bytes[0] = 0x47;
  bytes.writeDoubleBE(value, 1);
  return bytes;
};

const dict = (...pairs: (readonly [Buffer, string])[]) =>
  walk(
    Buffer.from("(d"),
    ...pairs.flatMap(([key, value]) => [
      key,
      text(`V${value}`),
      Buffer.from("s"),
    ]),
    Buffer.from("."),
  );

const entries = (node: PickleNode) => {
  if (node.kind !== "dict")
    throw new Error(`Expected a dict, got ${node.kind}`);
  return node.entries.map(([key, value]) => [
    key,
    value.kind === "str" ? value.value : value.kind,
  ]);
};

describe("PickleWalker dictionary keys", () => {
  it.each([
    ["FLOAT", text("I1"), text("F1.0"), 1n],
    ["BINFLOAT", text("I1"), binfloat(1), 1n],
    ["negative zero BINFLOAT", text("I0"), binfloat(-0), 0n],
  ])(
    "keeps an integer key and replaces its value when an equal %s key follows",
    (_label, first, key, value) => {
      expect(entries(dict([first, "first"], [key, "second"]))).toEqual([
        [{ kind: "int", value }, "second"],
      ]);
    },
  );

  it("replaces a reused NaN key and keeps a distinct NaN key", () => {
    const result = entries(
      dict(
        [Buffer.concat([text("Fnan"), text("p0")]), "first"],
        [text("g0"), "replacement"],
        [binfloat(Number.NaN), "distinct"],
      ),
    );
    expect(result).toEqual([
      [{ kind: "float", value: Number.NaN }, "replacement"],
      [{ kind: "float", value: Number.NaN }, "distinct"],
    ]);
  });

  it("replaces equal float keys and keeps unequal and NaN float keys distinct", () => {
    const result = entries(
      dict(
        [text("F1.5"), "a"],
        [binfloat(1.5), "b"],
        [text("Finf"), "c"],
        [binfloat(Number.POSITIVE_INFINITY), "d"],
        [text("F2.5"), "e"],
        [text("Fnan"), "f"],
        [text("Fnan"), "g"],
      ),
    );
    expect(result.map(([, value]) => value)).toEqual(["b", "d", "e", "f", "g"]);
    expect(result.map(([key]) => key)).toEqual([
      { kind: "float", value: 1.5 },
      { kind: "float", value: Number.POSITIVE_INFINITY },
      { kind: "float", value: 2.5 },
      { kind: "float", value: Number.NaN },
      { kind: "float", value: Number.NaN },
    ]);
  });
});
