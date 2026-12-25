import { describe, expect, it } from "vitest";
import {
  PickleWalker,
  PickleWork,
} from "../../../src/domain/pickle/PickleWalker.js";
import {
  MODEL_FORMAT,
  ModelReportBudget,
} from "../../../src/model/ModelFormat.js";

const walker = () =>
  new PickleWalker(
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

const walk = (bytes: string) => {
  const target = walker();
  expect(target.feed(Buffer.from(bytes, "latin1"), true)).toBe(true);
  return target;
};

describe("PickleWalker STOP with an open MARK", () => {
  it.each([
    ["(K\x01.", 1n, 0],
    ["\x80\x02(K\x01K\x02.", 2n, 1],
    ["K\x07(K\x01.", 1n, 1],
    ["((K\x01.", 1n, 0],
  ])(
    "returns the top value above the mark for %j",
    (bytes, value, trailing) => {
      const target = walk(bytes);
      expect(target.result).toEqual({ kind: "int", value });
      expect(target.trailingValues).toBe(trailing);
    },
  );

  it("keeps a REDUCE hidden behind a leading MARK", () => {
    const target = walk("(cos\nsystem\n(Vid\ntR.");
    expect(target.result).toMatchObject({
      kind: "call",
      callable: { kind: "global", name: "os.system" },
      args: { kind: "tuple", items: [{ kind: "str", value: "id" }] },
    });
    expect(target.references.map(({ opcode, name }) => [opcode, name])).toEqual(
      [
        ["GLOBAL", "os.system"],
        ["REDUCE", "os.system"],
      ],
    );
  });

  it("rejects a STOP with nothing above the open MARK", () => {
    expect(() => walker().feed(Buffer.from("(.", "latin1"), true)).toThrow(
      "Pickle opcode pops from an empty stack",
    );
  });
});
