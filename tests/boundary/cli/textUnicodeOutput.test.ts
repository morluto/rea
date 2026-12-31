import { Writable } from "node:stream";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";
import { expect, it } from "vitest";
import { decode } from "@toon-format/toon";
import { estimateTokenCount } from "tokenx";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { logCliCommand } from "../../../src/cliLogging.js";
import { silentLogger } from "../../../src/logger.js";
import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import {
  formatCliOutput,
  prepareDelimitedOutput,
} from "../../../src/cli/cliOutputFormatter.js";

const writeCaptured = async (
  format: "toon" | "md",
  value: unknown,
  ...flags: string[]
) => {
  const { output, text: capturedText } = captureResultOutput([
    "--format",
    format,
    ...flags,
  ]);
  if (output === undefined) throw new Error("invalid output settings");
  expect(
    await output.write(value, { command: "fixture", duration: "1ms" }),
  ).toBe(true);
  return { output, capturedText };
};

it("refuses TOON values or keys that UTF-8 cannot preserve", async () => {
  for (const value of [
    { name: "a\ud800b" },
    { ["a\udc00b"]: "value" },
    { ["a\udc00b"]: undefined },
  ]) {
    const { output, capturedText } = await writeCaptured("toon", value);
    expect(output.error).toMatchObject({ code: "invalid_request" });
    expect(decode(capturedText())).toMatchObject({
      code: "invalid_request",
      remediation: { action: expect.stringContaining("--format json") },
    });
  }
});

