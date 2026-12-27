import { createHash } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { MavenGradleUnresolvedCollector } from "../../../src/java/MavenGradleUnresolvedCollector.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseCancelledMcpDelivery } from "../../fixtures/mcpToolError.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { MAVEN_GRADLE_METADATA_TOOL_CONTRACTS } from "../../../src/contracts/java/mavenGradleMetadataToolContracts.js";
import { mavenGradleMetadataSchema } from "../../../src/domain/java/mavenGradleMetadata.js";
import {
  gradleModuleFixture,
  mavenPomFixture,
} from "../../../src/java/MavenGradleMetadata.fixture.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempFile as tempFile } from "../../fixtures/temporaryDirectory.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../../support/mcp/fileInspection.js";

const completeEvidenceSchema = contractNamed(
  MAVEN_GRADLE_METADATA_TOOL_CONTRACTS,
  "inspect_maven_gradle_metadata",
).outputSchema.safeExtend({ normalized_result: mavenGradleMetadataSchema });

fileInspectionTest(
  "advertises inspect_maven_gradle_metadata and reports a real POM",
  async ({ client }) => {
    await expectInspectionHints(client, "inspect_maven_gradle_metadata");
    const path = await tempFile("rea-maven-mcp-", "pom.xml", mavenPomFixture);
    const response = await client.callTool({
      name: "inspect_maven_gradle_metadata",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeEvidenceSchema.parse(response.structuredContent);
    const report = evidence.normalized_result;
    expect(report.format).toBe("maven-pom");
    expect(evidence.confidence).toBe("observed");
    expect(report.coverage).toEqual({
      status: "complete",
      examined_bytes: Buffer.byteLength(mavenPomFixture),
    });
    expect(report.coordinates).toMatchObject({
      artifact_id: "demo",
      version: "${revision}",
    });
    expect(report.unresolved).toContainEqual(
      expect.objectContaining({
        kind: "property",
        reference: "${revision}",
        owner: "project",
        field: "version",
      }),
    );
    expect(report.dependency_management[0]?.bom_import).toBe(true);
    expect(report.limitations.join(" ")).toContain(
      "without running Maven or Gradle",
    );
  },
);

fileInspectionTest(
  "reports Gradle module variants from inspect_maven_gradle_metadata",
  async ({ client }) => {
    const path = await tempFile(
      "rea-gradle-mcp-",
      "demo-1.2.3.module",
      gradleModuleFixture,
    );
    const response = await client.callTool({
      name: "inspect_maven_gradle_metadata",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeEvidenceSchema.parse(response.structuredContent);
    const report = evidence.normalized_result;
    expect(report.format).toBe("gradle-module");
    const validation = createMcpSchemaValidation();
    const schema = canonicalOutputSchema("inspect_maven_gradle_metadata");
    const validate = validation.getValidator(schema);
    expect(validate(response.structuredContent).valid).toBe(true);
    expect(
      validate({
        ...evidence,
        normalized_result: { ...report, gradle: null },
      }).valid,
    ).toBe(false);
    expect(
      validate({
        ...evidence,
        normalized_result: {
          ...report,
          dependency_management: report.dependency_management.map((row) => ({
            ...row,
            origin: "variant-dependencies",
          })),
        },
      }).valid,
    ).toBe(false);
    validation.clear();
    expect(report.coordinates.group_id).toBe("com.example");
    expect(report.gradle?.format_version).toBe("1.1");
  },
);

it("stops projecting Gradle dependency rows when the MCP caller cancels", async () => {
  const names = Array.from({ length: 320 }, (_, index) => `marker-${index}`);
  const markers = new Set(names);
  const bytes = Buffer.from(
    JSON.stringify({
      formatVersion: "1.1",
      component: { group: "example", module: "fixture", version: "1.0" },
      variants: [
        {
          name: "apiElements",
          dependencies: names.map((module) => ({
            group: "example",
            module,
            version: { requires: "1.0" },
          })),
        },
      ],
    }),
  );
  const path = await tempFile("rea-gradle-cancel-", "fixture.module", bytes);
  const { client } = await createApplicationMcpHarness();
  const request = {
    name: "inspect_maven_gradle_metadata",
    arguments: { path },
  };
  const controller = new AbortController();
  const reason = new Error("cancel Gradle dependency projection");
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  const coordinates = MavenGradleUnresolvedCollector.prototype.coordinates;
  let projected = 0;
  const scan = vi
    .spyOn(MavenGradleUnresolvedCollector.prototype, "coordinates")
    .mockImplementation(function (
      this: MavenGradleUnresolvedCollector,
      ...args: Parameters<typeof coordinates>
    ) {
      const [{ artifact_id }, owner] = args;
      if (
        owner === "variant" &&
        artifact_id !== null &&
        markers.has(artifact_id) &&
        ++projected === 1
      ) {
        setImmediate(() => controller.abort(reason));
        queued.arrive();
      }
      return coordinates.apply(this, args);
    });
  const restore = () => {
    scan.mockRestore();
    delivery.mockRestore();
    observed.restore();
  };
  onTestFinished(() => {
    controller.abort();
    restore();
  });

  const pending = settledCause(
    client.callTool(request, { signal: controller.signal }),
  );
  await queued.reached(pending, reason.message);
  expect.soft(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(new Promise<never>(() => undefined), request.name);
  const [prepared] = delivery.mock.results;
  restore();
  expect.soft(projected).toBeLessThan(names.length);
  expect(observed.replies).toHaveLength(0);
  if (prepared?.type !== "return")
    throw new Error("Expected cancellation delivery");
  const error = parseCancelledMcpDelivery(await prepared.value);
  expect(error.details?.partial_observation).toEqual({
    kind: "file-snapshot-hash",
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
  await expect(client.ping()).resolves.toEqual({});

  const retry = completeEvidenceSchema.parse(
    await callStructured(client, request.name, request.arguments),
  );
  expect(
    retry.normalized_result.dependencies.map(({ artifact_id }) => artifact_id),
  ).toEqual(names);
});
