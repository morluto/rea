import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { MAVEN_GRADLE_METADATA_TOOL_CONTRACTS } from "../../src/contracts/java/mavenGradleMetadataToolContracts.js";
import { parseMcpEvidenceBundle } from "../fixtures/mcpEvidenceBundle.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { mavenPomFixture } from "../../src/java/MavenGradleMetadata.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile as tempFile,
} from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks relative paths and exit codes. MCP checks tool hints and the advertised output schema.
const inspectMetadataJson = (cli: TestCli, path: string) =>
  cli.run({ arguments: ["inspect-maven-gradle-metadata", path, "--json"] });

const outputSchema = contractNamed(
  MAVEN_GRADLE_METADATA_TOOL_CONTRACTS,
  "inspect_maven_gradle_metadata",
).outputSchema;
cliTest(
  "refuses a POM at report_limits.xml_nodes and reports it when raised through CLI and MCP",
  async ({ cli }) => {
    const path = await tempFile(
      "rea-maven-report-limits-",
      "pom.xml",
      mavenPomFixture,
    );
    const command = ["inspect-maven-gradle-metadata", path, "--json"];
    const limit = {
      control_kind: "parameter",
      parameter: "report_limits.xml_nodes",
      effective_value: 8,
      unit: "count",
      minimum: 1,
      default_value: 1_048_576,
      applies_at: "next_call",
    };
    const refused = await cli.run({
      arguments: [...command, "--report-limits", '{"xml_nodes":8}'],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: { limit },
      remediation: {
        action: expect.stringContaining("report_limits.xml_nodes"),
      },
    });
    const raised = await cli.run({
      arguments: [...command, "--report-limits", '{"xml_nodes":100000}'],
    });
    expect(raised.exitCode, raised.stderr).toBe(0);
    expect(outputSchema.parse(raised.json).parameters).toMatchObject({
      report_limits: { xml_nodes: 100_000 },
    });
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const mcpRefused = await call("inspect_maven_gradle_metadata", {
      path,
      report_limits: { xml_nodes: 8 },
    });
    expect(mcpRefused.isError).toBe(true);
    expect(parseMcpToolError(mcpRefused).error).toMatchObject({
      details: { limit },
    });
    const mcpRaised = await call("inspect_maven_gradle_metadata", {
      path,
      report_limits: { xml_nodes: 100_000 },
    });
    expect(mcpRaised.isError, JSON.stringify(mcpRaised)).not.toBe(true);
  },
);

const redactedMetadataUrl = "HTTPS://Example.invalid/a/../b?token=visible";
const recordedGradleDeclarations = {
  format: "gradle-module",
  coordinates: { group_id: " g", artifact_id: "m ", version: " 1 " },
  gradle: {
    format_version: " 1.1 ",
    component_metadata: {
      url: "HTTPS://Example.invalid/owner/../root.module",
      url_credentials_redacted: true,
    },
    created_by_gradle: "8.0 ",
    variants: [
      { name: "api", category: " platform ", usage: " api " },
      {
        name: "redirected",
        available_at: {
          group_id: " g",
          artifact_id: "other ",
          version: " 1 ",
          url: `\u00a0\t${redactedMetadataUrl}\ufeff`,
          url_credentials_redacted: true,
        },
      },
    ],
  },
  dependencies: [
    {
      group_id: "g ",
      artifact_id: " ranged",
      version: " [1,2) ",
      version_kind: "literal",
      platform: false,
      gradle_version: { requires: " [1,2) ", rejects: [" 2 "] },
    },
    {
      artifact_id: "shorthand",
      version: " 2.+ ",
      version_kind: "literal",
      platform: false,
      gradle_version: { requires: " 2.+ " },
    },
  ],
};

