import { describe, expect, it } from "vitest";

import {
  YARA_X_RECORDINGS,
  type YaraXRecording,
} from "../../tests/fixtures/yara/yaraXRecordings.js";
import {
  parseYaraXDiagnostics,
  YARA_X_PRINTED_MATCH_BYTES,
  yaraXCompileErrorKind,
  yaraXMatchLength,
  YaraXMatchOutputParser,
} from "./YaraXOutput.js";

const parse = (stdout: string, target: string, maxListed = 100, chunk = 0) => {
  const parser = new YaraXMatchOutputParser(target, maxListed);
  const bytes = Buffer.from(stdout, "utf8");
  if (chunk === 0) parser.push(bytes);
  else
    for (let offset = 0; offset < bytes.length; offset += chunk)
      parser.push(bytes.subarray(offset, offset + chunk));
  return parser.finish();
};

const parseRecording = (recording: YaraXRecording, maxListed = 100) =>
  parse(recording.stdout, recording.target, maxListed);

describe("YaraXMatchOutputParser on recorded yr output", () => {
  it("reads rules, every meta type, tags and pattern matches", () => {
    const parsed = parseRecording(YARA_X_RECORDINGS.matches);
    expect(parsed).toEqual({
      ok: true,
      value: {
        matches: [
          {
            rule: "Hello",
            tags: ["tag1", "tag2"],
            meta: [
              {
                identifier: "author",
                type: "string",
                value: 'me "quoted" \\ back',
              },
              { identifier: "num", type: "integer", value: -42 },
              { identifier: "big", type: "integer", value: "9007199254740993" },
              { identifier: "flag", type: "boolean", value: true },
              { identifier: "nflag", type: "boolean", value: false },
              { identifier: "utf", type: "string", value: "héllo" },
              { identifier: "esc", type: "bytes", value: "6109620a6301ff" },
              { identifier: "f", type: "float", value: 3.5 },
            ],
            string_match_count: 5,
            strings: [
              { identifier: "$a", file_offset: 0, length: 5, data: "hello" },
              { identifier: "$a", file_offset: 23, length: 5, data: "hello" },
              {
                identifier: "$h",
                file_offset: 11,
                length: 3,
                data: "\\x00\\x01\\xff",
              },
              { identifier: "$r", file_offset: 6, length: 5, data: "world" },
              { identifier: "$", file_offset: 14, length: 4, data: "anon" },
            ],
          },
          {
            rule: "NoMeta",
            tags: [],
            meta: [],
            string_match_count: 1,
            strings: [
              { identifier: "$x", file_offset: 19, length: 3, data: "xyz" },
            ],
          },
          {
            rule: "NoStrings",
            tags: [],
            meta: [],
            string_match_count: 0,
            strings: [],
          },
        ],
        stringMatches: 6,
        listedStringMatches: 6,
      },
    });
  });

  it("gives the same result for any chunking, including inside a UTF-8 character", () => {
    const { stdout, target } = YARA_X_RECORDINGS.matches;
    const whole = parse(stdout, target);
    for (const chunk of [1, 2, 3, 7, 64])
      expect(parse(stdout, target, 100, chunk)).toEqual(whole);
  });

  it("recovers the length of a match yr shortened, and of one it did not", () => {
    const parsed = parseRecording(YARA_X_RECORDINGS.long);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [long, exact, ...ones] = parsed.value.matches[0]!.strings;
    expect(long).toMatchObject({
      identifier: "$l",
      file_offset: 0,
      length: 513,
    });
    expect(long!.data).toBe(`${"A".repeat(512)} ... 1 more bytes`);
    expect(exact).toEqual({
      identifier: "$m",
      file_offset: 514,
      length: 512,
      data: "B".repeat(512),
    });
    expect(ones).toHaveLength(20);
    expect(ones.every(({ length }) => length === 1)).toBe(true);
  });

  it("decodes every escape_ascii form to one byte and ignores xor details", () => {
    const parsed = parseRecording(YARA_X_RECORDINGS.escapes);
    expect(parsed.ok && parsed.value.matches[0]!.strings).toEqual([
      {
        identifier: "$h",
        file_offset: 0,
        length: 11,
        data: "\\t\\n\\r\\\\\\'\\\"\\x00\\x7f\\x80\\xffA",
      },
      { identifier: "$x", file_offset: 12, length: 6, data: "qgapgv" },
    ]);
  });

  it("lists up to maxListed matches and counts the rest", () => {
    const parsed = parseRecording(YARA_X_RECORDINGS.long, 5);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.stringMatches).toBe(22);
    expect(parsed.value.listedStringMatches).toBe(5);
    expect(parsed.value.matches[0]!.string_match_count).toBe(22);
    expect(parsed.value.matches[0]!.strings).toHaveLength(5);
  });

  it("reads empty stdout as a scan in which no rule matched", () => {
    expect(parse("", "/snapshot/x.bin")).toEqual({
      ok: true,
      value: { matches: [], stringMatches: 0, listedStringMatches: 0 },
    });
  });
});

