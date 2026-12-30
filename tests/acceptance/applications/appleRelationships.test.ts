import { expect } from "vitest";

import { appleApplicationProjectionResultSchema } from "../../../src/domain/apple/appleApplication.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { writeHostApplication } from "../../fixtures/appleHostApplication.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "CLI and MCP report the background relationships of a macOS application",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apple-relationships-");
    const environment = { HOME: root, USERPROFILE: root };
    const application = await writeHostApplication(root);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", application, "--json"],
      environment,
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const input = {
      inventory_evidence: [parseEvidence(inspected.json)],
      artifact_path: application,
    };
    const projected = await cli.run({
      arguments: [
        "project-apple-application-graph",
        JSON.stringify({ ...input, artifact_path: "Host.app" }),
        "--json",
      ],
      cwd: root,
      environment,
    });
    expect(projected.exitCode, projected.stderr).toBe(0);
    const evidence = parseEvidence(projected.json);
    expect(evidence.parameters).toMatchObject({ artifact_path: application });
    const { relationships } = appleApplicationProjectionResultSchema.parse(
      evidence.normalized_result,
    );
    expect(relationships!.map(({ kind, status }) => [kind, status])).toEqual([
      ["launchd-job", "declared"],
      ["mach-service", "declared"],
      ["login-item", "declared"],
      ["system-extension", "declared"],
      ["xpc-service", "declared"],
      ["privileged-helper", "declared"],
      ["mach-service", "declared"],
    ]);
    const { call } = await connectLocalToolsMcp(environment);
    const mcp = await call("project_apple_application_graph", input);
    expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
    expect(parseEvidence(mcp.structuredContent)).toEqual(evidence);
  },
);
