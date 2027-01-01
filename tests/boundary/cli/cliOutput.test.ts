import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPackageWithOptions } from "@electron/asar";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

import { parseCliGlobalArguments } from "../../../src/cliBuiltinArguments.js";
import {
  renderCliOutputArgumentError,
  renderCliDocument,
  renderVersionReport,
  parseCliOutputArguments,
} from "../../../src/cli/cliOutput.js";

const delimitedSelection = (
  format: "csv" | "tsv",
  selector: string,
  columns: string,
) =>
  [
    "--format",
    format,
    "--filter-output",
    selector,
    "--columns",
    columns,
  ] as const;

const outputValidation = (argv: readonly string[]) =>
  parseCliOutputArguments(argv).validation;

describe("CLI output argument boundary", () => {
  it.each(["1.0000000000000001", "-0.99999999999999999"])(
    "rejects a fractional filter index that rounds to an integer (%s)",
    (index) => {
      expect(
        outputValidation(["rows", "--filter-output", `rows[${index}]`]),
      ).toMatchObject({
        ok: false,
        code: "INVALID_OUTPUT_FILTER",
        message: expect.stringContaining("finite integer"),
      });
    },
  );
  it.each(["1.0000000000000000", "-1.0", ".0", "1."])(
    "accepts an integral decimal filter index (%s)",
    (index) => {
      expect(
        outputValidation(["rows", "--filter-output", `rows[${index}]`]),
      ).toEqual({ ok: true });
    },
  );
  it("requires an exact row selector and explicit columns for delimited formats", () => {
    expect(outputValidation(["rows", "--format", "csv"])).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_OUTPUT_COMBINATION",
    });
    expect(
      parseCliOutputArguments([
        "rows",
        ...delimitedSelection(
          "tsv",
          "normalized_result.items",
          "name, version",
        ),
      ]),
    ).toMatchObject({
      columns: ["name", "version"],
      validation: { ok: true },
    });
    for (const fields of ["name,,version", "name,name"])
      expect(
        outputValidation([
          "rows",
          ...delimitedSelection("csv", "items", fields),
        ]),
      ).toMatchObject({ ok: false, code: "INVALID_OUTPUT_VALUE" });
    expect(
      outputValidation(["rows", ...delimitedSelection("csv", "items", "")]),
    ).toMatchObject({ ok: false, code: "MISSING_OUTPUT_VALUE" });
    expect(
      outputValidation([
        "rows",
        ...delimitedSelection("csv", "items", "name"),
        "--token-count",
      ]),
    ).toMatchObject({ ok: false, code: "UNSUPPORTED_OUTPUT_COMBINATION" });
  });

  it.each([
    ...Array.from({ length: 0x9f - 0x7f + 1 }, (_, index) =>
      String.fromCodePoint(0x7f + index),
    ),
    "\u2028",
    "\u2029",
    "\ufffe",
    "\uffff",
  ])(
    "preserves special characters in YAML argument errors (%j)",
    (character) => {
      const validation = outputValidation([
        "guidance",
        "--format",
        "yaml",
        "--token-limit",
        `x${character}y`,
      ]);
      if (validation.ok) throw new Error("Expected an invalid token limit");
      const text = renderCliOutputArgumentError(validation);
      expect(text).not.toContain(character);
      expect(parseYaml(text)).toEqual({
        ok: false,
        error: { code: "INVALID_OUTPUT_VALUE", message: validation.message },
      });
    },
  );

  it("rejects token windows that would corrupt structured output", () => {
    for (const format of ["json", "jsonl", "yaml"] as const) {
      const validation = outputValidation([
        "providers",
        "--token-limit",
        "5",
        "--format",
        format,
      ]);
      expect(validation).toMatchObject({
        ok: false,
        format,
        code: "UNSUPPORTED_OUTPUT_COMBINATION",
      });
      if (!validation.ok) {
        const rendered = renderCliOutputArgumentError(validation);
        expect(rendered).not.toContain("[truncated:");
        if (format === "jsonl")
          expect(JSON.parse(rendered)).toMatchObject({
            $rea: "jsonl/v1",
            type: "error",
            result: {
              ok: false,
              error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
            },
          });
        else if (format === "json")
          expect(JSON.parse(rendered)).toMatchObject({
            ok: false,
            error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
          });
        else
          expect(rendered).toMatch(
            /^ok: false\nerror:\n  code: UNSUPPORTED_OUTPUT_COMBINATION\n/u,
          );
      }
    }
    expect(
      outputValidation(["providers", "--token-limit", "5", "--format", "toon"]),
    ).toEqual({ ok: true });
    expect(outputValidation(["providers", "--token-count", "--json"])).toEqual({
      ok: true,
    });
  });
});

