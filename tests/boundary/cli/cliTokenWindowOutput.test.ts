import { CliOutcome, cliAnalysisFailure } from "../../../src/cliLogging.js";
import { Writable } from "node:stream";
import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";

import { estimateTokenCount } from "tokenx";
import { describe, expect, it } from "vitest";

import { formatCliOutput } from "../../../src/cli/cliOutputFormatter.js";

const renderWindow = async (
  value: unknown,
  offset: number,
  limit: number,
  {
    fullOutput = false,
    terminal = false,
    formatExplicit = true,
  }: {
    readonly fullOutput?: boolean;
    readonly terminal?: boolean;
    readonly formatExplicit?: boolean;
  } = {},
): Promise<{ readonly handled: boolean; readonly text: string }> => {
  const argv = [
    "fixture",
    ...(formatExplicit ? ["--format", "toon"] : []),
    ...(fullOutput ? ["--full-output"] : []),
    "--token-limit",
    String(limit),
    "--token-offset",
    String(offset),
  ];
  const { output, text: readText } = captureResultOutput(argv, terminal);
  if (output === undefined) throw new Error("Missing TOON output surface");
  const handled = await output.write(value, {
    command: "fixture",
    duration: "0ms",
  });
  return { handled, text: readText() };
};

const expectedWindowText = (value: unknown, fullOutput: boolean) =>
  `${formatCliOutput(
    fullOutput
      ? {
          ok: true,
          data: value,
          meta: { command: "fixture", duration: "0ms" },
        }
      : value,
    "toon",
  )}\n`;

describe("empty values and missing fields in CLI token windows", () => {
  it.each([undefined, null, ""])(
    "preserves the full-output data field for a fitting empty value (%j)",
    async (value) => {
      const page = await renderWindow(value, 0, 1000, { fullOutput: true });
      expect(page.handled).toBe(true);
      expect(page.text).toBe(expectedWindowText(value, true));
    },
  );

  it.each([
    { format: "default output", flags: [], data: "data:", meta: "meta:" },
    {
      format: "TOON",
      flags: ["--format", "toon"],
      data: "data:",
      meta: "meta:",
    },
    {
      format: "Markdown",
      flags: ["--format", "md"],
      data: "## data",
      meta: "## meta",
    },
  ])(
    "preserves absent and present selections in full-output $format windows",
    async ({ flags, data, meta }) => {
      const render = async (field: string, ...windowFlags: string[]) => {
        const { output, text } = captureResultOutput([
          "fixture",
          ...flags,
          "--full-output",
          "--filter-output",
          field,
          ...windowFlags,
        ]);
        if (output === undefined) throw new Error("Missing output owner");
        await output.write(
          { value: 1, empty: null },
          { command: "fixture", duration: "0ms" },
        );
        return text();
      };
      for (const field of ["missing", "empty", "value"]) {
        const whole = await render(field);
        expect(whole).toContain(meta);
        if (field === "missing") {
          expect(whole).not.toContain(data);
          expect(whole).not.toContain("undefined");
          for (const flags of [
            ["--token-offset", "2"],
            ["--token-offset", "2", "--token-limit", "0"],
            [
              "--token-offset",
              String(Number.MAX_SAFE_INTEGER),
              "--token-limit",
              "1",
            ],
          ])
            expect(await render(field, ...flags)).toBe(whole);
        } else expect(whole).toContain(data);
        for (const [flag, number] of [
          ["--token-limit", "1000"],
          ["--token-offset", "0"],
        ] as const) {
          expect(await render(field, flag, number)).toBe(whole);
        }
      }
    },
  );

  it("distinguishes empty input from a page past the last token", async () => {
    const empty = await renderWindow("", 2, 10, { fullOutput: true });
    expect(empty.text).toBe(expectedWindowText("", true));
    const zero = await renderWindow("one", 0, 0, { fullOutput: true });
    expect(zero.text).toContain("showing tokens 0–0 of 1");
    const pastEnd = await renderWindow("one", 2, 10, { fullOutput: true });
    expect(pastEnd.text).toContain("showing tokens 1–1 of 1");
  });
});