it.each([false, true])(
  "retains a classified operation failure when TOON cannot encode its diagnostic (token window: %s)",
  async (tokenWindow) => {
    const previousExitCode = process.exitCode;
    try {
      const value = await logCliCommand(silentLogger, "fixture", async () => {
        throw new AnalysisInputError("fixture", { userMessage: "bad \ud800" });
      });
      const output = createCliResultOutput(
        parseCliOutputArguments([
          "--format",
          "toon",
          "--full-output",
          ...(tokenWindow ? ["--token-limit", "1000"] : []),
        ]),
        new Writable({
          write(_chunk, _encoding, done) {
            done();
          },
        }),
      );
      if (output === undefined) throw new Error("invalid output settings");
      expect(
        await output.write(value, {
          command: "fixture",
          duration: "1ms",
        }),
      ).toBe(true);
      expect(output.error).toMatchObject({
        code: "invalid_request",
        details: {
          diagnostics: {
            original_failure: {
              code: "invalid_request",
              category: "invalid_input",
              retryable: false,
            },
          },
        },
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  },
);

it("keeps valid supplementary characters and an authored replacement character", async () => {
  const { output, capturedText } = await writeCaptured("toon", {
    value: "😀�",
  });
  expect(output.error).toBeUndefined();
  expect(decode(capturedText())).toEqual({
    value: "😀�",
  });
});

it.each([
  "true",
  "42",
  "null",
  "",
  " key ",
  "key: value",
  "one\ntwo",
  "My\u0000Class",
])("round-trips a filtered string as a TOON document for %j", async (value) => {
  const { output, capturedText } = await writeCaptured(
    "toon",
    { selected: value },
    "--filter-output",
    "selected",
  );
  expect(output.error).toBeUndefined();
  expect(decode(capturedText())).toBe(value);
});

it("counts the emitted TOON document for a filtered string", async () => {
  const selected = "text that needs quoting\n".repeat(24);
  const value = { selected };
  const flags = ["--filter-output", "selected"];
  const rendered = await writeCaptured("toon", value, ...flags);
  const counted = await writeCaptured("toon", value, ...flags, "--token-count");
  expect(counted.output.error).toBeUndefined();
  expect(Number(counted.capturedText())).toBe(
    estimateTokenCount(rendered.capturedText()),
  );
});

it("only refuses malformed code units in selected TOON output", async () => {
  const { output, capturedText } = await writeCaptured(
    "toon",
    { safe: "retained", other: "\ud800" },
    "--filter-output",
    "safe",
  );
  expect(output.error).toBeUndefined();
  expect(decode(capturedText())).toBe("retained");
});

it.each([
  { flags: ["--token-limit", "1000"], selected: { value: "\ud800" } },
  { flags: ["--token-count"], selected: { ["\udc00"]: "value" } },
  {
    flags: ["--filter-output", "value", "--token-count"],
    selected: { value: "\ud800" },
  },
  { flags: ["--full-output", "--token-limit", "1000"], selected: "\ud800" },
])("reports a typed TOON refusal for $flags", async ({ flags, selected }) => {
  const { output } = await writeCaptured("toon", selected, ...flags);
  expect(output.error).toMatchObject({ code: "invalid_request" });
});

it("shows NUL visibly in Markdown", () => {
  const markdown = formatCliOutput({ rows: [{ value: "a\u0000b�😀" }] }, "md");
  expect(markdown).toContain("a\\\\u0000b�😀");
  expect(markdown).not.toContain("\u0000");
});

it.each(["\ud800", "\u0000"])(
  "refuses unrepresentable Markdown code units without substituting them",
  async (value) => {
    const { output, capturedText } = await writeCaptured("md", { value });
    expect(output.error).toMatchObject({ code: "invalid_request" });
    expect(capturedText()).not.toContain("�");
  },
);

it.each([
  {
    value: { rows: [{ name: "a\u0000b" }] },
    flags: ["--filter-output", "rows[].name"],
  },
  { value: { ["bad\ud800"]: "value" }, flags: ["--full-output"] },
])(
  "refuses to count unrenderable Markdown with $flags",
  async ({ value, flags }) => {
    const { output, capturedText } = await writeCaptured(
      "md",
      value,
      ...flags,
      "--token-count",
    );
    expect(output.error).toMatchObject({ code: "invalid_request" });
    expect(capturedText()).toContain("Markdown cannot preserve NUL");
  },
);

it("counts only the selected Markdown when an omitted field cannot be rendered", async () => {
  const value = { kept: "😀�", omitted: "\u0000\ud800" };
  const flags = ["--filter-output", "kept"];
  const rendered = await writeCaptured("md", value, ...flags);
  const counted = await writeCaptured("md", value, ...flags, "--token-count");
  expect(rendered.output.error).toBeUndefined();
  expect(counted.output.error).toBeUndefined();
  expect(Number(counted.capturedText())).toBe(
    estimateTokenCount(rendered.capturedText()),
  );
});

it.each(["bad\u0000key", "bad\ud800key"])(
  "validates only the keys emitted by Markdown for %j",
  async (key) => {
    const value = {
      [key]: undefined,
      rows: [{ name: "kept", [key]: undefined }],
    };
    const expected = "## rows\n\n| name |\n|------|\n| kept |\n";
    const rendered = await writeCaptured("md", value);
    const counted = await writeCaptured("md", value, "--token-count");
    expect(rendered.output.error).toBeUndefined();
    expect(rendered.capturedText()).toBe(expected);
    expect(counted.output.error).toBeUndefined();
    expect(Number(counted.capturedText())).toBe(estimateTokenCount(expected));
    for (const child of [null, false, 0, ""]) {
      const present = await writeCaptured("md", { rows: [{ [key]: child }] });
      expect(present.output.error).toMatchObject({ code: "invalid_request" });
    }
  },
);

it("keeps unrepresentable code units inside JSON Markdown cells escaped", async () => {
  const value = {
    rows: [
      {
        name: "kept",
        detail: {
          "bad\u0000key": "a\ud800b",
          list: ["c\u0000d", { "bad\udc00key": "v" }],
        },
      },
    ],
  };
  const rendered = await writeCaptured("md", value);
  expect(rendered.output.error).toBeUndefined();
  expect(rendered.capturedText()).toContain("bad\\\\u0000key");
  expect(rendered.capturedText()).toContain("a\\\\ud800b");
  expect(rendered.capturedText()).not.toContain("\u0000");
  expect(rendered.capturedText()).not.toContain("\ud800");
  const counted = await writeCaptured("md", value, "--token-count");
  expect(counted.output.error).toBeUndefined();
  expect(Number(counted.capturedText())).toBe(
    estimateTokenCount(rendered.capturedText()),
  );
});

it("refuses unrepresentable delimited cells and column names before output", () => {
  for (const [rows, fields] of [
    [[{ x: "\ud800" }], ["x"]],
    [[{ ["\udc00"]: "x" }], ["\udc00"]],
  ] as const) {
    const result = prepareDelimitedOutput(rows, "csv", {
      fields,
      metadata: {},
    });
    expect(result.ok).toBe(false);
  }
});