it.each([false, true])(
  "preserves strings containing exact JSON numeric literals (terminal: %s)",
  (stdoutIsTerminal) => {
    const values = ["[9007199254740993]", "[1e400]"];
    const output = renderCliDocument(values, "json", stdoutIsTerminal);
    expect(JSON.parse(output)).toEqual(values);
  },
);

it("keeps an empty-object array under its Markdown heading", () => {
  expect(renderCliDocument({ empty: [{}] }, "md", false)).toBe(
    "## empty\n\n\\[\\{\\}\\]\n",
  );
});

it("preserves flag-shaped values consumed by valued output options", () => {
  expect(
    parseCliGlobalArguments([
      "--filter-output",
      "--columns",
      "providers",
      "--json",
    ]).arguments,
  ).toEqual(["--filter-output", "--columns", "providers", "--json"]);
});

describe("CLI output value admission", () => {
  it.each(["--token-limit", "--token-offset"])(
    "rejects invalid %s values before dispatch and preserves later JSON selection",
    (flag) => {
      for (const value of [
        "-1",
        "0.5",
        "NaN",
        "Infinity",
        "9007199254740992",
        "0x10",
        "1e3",
        " 16 ",
      ]) {
        const validation = outputValidation([
          "providers",
          flag,
          value,
          "--json",
        ]);
        expect(validation).toMatchObject({
          ok: false,
          format: "json",
          code: "INVALID_OUTPUT_VALUE",
        });
        if (!validation.ok)
          expect(
            JSON.parse(renderCliOutputArgumentError(validation)),
          ).toMatchObject({
            ok: false,
            error: { code: "INVALID_OUTPUT_VALUE" },
          });
      }
      for (const value of ["0", "1", "010", "9007199254740991"])
        expect(outputValidation(["providers", flag, value])).toEqual({
          ok: true,
        });
    },
  );

  it("retains valid output selections on either side of a malformed value", () => {
    for (const arguments_ of [
      ["--json", "--format", "invalid"],
      ["--format", "invalid", "--json"],
      ["--token-limit", "invalid", "--json"],
    ])
      expect(outputValidation(arguments_)).toMatchObject({
        ok: false,
        format: "json",
        code: "INVALID_OUTPUT_VALUE",
      });
    expect(
      outputValidation(["--format", "jsonl", "--format", "invalid"]),
    ).toMatchObject({
      ok: false,
      format: "jsonl",
      code: "INVALID_OUTPUT_VALUE",
    });
    expect(
      outputValidation(["--format", "yaml", "--token-offset", "-1"]),
    ).toMatchObject({
      ok: false,
      format: "yaml",
      code: "INVALID_OUTPUT_VALUE",
    });
  });
});

describe("CLI output flag value forms", () => {
  it.each(["--filter-output", "--format", "--token-limit", "--token-offset"])(
    "preserves a flag-shaped spaced value owned by %s",
    (flag) => {
      expect(
        parseCliGlobalArguments([flag, "--format=json", "providers", "--json"])
          .arguments,
      ).toEqual([flag, "--format=json", "providers", "--json"]);
    },
  );

  workspaceCliTest(
    "keeps a flag-shaped filter value equivalent in spaced and equals forms",
    async ({ cli }) => {
      for (const filter of [
        ["--filter-output", "--format=json"],
        ["--filter-output=--format=json"],
      ]) {
        const result = await cli.run({
          arguments: [...filter, "providers", "--json"],
        });
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({});
        expect(result.stderr).toBe("");
      }
    },
  );

  it("splits only the equals forms of valued output flags", () => {
    expect(
      parseCliGlobalArguments([
        "inspect-sqlite-database",
        "--table=a=b",
        "--format=json",
        "--filter-output=a.b,c[0,1]",
        "--token-limit=5",
        "--token-offset=",
        "--json",
        "--format-hint=x",
      ]).arguments,
    ).toEqual([
      "inspect-sqlite-database",
      "--table=a=b",
      "--format",
      "json",
      "--filter-output",
      "a.b,c[0,1]",
      "--token-limit",
      "5",
      "--token-offset",
      "",
      "--json",
      "--format-hint=x",
    ]);
  });

  it("reports a missing value only for a flag the parser did not consume", () => {
    expect(
      outputValidation([
        "capabilities",
        "--json",
        "--filter-output",
        "--format",
      ]),
    ).toEqual({ ok: true });
    expect(
      outputValidation(["capabilities", "--json", "--format"]),
    ).toMatchObject({ ok: false, code: "MISSING_OUTPUT_VALUE" });
  });
});