cliTest(
  "preserves metadata selections and recorded declarations through CLI, MCP and retained Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-metadata-provenance-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const url = "HTTPS://user:password@Example.invalid/a/../b?token=visible";
    for (const [file, source] of [
      [
        "pom.xml",
        mavenPomFixture.replace(
          "<revision>",
          `<download.url>${url}</download.url><revision>`,
        ),
      ],
      [
        "demo.module",
        JSON.stringify({
          formatVersion: " 1.1 ",
          component: {
            group: " g",
            module: "m ",
            version: " 1 ",
            url: "HTTPS://user:password@Example.invalid/owner/../root.module",
          },
          createdBy: { gradle: { version: "8.0 " } },
          variants: [
            {
              name: "api",
              attributes: {
                "org.gradle.category": " platform ",
                "org.gradle.usage": " api ",
              },
              dependencies: [
                {
                  group: "g ",
                  module: " ranged",
                  version: { requires: " [1,2) ", rejects: [" 2 "] },
                },
                { group: "g", module: "shorthand", version: " 2.+ " },
              ],
            },
            {
              name: "redirected",
              "available-at": {
                url: `\u00a0\t${url}\ufeff`,
                group: " g",
                module: "other ",
                version: " 1 ",
              },
            },
          ],
        }),
      ],
    ] as const) {
      const path = join(root, file);
      await writeFile(path, source);
      const budgets =
        file === "pom.xml" ? [undefined] : [undefined, 1048576, 65536];
      const observed: ReturnType<typeof outputSchema.parse>[] = [];
      for (const maximum of budgets) {
        const input = {
          path,
          ...(maximum === undefined ? {} : { max_file_bytes: maximum }),
        };
        const output = await cli.run({
          arguments: [
            "inspect-maven-gradle-metadata",
            `./${file}`,
            "--json",
            ...(maximum === undefined
              ? []
              : ["--max-file-bytes", String(maximum)]),
          ],
          cwd: root,
        });
        expect(output.exitCode, output.stderr).toBe(0);
        const cliEvidence = outputSchema.parse(output.json);
        expect(cliEvidence.caller_input_path).toBe(`./${file}`);
        expect(cliEvidence.parameters).toEqual(input);
        const response = await call("inspect_maven_gradle_metadata", input);
        expect(response.isError, JSON.stringify(response)).not.toBe(true);
        const evidence = outputSchema.parse(response.structuredContent);
        expect(evidence.parameters).toEqual(input);
        expect(evidence.normalized_result).toEqual(
          cliEvidence.normalized_result,
        );
        expect(JSON.stringify(evidence)).not.toContain("user:password");
        if (observed.length > 0)
          expect(evidence.normalized_result).toEqual(
            observed[0]?.normalized_result,
          );
        observed.push(evidence);
        if (maximum !== budgets.at(-1)) continue;
        const report = evidence.normalized_result;
        if (file === "pom.xml") {
          expect(report.format).toBe("maven-pom");
          expect(report.properties).toContainEqual(
            expect.objectContaining({
              name: "download.url",
              value: redactedMetadataUrl,
              value_credentials_redacted: true,
            }),
          );
        } else {
          expect(report).toMatchObject(recordedGradleDeclarations);
          expect(report.limitations).toContainEqual(
            expect.stringContaining("unfamiliar format version"),
          );
        }
      }
      expect((await readFile(path)).equals(Buffer.from(source))).toBe(true);
      await unlink(path);
      const retained = await call("get_evidence_bundle", {
        detail: "complete",
      });
      expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
      const bundle = parseMcpEvidenceBundle(retained);
      for (const evidence of observed)
        expect(
          bundle.records.find(
            ({ evidence_id }) => evidence_id === evidence.evidence_id,
          ),
        ).toEqual(evidence);
    }
  },
);

cliTest(
  "preserves the foreign file identity in CLI and MCP refusals",
  async ({ cli }) => {
    const foreign = Buffer.from("hello world\n", "utf8");
    const path = await tempFile("rea-maven-cli-foreign-", "notes.txt", foreign);
    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_maven_gradle_metadata",
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: foreign.length,
          sha256: createHash("sha256").update(foreign).digest("hex"),
        },
      },
    };
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject(expected);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_maven_gradle_metadata", { path });
    expect(parseMcpToolError(response).error).toMatchObject(expected);
  },
);

cliTest.for([
  {
    label: "invalid XML syntax",
    source: "<project><artifactId>demo</project>",
    issue: "not well-formed XML",
  },
])(
  "preserves the selected file identity when refusing $label",
  async ({ source, issue }, { cli }) => {
    const root = await createTestTempDirectory("rea-maven-cli-malformed-");
    const path = join(root, "pom.xml");
    const bytes = Buffer.from(source, "utf8");
    await writeFile(path, bytes);
    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_maven_gradle_metadata",
        failure_kind: "malformed",
        reason: expect.stringContaining(issue),
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
    };
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject(expected);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_maven_gradle_metadata", { path });
    expect(parseMcpToolError(response).error).toMatchObject(expected);
  },
);