describe("YaraXMatchOutputParser refuses output outside yr's record form", () => {
  const TARGET = "/snapshot/t.bin";
  const record = (rules: unknown, path = TARGET) =>
    `${JSON.stringify({ path, rules })}\n`;
  const rule = (fields: Record<string, unknown> = {}) => ({
    identifier: "R",
    meta: [],
    tags: [],
    strings: [{ identifier: "$a", offset: 0, match: "a" }],
    ...fields,
  });
  const reason = (stdout: string) => {
    const parsed = parse(stdout, TARGET);
    return parsed.ok ? undefined : parsed.error;
  };

  it.each([
    [
      "another path",
      record([rule()], "/snapshot/other.bin"),
      "record does not name the scanned file",
    ],
    [
      "an unknown record field",
      `{"path":"${TARGET}","rules":[],"x":1}\n`,
      'unknown record field "x"',
    ],
    ["a missing rules list", `{"path":"${TARGET}"}\n`, "record has no rules"],
    [
      "an unknown rule field",
      record([rule({ namespace: "rea" })]),
      'unknown rule field "namespace"',
    ],
    [
      "a rule without strings",
      record([{ identifier: "R", meta: [], tags: [] }]),
      "rule lacks identifier, meta, tags or strings",
    ],
    [
      "an unknown pattern field",
      record([
        rule({
          strings: [{ identifier: "$a", offset: 0, match: "a", length: 1 }],
        }),
      ]),
      'unknown pattern match field "length"',
    ],
    [
      "an unsafe offset",
      record([
        rule({ strings: [{ identifier: "$a", offset: 0, match: "a" }] }),
      ]).replace('"offset":0', '"offset":9007199254740993'),
      "pattern match offset exceeds the safe range",
    ],
    [
      "a negative offset",
      record([
        rule({ strings: [{ identifier: "$a", offset: -1, match: "a" }] }),
      ]),
      "pattern match offset is not a non-negative integer",
    ],
    [
      "an unknown escape",
      record([
        rule({ strings: [{ identifier: "$a", offset: 0, match: "\\q" }] }),
      ]),
      "unknown escape \\q in match data",
    ],
    [
      "a raw quote",
      record([
        rule({ strings: [{ identifier: "$a", offset: 0, match: '"' }] }),
      ]),
      "match data holds a character escape_ascii escapes",
    ],
    [
      "a meta value that is not a pair",
      record([rule({ meta: [["a"]] })]),
      "meta entry is not a pair",
    ],
    [
      "a meta byte above 255",
      record([rule({ meta: [["a", [256]]] })]),
      "invalid value of meta a",
    ],
    [
      "two records for one file",
      record([rule()]) + record([rule()]),
      "more than one record for the scanned file",
    ],
    [
      "a meta value nested past yr's depth",
      record([rule({ meta: [["a", [[1]]]] })]),
      "a record nests deeper than yr writes",
    ],
    [
      "text that is not JSON",
      "R /snapshot/t.bin\n",
      "stdout is not a sequence of JSON records",
    ],
  ])("%s", (_name, stdout, expected) => {
    expect(reason(stdout)?.reason).toBe(expected);
  });

  it("refuses output that ends inside a record", () => {
    const whole = record([rule()]);
    expect(reason(whole.slice(0, -10))?.reason).toBe(
      "stdout ended inside a record",
    );
  });

  it("refuses data longer than the printed limit without yr's suffix", () => {
    const long = "A".repeat(YARA_X_PRINTED_MATCH_BYTES + 1);
    expect(
      reason(
        record([
          rule({ strings: [{ identifier: "$a", offset: 0, match: long }] }),
        ]),
      )?.reason,
    ).toBe("match data is longer than the printed limit");
  });

  it("names the record that failed", () => {
    expect(reason(`${record([rule()], "/other")}`)).toEqual({
      line: 1,
      reason: "record does not name the scanned file",
    });
  });
});

