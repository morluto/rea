import pino from "pino";
import { expect, it } from "vitest";

import { registerApktoolCommands } from "../../../src/cli/apktoolCommands.js";
import { presentOmittableDefaults } from "../../../src/cli/omittableDefaults.js";
import type { ApktoolRequest } from "../../../src/domain/apktool/apktoolResourceAnalysis.js";
import { ok } from "../../../src/domain/result.js";
import {
  createAnalysisExecution,
  type RequestAnalysisPort,
} from "../../../src/ports/AnalysisProvider.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const decodeResult = (
  strings: readonly { readonly name: string; readonly value: string }[],
  page: {
    readonly offset: number;
    readonly limit: number;
    readonly returned_count: number;
    readonly next_offset: number | null;
  },
) => ({
  strings,
  string_tables: [
    {
      locale: null,
      status: "present",
      strings,
      total_count: 3,
      unparsed_count: 0,
      page,
      coverage: "partial",
    },
  ],
  coverage: "partial",
  limitations: ["Selected string page."],
});

const decodeCli = (value: ReturnType<typeof decodeResult>) => {
  const provider: RequestAnalysisPort<ApktoolRequest> = {
    async inspectAvailability() {
      throw new Error("The decode fixture does not inspect availability.");
    },
    async close() {},
    async execute() {
      return ok(
        createAnalysisExecution(value, {
          id: "apktool",
          name: "Apktool",
          version: null,
        }),
      );
    },
  };
  const cli = createCommandCli();
  registerApktoolCommands(cli, pino({ level: "silent" }), {}, provider);
  presentOmittableDefaults(cli);
  return cli;
};

const delimitedPagination = (stdout: string) => {
  const [metadata, ...rows] = stdout.trimEnd().split(/\r?\n/u);
  expect(metadata).toMatch(/^# rea-delimited-v1 /u);
  return {
    pagination: JSON.parse(metadata!.slice("# rea-delimited-v1 ".length))
      .pagination,
    rows,
  };
};

it.each(["csv", "tsv"] as const)(
  "keeps the primary string-table page cursor on %s exports of normalized_result.strings",
  async (format) => {
    for (const page of [
      { offset: 0, limit: 2, returned_count: 1, next_offset: 1 },
      { offset: 1, limit: 2, returned_count: 1, next_offset: null },
    ]) {
      const cli = decodeCli(
        decodeResult([{ name: "title", value: "Hello" }], page),
      );
      const result = await serveInProcessCli(cli, [
        "decode-android-resources",
        "/targets/Example.apk",
        "--string-offset",
        String(page.offset),
        "--string-limit",
        String(page.limit),
        "--format",
        format,
        "--filter-output",
        "normalized_result.strings",
        "--columns",
        "name",
      ]);
      expect(result.exitCode, result.stdout).toBe(0);
      expect(delimitedPagination(result.stdout)).toEqual({
        pagination: {
          offset: page.offset,
          limit: page.limit,
          returned: page.returned_count,
          total: 3,
          next_offset: page.next_offset,
        },
        rows: ["name", "title"],
      });
    }
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps the string page cursor off %s exports of the tables array and of an empty requested top-level strings copy",
  async (format) => {
    const page = { offset: 1, limit: 2, returned_count: 1, next_offset: null };
    const tablesCli = decodeCli(
      decodeResult([{ name: "title", value: "Hello" }], page),
    );
    const tables = await serveInProcessCli(tablesCli, [
      "decode-android-resources",
      "/targets/Example.apk",
      "--format",
      format,
      "--filter-output",
      "normalized_result.string_tables",
      "--columns",
      "status,total_count",
    ]);
    expect(tables.exitCode, tables.stdout).toBe(0);
    expect(delimitedPagination(tables.stdout).pagination).toEqual({});

    const emptyStrings = decodeResult(
      [{ name: "title", value: "Hello" }],
      page,
    );
    const stringsCli = decodeCli({ ...emptyStrings, strings: [] });
    const strings = await serveInProcessCli(stringsCli, [
      "decode-android-resources",
      "/targets/Example.apk",
      "--string-tables-only",
      "--string-offset",
      String(page.offset),
      "--string-limit",
      String(page.limit),
      "--format",
      format,
      "--filter-output",
      "normalized_result.strings",
      "--columns",
      "name",
    ]);
    expect(strings.exitCode, strings.stdout).toBe(0);
    expect(delimitedPagination(strings.stdout)).toEqual({
      pagination: {},
      rows: ["name"],
    });
  },
);