describe("CLI output filter slice validation", () => {
  const freshProviderFilter = (filter: string) => ({
    freshProcess: true,
    arguments: ["providers", "--json", "--filter-output", filter],
  });

  it.each([
    "providers[",
    "providers[0,1].name[",
    "name,providers[",
    "][,]",
    "providers],name[0,1]",
    "providers[0]].name",
  ])("rejects malformed filter %s during argument validation", (filter) => {
    expect(
      outputValidation(["providers", "--json", "--filter-output", filter]),
    ).toMatchObject({ ok: false, code: "INVALID_OUTPUT_FILTER" });
  });

  it("validates the effective filter and gives malformed output values precedence", () => {
    for (const arguments_ of [
      [
        "--filter-output",
        "providers[",
        "--filter-output",
        "capabilities[0,1].provider.id,open",
      ],
      ["--filter-output", "capabilities[-1,].provider.id"],
      ["--filter-output", "capabilities[[0,1]"],
      ["--filter-output", "capabilities[[0,1],open"],
    ])
      expect(outputValidation(arguments_)).toEqual({
        ok: true,
      });
    expect(
      outputValidation([
        "--format",
        "invalid",
        "--filter-output",
        "providers[",
      ]),
    ).toMatchObject({ ok: false, code: "INVALID_OUTPUT_VALUE" });
  });

  workspaceCliTest(
    "fails promptly across output formats without invoking the command",
    async ({ cli }) => {
      for (const format of ["json", "jsonl", "yaml", "toon", "md"]) {
        const result = await cli.run({
          arguments: [
            "analyze",
            "/absent/target",
            "--format",
            format,
            "--filter-output",
            "result[0,1].name[",
          ],
        });
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain("INVALID_OUTPUT_FILTER");
        expect(result.stdout).toContain("closing ]");
        expect(result.stderr).toBe("");
      }
      const splitPath = await cli.run({
        arguments: ["providers", "--json", "--filter-output", "][,]"],
      });
      expect(splitPath.exitCode).toBe(1);
      expect(splitPath.json).toMatchObject({
        ok: false,
        error: { code: "INVALID_OUTPUT_FILTER" },
      });
    },
  );

  workspaceCliTest(
    "refuses extra slice bounds instead of returning a partial selection",
    async ({ cli }) => {
      const result = await cli.run(
        freshProviderFilter("capabilities[0,1,2].provider.id"),
      );
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        ok: false,
        error: {
          code: "INVALID_OUTPUT_FILTER",
          message: expect.stringContaining("Use [start,end]."),
        },
      });
      expect(result.stderr).toBe("");
    },
  );

  workspaceCliTest(
    "rejects a nonnumeric slice bound instead of returning no rows",
    async ({ cli }) => {
      for (const bounds of ["0,2x", "Infinity", "0,Infinity", "0x10"]) {
        const result = await cli.run(
          freshProviderFilter(`capabilities[${bounds}].provider.id`),
        );
        expect(result.exitCode).toBe(1);
        expect(result.json).toMatchObject({
          ok: false,
          error: {
            code: "INVALID_OUTPUT_FILTER",
            message: expect.stringContaining("nonnumeric slice bound"),
          },
        });
      }
    },
  );

  workspaceCliTest(
    "rejects non-integer array indices with a CLI filter error",
    async ({ cli }) => {
      for (const index of ["1.75", "-1.75", "[0"]) {
        const result = await cli.run(
          freshProviderFilter(`capabilities[${index}].provider.id`),
        );
        expect(result.exitCode).toBe(1);
        expect(result.json).toMatchObject({
          ok: false,
          error: {
            code: "INVALID_OUTPUT_FILTER",
            message: expect.stringContaining("finite integer"),
          },
        });
      }
    },
  );

  workspaceCliTest(
    "preserves --filter-output selections on over-budget CLI Evidence instead of returning {}",
    async ({ cli, workspace }) => {
      const target = workspace.path("entropy-over-budget.bin");
      await writeFile(target, Buffer.alloc(64 * 1024, 0x41));
      const result = await cli.run({
        delivery: "budgeted",
        environment: { REA_AGENT_RESULT_BUDGET_BYTES: "4096" },
        arguments: [
          "inspect-byte-entropy",
          target,
          "--block-size",
          "256",
          "--json",
          "--filter-output",
          "normalized_result.file_entropy",
        ],
      });
      expect(result.exitCode).toBe(0);
      expect(result.json).toEqual({
        normalized_result: { file_entropy: 0 },
      });
    },
  );

  workspaceCliTest(
    "retains closed slices and multiple filter paths",
    async ({ cli }) => {
      const result = await cli.run({
        arguments: [
          "providers",
          "--json",
          "--filter-output",
          "capabilities[0,1].provider.id,open",
        ],
      });
      expect(result.exitCode).toBe(0);
      expect(result.json).toEqual({
        capabilities: [{ provider: { id: expect.any(String) } }],
        open: false,
      });
    },
  );

  workspaceCliTest(
    "emits the first capability and the later filter after a legacy slice",
    async ({ cli }) => {
      const full = await cli.run({ arguments: ["providers", "--json"] });
      expect(full.exitCode).toBe(0);
      const unfiltered = JSON.parse(full.stdout) as { capabilities: unknown[] };
      expect(unfiltered.capabilities[0]).toEqual(expect.any(Object));

      const result = await cli.run(
        freshProviderFilter("capabilities[[0,1],open"),
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        capabilities: [unfiltered.capabilities[0]],
        open: false,
      });
    },
  );
});

