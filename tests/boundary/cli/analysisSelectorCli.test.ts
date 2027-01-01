import { describe, expect } from "vitest";

import { cliTest } from "../../support/cli/cliFixture.js";

const selectors = [
  ["function", "procedure", "analyze_function"],
  ["inspect-native-api", "procedure", "inspect_native_api"],
  ["procedure-references", "procedure", "procedure_references"],
  ["instructions", "procedure", "read_function_instructions"],
  ["decompile", "procedure", "procedure_pseudo_code"],
  ["xrefs", "address", "xrefs"],
  ["search", "pattern", "search_strings"],
  ["trace", "query", "trace_feature"],
] as const;

const selectorRunOptions = (command: string, selection: readonly string[]) => ({
  arguments: [command, "does-not-exist", ...selection, "--format", "json"],
  environment: { REA_LOG_LEVEL: "silent" },
});

describe("CLI analysis selector boundaries", () => {
  cliTest(
    "accepts file offsets and rejects mixed coordinate selectors before opening a target",
    async ({ cli }) => {
      const selected = await cli.run({
        arguments: [
          "decompile",
          "does-not-exist",
          "--file-offset=0x210",
          "--json",
        ],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(selected.json).toMatchObject({ code: "target_unavailable" });
      const conflicting = await cli.run({
        arguments: [
          "decompile",
          "does-not-exist",
          "0x140001010",
          "--file-offset=0x210",
          "--json",
        ],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(conflicting.json).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "procedure_pseudo_code",
          issues: [{ path: ["file-offset"], reason: "invalid_value" }],
        },
      });
    },
  );
  cliTest.for(selectors)(
    "applies %s selectors before opening a target",
    async ([command, option, operation], { cli }) => {
      const refusal = (reason: string) => ({
        code: "invalid_request",
        details: { operation, issues: [{ path: [option], reason }] },
      });
      for (const [selection, expected] of [
        [[], refusal("missing_argument")],
        [["first", `--${option}=-second`], refusal("invalid_value")],
        [[""], { code: "VALIDATION_ERROR" }],
        [[`--${option}=`], { code: "VALIDATION_ERROR" }],
        [[`--${option}=--help`], { code: "target_unavailable" }],
        [
          ["0x1a", `--${option}=0x001A`],
          command === "search" || command === "trace"
            ? refusal("invalid_value")
            : { code: "target_unavailable" },
        ],
      ] as const) {
        const result = await cli.run(selectorRunOptions(command, selection));
        expect(result.exitCode, selection.join(" ")).not.toBe(0);
        expect(result.json, selection.join(" ")).toMatchObject(expected);
      }
    },
  );
});

cliTest(
  "accepts an Objective-C instance method through inspect-native-api's named selector",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "inspect-native-api",
        "does-not-exist",
        "--procedure=-[Widget run]",
        "--json",
      ],
      environment: { REA_LOG_LEVEL: "silent" },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.json).toMatchObject({ code: "target_unavailable" });
  },
);

cliTest(
  "admits exactly one nonempty native data type selector before opening a target",
  async ({ cli }) => {
    const choice = {
      code: "invalid_request",
      details: {
        operation: "inspect_native_data_type",
        issues: [
          {
            path: [],
            reason: "invalid_value",
            message: expect.stringMatching(
              /exactly one.*\btype\b.*\baddress\b/iu,
            ),
          },
        ],
      },
    };
    for (const [selection, expected] of [
      [[], choice],
      [["--type", "/MyStruct", "--address", "0x1000"], choice],
      [["--type", ""], { code: "VALIDATION_ERROR" }],
      [["--address", ""], { code: "VALIDATION_ERROR" }],
      [["--type", "/MyStruct"], { code: "target_unavailable" }],
      [["--address", "0x1000"], { code: "target_unavailable" }],
    ] as const) {
      const label = `inspect-native-data-type ${selection.join(" ")}`;
      const result = await cli.run({
        arguments: [
          "inspect-native-data-type",
          "does-not-exist",
          ...selection,
          "--format",
          "json",
        ],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(result.exitCode, label).not.toBe(0);
      expect(result.json, label).toMatchObject(expected);
    }
  },
);

cliTest(
  "validates native operation inputs before opening a target",
  async ({ cli }) => {
    for (const [selection, code] of [
      [
        ["inspect-native-instruction", "missing-target", ""],
        "VALIDATION_ERROR",
      ],
      [
        ["resolve-native-call-targets", "missing-target", ""],
        "VALIDATION_ERROR",
      ],
      [["annotate-native-function", "missing-target", ""], "VALIDATION_ERROR"],
      [
        ["annotate-native-function", "missing-target", "main"],
        "invalid_request",
      ],
      [
        ["annotate-native-function", "missing-target", "main", "--comment="],
        "target_unavailable",
      ],
    ] as const) {
      const result = await cli.run({
        arguments: [...selection, "--json"],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(result.json, JSON.stringify(selection)).toMatchObject({ code });
    }
  },
);

cliTest(
  "admits search selectors against the inventory --kind selects",
  async ({ cli }) => {
    for (const [kind, operation] of [
      [[], "search_strings"],
      [["--kind", "strings"], "search_strings"],
      [["--kind", "procedures"], "search_procedures"],
    ] as const) {
      const result = await cli.run({
        arguments: [
          "search",
          "does-not-exist",
          "first",
          "--pattern=second",
          ...kind,
          "--json",
        ],
      });
      expect(result.json, operation).toMatchObject({
        code: "invalid_request",
        details: { operation },
      });
    }
  },
);
