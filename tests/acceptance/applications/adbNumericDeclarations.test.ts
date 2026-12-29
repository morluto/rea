import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { ADB_TOOL_CONTRACTS } from "../../../src/contracts/adb/adbToolContracts.js";
import { adbDisplayPartialObservationSchema } from "../../../src/domain/adb/adbDeviceAnalysis.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  cliTest,
  type CliInvocation,
  type SharedMcpCall,
  type TestCli,
} from "../../support/cli/cliFixture.js";

const SERIAL = "numeric-declarations-device";
const PACKAGE = "com.example.numeric";
const UNSAFE = "9007199254740993";
const VERSION_NAME = "  caller version\t  ";

const createNumericAdbFixture = async () => {
  const root = await createTestTempDirectory("rea-adb-numeric-declarations-");
  const binary = join(root, "adb");
  const size = join(root, "size.txt");
  const density = join(root, "density.txt");
  const packageDetails = join(root, "package.txt");
  await writeFile(
    binary,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === 'start-server') process.exit(0);
if (args.length === 1 && args[0] === 'version') {
  console.log('Android Debug Bridge version 1.0.41\\nVersion 34.0.5-fixture\\nInstalled as ' + process.argv[1]);
  process.exit(0);
}
const outputs = new Map([
  [${JSON.stringify(`-s ${SERIAL} shell wm size`)}, ${JSON.stringify(size)}],
  [${JSON.stringify(`-s ${SERIAL} shell wm density`)}, ${JSON.stringify(density)}],
  [${JSON.stringify(`-s ${SERIAL} shell dumpsys package ${PACKAGE}`)}, ${JSON.stringify(packageDetails)}],
]);
const path = outputs.get(args.join(' '));
if (path === undefined) process.exit(91);
process.stdout.write(require('node:fs').readFileSync(path));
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
  return { environment, size, density, packageDetails, call };
};

const inspectThroughBoth = async (
  cli: TestCli,
  invocation: CliInvocation,
  call: () => ReturnType<SharedMcpCall>,
) => {
  const results = await Promise.allSettled([cli.run(invocation), call()]);
  const [output, reply] = results;
  if (output.status === "rejected" || reply.status === "rejected")
    throw new AggregateError(
      results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      ),
      "ADB numeric parity probes did not complete",
    );
  return [output.value, reply.value] as const;
};

const cappedSizeIssues = Array.from({ length: 6 }, (_, index) => ({
  command: "wm size",
  field: "override_size",
  reason: "invalid_format",
  raw_line: ` \tOverride size: malformed-${String(index)}  \t`,
}));
const cappedDensityIssues = Array.from({ length: 6 }, (_, index) => ({
  command: "wm density",
  field: "override_density",
  reason: "nonpositive",
  raw_line: ` \tOverride density: 0${" ".repeat(index + 1)}\t`,
}));

const displayScenarios = [
  {
    name: "absent optional declarations",
    size: "Physical size: 1080x2340\n",
    density: "420\n",
    physical_size: { width: 1080, height: 2340 },
    override_size: null,
    physical_density: 420,
    override_density: null,
    issues: [],
    coverage: "complete",
  },
  {
    name: "unknown density without a malformed declaration",
    size: "Physical size: 1080x2340\n",
    density: "\n",
    physical_size: { width: 1080, height: 2340 },
    override_size: null,
    physical_density: null,
    override_density: null,
    issues: [],
    coverage: "partial",
  },
  {
    name: "one issue sample bound across both commands",
    size: [
      "Physical size: 1080x2340",
      ...cappedSizeIssues.map(({ raw_line }) => raw_line),
      "",
    ].join("\n"),
    density: [
      "Physical density: 420",
      ...cappedDensityIssues.map(({ raw_line }) => raw_line),
      "",
    ].join("\n"),
    physical_size: { width: 1080, height: 2340 },
    override_size: null,
    physical_density: 420,
    override_density: null,
    issues: [...cappedSizeIssues, ...cappedDensityIssues],
    coverage: "partial",
  },
];

cliTest.skipIf(process.platform === "win32")(
  "returns display nulls, coverage and bounded numeric issues through CLI and MCP",
  async ({ cli }) => {
    const fixture = await createNumericAdbFixture();
    const contract = contractNamed(ADB_TOOL_CONTRACTS, "inspect_adb_display");
    for (const scenario of displayScenarios) {
      await writeFile(fixture.size, scenario.size);
      await writeFile(fixture.density, scenario.density);
      const invocation = {
        arguments: ["inspect-adb-display", SERIAL, "--json"],
        environment: fixture.environment,
      };
      const [output, reply] = await inspectThroughBoth(
        cli,
        { ...invocation, freshProcess: scenario === displayScenarios[0] },
        () => fixture.call("inspect_adb_display", { serial: SERIAL }),
      );
      expect(output.exitCode, `${scenario.name}: ${output.stderr}`).toBe(0);
      const evidence = contract.outputSchema.parse(output.json);
      expect(evidence.parameters).toEqual({ serial: SERIAL });
      expect(evidence.normalized_result).toMatchObject({
        serial: SERIAL,
        physical_size: scenario.physical_size,
        override_size: scenario.override_size,
        physical_density: scenario.physical_density,
        override_density: scenario.override_density,
        numeric_issues: {
          sample: scenario.issues.slice(0, 10),
          total: scenario.issues.length,
        },
        coverage: scenario.coverage,
      });
      expect(reply.isError).not.toBe(true);
      const structured = contract.outputSchema.parse(reply.structuredContent);
      expect(structured.normalized_result).toEqual(evidence.normalized_result);
      expect(structured.limitations).toEqual(evidence.limitations);
    }
  },
);

