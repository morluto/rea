import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { SQUIRREL_PACKAGE_TOOL_CONTRACTS } from "../../../src/contracts/squirrel/squirrelPackageToolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { squirrelPackageSummarySchema } from "../../../src/domain/analysisView/squirrelPackageView.js";
import { squirrelPackageSchema } from "../../../src/domain/squirrel/squirrelPackage.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  releasesText,
  squirrelBundle,
  squirrelFullPackage,
  squirrelSetupImage,
  zipOf,
} from "../../../src/squirrel/SquirrelPackage.fixture.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import {
  cancelledViewScan,
  watchOwnKeys,
  watchRows,
} from "../../support/mcp/cancelledViewScan.js";
import { callStructured, mcpTest } from "../../support/mcp/mcpFixture.js";

const completeEvidenceSchema = contractNamed(
  SQUIRREL_PACKAGE_TOOL_CONTRACTS,
  "inspect_squirrel_package",
).outputSchema.safeExtend({ normalized_result: squirrelPackageSchema });

mcpTest.for(["DemoApp-1.2.3-full.nupkg", "DemoApp-1.2.3.nupkg"])(
  "advertises inspect_squirrel_package and reads a Setup.exe bundle: %s",
  async (packageName, { mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Squirrel inspection must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    try {
      const advertised = (await client.listTools()).tools.find(
        (tool) => tool.name === "inspect_squirrel_package",
      );
      expect(advertised?.annotations).toMatchObject({ idempotentHint: true });
      const path = join(
        await createTestTempDirectory("rea-squirrel-mcp-"),
        "DemoSetup.exe",
      );
      const { bundle } = await squirrelBundle({ packageName });
      await writeFile(path, squirrelSetupImage(bundle));
      const response = await client.callTool({
        name: "inspect_squirrel_package",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const { normalized_result: report } = completeEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(report).toMatchObject({
        kind: "setup",
        flavor: "squirrel",
        setup: { payload: { location: "resource", content: "bundle" } },
      });
      expect(report.packages[0]).toMatchObject({
        name: packageName,
        kind: "full",
        identity: { id: "DemoApp", version: "1.2.3" },
        app_root: "lib/net45/",
        electron: { asar: { path: "lib/net45/resources/app.asar" } },
      });
      expect(
        report.setup?.members.find(({ name }) => name === packageName)?.role,
      ).toBe("full-package");
      expect(report.releases?.entries[0]).toMatchObject({
        kind: "full",
        check: { status: "match" },
      });
      expect(report.coverage.status).toBe("complete");
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "keeps a budgeted summary for a bundle with many packages",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Squirrel inspection must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        { environment: testDeliveryEnvironment(process.env, "budgeted") },
      ),
      undefined,
      undefined,
      "budgeted",
    );
    try {
      const path = join(
        await createTestTempDirectory("rea-squirrel-mcp-many-"),
        "DemoSetup.exe",
      );
      const count = 150;
      const data = await squirrelFullPackage();
      const bundle = await zipOf(
        Array.from({ length: count }, (_unused, index) => ({
          name: `DemoApp-1.2.${String(index)}-full.nupkg`,
          data,
          stored: true,
        })),
      );
      await writeFile(path, squirrelSetupImage(bundle));
      const response = await client.callTool({
        name: "inspect_squirrel_package",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      expect(
        Buffer.byteLength(JSON.stringify(response.structuredContent)),
      ).toBeLessThan(32 * 1024);
      const { packages } = z
        .object({
          summary: z.object({
            normalized_result: z.object({
              summary: squirrelPackageSummarySchema,
            }),
          }),
        })
        .parse(response.structuredContent).summary.normalized_result.summary;
      expect(packages.items.length).toBeGreaterThan(0);
      expect(packages.omitted).toBe(count - packages.items.length);
    } finally {
      await session.close();
    }
  },
);

it("stops validating retained RELEASES entries when MCP cancels a summary", async () => {
  const { client, session } = await createApplicationMcpHarness();
  const count = 400;
  const path = join(
    await createTestTempDirectory("rea-squirrel-summary-cancel-"),
    "RELEASES",
  );
  await writeFile(
    path,
    releasesText(
      Array.from({ length: count }, (_, index) => ({
        sha1: "a".repeat(40),
        filename: `DemoApp-1.2.${String(index)}-full.nupkg`,
        size: 7_000_000 + index,
      })),
    ),
  );
  const parent = parseEvidence(
    await callStructured(client, "inspect_squirrel_package", {
      path,
      detail: "complete",
    }),
  );
  const entries =
    squirrelPackageSchema.parse(parent.normalized_result).releases?.entries ??
    [];
  expect(entries).toHaveLength(count);
  const sizeOf = (value: unknown) =>
    isRecord(value) &&
    typeof value.filename === "string" &&
    typeof value.size === "number" &&
    value.size >= 7_000_000
      ? value.size
      : undefined;
  const retry = await cancelledViewScan({
    client,
    session,
    parent,
    total: count,
    watch: (visit) => [
      watchOwnKeys(sizeOf, visit),
      watchRows(entries, "iterator", sizeOf, visit),
    ],
  });
  expect(retry.normalized_result).toMatchObject({
    kind: "summary",
    summary: {
      kind: "releases",
      releases: { entry_count: count, checks: { missing: count } },
    },
  });
});
