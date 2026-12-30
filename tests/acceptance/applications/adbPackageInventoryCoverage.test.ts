import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Ajv2020 } from "ajv/dist/2020.js";
import { expect } from "vitest";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { ADB_TOOL_CONTRACTS } from "../../../src/contracts/adb/adbToolContracts.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const PACKAGE_LINE = "package:/data/app/example/base.apk=com.example.app";

interface AdbSelectorCase {
  readonly command: string;
  readonly field: string;
  readonly valid: string;
  readonly invalid: string;
  readonly constraint: Readonly<Record<string, unknown>>;
  readonly between?: Readonly<Record<string, string>>;
  readonly options?: readonly string[];
}

cliTest.for<AdbSelectorCase>([
  {
    command: "list-adb-directory",
    field: "device-path",
    valid: "/sdcard",
    invalid: "sdcard",
    constraint: { expected: "regex" },
  },
  {
    command: "pull-adb-file",
    field: "device-path",
    valid: "/sdcard/notes.txt",
    invalid: "sdcard/notes.txt",
    constraint: { expected: "regex" },
    options: ["--output-directory", "pulled"],
  },
  {
    command: "push-adb-file",
    field: "device-path",
    valid: "/data/local/tmp/payload.bin",
    invalid: "data/local/tmp/payload.bin",
    constraint: { expected: "regex" },
    between: { "local-path": "payload.bin" },
  },
  {
    command: "resolve-adb-packages",
    field: "query",
    valid: "a".repeat(256),
    invalid: "a".repeat(257),
    constraint: { maximum: 256 },
  },
])(
  "publishes the enforced ADB selector constraint for $command",
  async (
    { command, field, valid, invalid, constraint, between = {}, options = [] },
    { cli },
  ) => {
    const schema = await cli.run({
      arguments: [command, "--schema", "--json"],
    });
    expect(schema.exitCode, schema.stderr).toBe(0);
    const output = schema.json as { args: Parameters<Ajv2020["compile"]>[0] };
    const validate = new Ajv2020({ strict: false }).compile(output.args);
    const leading = { serial: "emulator-5554", ...between };
    expect(validate({ ...leading, [field]: valid })).toBe(true);
    expect(validate({ ...leading, [field]: invalid })).toBe(false);
    const result = await cli.run({
      arguments: [
        command,
        ...Object.values(leading),
        invalid,
        ...options,
        "--json",
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ path: field, ...constraint })],
    });
  },
);

const unrecognized = Array.from(
  { length: 11 },
  (_, index) => `unrecognized row ${String(index + 1)}`,
);
const installedPackage = {
  package_name: "com.example.app",
  base_apk_device_path: "/data/app/example/base.apk",
};
const listings = [
  {
    operation: "list_adb_packages",
    input: {},
    device: "pm list packages -f",
    lines: [PACKAGE_LINE],
    expected: { packages: [installedPackage], scope: "all" },
  },
  {
    operation: "resolve_adb_packages",
    input: { query: "example" },
    device: "pm list packages -f",
    lines: [PACKAGE_LINE],
    expected: { matches: [installedPackage], exact_match: false },
  },
  {
    operation: "list_adb_processes",
    input: {},
    device: "ps -A",
    lines: [
      "USER PID PPID VSZ RSS WCHAN ADDR S NAME",
      "shell 46 1 1 3 wait 0 S adjacent",
    ],
    expected: {
      columns: "USER PID PPID VSZ RSS WCHAN ADDR S NAME",
      processes: [
        {
          user: "shell",
          pid: 46,
          ppid: 1,
          rss: 3,
          state: "S",
          name: "adjacent",
        },
      ],
    },
  },
  {
    operation: "list_adb_features",
    input: {},
    device: "pm list features",
    lines: ["feature:glEsVersion=0x30002"],
    expected: { features: [{ name: "glEsVersion", version: 196610 }] },
  },
] as const;

cliTest.skipIf(process.platform === "win32")(
  "reports unrecognized rows beside the parsed ones through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-adb-listing-coverage-");
    const binary = join(root, "adb");
    const outputs = Object.fromEntries(
      listings.map(({ device, lines }) => [
        `-s emulator-5554 shell ${device}`,
        [...lines, ...unrecognized, ""].join("\n"),
      ]),
    );
    await writeFile(
      binary,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'start-server') process.exit(0);
if (args[0] === 'version') {
  console.log('Android Debug Bridge version 1.0.41\\nVersion 34.0.5-fixture\\nInstalled as ' + process.argv[1]);
  process.exit(0);
}
const output = ${JSON.stringify(outputs)}[args.join(' ')];
if (output === undefined) process.exit(91);
process.stdout.write(output);
`,
      { mode: 0o700 },
    );
    const environment = {
      HOME: root,
      USERPROFILE: root,
      REA_ADB_PATH: binary,
      REA_LOG_LEVEL: "silent",
    };
    const { call } = await connectLocalToolsMcp(environment);

    for (const { operation, input, expected } of listings) {
      const contract = contractNamed(ADB_TOOL_CONTRACTS, operation);
      const output = await cli.run({
        arguments: [
          operation.replaceAll("_", "-"),
          "emulator-5554",
          ...Object.values(input),
          "--json",
        ],
        environment,
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const evidence = contract.outputSchema.parse(output.json);
      expect(evidence.normalized_result, operation).toMatchObject({
        serial: "emulator-5554",
        ...expected,
        unparsed_lines: unrecognized.slice(0, 10),
        coverage: "partial",
      });
      expect(evidence.limitations).toContain(
        "unparsed_lines reports the first 10 of 11 unrecognized lines",
      );
      const reply = await call(operation, {
        serial: "emulator-5554",
        ...input,
      });
      expect(reply.isError).not.toBe(true);
      const structured = contract.outputSchema.parse(reply.structuredContent);
      expect(structured.normalized_result).toEqual(evidence.normalized_result);
      expect(structured.limitations).toEqual(evidence.limitations);
    }
  },
);
