import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import pino from "pino";
import { expect, it, vi } from "vitest";
import { registerCoreNativeCommands } from "../../../src/cli/coreNativeCommands.js";
import { admitOneShotOperation } from "../../../src/application/oneShotOperationInput.js";

const registry = () => {
  const run = vi.fn(async () => ({
    ok: false as const,
    error: new AnalysisInputError("search_instructions", {
      userMessage: "Admitted query control",
    }),
  }));
  const cli = createCommandCli();
  registerCoreNativeCommands(cli, pino({ enabled: false }), run);
  return { cli, run };
};

it("forwards the caller's query, scope and paging controls", async () => {
  const { cli, run } = registry();
  await cli.serve(
    [
      "search-instructions",
      "/selected",
      "--mnemonic",
      "^MOV",
      "--operand",
      "EAX",
      "--scalar",
      "-0x80",
      "--scalar-mask",
      "0xff",
      "--mode",
      "regex",
      "--case-sensitive",
      "--start",
      "0x10",
      "--end",
      "0x20",
      "--cursor",
      "next",
      "--limit",
      "7",
      "--provider",
      "ghidra",
      "--json",
    ],
    { stdout: () => undefined, exit: () => undefined },
  );
  expect(run).toHaveBeenCalledExactlyOnceWith(
    "/selected",
    "search_instructions",
    {
      mnemonic: "^MOV",
      operand: "EAX",
      scalar: "-0x80",
      scalar_mask: "0xff",
      mode: "regex",
      case_sensitive: true,
      start: "0x10",
      end: "0x20",
      cursor: "next",
      limit: 7,
    },
    expect.objectContaining({ providerId: "ghidra" }),
  );
});

it("scopes one procedure and keeps omitted controls omitted", async () => {
  const { cli, run } = registry();
  await cli.serve(
    [
      "search-instructions",
      "/selected",
      "--scalar",
      "1518500249",
      "--procedure",
      "main",
      "--json",
    ],
    { stdout: () => undefined, exit: () => undefined },
  );
  expect(run).toHaveBeenCalledExactlyOnceWith(
    "/selected",
    "search_instructions",
    { scalar: "1518500249", procedure: "main" },
    expect.any(Object),
  );
});

it("refuses an empty query at one-shot admission with a typed argument issue", async () => {
  const admitted = await admitOneShotOperation("search_instructions", {
    procedure: "main",
  });
  expect(admitted).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          message: "Supply at least one of mnemonic, operand, or scalar",
        }),
      ],
    },
  });
});

it("forwards admitted original strings and caller-selected search/provider controls", async () => {
  const { cli, run } = registry();
  await cli.serve(
    [
      "search-bytes",
      "/selected",
      "ab ?? CD",
      "--mask",
      "FF 00 ff",
      "--start",
      "0x10",
      "--end",
      "0x20",
      "--cursor",
      "next",
      "--limit",
      "7",
      "--provider",
      "ghidra",
      "--json",
    ],
    { stdout: () => undefined, exit: () => undefined },
  );
  expect(run).toHaveBeenCalledExactlyOnceWith(
    "/selected",
    "search_bytes",
    {
      pattern: "ab ?? CD",
      mask: "FF 00 ff",
      start: "0x10",
      end: "0x20",
      cursor: "next",
      limit: 7,
    },
    expect.objectContaining({ providerId: "ghidra" }),
  );
});

it("keeps omitted mask and limit selections omitted", async () => {
  const { cli, run } = registry();
  await cli.serve(["search-bytes", "/selected", "AB", "--json"], {
    stdout: () => undefined,
    exit: () => undefined,
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(
    "/selected",
    "search_bytes",
    { pattern: "AB" },
    expect.any(Object),
  );
});