describe("successful CLI token windows", () => {
  it("preserves an existing final newline when the whole result fits", async () => {
    const page = await renderWindow("abcdefghij\n", 0, 1000);
    expect(page.handled).toBe(true);
    expect(page.text).toBe("abcdefghij\n");
  });

  it.each([false, true])(
    "owns fitting windows and preserves full-output structure (%s)",
    async (fullOutput) => {
      const value = { text: "😀é", nested: { value: 42 } };
      const page = await renderWindow(value, 0, 1000, { fullOutput });
      expect(page.handled).toBe(true);
      expect(page.text).toBe(expectedWindowText(value, fullOutput));
      expect(page.text).not.toContain("nextOffset");
      expect(page.text).not.toContain("[truncated:");
    },
  );

  it.each([
    { terminal: true, formatExplicit: false },
    { terminal: true, formatExplicit: true },
  ])(
    "preserves digest and Unicode pages ($terminal, $formatExplicit)",
    async ({ terminal, formatExplicit }) => {
      const value = {
        sha256:
          "6764c190e641f1c59c638f9bf32fee05f66992811c5605ebd25056156f21e221",
        text: "😀é".repeat(300),
      };
      const full = formatCliOutput(value, "toon");
      const total = estimateTokenCount(full);
      const pages: string[] = [];
      for (let offset = 0; offset < total; offset += 10) {
        const page = await renderWindow(value, offset, 10, {
          terminal,
          formatExplicit,
        });
        expect(page.handled).toBe(true);
        const marker = page.text.lastIndexOf("\n[truncated: showing tokens ");
        expect(marker).toBeGreaterThanOrEqual(0);
        pages.push(page.text.slice(0, marker));
      }
      const joined = pages.join("");
      expect(joined).toBe(full);
      expect(joined).toContain(value.sha256);
      expect(joined).not.toContain("\uFFFD");
    },
  );

  it.each([0, 2])(
    "omits a non-advancing nextOffset for a zero limit at offset %i",
    async (offset) => {
      const page = await renderWindow("one two three four", offset, 0, {
        fullOutput: true,
      });
      expect(page.handled).toBe(true);
      expect(page.text).toContain(`showing tokens ${offset}–${offset} of`);
      expect(page.text).not.toContain("nextOffset");
    },
  );

  it("retains full-output metadata while returning a truncated page", async () => {
    const page = await renderWindow({ value: "abcdefghij" }, 0, 2, {
      fullOutput: true,
      terminal: true,
      formatExplicit: false,
    });
    expect(page.handled).toBe(true);
    expect(page.text).toContain("ok: true");
    expect(page.text).toContain("nextOffset: 2");
    expect(page.text).toContain("showing tokens 0–2 of");
  });

  it.each(["abcdefghij abcdefghij abcdefghij \n", "  😀é abcdefghij\t\r\n"])(
    "preserves all whitespace across text pages: %j",
    async (value) => {
      let joined = "";
      const total = estimateTokenCount(value);
      for (let offset = 0; offset < total; offset += 1) {
        const page = await renderWindow(value, offset, 1);
        expect(page.handled).toBe(true);
        joined += page.text.slice(
          0,
          page.text.lastIndexOf("\n[truncated: showing tokens "),
        );
      }
      expect(joined).toBe(value);
    },
  );
});

describe("token windows and CLI presentation policy", () => {
  it.each([{ windowFlags: [] }, { windowFlags: ["--token-limit", "2"] }])(
    "retains filtered typed failures despite suppressed human results ($windowFlags)",
    async ({ windowFlags }) => {
      let text = "";
      const destination = new Writable({
        write(chunk, _encoding, callback) {
          text += chunk.toString();
          callback();
        },
      });
      const output = createCliResultOutput(
        parseCliOutputArguments([
          "fixture",
          "--filter-output",
          "missing",
          ...windowFlags,
        ]),
        destination,
      )!;
      const handled = await output.write(
        cliAnalysisFailure(
          {
            code: "target_unavailable",
            category: "unavailable",
            message: "Artifact missing",
            retryable: false,
            remediation: { action: "Check the path." },
            details: {},
          },
          "Analysis failed",
        ),
        {
          command: "fixture",
          duration: "0ms",
          renderOutput: false,
        },
      );
      expect(handled).toBe(true);
      expect(text).toContain("target_unavailable");
      expect(text).toContain("Artifact missing");
    },
  );
  it.each([
    { terminal: true, flags: [], visible: false },
    { terminal: false, flags: [], visible: true },
    { terminal: true, flags: ["--format", "toon"], visible: true },
    { terminal: true, flags: ["--full-output"], visible: true },
    { terminal: true, flags: ["--token-count"], visible: true },
    { terminal: true, flags: ["--filter-output", "value"], visible: true },
  ])(
    "follows the selected destination for agent-only presentation ($terminal, $flags)",
    async ({ terminal, flags, visible }) => {
      const argv = ["fixture", "--token-limit", "2", ...flags];
      const captured = captureResultOutput(argv, terminal);
      const { output } = captured;
      if (output === undefined) throw new Error("Missing output owner");
      const cli = createCommandCli(output);
      let requestsDocument: boolean | undefined;
      registerCliCommand(cli, "fixture", {
        outputPolicy: "agent-only",
        run: ({ structuredOutput }) => {
          requestsDocument = structuredOutput;
          return new CliOutcome({ value: "😀é".repeat(100) });
        },
      });
      await cli.serve(argv, {
        stdout: (chunk) => {
          if (!output.handled) captured.destination.write(chunk);
        },
        exit: () => {},
      });
      const text = captured.text();
      expect(requestsDocument).toBe(flags.length > 0);
      if (visible) expect(text).not.toBe("");
      else expect(text).toBe("");
      expect(text).not.toContain("\uFFFD");
      if (visible && !flags.includes("--token-count"))
        expect(text).toContain("showing tokens 0–2 of");
    },
  );

  it.each([
    { terminal: true, flags: [], summary: true },
    { terminal: true, flags: ["--json"], summary: false },
    { terminal: true, flags: ["--full-output"], summary: false },
    { terminal: true, flags: ["--token-limit", "50"], summary: false },
    { terminal: false, flags: [], summary: false },
  ])(
    "shows a command's summary only to a person ($terminal, $flags)",
    async ({ terminal, flags, summary }) => {
      const argv = ["fixture", ...flags];
      const captured = captureResultOutput(argv, terminal);
      const { output } = captured;
      if (output === undefined) throw new Error("Missing output owner");
      const cli = createCommandCli(output);
      registerCliCommand(cli, "fixture", {
        run: ({ presentInTerminal }) => {
          presentInTerminal?.("Plain summary\n");
          return new CliOutcome(
            { healthy: false },
            { kind: "completedReport" },
          );
        },
      });
      await cli.serve(argv, {
        stdout: (chunk) => captured.destination.write(chunk),
        exit: () => {},
      });
      const text = captured.text();
      if (summary) expect(text).toBe("Plain summary\n");
      else {
        expect(text).toContain("healthy");
        expect(text).not.toContain("Plain summary");
      }
    },
  );
});