describe("CLI output valued-flag parsing", () => {
  workspaceCliTest(
    "preserves complete JSON errors when native builtin flags follow unusual arguments",
    async ({ cli }) => {
      const result = await cli.run({
        arguments: ["providers", "--format=json", "--token-limit=5"],
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).not.toContain("[truncated:");
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
      });
    },
  );

  workspaceCliTest(
    "reads no output controls after a bare separator",
    async ({ cli }) => {
      for (const [arguments_, json] of [
        [["providers", "--json", "--", "--format", "yaml"], true],
        [["providers", "--json", "--", "--token-limit"], true],
        [["providers", "--", "--json", "--token-limit", "5"], false],
      ] as const) {
        const result = await cli.run({ arguments: arguments_ });
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain("Unexpected positional arguments:");
        expect(result.stdout.startsWith("{")).toBe(json);
      }
    },
  );

  workspaceCliTest(
    "names missing output values and honors equals-style output values",
    async ({ cli }) => {
      for (const [arguments_, flag] of [
        [["capabilities", "--json", "--format", ""], "--format"],
        [["capabilities", "--json", "--filter-output", ""], "--filter-output"],
        [["capabilities", "--json", "--token-limit", ""], "--token-limit"],
        [["capabilities", "--json", "--token-offset="], "--token-offset"],
        [["capabilities", "--format"], "--format"],
      ] as const) {
        const result = await cli.run({ arguments: arguments_ });
        expect(result.exitCode).toBe(1);
        expect(result.stdout).not.toContain("[truncated:");
        expect(result.json).toMatchObject({
          ok: false,
          error: {
            code: "MISSING_OUTPUT_VALUE",
            message: expect.stringContaining(`${flag} requires a value`),
          },
        });
      }
      const equalsForms = await cli.run({
        arguments: [
          "capabilities",
          "--format=json",
          "--filter-output=capabilities[0,1]",
        ],
      });
      expect(equalsForms.exitCode).toBe(0);
      expect(equalsForms.json).toMatchObject({
        capabilities: [expect.any(Object)],
      });
      const emptyFormatWithTokenWindow = await cli.run({
        arguments: [
          "capabilities",
          "--json",
          "--format",
          "",
          "--token-limit",
          "5",
        ],
      });
      expect(emptyFormatWithTokenWindow.exitCode).toBe(1);
      expect(emptyFormatWithTokenWindow.stdout).not.toContain("[truncated:");
      expect(emptyFormatWithTokenWindow.json).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
      });

      for (const arguments_ of [
        ["capabilities", "--json", "--token-limit", "not-a-number"],
        [
          "capabilities",
          "--format",
          "unsupported-format",
          "--json",
          "--token-limit",
          "5",
        ],
      ]) {
        const result = await cli.run({ arguments: arguments_ });
        expect(result.exitCode).toBe(1);
        expect(result.json).toMatchObject({
          ok: false,
          error: { code: "INVALID_OUTPUT_VALUE" },
        });
        expect(result.stdout).not.toContain("[truncated:");
      }
    },
  );
});

