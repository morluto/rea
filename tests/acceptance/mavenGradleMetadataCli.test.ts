import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { MAVEN_GRADLE_METADATA_TOOL_CONTRACTS } from "../../src/contracts/java/mavenGradleMetadataToolContracts.js";
import { parseMcpEvidenceBundle } from "../fixtures/mcpEvidenceBundle.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import {
  gradleArtifactSelectorFixtures,
  gradleModuleFixture,
  mavenPomFixture,
  mavenPropertyValuesFixture,
  qualifiedMavenPropertiesFixture,
} from "../../src/java/MavenGradleMetadata.fixture.js";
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
const checkRetainedMavenEvidence = async (
  cli: TestCli,
  path: string,
  report: ReturnType<typeof outputSchema.parse>["normalized_result"],
) => {
  const call = await cli.sharedMcpCall?.();
  if (call === undefined) throw new Error("Expected a stdio MCP session");
  const response = await call("inspect_maven_gradle_metadata", { path });
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  const evidence = outputSchema.parse(response.structuredContent);
  expect(evidence.normalized_result).toEqual(report);
  const retained = await call("get_evidence_bundle", { detail: "complete" });
  expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
  const bundle = parseMcpEvidenceBundle(retained);
  expect(
    bundle.records.find(
      (record) => record.evidence_id === evidence.evidence_id,
    ),
  ).toEqual(evidence);
  return { response, retained };
};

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