cliTest.skipIf(process.platform === "win32")(
  "returns typed partial display facts instead of success for absent or malformed physical size",
  async ({ cli }) => {
    const fixture = await createNumericAdbFixture();
    await writeFile(
      fixture.density,
      "Physical density: 320\nOverride density: 480\n",
    );
    for (const [value, reason] of [
      [null, null],
      [`${UNSAFE}x2`, "unsafe_integer"],
    ] as const) {
      const raw = value === null ? null : ` \tPhysical size: ${value}  \t`;
      await writeFile(
        fixture.size,
        [
          ...(raw === null ? [] : ["Physical size: 1080x2340", raw]),
          "Override size: 7x9",
          "",
        ].join("\n"),
      );
      const invocation = {
        arguments: ["inspect-adb-display", SERIAL, "--json"],
        environment: fixture.environment,
      };
      const [output, reply] = await inspectThroughBoth(
        cli,
        { ...invocation, freshProcess: value === null },
        () => fixture.call("inspect_adb_display", { serial: SERIAL }),
      );
      expect(output.exitCode, output.stderr).toBe(1);
      const projected = analysisErrorProjectionSchema.parse(output.json);
      expect(projected.code).toBe("unreadable_output");
      const partial = adbDisplayPartialObservationSchema.parse(
        projected.details?.partial_observation,
      );
      expect(partial).toMatchObject({
        provider_id: "adb",
        operation: "inspect_adb_display",
        reason:
          raw === null ? "physical_size_absent" : "physical_size_malformed",
        result: {
          serial: SERIAL,
          physical_size: null,
          override_size: { width: 7, height: 9 },
          physical_density: 320,
          override_density: 480,
          numeric_issues: {
            sample:
              raw === null
                ? []
                : [
                    {
                      command: "wm size",
                      field: "physical_size",
                      reason,
                      raw_line: raw,
                    },
                  ],
            total: raw === null ? 0 : 1,
          },
          coverage: "partial",
        },
      });
      const mcpError = parseMcpToolError(reply).error;
      expect(mcpError).toEqual(projected);
      expect(
        adbDisplayPartialObservationSchema.parse(
          mcpError.details?.partial_observation,
        ),
      ).toEqual(partial);
    }
  },
);

const packageUserIdIssue = (
  reason: "invalid_format" | "unsafe_integer",
  rawLine: string,
) => ({
  command: "dumpsys package",
  field: "user_id",
  reason,
  raw_line: rawLine,
});

const cappedPackageIssues = Array.from({ length: 12 }, (_, index) =>
  packageUserIdIssue(
    "invalid_format",
    ` \t${index % 2 === 0 ? "userId" : "appId"}=bad-${String(index)}  \t`,
  ),
);
const packageScenarios = [
  {
    name: "absent user id before a hidden package",
    lines: [],
    userId: null,
    issues: [],
  },
  {
    name: "bounded diagnostics after an admitted zero",
    lines: [
      "  userId=0",
      ...cappedPackageIssues.map(({ raw_line }) => raw_line),
    ],
    userId: 0,
    issues: cappedPackageIssues,
  },
];

cliTest.skipIf(process.platform === "win32")(
  "returns package nulls, raw versions and bounded numeric issues through CLI and MCP",
  async ({ cli }) => {
    const fixture = await createNumericAdbFixture();
    const contract = contractNamed(ADB_TOOL_CONTRACTS, "inspect_adb_package");
    for (const scenario of packageScenarios) {
      await writeFile(
        fixture.packageDetails,
        [
          `Package [${PACKAGE}]:`,
          `  pkg=Package{fixture ${PACKAGE}}`,
          `  versionName=${VERSION_NAME}`,
          `  versionCode=${UNSAFE} minSdk=26`,
          ...scenario.lines,
          "Hidden system packages:",
          "  userId=hidden-invalid",
          "  appId=777",
          "  versionName=hidden-version",
          "",
        ].join("\n"),
      );
      const invocation = {
        arguments: ["inspect-adb-package", SERIAL, PACKAGE, "--json"],
        environment: fixture.environment,
      };
      const [output, reply] = await inspectThroughBoth(
        cli,
        { ...invocation, freshProcess: scenario === packageScenarios[0] },
        () =>
          fixture.call("inspect_adb_package", {
            serial: SERIAL,
            package: PACKAGE,
          }),
      );
      expect(output.exitCode, `${scenario.name}: ${output.stderr}`).toBe(0);
      const evidence = contract.outputSchema.parse(output.json);
      expect(evidence.parameters).toEqual({ serial: SERIAL, package: PACKAGE });
      expect(evidence.normalized_result).toMatchObject({
        serial: SERIAL,
        package_name: PACKAGE,
        user_id: scenario.userId,
        version_name: VERSION_NAME,
        version_code: UNSAFE,
        requested_permissions_count: 0,
        numeric_issues: {
          sample: scenario.issues.slice(0, 10),
          total: scenario.issues.length,
        },
        coverage: scenario.issues.length === 0 ? "complete" : "partial",
      });
      expect(reply.isError).not.toBe(true);
      const structured = contract.outputSchema.parse(reply.structuredContent);
      expect(structured.normalized_result).toEqual(evidence.normalized_result);
      expect(structured.limitations).toEqual(evidence.limitations);
    }
  },
);