describe("compiled CLI filter results", () => {
  workspaceCliTest(
    "writes an empty YAML document and rejects a missing JSONL collection",
    async ({ cli }) => {
      const run = (format: string) =>
        cli.run({
          arguments: [
            "providers",
            "--format",
            format,
            "--filter-output",
            "missing",
          ],
        });
      const yaml = await run("yaml");
      expect(yaml.exitCode).toBe(0);
      expect(yaml.stdout.trim()).toBe("{}");
      const jsonLines = await run("jsonl");
      expect(jsonLines.exitCode).toBe(1);
      expect(JSON.parse(jsonLines.stdout)).toMatchObject({
        $rea: "jsonl/v1",
        type: "error",
        result: {
          code: "invalid_request",
          details: {
            issues: [{ observed: [{ path: ["missing"], shape: "absent" }] }],
          },
        },
      });
    },
  );

  workspaceCliTest(
    "emits valid JSON when an output filter misses the top-level result",
    async ({ cli }) => {
      const result = await cli.run({
        arguments: [
          "analyze-javascript-application",
          "tests/conformance/readiness/javascript-cli",
          "--format",
          "json",
          "--filter-output",
          "summary",
        ],
      });
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "{}\n",
        stderr: expect.stringContaining('"rea_progress":'),
        json: {},
      });
      const nested = await cli.run({
        arguments: [
          "analyze-javascript-application",
          "tests/conformance/readiness/javascript-cli",
          "--format",
          "json",
          "--filter-output",
          "normalized_result.not_a_field",
        ],
      });
      expect(nested).toMatchObject({
        exitCode: 0,
        stderr: expect.stringContaining('"rea_progress":'),
        json: { normalized_result: {} },
      });
      const selected = await cli.run({
        arguments: [
          "analyze-javascript-application",
          "tests/conformance/readiness/javascript-cli",
          "--format",
          "json",
          "--filter-output",
          "normalized_result.summary",
        ],
      });
      expect(selected).toMatchObject({
        exitCode: 0,
        stderr: expect.stringContaining('"rea_progress":'),
        json: {
          normalized_result: {
            summary: expect.objectContaining({ browser_windows: 0 }),
          },
        },
      });
    },
  );
});

describe("compiled CLI argument diagnostics", () => {
  workspaceCliTest(
    "preserves missing-argument coordinates through dispatcher formatters",
    async ({ cli }) => {
      const json = await cli.run({ arguments: ["--json", "analyze"] });
      expect(json).toMatchObject({
        exitCode: 1,
        json: {
          code: "VALIDATION_ERROR",
          message: expect.stringMatching(/\S/u),
          fieldErrors: [
            {
              path: "path",
              code: "invalid_type",
              missing: true,
              expected: "string",
            },
          ],
        },
      });
      for (const arguments_ of [
        ["analyze"],
        ["--format", "yaml", "analyze"],
        ["--full-output", "analyze"],
      ]) {
        const result = await cli.run({ arguments: arguments_ });
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain("VALIDATION_ERROR");
        expect(result.stdout).toContain("fieldErrors");
        expect(result.stdout).toContain("path");
        expect(result.stdout).toContain("expected string");
      }
    },
  );

  workspaceCliTest(
    "preserves invalid option names and enum constraints in structured diagnostics",
    async ({ cli }) => {
      const result = await cli.run({
        arguments: [
          "search",
          "/caller/local/input",
          "needle",
          "--kind",
          "unrecognized",
          "--json",
        ],
      });
      expect(result).toMatchObject({
        exitCode: 1,
        json: {
          code: "VALIDATION_ERROR",
          fieldErrors: [
            {
              path: "kind",
              code: "invalid_value",
              missing: false,
              message: expect.stringContaining('"strings"|"procedures"'),
            },
          ],
        },
      });
    },
  );

  workspaceCliTest(
    "prints field-specific missing-argument recovery in terminal mode",
    async ({ processes }) => {
      const result = await processes.run(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          [
            'import { createCli } from "./dist/cli.js";',
            'Object.defineProperty(process.stdout, "isTTY", { value: true });',
            'await createCli({}).serve(["analyze"], { exit: (code) => { process.exitCode = code; } });',
          ].join("\n"),
        ],
        { cwd: process.cwd() },
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(
        "Error: missing required argument <path>",
      );
      expect(result.stdout).toContain("See below for usage.");
    },
  );
});

