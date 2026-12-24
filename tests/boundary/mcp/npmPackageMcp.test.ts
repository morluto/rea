import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { NPM_PACKAGE_TOOL_CONTRACTS } from "../../../src/contracts/npm/npmPackageToolContracts.js";
import { npmPackageSchema } from "../../../src/domain/npm/npmPackage.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import {
  NPM_PACKAGE_FIXTURE_MEMBERS,
  npmPackageFixture,
} from "../../fixtures/npmPackage.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const npmContract = contractNamed(
  NPM_PACKAGE_TOOL_CONTRACTS,
  "inspect_npm_package",
);
const completeNpmEvidenceSchema = npmContract.outputSchema.safeExtend({
  normalized_result: npmPackageSchema,
});

mcpTest(
  "advertises inspect_npm_package and summarizes a package over the agent result budget",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("npm package inspection must not start a deep provider");
    });
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    try {
      await expectInspectionHints(client, "inspect_npm_package");
      const root = await createTestTempDirectory("rea-npm-mcp-");
      const small = join(root, "small.tgz");
      await writeFile(small, npmPackageFixture());
      const inline = await client.callTool({
        name: "inspect_npm_package",
        arguments: { path: small },
      });
      expect(inline.isError, JSON.stringify(inline.content)).not.toBe(true);
      const { install_scripts } = completeNpmEvidenceSchema.parse(
        inline.structuredContent,
      ).normalized_result;
      expect(install_scripts).toHaveLength(3);

      const large = join(root, "large.tgz");
      const generated = Array.from({ length: 600 }, (_, index) => ({
        name: `package/lib/generated/module_${String(index)}.js`,
        data: "x",
      }));
      await writeFile(large, npmPackageFixture(generated));
      const summarized = await client.callTool({
        name: "inspect_npm_package",
        arguments: { path: large },
      });
      expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
        true,
      );
      const { normalized_result: view } = npmContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(view).toMatchObject({
        kind: "summary",
        parent_operation: "inspect_npm_package",
        summary: {
          name: "@demo/native",
          version: "1.2.3",
          install_scripts,
          install_script_count: 3,
          outside_registry_dependencies: [
            { name: "helper", source: "git", credentials_redacted: true },
            { name: "prebuilt", source: "url" },
          ],
          dependency_counts: { registry: 2, git: 1, url: 1 },
          bundle_dependency_count: 1,
          content_count: NPM_PACKAGE_FIXTURE_MEMBERS.length + generated.length,
        },
      });
      const complete = await client.callTool({
        name: "inspect_npm_package",
        arguments: { path: large, detail: "complete" },
      });
      expect(
        completeNpmEvidenceSchema.parse(complete.structuredContent),
      ).toMatchObject({
        evidence_id: (view as { parent_evidence_id: string })
          .parent_evidence_id,
        normalized_result: { install_scripts },
      });
    } finally {
      await session.close();
    }
  },
);
