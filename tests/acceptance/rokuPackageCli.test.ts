// distinct-adapter: CLI verifies command/flag binding and artifact-to-tool discovery;
// MCP verifies catalog, retained Evidence paging and per-call limit recovery.
import { rokuPackageSchema } from "../../src/domain/roku/rokuPackage.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ROKU_PACKAGE_TOOL_CONTRACTS } from "../../src/contracts/roku/rokuPackageToolContracts.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { rokuPackageFixture } from "../../src/roku/RokuPackage.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createCliShell } from "../../src/cli/cliShell.js";
import { CLI_COMMAND_REGISTRATIONS } from "../../src/cli/cliCommandRegistrations.js";
import { serveInProcessCli } from "../support/cli/serveInProcessCli.js";

const rokuContract = contractNamed(
  ROKU_PACKAGE_TOOL_CONTRACTS,
  "inspect_roku_package",
);
const completeRokuEvidenceSchema = rokuContract.outputSchema.safeExtend({
  normalized_result: rokuPackageSchema,
});

cliTest(
  "inspects a Roku developer package from the command line",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-roku-cli-");
    const path = join(root, "channel.zip");
    await writeFile(path, await rokuPackageFixture());
    const result = await cli.run({
      arguments: [
        "inspect-roku-package",
        path,
        "--max-source-bytes",
        "4096",
        "--json",
      ],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const evidence = completeRokuEvidenceSchema.parse(
      parseEvidence(result.json),
    );
    expect(evidence.parameters).toMatchObject({ max_source_bytes: 4096 });
    expect(evidence.normalized_result.identity?.version).toBe("2.1.00042");
    expect(
      evidence.normalized_result.components.map((component) => [
        component.name,
        component.extends_component,
      ]),
    ).toEqual([
      ["HomeScene", true],
      ["BaseScene", false],
    ]);
  },
);

cliTest(
  "inspect-artifact suggests the Roku reader for a channel ZIP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-roku-cli-");
    const path = join(root, "channel.zip");
    await writeFile(path, await rokuPackageFixture());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    expect(inspection.next_probes.map((probe) => probe.operation)).toContain(
      "inspect_roku_package",
    );
  },
);

it.each([
  {
    name: "member count",
    selected: {
      REA_ARTIFACT_MEMBER_COUNT: "1",
      REA_PRODUCER_OUTPUT_BYTES: "65536",
    },
    setting: "artifact.member_count",
    effective: 1,
    override: ["--max-entries", "100"],
  },
  {
    name: "producer output bytes",
    selected: {
      REA_ARTIFACT_MEMBER_COUNT: "100",
      REA_PRODUCER_OUTPUT_BYTES: "1024",
    },
    setting: "producer.output_bytes",
    effective: 1024,
    override: ["--max-report-bytes", "65536"],
  },
])(
  "uses the selected $name environment through the CLI registrar",
  async ({ selected, setting, effective, override }) => {
    const root = await createTestTempDirectory("rea-roku-selected-env-");
    const path = join(root, "channel.zip");
    await writeFile(path, await rokuPackageFixture());
    const registration = CLI_COMMAND_REGISTRATIONS.rokuPackage;
    const module = await registration.load();
    const run = (
      environment: Readonly<NodeJS.ProcessEnv>,
      extra: readonly string[] = [],
    ) =>
      serveInProcessCli(
        createCliShell({
          selectedEnvironment: { REA_LOG_LEVEL: "silent", ...environment },
          registrations: [{ registration, module }],
        }),
        ["inspect-roku-package", path, ...extra, "--json"],
      );

    const refused = await run(selected);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      code: "resource_constraint",
      details: { limit: { setting, effective_value: effective } },
    });
    expect(
      (
        await run({
          REA_ARTIFACT_MEMBER_COUNT: "100",
          REA_PRODUCER_OUTPUT_BYTES: "65536",
        })
      ).exitCode,
    ).toBe(0);
    expect((await run(selected, override)).exitCode).toBe(0);
  },
);