describe("failure and discovery output by destination", () => {
  it.each([
    { terminal: true, flags: [], human: true },
    { terminal: false, flags: [], human: false },
    { terminal: true, flags: ["--format", "json"], human: false },
  ])(
    "uses the selected destination for command failure presentation ($terminal, $flags)",
    async ({ terminal, flags, human }) => {
      const argv = ["fixture", ...flags];
      const captured = captureResultOutput(argv, terminal);
      const { output } = captured;
      if (output === undefined) throw new Error("Missing output owner");
      const cli = createCommandCli(output);
      registerCliCommand(cli, "fixture", {
        outputPolicy: "agent-only",
        run: () => {
          throw new Error("fixture command failure");
        },
      });
      let exitCode: number | undefined;
      await cli.serve(argv, {
        stdout: (chunk) => captured.destination.write(chunk),
        exit: (code) => {
          exitCode = code;
        },
      });
      expect(exitCode).toBe(1);
      const text = captured.text();
      if (human) expect(text).toMatch(/^Error: fixture command failure/);
      else if (flags.includes("json")) {
        expect(JSON.parse(text)).toMatchObject({
          code: "UNKNOWN",
          message: "fixture command failure",
        });
        expect(text).toContain('\n  "code":');
      } else {
        expect(text).toContain("code: UNKNOWN");
        expect(text).toContain("message: fixture command failure");
        expect(text).not.toMatch(/^Error:/);
      }
    },
  );

  it.each([
    { arguments_: ["missing-fixture"], failure: true },
    { arguments_: ["mcp", "missing-fixture"], failure: true },
    { arguments_: ["fixture", "--schema"], failure: false },
  ])(
    "uses the selected destination for JSON discovery ($arguments_)",
    async ({ arguments_, failure }) => {
      const values: unknown[] = [];
      for (const terminal of [false, true]) {
        const argv = [...arguments_, "--format", "json"];
        const captured = captureResultOutput(argv, terminal);
        if (captured.output === undefined)
          throw new Error("Missing output owner");
        const cli = createCommandCli(captured.output);
        registerCliCommand(cli, "fixture", {
          run: () => new CliOutcome({ value: 1 }),
        });
        await cli.serve(argv, {
          stdout: (chunk) => captured.destination.write(chunk),
          exit: () => {},
        });
        const text = captured.text();
        const value: unknown = JSON.parse(text);
        if (failure) expect(value).toMatchObject({ code: "COMMAND_NOT_FOUND" });
        expect(text.includes('\n  "')).toBe(terminal);
        values.push(value);
      }
      expect(values[1]).toEqual(values[0]);
    },
  );

  it.each([["missing-fixture"], ["mcp", "missing-fixture"]])(
    "uses the selected destination for human discovery (%j)",
    async (...arguments_) => {
      for (const terminal of [false, true]) {
        const captured = captureResultOutput(arguments_, terminal);
        if (captured.output === undefined)
          throw new Error("Missing output owner");
        const cli = createCommandCli(captured.output);
        await cli.serve(arguments_, {
          stdout: (chunk) => captured.destination.write(chunk),
          exit: () => {},
        });
        const text = captured.text();
        expect(text).toContain("missing-fixture");
        if (terminal) expect(text).toMatch(/^Error:/);
        else expect(text).toContain("code: COMMAND_NOT_FOUND");
      }
    },
  );
});
