import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { literalSubstringPredicate } from "../../../../src/domain/analysisSearch.js";
import { decodeStrictUtf8 } from "../../../../src/domain/strictUtf8.js";
import {
  ghidraAsciiLiteralCandidate,
  ghidraAsciiLiteralSubstring,
} from "../../../../src/ghidra/GhidraLiteralSearch.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
  type TestWorkspace,
} from "../../../support/workspace/workspaceFixture.js";
import {
  compileBridgeProbe,
  discoverJdk21Toolchain,
  encodeUtf16Hex,
  runBridgeProbe,
  type CompiledBridgeProbe,
} from "./ghidraBridgeHelpers.fixture.js";

const jdk = await discoverJdk21Toolchain();

let workspace: TestWorkspace | undefined;
let probe: CompiledBridgeProbe | undefined;

const requireProbe = (): CompiledBridgeProbe => {
  if (probe === undefined) {
    throw new Error("Compiled bridge helper probe was not initialized");
  }
  return probe;
};

const splitProbeLines = (output: string): string[] =>
  output.trim().split(/\r?\n/u);

beforeAll(async () => {
  if (jdk === undefined) return;
  workspace = await createTestWorkspace("rea-ghidra-bridge-helpers-");
  probe = await compileBridgeProbe(jdk, workspace.root);
});

