import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { build } from "plist";
import { expect } from "vitest";
import { z } from "zod";

import { keyedArchiveResultSchema } from "../../../src/domain/apple/keyedArchive.js";
import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "compiled CLI and MCP inspect an XML keyed archive with a non-plist suffix",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-keyed-xml-extension-cli-");
    const path = join(root, "Model.archive");
    await writeFile(
      path,
      build({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $objects: ["$null", "leaf"],
        $top: { root: { UID: 1 } },
      }).replace("?>", `?><?audit run?>${" ".repeat(8192)}`),
    );
    const output = await cli.run({
      arguments: ["inspect-keyed-archive", path, "--json"],
      environment: { REA_LOG_LEVEL: "silent", REA_ANALYSIS_PROVIDER: "auto" },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const expected = {
      archive_path: "Model.archive",
      archive_format: "xml-plist",
      objects: expect.arrayContaining([
        expect.objectContaining({ value: "leaf" }),
      ]),
    };
    expect(parseEvidence(output.json).normalized_result).toMatchObject(
      expected,
    );

    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const inventoryReply = await call("inspect_artifact", {});
    expect(
      inventoryReply.isError,
      JSON.stringify(inventoryReply.content),
    ).not.toBe(true);
    const inspectionEvidence = parseEvidence(inventoryReply.structuredContent);
    const inspection = artifactInspectionResultSchema.parse(
      inspectionEvidence.normalized_result,
    );
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(inventory.manifest.root_format).toBe("plist");
    expect(inventory.occurrences[0]?.artifact_format).toBe("plist");

    const result = await call("inspect_keyed_archive", {});
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(
      z
        .object({ normalized_result: keyedArchiveResultSchema })
        .parse(result.structuredContent).normalized_result,
    ).toMatchObject(expected);
    const cliEvidence = parseEvidence(output.json);
    const mcpEvidence = parseEvidence(result.structuredContent);
    expect(cliEvidence.caller_input_path).toBe(path);
    expect(mcpEvidence).not.toHaveProperty("caller_input_path");
    // The one-shot CLI records its caller path in Evidence parameters and a
    // content-derived id that includes it; MCP takes the path from the open
    // session and records no parameters.
    expect(cliEvidence.parameters).toEqual({ input_path: path });
    expect(mcpEvidence.parameters).toEqual({});
    expect(cliEvidence.evidence_id).not.toBe(mcpEvidence.evidence_id);
    const {
      caller_input_path: _cliCallerPath,
      evidence_id: _cliEvidenceId,
      parameters: _cliParameters,
      ...cliShared
    } = cliEvidence;
    const {
      evidence_id: _mcpEvidenceId,
      parameters: _mcpParameters,
      ...mcpShared
    } = mcpEvidence;
    expect(mcpShared).toEqual(cliShared);
    expect(mcpEvidence.normalized_result).toEqual(
      cliEvidence.normalized_result,
    );
  },
);