describe("compiled CLI artifact diagnostics", () => {
  workspaceCliTest(
    "preserves artifact diagnostics in JSON output",
    async ({ cli, workspace }) => {
      const source = workspace.path("source");
      await mkdir(source);
      await writeFile(join(source, "main.js"), "console.log('ok');\n");
      const archive = workspace.path("fixture.asar");
      await createPackageWithOptions(source, archive, { unpack: "*.js" });
      await writeFile(join(`${archive}.unpacked`, "main.js"), "changed();\n");

      const result = await cli.run({
        arguments: ["--json", "inspect-artifact", archive],
      });
      expect(result.exitCode).toBe(1);
      const sha256 = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      expect(result.json).toMatchObject({
        code: "artifact_integrity_mismatch",
        details: {
          logical_path: "main.js",
          declared_sha256: sha256("console.log('ok');\n"),
          calculated_sha256: sha256("changed();\n"),
          unpacked: true,
        },
      });
    },
  );
});

describe("CLI update root alias", () => {
  it.each([
    [
      ["--format=yaml", "--update", "--full-output"],
      ["update", "--format", "yaml", "--full-output"],
    ],
    [
      ["--update", "--token-limit=100", "--token-count"],
      ["update", "--token-limit", "100", "--token-count"],
    ],
    [["--update", "--update"], ["update"]],
    [
      ["--filter-output", "--update"],
      ["--filter-output", "--update"],
    ],
    [
      ["--filter-output=--update", "--update"],
      ["update", "--filter-output", "--update"],
    ],
    [
      ["--", "--update"],
      ["--", "--update"],
    ],
    [
      ["--config", "--update"],
      ["--config", "--update"],
    ],
  ])(
    "routes only an unambiguous root update while retaining option data: %j",
    (input, expected) => {
      expect(parseCliGlobalArguments(input).arguments).toEqual(expected);
    },
  );
});

describe("version report requests", () => {
  it.each([
    [["--version"], "bare"],
    [["--timings=false", "--version"], "bare"],
    [["--version", "--help"], undefined],
    [["--version", "--format=toon"], "toon"],
    [["--version", "--json", "--", "--no-timings"], undefined],
    [["--version", "--json", "--filter-output", "--no-timings"], undefined],
    [["providers", "--version", "--json"], undefined],
    [["--version", "1", "--json"], undefined],
    [["--version", "--json", "--token-count"], undefined],
    [["--version", "--format", "xml"], undefined],
    [["--version", "--format"], undefined],
    [["--json"], undefined],
  ] as const)("reads %j as format %s", (arguments_, expected) => {
    expect(parseCliOutputArguments(arguments_).versionReportFormat).toBe(
      expected,
    );
  });
});

describe("version report rendering", () => {
  const host = {
    packageName: "rea-agents",
    packageVersion: "6.7.0",
    versions: { node: "24.22.1" },
    platform: "linux",
    architecture: "x64",
  };

  it("indents JSON for a terminal and compacts it when piped", () => {
    const terminal = renderVersionReport(
      parseCliOutputArguments(["--version", "--json"]),
      host,
      true,
    );
    const piped = renderVersionReport(
      parseCliOutputArguments(["--version", "--json"]),
      host,
      false,
    );

    expect(terminal?.split("\n").length).toBeGreaterThan(2);
    expect(piped?.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(terminal ?? "")).toEqual(JSON.parse(piped ?? ""));
  });
});

describe("unknown MCP subcommand correction", () => {
  workspaceCliTest(
    "keeps the correction on the subcommand after timing globals",
    async ({ cli }) => {
      for (const timing of ["--timings", "--no-timings", "--timings=false"]) {
        const timed = await cli.run({
          arguments: [timing, "mcp", timing, "ad", "--format", "json"],
        });
        expect(timed.json).toMatchObject({
          cta: {
            commands: [
              { command: `rea ${timing} mcp ${timing} add --format json` },
              {},
            ],
          },
        });
      }
    },
  );
});