afterAll(async () => {
  if (workspace !== undefined) {
    await removeTestWorkspace(workspace.root);
    workspace = undefined;
  }
  probe = undefined;
});

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge literalCandidateMatcher and foldAsciiCandidateChar",
  () => {
    it("folds ASCII letters, U+017F, and U+212A while rejecting other non-ASCII chars", async () => {
      const cases: readonly [string, number][] = [
        ["a", "a".charCodeAt(0)],
        ["A", "a".charCodeAt(0)],
        ["z", "z".charCodeAt(0)],
        ["Z", "z".charCodeAt(0)],
        ["0", "0".charCodeAt(0)],
        [":", ":".charCodeAt(0)],
        ["\u017f", "s".charCodeAt(0)],
        ["\u212a", "k".charCodeAt(0)],
        ["\u00e9", -1],
        ["\u0130", -1],
        ["\u0131", -1],
        ["\u00df", -1],
        ["\ud800", -1],
        ["\udfff", -1],
      ];
      const stdin = cases
        .map(([char]) => char.charCodeAt(0).toString(16).padStart(4, "0"))
        .join("\n");
      const stdout = await runBridgeProbe(requireProbe(), "fold-char", stdin);
      const observed = splitProbeLines(stdout).map(Number);
      expect(observed).toEqual(cases.map(([, expected]) => expected));
    });

    it("keeps literalCandidateMatcher sound and consistent with JS /iu across Unicode folds and surrogates", async () => {
      const patterns = [
        "a",
        "ABC.[x]",
        "s",
        "\u017f",
        "k",
        "\u212a",
        "\u017f.\u212a",
        "\u0130",
        "\u0131",
        "\u03a3",
        "\u03c3",
        "\u03c2",
        "\u00df",
        "ss",
        "\ud801\udc00",
        "\ud801\udc28",
        "\ud83d\ude00",
        "\ud800",
        "\udfff",
        "pre\ud800mid",
        "éSk",
      ];
      const values = [
        "",
        "a",
        "A",
        "prefix_abc.[X]_suffix",
        "s",
        "S",
        "\u017f",
        "k",
        "K",
        "\u212a",
        "x\u017f.Ky",
        "i",
        "I",
        "\u0130",
        "\u0131",
        "\u03a3",
        "\u03c3",
        "\u03c2",
        "\u00df",
        "SS",
        "\ud801\udc00",
        "\ud801\udc28",
        "wrap_\ud83d\ude00_end",
        "\ud800",
        "pre\ud800mid",
        "\udfff",
        "ascii_only_string",
        "xÉſKy",
      ];

      const pairs: {
        readonly pattern: string;
        readonly candidate: string | null;
        readonly substring: string | null;
        readonly value: string;
      }[] = [];
      for (const pattern of patterns) {
        const candidate = ghidraAsciiLiteralCandidate(pattern);
        const substring =
          candidate === null ? ghidraAsciiLiteralSubstring(pattern) : null;
        for (const value of values) {
          pairs.push({ pattern, candidate, substring, value });
        }
      }
      const stdin = pairs
        .map(({ candidate, substring, value }) =>
          [
            candidate === null ? "0" : "1",
            encodeUtf16Hex(candidate ?? ""),
            encodeUtf16Hex(value),
            encodeUtf16Hex(substring ?? ""),
          ].join("|"),
        )
        .join("\n");
      const stdout = await runBridgeProbe(
        requireProbe(),
        "literal-batch",
        stdin,
      );
      const observed = splitProbeLines(stdout);
      expect(observed).toHaveLength(pairs.length);

      for (let index = 0; index < pairs.length; index += 1) {
        const { pattern, candidate, substring, value } = pairs[index]!;
        const matched = observed[index] === "1";
        const jsMatches = literalSubstringPredicate(pattern, false)(value);
        if (jsMatches) {
          expect(matched).toBe(true);
        }
        const valueIsAscii = [...value].every((ch) => ch.charCodeAt(0) <= 127);
        if (valueIsAscii) {
          expect(matched).toBe(jsMatches);
        }
        if (candidate === null && substring === null) {
          expect(matched).toBe(!valueIsAscii);
        }
      }
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge literalCandidateMatcher edge cases",
  () => {
    it("requires both the folded ASCII run and a non-ASCII value for mixed literal candidates", async () => {
      const stdout = await runBridgeProbe(
        requireProbe(),
        "literal-batch",
        ["xÉſKy", "xÉunrelated", "ASCII_SK_only"]
          .map((value) => `0||${encodeUtf16Hex(value)}|${encodeUtf16Hex("sk")}`)
          .join("\n"),
      );
      expect(splitProbeLines(stdout)).toEqual(["1", "0", "0"]);
    });

    it("handles empty, invalid non-ASCII, and case-sensitive literal matchers", async () => {
      const invalidAndEdge = await runBridgeProbe(
        requireProbe(),
        "literal-batch",
        [
          `1||${encodeUtf16Hex("anything")}|`,
          `1|${encodeUtf16Hex("é")}|${encodeUtf16Hex("é")}|`,
          `1|${encodeUtf16Hex("abc")}|${encodeUtf16Hex("ab")}|`,
        ].join("\n"),
      );
      expect(splitProbeLines(invalidAndEdge)).toEqual([
        "1",
        "ERR:invalid_request:ASCII candidate contains a non-ASCII character",
        "0",
      ]);

      const direct = await runBridgeProbe(
        requireProbe(),
        "literal-direct",
        [
          `${encodeUtf16Hex("AbC")}|${encodeUtf16Hex("xxAbCyy")}`,
          `${encodeUtf16Hex("AbC")}|${encodeUtf16Hex("xxabcyy")}`,
          `${encodeUtf16Hex("\ud800")}|${encodeUtf16Hex("a\ud800b")}`,
          `${encodeUtf16Hex("\ud83d\ude00")}|${encodeUtf16Hex("a\ud83d\ude00b")}`,
        ].join("\n"),
      );
      expect(splitProbeLines(direct)).toEqual(["1", "0", "1", "1"]);
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge writeResponse and SurrogateEscapingWriter",
  () => {
    it("streams valid UTF-8 NDJSON through writeResponse for surrogates and control chars", async () => {
      const payloads: readonly {
        readonly mode: "string-writer" | "char-array";
        readonly kind: "success" | "failure";
        readonly key: string;
        readonly value: string;
      }[] = [
        {
          mode: "string-writer",
          kind: "success",
          key: "pair",
          value: "emoji-\ud83d\ude00-deseret-\ud801\udc00-end",
        },
        {
          mode: "char-array",
          kind: "success",
          key: "pair_chars",
          value: "emoji-\ud83d\ude00-deseret-\ud801\udc00-end",
        },
        {
          mode: "string-writer",
          kind: "success",
          key: "lone_high_\ud800",
          value: "hi-\ud800-lo-\udfff-rev-\udc00\ud800-slash-\\\ud800",
        },
        {
          mode: "char-array",
          kind: "success",
          key: "lone_chars",
          value: "hi-\ud800-lo-\udfff-slash-\\\ud83d\ude00",
        },
        {
          mode: "string-writer",
          kind: "success",
          key: "controls",
          value: "\u0000\u0001\b\t\n\f\r\u001f\"\\<>&='\u2028\u2029é逆向",
        },
        {
          mode: "string-writer",
          kind: "failure",
          key: "invalid_request",
          value: "bad-\u0000-\ud800-\ud83d\ude00-\n",
        },
      ];

      const stdin = payloads
        .map(
          ({ mode, kind, key, value }) =>
            `${mode}|${kind}|${encodeUtf16Hex(key)}|${encodeUtf16Hex(value)}`,
        )
        .join("\n");
      const stdout = await runBridgeProbe(
        requireProbe(),
        "write-response",
        stdin,
      );
      const lines = splitProbeLines(stdout);
      expect(lines).toHaveLength(payloads.length);

      for (let index = 0; index < payloads.length; index += 1) {
        const expected = payloads[index]!;
        const wireBytes = Buffer.from(lines[index]!, "base64");
        const wireText = decodeStrictUtf8(wireBytes, "preserve");
        expect(wireText.endsWith("\n")).toBe(true);
        const frame = wireText.replace(/\r?\n$/u, "");
        expect(frame).not.toContain("\n");
        expect(frame).not.toContain("\r");
        expect(frame).not.toContain("\u0000");

        if (expected.value.includes("\ud800")) {
          expect(frame).toContain("\\ud800");
        }
        if (expected.value.includes("\udfff")) {
          expect(frame).toContain("\\udfff");
        }
        if (expected.value.includes("\ud83d\ude00")) {
          expect(frame).toContain("\\ud83d\\ude00");
        }
        if (expected.value.includes("\u0000")) {
          expect(frame).toContain("\\u0000");
        }

        const parsed: unknown = JSON.parse(frame);
        if (expected.kind === "failure") {
          expect(parsed).toEqual({
            id: 7,
            ok: false,
            error: { code: expected.key, message: expected.value },
          });
        } else {
          expect(parsed).toEqual({
            id: 1,
            ok: true,
            result: { [expected.key]: expected.value },
          });
        }
      }
    });

    it("exercises SurrogateEscapingWriter write/append/flush/close and writeResponse failures", async () => {
      const writerOut = await runBridgeProbe(
        requireProbe(),
        "surrogate-writer",
      );
      const writerEntries = Object.fromEntries(
        splitProbeLines(writerOut).map((line) => {
          const eq = line.indexOf("=");
          return [line.slice(0, eq), line.slice(eq + 1)];
        }),
      );
      expect(writerEntries.no_early_flush).toBe("true");
      expect(writerEntries.bounds_checks).toBe("true");
      const decoded = Buffer.from(
        writerEntries.after_flush ?? "",
        "base64",
      ).toString("utf8");
      expect(decoded).toBe(
        "A\\ud800\\udfffb\\ud83d\\ude00c\\ud801d-\\udc00-e-nullS\\ud800B\\udffful1\\ud8002q\\udc01r!",
      );

      const failureOut = await runBridgeProbe(requireProbe(), "write-failures");
      const failures = splitProbeLines(failureOut);
      expect(failures).toEqual([
        "unwrap_write_io=OK:simulated write failure",
        "newline_io=OK:simulated newline failure",
        "flush_io=OK:simulated flush failure",
        "rethrow_non_io_cause=OK:IllegalStateException",
        "rethrow_bare_json_io=OK:bare-json-io",
      ]);
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge resolveProcedureCandidatesDirect",
  () => {
    it("resolves qualified names with :: in the leaf before procedureInventory is cached", async () => {
      const expected: readonly [string, string][] = [
        ["ns::other::work", "0x1000"],
        ["ns::thunk_other::work", "0x2500"],
        ["thunk_other::work", "0x2500"],
        ["wrong::other::work", "0x1300"],
        [
          "other::work",
          "ERR:procedure_ambiguous:Ghidra procedure name is ambiguous: other::work; select an exact entry address from [0x1000, 0x1300]",
        ],
        ["ns::unique::leaf", "0x1600"],
        ["unique::leaf", "0x1600"],
        ["leaf", "null"],
        ["other::unique::leaf", "null"],
        ["work", "null"],
        ["missing::other::work", "null"],
        ["pkg::sub::inner::do::step", "0x1100"],
        ["inner::do::step", "0x1100"],
        ["do::step", "null"],
        ["step", "null"],
        ["ns::shared::op", "0x1400"],
        [
          "shared::op",
          "ERR:procedure_ambiguous:Ghidra procedure name is ambiguous: shared::op; select an exact entry address from [0x1400, 0x1500]",
        ],
        ["op", "0x1500"],
        ["ns::thunk_target::op", "0x2000"],
        ["thunk_target::op", "0x2000"],
        ["lib::target::op", "0x2100"],
        ["ns::thunk_thunk_nested::op", "0x2200"],
        ["thunk_thunk_nested::op", "0x2200"],
        ["thunk_ns::nested::op", "0x2400"],
        [
          "nested::op",
          "ERR:procedure_ambiguous:Ghidra procedure name is ambiguous: nested::op; select an exact entry address from [0x2300, 0x2400]",
        ],
        ["<EXTERNAL>::ext::work", "EXTERNAL:0x3000"],
        ["ext::work", "EXTERNAL:0x3000"],
        ["ns::thunk_ext::work", "0x3100"],
        ["FUN_00401000", "0x401000"],
        ["ns::thunk_FUN_00401000", "0x402000"],
        ["ns:::triple", "0x4100"],
        ["ns:::colon_leaf", "0x4200"],
        ["alias_ns::sub::leaf", "0x1000"],
        ["sub::leaf", "0x1000"],
        ["ns::inner::body_label", "null"],
        [
          "dup::a::b",
          "ERR:procedure_ambiguous:Ghidra procedure name is ambiguous: dup::a::b; select an exact entry address from [0x5000, 0x5100]",
        ],
      ];

      const stdin = expected.map(([query]) => query).join("\n");
      const stdout = await runBridgeProbe(
        requireProbe(),
        "resolve-procedures",
        stdin,
      );
      const rows = splitProbeLines(stdout);
      expect(rows).toHaveLength(expected.length);

      for (let index = 0; index < expected.length; index += 1) {
        const [expectedQuery, expectedOutcome] = expected[index]!;
        const [query, uncached, cached] = rows[index]!.split("\t");
        expect(query).toBe(expectedQuery);
        expect(uncached).toBe(expectedOutcome);
        expect(cached).toBe(expectedOutcome);
      }
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge decompileAheadOrder",
  () => {
    const near = [1, 3, 2];
    const far = Array.from({ length: 20 }, (_, index) => 100 + index);
    const largest = (count: number, below = 120) =>
      Array.from({ length: count }, (_, index) => below - 1 - index);

    it.each([
      ["starts the eight largest later functions first", [0], largest(8)],
      ["adds the next largest to the held ones", largest(8), largest(8, 112)],
      ["holds at most sixteen", largest(13), largest(3, 107)],
      ["adds none while sixteen are held", largest(16), []],
    ])("%s", async (_, held, early) => {
      const stdout = await runBridgeProbe(
        requireProbe(),
        "read-ahead-order",
        [near, far, held].map(String).join("\n"),
      );
      expect(JSON.parse(stdout)).toEqual([...early, ...near]);
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge spellingMatches and ValueMatcher.requiresLeafCheck",
  () => {
    it("exercises production literalMatcher, literalCandidateMatcher, and regexMatcher across leaf checks", async () => {
      const cases = [
        ["literal", "missing", "ns::work", "work", "", "", "false||1"],
        ["literal", "work", "ns::work", "work", "", "", "true||1"],
        ["candidate-ascii", "miss", "ns::work", "work", "", "", "false||1"],
        ["candidate-null", "", "ns::work", "work", "", "", "false||1"],
        [
          "candidate-ascii",
          "sort",
          "ns::other",
          "other",
          "alt::\u017fort",
          "\u017fort",
          "false|alt::\u017fort|2",
        ],
        ["regex-cs", "^missing$", "plain", "plain", "", "", "false||1"],
        ["regex-cs", "^work$", "ns::work", "work", "", "", "true||2"],
        ["regex-ci", "^WORK$", "ns::work", "work", "", "", "true||2"],
        ["regex-cs", "^missing$", "ns::work", "work", "", "", "false||2"],
        ["literal", "weird", "ns::work", "weird_leaf", "", "", "true||2"],
        [
          "literal",
          "missing",
          "ns::work",
          "work",
          "alt::alias",
          "alias",
          "false||2",
        ],
        [
          "literal",
          "alias",
          "ns::work",
          "work",
          "alt::alias",
          "alias",
          "false|alt::alias|2",
        ],
      ] as const;
      const stdout = await runBridgeProbe(
        requireProbe(),
        "spelling-match",
        cases
          .map((row) =>
            [
              row[0],
              encodeUtf16Hex(row[1]),
              encodeUtf16Hex(row[2]),
              encodeUtf16Hex(row[3]),
              encodeUtf16Hex(row[4]),
              encodeUtf16Hex(row[5]),
            ].join("|"),
          )
          .join("\n"),
      );
      expect(splitProbeLines(stdout)).toEqual(cases.map((row) => row[6]));
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge writeStreamingSuccess and inventory writers",
  () => {
    it("streams names, procedures, matched procedure aliases, and strings with surrogate escaping", async () => {
      const stdout = await runBridgeProbe(requireProbe(), "stream-inventory");
      const lines = splitProbeLines(stdout);
      expect(lines).toHaveLength(4);
      const parsed = lines.map((line) => {
        const wireText = decodeStrictUtf8(
          Buffer.from(line, "base64"),
          "preserve",
        );
        expect(wireText.endsWith("\n")).toBe(true);
        return JSON.parse(wireText.trimEnd()) as unknown;
      });
      expect(parsed[0]).toEqual({
        id: 1,
        ok: true,
        result: [
          {
            address: "0x1000",
            value: "ns::sym",
            symbol: {
              primary: true,
              dynamic: false,
              external: false,
              type: "Function",
              source: "USER_DEFINED",
              loader_role: "entry-point",
            },
          },
        ],
      });
      expect(parsed[1]).toEqual({
        id: 2,
        ok: true,
        result: [
          {
            address: "0x1000",
            value: "ns::work",
            procedure: {
              external: false,
              thunk: true,
              thunk_target: "0x2000",
            },
            symbol: {
              primary: true,
              dynamic: false,
              external: false,
              type: "Function",
              source: "USER_DEFINED",
            },
          },
          {
            address: "0x2000",
            value: "plain",
            procedure: {
              external: false,
              thunk: false,
              thunk_target: null,
            },
          },
        ],
      });
      expect(parsed[2]).toEqual({
        id: 3,
        ok: true,
        result: [
          {
            address: "0x1000",
            value: "ns::work",
            procedure: {
              external: false,
              thunk: true,
              thunk_target: "0x2000",
            },
            symbol: {
              primary: true,
              dynamic: false,
              external: false,
              type: "Function",
              source: "USER_DEFINED",
            },
            matched_aliases: ["alt::a", "alt::b"],
          },
        ],
      });
      expect(parsed[3]).toEqual({
        id: 4,
        ok: true,
        result: [
          {
            address: "0x1000",
            value: "hi-\ud800-lo-\udfff-end",
            string: {
              encoding: "utf-8",
              termination: "missing",
              byte_length: 12,
            },
          },
          {
            address: "0x2000",
            value: "Caption",
            string: {
              encoding: "windows-1252",
              encoding_status: "inferred",
              termination: "present_or_not_required",
              byte_length: 7,
              layout: "delphi_ansi_literal",
            },
          },
        ],
      });
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge export metadata budget",
  () => {
    it("fits the reply ceiling and retains complete caveats only on enriched rows", async () => {
      const ceiling = 1_700;
      const output = await runBridgeProbe(
        requireProbe(),
        "export-metadata-budget",
        String(ceiling),
      );
      const reply = Buffer.from(output, "base64");
      expect(reply.byteLength).toBeLessThanOrEqual(ceiling);
      const { result } = JSON.parse(reply.toString("utf8"));
      expect(result.map(({ address }: { address: string }) => address)).toEqual(
        ["0x1000", "0x2000", "0x3000"],
      );
      expect(result[0].export_body_metadata).toEqual({
        body: expect.objectContaining({
          ranges: [{ start: "0x1000", end: "0x1000" }],
          total_bytes: 1,
          contains_entry: true,
        }),
        limitations: ["first caveat", "second caveat"],
      });
      expect(result[1]).not.toHaveProperty("export_body_metadata");
      expect(result[2]).not.toHaveProperty("export_body_metadata");
    });
  },
);

describe.skipIf(jdk === undefined)(
  "ReaGhidraBridge instructionScalarMatches",
  () => {
    it("compares unmasked instruction scalars exactly as BigInteger and preserves masked bit semantics", async () => {
      const cases: readonly {
        readonly query: bigint;
        readonly mask: bigint | null;
        readonly signedValue: bigint;
        readonly unsignedValue: bigint;
        readonly expected: boolean;
      }[] = [
        {
          query: 0xffffffffffffffffn,
          mask: null,
          signedValue: -1n,
          unsignedValue: 0xffffffffn,
          expected: false,
        },
        // Other large unsigned queries must NOT collide with smaller negative immediates
        {
          query: 0xfffffffffffffffen,
          mask: null,
          signedValue: -2n,
          unsignedValue: 0xfffffffen,
          expected: false,
        },
        // Unmasked query > 64 bits must NOT truncate to 64-bit long and match
        {
          query: 0x10000000000000000n,
          mask: null,
          signedValue: 0n,
          unsignedValue: 0n,
          expected: false,
        },
        {
          query: 0xffffffffffffffffn,
          mask: null,
          signedValue: -1n,
          unsignedValue: 0xffffffffffffffffn,
          expected: true,
        },
        {
          query: -1n,
          mask: null,
          signedValue: -1n,
          unsignedValue: 0xffffffffn,
          expected: true,
        },
        {
          query: 4294967295n,
          mask: null,
          signedValue: -1n,
          unsignedValue: 0xffffffffn,
          expected: true,
        },
        {
          query: 4294967295n,
          mask: null,
          signedValue: -1n,
          unsignedValue: 0xffffffffffffffffn,
          expected: false,
        },
        {
          query: 0x1234n,
          mask: 0xffn,
          signedValue: 0x5634n,
          unsignedValue: 0x5634n,
          expected: true,
        },
        {
          query: 0x1234n,
          mask: 0xffn,
          signedValue: 0x5635n,
          unsignedValue: 0x5635n,
          expected: false,
        },
        {
          query: 0xffffffffffffffffn,
          mask: 0xffn,
          signedValue: -1n,
          unsignedValue: 0xffffffffn,
          expected: true,
        },
        {
          query: 0xffffffffffffffffn,
          mask: 0xffffffffffffffffn,
          signedValue: -1n,
          unsignedValue: 0xffffffffn,
          expected: true,
        },
      ];

      const stdin = cases
        .map(({ query, mask, signedValue, unsignedValue }) =>
          [
            query.toString(),
            mask === null ? "" : mask.toString(),
            signedValue.toString(),
            unsignedValue.toString(),
          ].join("|"),
        )
        .join("\n");
      const stdout = await runBridgeProbe(
        requireProbe(),
        "instruction-scalar-match",
        stdin,
      );
      const observed = splitProbeLines(stdout).map((line) => line === "1");
      expect(observed).toEqual(cases.map(({ expected }) => expected));
    });
  },
);