cliTest(
  "preserves Maven property value characters through CLI, MCP and retained Evidence",
  async ({ cli }) => {
    const bytes = Buffer.from(mavenPropertyValuesFixture);
    const path = await tempFile("rea-maven-property-values-", "pom.xml", bytes);
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const cliEvidence = outputSchema.parse(result.json);
    const report = cliEvidence.normalized_result;
    expect(report.properties).toEqual([
      {
        name: "revision",
        value: "\u00a01.2.3\u00a0",
        value_credentials_redacted: false,
      },
      {
        name: "dependency.version",
        value: "\ufeff2.0\ufeff",
        value_credentials_redacted: false,
      },
      {
        name: "marker",
        value: "\u00a0\ufeff",
        value_credentials_redacted: false,
      },
      {
        name: "plain",
        value: "ordinary value",
        value_credentials_redacted: false,
      },
      { name: "blank", value: null, value_credentials_redacted: false },
      {
        name: "mirror",
        value: "\u00a0https://example.invalid/repository\ufeff",
        value_credentials_redacted: true,
      },
    ]);
    expect(report.coordinates.version).toBe("${revision}");
    expect(report.dependencies[0]?.version).toBe("${dependency.version}");
    expect(report.unresolved).toEqual([
      {
        kind: "property",
        reference: "${revision}",
        field: "version",
        owner: "project",
        index: null,
      },
      {
        kind: "property",
        reference: "${dependency.version}",
        field: "version",
        owner: "dependency",
        index: 0,
      },
    ]);
    expect(report.artifact).toEqual({
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(report.coverage).toEqual({
      status: "complete",
      examined_bytes: bytes.length,
    });
    const { response, retained } = await checkRetainedMavenEvidence(
      cli,
      path,
      report,
    );
    expect(JSON.stringify([cliEvidence, response, retained])).not.toContain(
      "fixture-password",
    );
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "distinguishes POM declaration namespaces and preserves qualified property keys through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-maven-property-keys-");
    const path = join(root, "pom.xml");
    const bytes = Buffer.from(
      qualifiedMavenPropertiesFixture
        .replace("<groupId>", "<a:groupId>foreign</a:groupId><groupId>")
        .replace(
          "<dependencies>",
          "<dependencies><a:dependency><artifactId>foreign</artifactId></a:dependency>",
        ),
    );
    await writeFile(path, bytes);
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const cliEvidence = outputSchema.parse(result.json);
    const report = cliEvidence.normalized_result;
    expect(report.coordinates.group_id).toBe("example");
    expect(report.dependencies).toHaveLength(1);
    expect(report.properties).toEqual([
      { name: "revision", value: "0", value_credentials_redacted: false },
      { name: "a:revision", value: "11", value_credentials_redacted: false },
      { name: "b:revision", value: "22", value_credentials_redacted: false },
    ]);
    expect(report.coordinates.version).toBe("${a:revision}");
    expect(report.dependencies[0]?.version).toBe("${b:revision}");
    expect(report.unresolved).toEqual([
      {
        kind: "property",
        reference: "${a:revision}",
        field: "version",
        owner: "project",
        index: null,
      },
      {
        kind: "property",
        reference: "${b:revision}",
        field: "version",
        owner: "dependency",
        index: 0,
      },
    ]);
    expect(report.artifact).toEqual({
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    await checkRetainedMavenEvidence(cli, path, report);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "reports a missing child artifact independently of parent group and version through CLI and MCP",
  async ({ cli }) => {
    const source = `<project><modelVersion>4.0.0</modelVersion><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent></project>`;
    const path = await tempFile("rea-maven-parent-gap-", "pom.xml", source);
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode, result.stderr).toBe(0);
    const expected = [
      {
        kind: "parent-coordinate",
        reference: "parent.group_id",
        field: "group_id",
        owner: "project",
        index: null,
      },
      {
        kind: "missing-coordinate",
        reference: "project.artifact_id",
        field: "artifact_id",
        owner: "project",
        index: null,
      },
      {
        kind: "parent-coordinate",
        reference: "parent.version",
        field: "version",
        owner: "project",
        index: null,
      },
    ];
    const cliEvidence = outputSchema.parse(result.json);
    expect(cliEvidence.normalized_result).toMatchObject({
      coordinates: {
        group_id: null,
        artifact_id: null,
        version: null,
        packaging: null,
      },
      artifact: { bytes: Buffer.byteLength(source) },
      coverage: { examined_bytes: Buffer.byteLength(source) },
      unresolved: expected,
    });
    await checkRetainedMavenEvidence(cli, path, cliEvidence.normalized_result);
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
  "classifies a BOM import by its managed declaration through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-maven-cli-");
    const path = join(root, "pom.xml");
    const bytes = Buffer.from(
      mavenPomFixture.replace(
        "</dependencyManagement>\n  <dependencies>",
        `</dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>example</groupId><artifactId>direct-pom</artifactId><version>1</version>
      <type>pom</type><scope>import</scope>
    </dependency>`,
      ),
      "utf8",
    );
    await writeFile(path, bytes);
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = outputSchema.parse(result.json);
    const report = evidence.normalized_result;
    expect(report.format).toBe("maven-pom");
    expect(report.coordinates.artifact_id).toBe("demo");
    expect(report.coordinates.version).toBe("${revision}");
    expect(report.dependency_management[0]).toMatchObject({
      artifact_id: "spring-boot-dependencies",
      origin: "dependencyManagement",
      scope: "import",
      type: "pom",
      bom_import: true,
    });
    expect(report.dependencies[0]).toMatchObject({
      artifact_id: "direct-pom",
      origin: "dependencies",
      scope: "import",
      type: "pom",
      bom_import: false,
    });
    expect(report.coverage.status).toBe("complete");
    expect(report.artifact.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  },
);

cliTest(
  "reports Gradle variants and platform constraints through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-gradle-cli-");
    const path = join(root, "demo-1.2.3.module");
    const version = "[2.17\u00a0beta,2.18)";
    await writeFile(path, gradleModuleFixture.replace("[2.17,2.18)", version));
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode, result.stderr).toBe(0);
    const report = outputSchema.parse(result.json).normalized_result;
    expect(report.format).toBe("gradle-module");
    expect(report.coordinates).toMatchObject({
      group_id: "com.example",
      artifact_id: "demo",
      version: "1.2.3",
    });
    expect(report.gradle?.variants.map((variant) => variant.name)).toEqual([
      "apiElements",
      "runtimeElements",
      "demoPlatform",
    ]);
    expect(
      report.dependency_management.find((row) => row.platform),
    ).toMatchObject({
      artifact_id: "jackson-databind",
      version,
      version_kind: "range",
      variant: "demoPlatform",
    });
  },
);

cliTest(
  "reports the artifact a Gradle dependency selects, as its POM does",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-gradle-selector-cli-");
    const rows = async (name: string, source: string) => {
      const path = join(root, name);
      await writeFile(path, source);
      const result = await inspectMetadataJson(cli, path);
      expect(result.exitCode, result.stderr).toBe(0);
      const report = outputSchema.parse(result.json).normalized_result;
      return report.dependencies.map(
        ({ artifact_id, classifier, type }) =>
          [artifact_id, classifier, type] as const,
      );
    };
    const module = await rows(
      "demo-1.0.module",
      gradleArtifactSelectorFixtures.module,
    );
    const pom = await rows("demo-1.0.pom", gradleArtifactSelectorFixtures.pom);
    expect(module).toEqual([
      ["netty-transport-native-epoll", "linux-x86_64", "jar"],
      ["netty-transport-native-epoll", "linux-aarch_64", "jar"],
      ["ext-only", null, "aar"],
      ["plain", null, null],
      ["natives", "natives-linux", "zip"],
    ]);
    expect(pom).toHaveLength(module.length);
    expect(pom).toEqual(
      expect.arrayContaining(
        module.map(([artifact, classifier, type]) => [
          artifact,
          classifier,
          type === "jar" ? null : type,
        ]),
      ),
    );
  },
);

