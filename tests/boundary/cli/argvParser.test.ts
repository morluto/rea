import { z } from "zod";
import { describe, expect, it } from "vitest";

import { parseCliArgv } from "../../../src/cli/argvParser.js";
import { cliJsonText } from "../../../src/cli/cliJsonOption.js";
import { cliDecimalField } from "../../../src/cli/options.js";

const schemas = {
  args: z.object({ path: z.string(), rest: z.array(z.string()).optional() }),
  options: z.object({
    blockSize: z.number().default(4096),
    global: z.boolean().default(true),
    yes: z.boolean().optional(),
    column: z.array(z.string()).optional(),
    mode: z.enum(["a", "b"]).optional(),
  }),
  alias: { yes: "y", mode: "m" },
};

const bound = (
  argv: readonly string[],
  selected: Parameters<typeof parseCliArgv>[1] = schemas,
) => {
  const result = parseCliArgv(argv, selected);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const failure = (
  argv: readonly string[],
  selected: Parameters<typeof parseCliArgv>[1] = schemas,
) => {
  const result = parseCliArgv(argv, selected);
  if (result.ok) throw new Error("parse succeeded");
  return result.error;
};

describe("parseCliArgv", () => {
  it("preserves option values and treats only a bare -- as the terminator", () => {
    expect(
      bound([
        "--column",
        "--",
        "--block-size",
        "512",
        "--",
        "-y",
        "--",
        "--help",
      ]),
    ).toEqual({
      args: { path: "-y", rest: ["--", "--help"] },
      options: { blockSize: 512, global: true, column: ["--"] },
    });
    expect(bound(["file", "--"]).args).toEqual({ path: "file" });
  });

  it("binds kebab-case spellings, values and negations", () => {
    expect(
      bound([
        "file",
        "--block-size",
        "256",
        "--no-global",
        "--column=a",
        "--column",
        "b",
        "x",
        "y",
      ]),
    ).toEqual({
      args: { path: "file", rest: ["x", "y"] },
      options: { blockSize: 256, global: false, column: ["a", "b"] },
    });
    expect(bound(["file", "--block-size=512", "--global"]).options).toEqual({
      blockSize: 512,
      global: true,
    });
  });

  it("accepts only true and false as inline boolean values", () => {
    expect(bound(["file", "--yes=true", "--global=false"]).options).toEqual({
      blockSize: 4096,
      global: false,
      yes: true,
    });
    for (const literal of ["yes", "1", "TRUE", ""])
      expect(failure(["file", `--yes=${literal}`])).toMatchObject({
        kind: "validation",
        fieldErrors: [{ path: "yes", expected: "boolean" }],
      });
    expect(failure(["file", "--block-size="])).toMatchObject({
      kind: "validation",
      fieldErrors: [{ path: "blockSize", expected: "number" }],
    });
  });

  it.each([
    ["--no-block-size", "--block-size=8", "blockSize"],
    ["--no-column", "--column=a", "column"],
    ["--no-mode", "-m", "mode"],
  ])("keeps the invalid negation %s when repeated", (flag, next, path) => {
    const repeat = next === "-m" ? [next, "a"] : [next];
    expect(failure(["file", flag, ...repeat])).toEqual(failure(["file", flag]));
    expect(failure(["file", flag])).toMatchObject({
      kind: "validation",
      fieldErrors: [{ path }],
    });
  });

  it("keeps an invalid enum literal across long and short repeats", () => {
    const invalid = failure(["file", "--mode=unknown"]);
    expect(failure(["file", "--mode=unknown", "-m", "a"])).toEqual(invalid);
    expect(failure(["file", "-m", "unknown", "--mode=b"])).toEqual(invalid);
    expect(bound(["file", "--mode=a", "-m", "b"]).options.mode).toBe("b");
  });

  it("allows a later value when the schema accepts false", () => {
    const options = z.object({ mode: z.union([z.literal(false), z.string()]) });
    expect(bound(["--no-mode", "--mode=a"], { options }).options).toEqual({
      mode: "a",
    });
  });

  it("keeps a rejected boolean or number literal when a later occurrence is valid", () => {
    const rejectedBoolean = {
      kind: "validation",
      fieldErrors: [{ path: "yes", code: "invalid_type", expected: "boolean" }],
    };
    expect(failure(["file", "--yes=1", "--yes"])).toMatchObject(
      rejectedBoolean,
    );
    expect(failure(["file", "--yes=1", "--yes=true"])).toMatchObject(
      rejectedBoolean,
    );
    expect(failure(["file", "--yes=1", "-y"])).toMatchObject(rejectedBoolean);
    expect(failure(["file", "--global=no", "--no-global"])).toMatchObject({
      kind: "validation",
      fieldErrors: [
        { path: "global", code: "invalid_type", expected: "boolean" },
      ],
    });
    expect(
      failure(["file", "--block-size=abc", "--block-size=8"]),
    ).toMatchObject({
      kind: "validation",
      fieldErrors: [
        {
          path: "blockSize",
          code: "invalid_type",
          expected: "number",
          received: "NaN",
        },
      ],
    });
    expect(bound(["file", "--yes=false", "--yes"]).options.yes).toBe(true);
    expect(bound(["file", "--yes=true", "--yes=false"]).options.yes).toBe(
      false,
    );
    expect(
      bound(["file", "--block-size=8", "--block-size=16"]).options.blockSize,
    ).toBe(16);

    const counted = {
      options: z.object({
        verbosity: z.number().default(0).meta({ count: true }),
      }),
      alias: { verbosity: "v" },
    };
    expect(failure(["--verbosity=no", "-v"], counted)).toMatchObject({
      kind: "validation",
      fieldErrors: [
        { path: "verbosity", code: "invalid_type", expected: "number" },
      ],
    });
    expect(bound(["-vv"], counted).options).toEqual({ verbosity: 2 });

    const decimal = {
      options: z.object({
        limit: cliDecimalField(z.number().int().nonnegative().optional()),
      }),
    };
    expect(failure(["--limit=no", "--limit=4"], decimal)).toMatchObject({
      kind: "validation",
      fieldErrors: [{ path: "limit", code: "invalid_union" }],
    });
    expect(bound(["--limit=4", "--limit=8"], decimal).options).toEqual({
      limit: 8,
    });

    const widths = {
      options: z.object({
        bits: cliDecimalField(z.literal([4, 8, 16, 32, 64]).optional()),
      }),
    };
    expect(failure(["--bits=17", "--bits=16"], widths)).toMatchObject({
      kind: "validation",
      fieldErrors: [{ path: "bits", code: "invalid_union" }],
    });
    expect(bound(["--bits=8", "--bits=16"], widths).options).toEqual({
      bits: 16,
    });
  });

  it.each(["0x10", "1e3", "-1", "4.0", "abc"])(
    "names the decimal rule when a decimal option is given %j",
    (value) => {
      const decimal = {
        options: z.object({
          limit: cliDecimalField(z.number().int().nonnegative().optional()),
        }),
      };
      expect(failure([`--limit=${value}`], decimal)).toMatchObject({
        kind: "validation",
        message: "Expected a decimal integer",
        fieldErrors: [
          {
            code: "invalid_union",
            path: "limit",
            message: "Expected a decimal integer",
          },
        ],
      });
    },
  );

  it.each([
    [["file", "--blockSize", "512"], "--blockSize", "--block-size"],
    [["file", "--blockSize=512"], "--blockSize", "--block-size"],
    [["file", "--no-blockSize"], "--no-blockSize", "--no-block-size"],
  ])(
    "refuses the schema key spelling %j and names the documented flag",
    (argv, flag, documented) => {
      expect(failure(argv)).toEqual({
        kind: "flag_spelling",
        message: `Unknown flag: ${flag}. Did you mean ${documented}?`,
        flag,
        documented,
      });
    },
  );

  it("binds canonical and legacy flags to the same option", () => {
    const selected = {
      options: z.object({
        rule_paths: z.array(z.string()),
        all_matches: z.boolean(),
        evidence_output: z.string(),
      }),
    };
    expect(
      bound(
        [
          "--rule-paths",
          "first",
          "--rule_paths=second",
          "--all_matches",
          "--no-all-matches",
          "--evidence_output",
          "bundle.json",
        ],
        selected,
      ).options,
    ).toEqual({
      rule_paths: ["first", "second"],
      all_matches: false,
      evidence_output: "bundle.json",
    });
  });

  it("suggests the declared flag when a caller swaps separators", () => {
    expect(failure(["file", "--block_size=256"])).toMatchObject({
      kind: "flag_spelling",
      documented: "--block-size",
    });
  });

  it.each([
    [["--evidence-output", "bundle.json"]],
    [["--evidenceOutput", "bundle.json"]],
    [["--evidenceOutput=bundle.json"]],
  ])("suggests the documented Evidence output flag for %j", (argv) => {
    const options = z.object({ evidence_output: z.string() });
    expect(failure(argv, { options })).toMatchObject({
      kind: "flag_spelling",
      documented: "--evidence_output",
    });
  });

  it("stacks short aliases when all but the last are booleans", () => {
    expect(bound(["file", "-ym", "a"]).options).toMatchObject({
      yes: true,
      mode: "a",
    });
    expect(failure(["file", "-my"])).toEqual({
      kind: "parse",
      message: "Non-boolean flag -m must be last in a stacked alias",
    });
  });

  it.each([
    [["file", "--nope"], "Unknown flag: --nope"],
    [["file", "--nope=1"], "Unknown flag: --nope"],
    [["file", "--no-nope"], "Unknown flag: --no-nope"],
    [["file", "--no-blockSize=1"], "Unknown flag: --no-blockSize=1"],
    [["file", "-z"], "Unknown flag: -z"],
    [["file", "--block-size"], "Missing value for flag: --block-size"],
    [["file", "-m"], "Missing value for flag: -m"],
  ])("refuses %j with the message REA prints", (argv, message) => {
    expect(failure(argv)).toEqual({ kind: "parse", message });
  });

  it("reports schema failures as field errors", () => {
    expect(failure(["--block-size", "abc", "--mode", "c"])).toMatchObject({
      kind: "validation",
      message: "Invalid input: expected string, received undefined",
      fieldErrors: [
        {
          code: "invalid_type",
          missing: true,
          path: "path",
          expected: "string",
          received: "",
          message: "Invalid input: expected string, received undefined",
        },
      ],
    });
    expect(
      failure(["file", "--block-size", "abc", "--mode", "c"]),
    ).toMatchObject({
      kind: "validation",
      message:
        'Invalid input: expected number, received NaN; Invalid option: expected one of "a"|"b"',
      fieldErrors: [
        {
          code: "invalid_type",
          missing: false,
          path: "blockSize",
          expected: "number",
          received: "NaN",
          message: "Invalid input: expected number, received NaN",
        },
        {
          code: "invalid_value",
          missing: false,
          path: "mode",
          expected: "",
          received: "",
          message: 'Invalid option: expected one of "a"|"b"',
        },
      ],
    });
  });

  it("distinguishes supplied and omitted fields inside decoded JSON options", () => {
    const rows = z.array(z.object({ count: z.int().positive() }));
    const selected = {
      options: z.object({
        rows: cliJsonText("Supply JSON", rows).describe("Selected rows"),
      }),
    };
    expect(z.toJSONSchema(selected.options)).toEqual(
      z.toJSONSchema(z.object({ rows: rows.describe("Selected rows") })),
    );
    const invalid = failure(
      ["--rows", '[{"count":0},{},{"count":null}]'],
      selected,
    );
    expect(invalid).toMatchObject({
      kind: "validation",
      fieldErrors: [
        { path: "rows.0.count", code: "too_small", missing: false },
        { path: "rows.1.count", code: "invalid_type", missing: true },
        { path: "rows.2.count", code: "invalid_type", missing: false },
      ],
    });
    expect(failure(["--rows", "{"], selected)).toMatchObject({
      fieldErrors: [{ path: "rows", missing: false, message: "Supply JSON" }],
    });
    expect(bound(["--rows", '[{"count":1}]'], selected).options).toEqual({
      rows: [{ count: 1 }],
    });
  });

  it("adds one per occurrence of a count option, stacked or spelled out", () => {
    const counted = {
      options: z.object({
        verbosity: z.number().default(0).meta({ count: true }),
        yes: z.boolean().optional(),
      }),
      alias: { verbosity: "v", yes: "y" },
    };
    expect(bound(["-vyv", "--verbosity"], counted).options).toEqual({
      verbosity: 3,
      yes: true,
    });
    expect(bound(["--verbosity=2", "-v"], counted).options).toEqual({
      verbosity: 3,
    });
    expect(bound(["--verbosity=2", "-vv"], counted).options).toEqual({
      verbosity: 4,
    });
    expect(
      bound(["--verbosity", "--verbosity=5", "-v"], counted).options,
    ).toEqual({ verbosity: 6 });
  });

  it.each([
    ["firmware.bin", "--", "\\"],
    ["firmware.bin", "\\", "--yes"],
    ["firmware.bin", "\\", "--column", "\\"],
  ])(
    "keeps literal or nonfinal backslashes out of continuation advice %#",
    (...args) => {
      const onePath = {
        args: z.object({ path: z.string() }),
        options: schemas.options,
      };
      expect(failure(args, onePath)).toEqual({
        kind: "surplus",
        message: 'Unexpected positional arguments: "\\\\".',
      });
    },
  );

  it("keeps a backslash as a declared path or variadic value", () => {
    expect(
      bound(["\\"], { args: z.object({ path: z.string() }) }).args,
    ).toEqual({ path: "\\" });
    expect(bound(["firmware.bin", "\\"]).args).toEqual({
      path: "firmware.bin",
      rest: ["\\"],
    });
  });

  it("explains a command that was split with a backslash", () => {
    const onePath = { args: z.object({ path: z.string() }) };
    const split = failure(["firmware.bin", "\\"], onePath);
    expect(split.message).toContain("Rewrite your command in one line");
    const nosplit = failure(["firmware.bin", "extra"], onePath);
    expect(nosplit.message).not.toContain("Rewrite your command in one line");
  });
});