describe("yaraXMatchLength", () => {
  it("counts each escape as one byte", () => {
    expect(yaraXMatchLength("a\\x00\\t\\\\\\'\\\"", 512)).toBe(6);
  });

  it("reads the suffix only after the printed limit", () => {
    expect(yaraXMatchLength(" ... 5 more bytes", 512)).toBe(17);
    expect(yaraXMatchLength("ab ... 5 more bytes", 2)).toBe(7);
    expect(yaraXMatchLength("ab", 2)).toBe(2);
    expect(yaraXMatchLength("\\x00\\x01 ... 3 more bytes", 2)).toBe(5);
  });

  it("refuses a malformed suffix", () => {
    expect(yaraXMatchLength("ab ... 0 more bytes", 2)).toBe(
      "match data is longer than the printed limit",
    );
    expect(yaraXMatchLength("abc", 2)).toBe(
      "match data is longer than the printed limit",
    );
  });
});

describe("parseYaraXDiagnostics on recorded yr stderr", () => {
  const diagnostics = (recording: YaraXRecording) =>
    parseYaraXDiagnostics(recording.stderr, recording.target);

  it("keeps each warning block whole and reports no errors", () => {
    const parsed = diagnostics(YARA_X_RECORDINGS.matches);
    expect(parsed.warnings).toEqual([
      expect.stringMatching(
        /^warning\[invariant_expr\]: invariant boolean expression\n {2}--> \/snapshot\/matches\.yar:26:42\n[\s\S]*= note: rule `Private_rule_unmatched` is always `false`$/u,
      ),
    ]);
    expect(parsed.compileErrors).toEqual([]);
    expect(parsed.reportedErrors).toEqual([]);
    expect(parsed.unrecognized).toEqual([]);
  });

  const yr125HelpSuggestion = [
    "warning[text_as_hex]: hex pattern could be written as text literal",
    " --> /snapshot/h.yar:1:24",
    "  |",
    "1 | rule c { strings: $h = { 0A 77 } condition: $h and foo }",
    "  |                        --------- this pattern can be written as a text literal",
    "  |",
    "help: consider the following change",
    "  |",
    "1 - rule c { strings: $h = { 0A 77 } condition: $h and foo }",
    '1 + rule c { strings: $h = "\\nw" condition: $h and foo }',
    "  |",
  ].join("\n");

  it("keeps a help suggestion and its patch lines inside the warning", () => {
    const parsed = parseYaraXDiagnostics(
      `${yr125HelpSuggestion}\n`,
      "/snapshot/t.bin",
    );
    expect(parsed.warnings).toEqual([yr125HelpSuggestion]);
    expect(parsed.unrecognized).toEqual([]);
    expect(parsed.reportedErrors).toEqual([]);
  });

  it("still reads the compile error that follows a help suggestion", () => {
    const error = [
      "error[E009]: unknown identifier `foo`",
      " --> /snapshot/h.yar:1:52",
      "  |",
      "1 | rule c { strings: $h = { 0A 77 } condition: $h and foo }",
      "  |                                                    ^^^ this identifier has not been declared",
    ].join("\n");
    const parsed = parseYaraXDiagnostics(
      `${yr125HelpSuggestion}\n${error}\nerror: 1 error(s) found\n`,
      "/snapshot/t.bin",
    );
    expect(parsed.warnings).toEqual([yr125HelpSuggestion]);
    expect(parsed.compileErrors).toEqual([
      {
        kind: "undefined",
        source: "/snapshot/h.yar",
        line: 1,
        rule: null,
        message:
          "unknown identifier `foo`: this identifier has not been declared",
      },
    ]);
    expect(parsed.unrecognized).toEqual([]);
  });

  it.each([
    [
      "syntax",
      YARA_X_RECORDINGS.syntax,
      [
        {
          kind: "syntax",
          source: "/snapshot/syntax.yar",
          line: 2,
          rule: null,
          message: "syntax error: expecting operator or `}`, found end of file",
        },
      ],
    ],
    [
      "undefined",
      YARA_X_RECORDINGS.undefined,
      [
        {
          kind: "undefined",
          source: "/snapshot/undefined.yar",
          line: 1,
          rule: null,
          message:
            "unknown identifier `foo`: this identifier has not been declared",
        },
      ],
    ],
    [
      "duplicate",
      YARA_X_RECORDINGS.duplicate,
      [
        {
          kind: "duplicate",
          source: "/snapshot/duplicate.yar",
          line: 2,
          rule: null,
          message: "duplicate rule `a`: duplicate declaration of `a`",
        },
      ],
    ],
    [
      "module",
      YARA_X_RECORDINGS.module,
      [
        {
          kind: "undefined",
          source: "/snapshot/module.yar",
          line: 1,
          rule: null,
          message: "unknown module `nosuch`: module `nosuch` not found",
        },
      ],
    ],
    [
      "missing",
      YARA_X_RECORDINGS.missing,
      [
        {
          kind: "unreadable_file",
          source: "/snapshot/missing.yar",
          line: null,
          rule: null,
          message: "No such file or directory (os error 2)",
        },
      ],
    ],
  ])("reads the %s compile error", (_name, recording, expected) => {
    const parsed = diagnostics(recording);
    expect(parsed.compileErrors).toEqual(expected);
    expect(parsed.unrecognized).toEqual([]);
    expect(parsed.reportedErrors.length).toBeGreaterThan(0);
  });

  it("reads one compile error per file and skips the summary line", () => {
    const parsed = diagnostics(YARA_X_RECORDINGS.two);
    expect(
      parsed.compileErrors.map(({ kind, source }) => [kind, source]),
    ).toEqual([
      ["syntax", "/snapshot/syntax.yar"],
      ["undefined", "/snapshot/undefined.yar"],
    ]);
    expect(parsed.unrecognized).toEqual([]);
  });

  it("reports a scan error yr prints while exiting 0", () => {
    const recording = YARA_X_RECORDINGS.unreadable;
    expect(recording.exitCode).toBe(0);
    const parsed = diagnostics(recording);
    expect(parsed.scanErrors).toEqual([
      {
        path: "/snapshot/noread.bin",
        reason:
          "can not open `/snapshot/noread.bin`: Permission denied (os error 13)",
      },
    ]);
    expect(parsed.reportedErrors).toEqual([
      expect.stringContaining('error: scanning "/snapshot/noread.bin"'),
    ]);
  });

  it("keeps every line of a single unknown diagnostic beyond the argument limit", () => {
    const header = "error: unexpected diagnostic";
    const count = 160_000;
    const block = header + "\n  first\n" + "  line\n".repeat(count) + "  last";
    const result = parseYaraXDiagnostics(block, "/snapshot/t.bin");
    expect(result.reportedErrors).toEqual([block]);
    expect(result.unrecognized).toHaveLength(count + 3);
    expect(result.unrecognized.join("\n")).toBe(block);
  });

  it("keeps an error yr has no documented form for, and still reports it", () => {
    const parsed = parseYaraXDiagnostics(
      "error: something new happened\nthread 'main' panicked at src/x.rs:1:1:\n",
      "/snapshot/t.bin",
    );
    expect(parsed.unrecognized).toEqual([
      "thread 'main' panicked at src/x.rs:1:1:",
      "error: something new happened",
    ]);
    expect(parsed.reportedErrors).toEqual(["error: something new happened"]);
  });

  it("does not attach a panic note to the diagnostic before the panic", () => {
    const warning =
      "warning[text_as_hex]: hex pattern could be written as text literal";
    const panic = "thread 'main' panicked at src/x.rs:1:1:";
    const note =
      "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace";
    const parsed = parseYaraXDiagnostics(
      `${warning}\n${panic}\n${note}\n`,
      "/snapshot/t.bin",
    );
    expect(parsed.warnings).toEqual([warning]);
    expect(parsed.unrecognized).toEqual([panic, note]);
  });

  it("quotes a scanned path as Rust's debug formatting does", () => {
    const path = 'C:\\snap "1"\\t.bin';
    const parsed = parseYaraXDiagnostics(
      `error: scanning "C:\\\\snap \\"1\\"\\\\t.bin": could not map file\n`,
      path,
    );
    expect(parsed.scanErrors).toEqual([{ path, reason: "could not map file" }]);
  });
});

describe("yaraXCompileErrorKind", () => {
  it.each([
    ["syntax error", "syntax"],
    ["unknown identifier `x`", "undefined"],
    ["unknown field or method `x`", "undefined"],
    ["unknown pattern `$a`", "undefined"],
    ["unknown module `x`", "undefined"],
    ["duplicate rule `a`", "duplicate"],
    ["duplicate tag `t`", "duplicate"],
    ["duplicate pattern `$a`", "duplicate"],
    ["duplicate pattern modifier", "other"],
    ["wrong type", "other"],
  ] as const)("%s is %s", (title, kind) => {
    expect(yaraXCompileErrorKind(title)).toBe(kind);
  });
});