cliTest(
  "resolves a relative POM path against the working directory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-maven-cli-rel-");
    await writeFile(join(root, "pom.xml"), mavenPomFixture);
    const result = await cli.run({
      arguments: ["inspect-maven-gradle-metadata", "pom.xml", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(
      outputSchema.parse(result.json).normalized_result.artifact.path,
    ).toBe(join(root, "pom.xml"));
  },
);

cliTest("reads a Maven 4.1.0 model POM", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-maven-cli-model-41-");
  const path = join(root, "pom.xml");
  await writeFile(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.1.0">
  <modelVersion>4.1.0</modelVersion>
  <groupId>g</groupId><artifactId>a</artifactId><version>1</version>
  <dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>2</version></dependency></dependencies>
</project>
`,
  );
  const result = await inspectMetadataJson(cli, path);
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  const report = outputSchema.parse(result.json).normalized_result;
  expect(report.format).toBe("maven-pom");
  expect(report.coordinates).toMatchObject({
    group_id: "g",
    artifact_id: "a",
    version: "1",
  });
  expect(report.dependencies).toEqual([
    expect.objectContaining({ group_id: "x", artifact_id: "y", version: "2" }),
  ]);
  expect(report.limitations).toContain(
    "Maven 4 can infer omitted parent coordinates and, in model version 4.1.0, omitted dependency and managed dependency group IDs and versions from the local project tree; that inference was not applied.",
  );
});

const encodedPom = (
  encoding: string,
) => `<?xml version="1.0" encoding="${encoding}"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>org.apache.maven.its.mng2254</groupId>
  <artifactId>latin-1</artifactId>
  <version>0.1-SNAPSHOT</version>
  <properties><greeting>caf\u00e9 \u00c5</greeting></properties>
</project>
`;

cliTest.for([
  {
    label: "declared ISO-8859-1",
    bytes: Buffer.from(encodedPom("ISO-8859-1"), "latin1"),
  },
  {
    label: "BOM-marked UTF-16",
    bytes: Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(encodedPom("UTF-16"), "utf16le"),
    ]),
  },
])("reads a POM in $label", async ({ bytes }, { cli }) => {
  const path = await tempFile("rea-maven-cli-encoding-", "pom.xml", bytes);
  const result = await inspectMetadataJson(cli, path);
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  const report = outputSchema.parse(result.json).normalized_result;
  expect(report.coordinates).toMatchObject({
    group_id: "org.apache.maven.its.mng2254",
    artifact_id: "latin-1",
    version: "0.1-SNAPSHOT",
  });
  expect(report.properties).toEqual([
    {
      name: "greeting",
      value: "caf\u00e9 \u00c5",
      value_credentials_redacted: false,
    },
  ]);
});

cliTest(
  "refuses a POM in an XML encoding this reader does not decode",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-maven-cli-cp1252-");
    const path = join(root, "pom.xml");
    await writeFile(path, Buffer.from(encodedPom("windows-1252"), "latin1"));
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "unsupported",
        reason: expect.stringContaining(
          "Unsupported XML encoding declaration: windows-1252.",
        ),
      },
    });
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
  {
    label: "markup inside the project version",
    source:
      '<project xmlns:x="urn:example"><artifactId>demo</artifactId><version>1<x:ignored/>2</version></project>',
    issue: "<version> must contain text without nested elements",
  },
  {
    label: "markup inside a property value",
    source:
      "<project><artifactId>demo</artifactId><properties><revision>1<ignored/>2</revision></properties></project>",
    issue: "<revision> must contain text without nested elements",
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

cliTest(
  "distinguishes Gradle dependencies that request different capabilities of one module",
  async ({ cli }) => {
    const dependency = {
      group: "org.example",
      module: "plugin-api",
      version: { requires: "1.7.20" },
    };
    const requesting = (name: string) => ({
      ...dependency,
      requestedCapabilities: [{ group: "org.example", name }],
    });
    const path = await tempFile(
      "rea-gradle-capabilities-",
      "plugin-1.7.20.module",
      JSON.stringify({
        formatVersion: "1.1",
        component: {
          group: "org.example",
          module: "plugin",
          version: "1.7.20",
        },
        variants: [
          {
            name: "gradle70RuntimeElements",
            dependencies: [
              dependency,
              requesting("plugin-api-gradle70"),
              requesting("plugin-api-test-fixtures"),
            ],
            capabilities: [
              {
                group: "org.example",
                name: "plugin-gradle70",
                version: "1.7.20",
              },
            ],
          },
        ],
      }),
    );
    const result = await inspectMetadataJson(cli, path);
    expect(result.exitCode, result.stderr).toBe(0);
    const { normalized_result: report } = outputSchema.parse(result.json);
    expect(
      report.dependencies.map((row) => row.requested_capabilities),
    ).toEqual([
      undefined,
      [{ group: "org.example", name: "plugin-api-gradle70", version: null }],
      [
        {
          group: "org.example",
          name: "plugin-api-test-fixtures",
          version: null,
        },
      ],
    ]);
    expect(report.gradle?.variants).toMatchObject([
      {
        name: "gradle70RuntimeElements",
        capabilities: [
          { group: "org.example", name: "plugin-gradle70", version: "1.7.20" },
        ],
      },
    ]);
    await checkRetainedMavenEvidence(cli, path, report);
  },
);

cliTest(
  "preserves Gradle rejection limits and malformed-input identity through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-gradle-rejections-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const cases = [
      {
        name: "valid",
        rejects: ["1", "2"],
        constraint: true,
        limit: 2,
        code: "resource_constraint",
      },
      {
        name: "valid",
        rejects: ["1", "2"],
        constraint: true,
        limit: 3,
        code: null,
      },
      {
        name: "string",
        rejects: "1",
        constraint: false,
        limit: 3,
        code: "unsupported_target",
      },
      {
        name: "number",
        rejects: [1],
        constraint: false,
        limit: 3,
        code: "unsupported_target",
      },
    ];
    for (const test of cases) {
      const path = join(root, test.name + ".module");
      const bytes = Buffer.from(
        JSON.stringify({
          formatVersion: "1.1",
          component: { group: "example", module: "demo", version: "1" },
          variants: [
            {
              name: "api",
              dependencies: [
                {
                  group: "example",
                  module: "lib",
                  version: { rejects: test.rejects },
                },
              ],
              dependencyConstraints: test.constraint
                ? [
                    {
                      group: "example",
                      module: "constraint",
                      version: { rejects: ["3"] },
                    },
                  ]
                : [],
            },
          ],
        }),
      );
      await writeFile(path, bytes);
      const report_limits = { rejected_versions: test.limit };
      const result = await cli.run({
        arguments: [
          "inspect-maven-gradle-metadata",
          path,
          "--report-limits",
          JSON.stringify(report_limits),
          "--json",
        ],
      });
      const response = await call("inspect_maven_gradle_metadata", {
        path,
        report_limits,
      });
      const artifact = {
        path,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      if (test.code === null) {
        expect(result.exitCode, result.stderr).toBe(0);
        expect(response.isError).not.toBe(true);
        const evidence = outputSchema.parse(result.json);
        expect(
          outputSchema.parse(response.structuredContent).normalized_result,
        ).toEqual(evidence.normalized_result);
        expect(evidence.parameters).toMatchObject({ path, report_limits });
        expect(evidence.normalized_result.artifact).toEqual(artifact);
        expect(evidence.normalized_result.dependencies).toMatchObject([
          {
            version: null,
            gradle_version: {
              requires: null,
              prefers: null,
              strictly: null,
              rejects: ["1", "2"],
            },
          },
        ]);
        expect(evidence.normalized_result.dependency_management).toMatchObject([
          {
            version: null,
            gradle_version: { rejects: ["3"] },
          },
        ]);
      } else {
        expect(result.exitCode).toBe(1);
        const error = parseMcpToolError(response).error;
        for (const failure of [result.json, error]) {
          expect(failure).toMatchObject({
            code: test.code,
            details: {
              partial_observation: { kind: "file-snapshot-hash", ...artifact },
            },
          });
          if (test.code === "resource_constraint") {
            expect(failure).toMatchObject({
              details: {
                reported_limits: {
                  boundary: "rejected_versions",
                  maximum: 2,
                  required: 3,
                },
                limit: {
                  parameter: "report_limits.rejected_versions",
                  effective_value: 2,
                  applies_at: "next_call",
                },
              },
              remediation: { action: expect.stringContaining("at least 3") },
            });
          } else {
            expect(failure).toMatchObject({
              details: { failure_kind: "malformed" },
            });
          }
        }
      }
      expect((await readFile(path)).equals(bytes)).toBe(true);
    }
  },
);