describe("unknown MCP subcommand output", () => {
  workspaceCliTest(
    "reports the rejection in the explicitly selected format",
    async ({ cli }) => {
      const expected = {
        code: "COMMAND_NOT_FOUND",
        message: "'bogus' is not a command for 'rea mcp'.",
        cta: {
          commands: [
            {
              command: "rea mcp --help",
              description: "see all available commands",
            },
          ],
        },
      };
      for (const selection of [["--format", "json"], ["--json"]]) {
        const result = await cli.run({
          arguments: ["mcp", "bogus", ...selection],
        });
        expect(result.exitCode).toBe(1);
        expect(result.json).toMatchObject(expected);
        expect(result.stdout).toBe(`${JSON.stringify(result.json)}\n`);
      }
      const yaml = await cli.run({
        arguments: ["mcp", "bogus", "--format", "yaml"],
      });
      expect(yaml.exitCode).toBe(1);
      expect(yaml.stdout).toContain("    - command: rea mcp --help\n");
      const markdown = await cli.run({
        arguments: ["mcp", "bogus", "--format", "md"],
      });
      expect(markdown.exitCode).toBe(1);
      expect(markdown.stdout).toMatch(/^## code\n\nCOMMAND_NOT_FOUND\n/u);
      const jsonLines = await cli.run({
        arguments: ["mcp", "bogus", "--format", "jsonl"],
      });
      expect(jsonLines.exitCode).toBe(1);
      expect(JSON.parse(jsonLines.stdout)).toMatchObject({
        type: "error",
        ok: false,
        result: expected,
      });
      const suggested = await cli.run({
        arguments: ["mcp", "ad", "--format", "json"],
      });
      expect(suggested.json).toMatchObject({
        message: "'ad' is not a command for 'rea mcp'. Did you mean 'add'?",
        cta: { commands: [{ command: "rea mcp add --format json" }, {}] },
      });
      const optionValue = await cli.run({
        arguments: ["mcp", "ad", "--command", "ad", "--json"],
      });
      expect(optionValue.json).toMatchObject({
        cta: { commands: [{ command: "rea mcp add --command ad --json" }, {}] },
      });
      const manifest = await cli.run({
        arguments: ["mcp", "bogus", "--llms", "--json"],
      });
      expect(manifest.exitCode).toBe(0);
      expect(manifest.stdout).not.toContain("COMMAND_NOT_FOUND");
      for (const arguments_ of [
        ["mcp", "ad", ...delimitedSelection("csv", "cta.commands", "--llms")],
        ["mcp", "ad", "--json", "--filter-output", "--llms"],
      ]) {
        const builtinValue = await cli.run({ arguments: arguments_ });
        expect(builtinValue.exitCode).toBe(1);
        expect(JSON.parse(builtinValue.stdout)).toMatchObject({
          code: "COMMAND_NOT_FOUND",
        });
      }
      const delimited = await cli.run({
        arguments: [
          "mcp",
          "ad",
          ...delimitedSelection("csv", "cta.commands", "command"),
        ],
      });
      expect(delimited.exitCode).toBe(1);
      expect(delimited.stdout).toContain(
        "rea mcp add --format csv --filter-output cta.commands --columns command",
      );
      const spaced = await cli.run({
        arguments: ["mcp", "ad", "--command", "/path with spaces", "--json"],
      });
      expect(spaced.json).toMatchObject({
        message: "'ad' is not a command for 'rea mcp'. Did you mean 'add'?",
        cta: {
          commands: [
            {
              command: "rea mcp --help",
              description: "see all available commands",
            },
          ],
        },
      });
      expect(spaced.stdout).not.toContain("rea mcp add");
      for (const shellActive of ["@args", "%PATH%", "=node"]) {
        const result = await cli.run({
          arguments: ["mcp", "ad", "--command", shellActive, "--json"],
        });
        expect(result.exitCode).toBe(1);
        expect(result.stdout).not.toContain("rea mcp add");
        expect(result.json).toMatchObject({
          cta: { commands: [{ command: "rea mcp --help" }] },
        });
      }
      const emphasis = await cli.run({
        arguments: ["mcp", "*oops*", "--format", "md"],
      });
      expect(emphasis.exitCode).toBe(1);
      expect(emphasis.stdout).toContain("'\\*oops\\*' is not a command");
      const help = await cli.run({ arguments: ["mcp", "", "--json"] });
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("rea mcp");
      const toon = await cli.run({ arguments: ["mcp", "bogus"] });
      expect(toon.exitCode).toBe(1);
      expect(toon.stdout).toMatch(/^code: COMMAND_NOT_FOUND\n/u);
    },
  );
});
