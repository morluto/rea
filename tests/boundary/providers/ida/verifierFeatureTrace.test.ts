import { describe, expect, it } from "vitest";
import {
  assertFeatureTrace,
  findMappedNonFunction,
} from "../../../../scripts/lib/ida-feature-trace.mjs";

const procedure = { address: "0x1000", name: "main" };

const containing = (found: boolean) =>
  found
    ? {
        query_address: "0x1004",
        found: true,
        procedure: { address: "0x1000", name: "main" },
      }
    : {
        query_address: "0x3010",
        found: false,
        procedure: null,
        reason: "not_in_procedure",
      };

const trace = (
  matches: readonly { type: string; address: string }[],
  references: readonly {
    target_address: string;
    containing_procedure: unknown;
  }[],
) => ({
  query: "main",
  search_mode: "literal",
  matches,
  references,
  truncated: false,
  residual_unknowns: [],
});

const SELECTED = { type: "procedure", address: "0x1000" };
const SUBSTRING = { type: "procedure", address: "0x2000" };
const STRING = { type: "string", address: "0x3000" };

describe("the real IDA lane's feature trace assertions", () => {
  it("accepts references to every matched address, whoever contains the source", () => {
    expect(() =>
      assertFeatureTrace(
        trace(
          [SELECTED, SUBSTRING, STRING],
          [
            {
              target_address: "0x1000",
              containing_procedure: containing(false),
            },
            // A substring match such as main_helper, referenced from code.
            {
              target_address: "0x2000",
              containing_procedure: containing(true),
            },
            // A string containing the query, referenced from data outside functions.
            {
              target_address: "0x3000",
              containing_procedure: containing(false),
            },
          ],
        ),
        procedure,
      ),
    ).not.toThrow();
  });

  it("rejects a reference whose target is not one of the matches", () => {
    expect(() =>
      assertFeatureTrace(
        trace(
          [SELECTED],
          [
            {
              target_address: "0x9999",
              containing_procedure: containing(true),
            },
          ],
        ),
        procedure,
      ),
    ).toThrow("A reference targets 0x9999, which is not a match.");
  });

  it("rejects a trace without the selected procedure's match", () => {
    expect(() => assertFeatureTrace(trace([STRING], []), procedure)).toThrow(
      "The trace omitted the selected procedure's match.",
    );
  });

  it("rejects a containment answer that is neither found nor a known reason", () => {
    expect(() =>
      assertFeatureTrace(
        trace(
          [SELECTED],
          [
            {
              target_address: "0x1000",
              containing_procedure: {
                query_address: "0x1004",
                found: false,
                procedure: null,
                reason: "unknown",
              },
            },
          ],
        ),
        procedure,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "ERR_ASSERTION",
        message: expect.stringContaining(
          "NEGATIVE_REASONS.has(containing.reason)",
        ),
      }),
    );
  });

  it("rejects a trace that does not say whether it was truncated", () => {
    expect(() =>
      assertFeatureTrace(
        { ...trace([SELECTED], []), truncated: undefined },
        procedure,
      ),
    ).toThrow(
      expect.objectContaining({
        operator: "strictEqual",
        actual: "undefined",
        expected: "boolean",
      }),
    );
  });
});

describe("the real IDA lane's mapped non-function probe", () => {
  const inFunction = {
    query_address: "0x1100",
    found: true,
    procedure: { address: "0x1000", name: "main" },
  };
  const data = {
    query_address: "0x3000",
    found: false,
    procedure: null,
    reason: "not_in_procedure",
  };
  const resolver =
    (answers: Readonly<Record<string, unknown>>, asked: string[] = []) =>
    async (address: string) => {
      asked.push(address);
      return answers[address];
    };

  it("skips inline data and stops at the first qualifying string", async () => {
    const asked: string[] = [];
    await expect(
      findMappedNonFunction(
        [{ address: "0x1100" }, { address: "0x3000" }, { address: "0x3100" }],
        resolver(
          { "0x1100": inFunction, "0x3000": data, "0x3100": data },
          asked,
        ),
      ),
    ).resolves.toBe("0x3000");
    expect(asked).toEqual(["0x1100", "0x3000"]);
  });

  it("reports no qualifying string when every string is inside a function", async () => {
    await expect(
      findMappedNonFunction(
        [{ address: "0x1100" }, { address: "0x1200" }],
        resolver({ "0x1100": inFunction, "0x1200": inFunction }),
      ),
    ).resolves.toBeUndefined();
  });

  it("reports no qualifying string when the target has no strings", async () => {
    await expect(
      findMappedNonFunction([], resolver({})),
    ).resolves.toBeUndefined();
  });

  it("rejects a listed string that resolves as unmapped, since IDA cannot list an unmapped address", async () => {
    await expect(
      findMappedNonFunction(
        [{ address: "0x4000" }, { address: "0x3000" }],
        resolver({
          "0x4000": { ...data, reason: "outside_segments" },
          "0x3000": data,
        }),
      ),
    ).rejects.toThrow(
      "The listed string at 0x4000 resolved as outside_segments.",
    );
  });
});
