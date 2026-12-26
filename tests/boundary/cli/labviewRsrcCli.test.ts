import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { LABVIEW_TOOL_CONTRACTS } from "../../../src/contracts/labview/labviewToolContracts.js";
import { labviewArtifactSchema } from "../../../src/domain/labview/labviewArtifact.js";
import {
  buildLabviewRsrc,
  labviewContainer,
} from "../../fixtures/labview/rsrc.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const contract = (() => {
  const found = LABVIEW_TOOL_CONTRACTS.find(
    (item) => item.name === "inspect_labview_artifact",
  );
  if (found === undefined)
    throw new Error("Missing inspect_labview_artifact contract");
  return found;
})();

cliTest(
  "inventories a LabVIEW RSRC container through the CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-labview-cli-");
    const path = join(root, "fixture.vi");
    const bytes = labviewContainer();
    await writeFile(path, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");

    const result = await cli.run({
      arguments: ["inspect-labview-artifact", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_labview_artifact", { path });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);

    for (const value of [result.json, response.structuredContent]) {
      const evidence = contract.outputSchema.parse(value);
      const report = labviewArtifactSchema.parse(evidence.normalized_result);
      expect(report.artifact).toMatchObject({
        path,
        sha256: digest,
        bytes: bytes.length,
      });
      expect(report.container).toMatchObject({
        kind: "rsrc",
        embedded_containers: 1,
        file_type: "LVAR",
        creator: "LBVW",
      });
      expect(report.labview_version).toBe("11.0");
      expect(report.version_coverage).toBe("observed");
      expect(report.blocks.map(({ identifier }) => identifier)).toEqual([
        "vers",
        "DFDS",
      ]);
      expect(report.blocks[1]?.sections).toMatchObject([
        { coding: "zlib", decoded_bytes: 5 },
        { coding: "none", decoded_bytes: null, stored_bytes: 4 },
      ]);
    }
  },
);

cliTest(
  "reports truncated LabVIEW RSRC containers with byte extents",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-labview-cli-truncated-");
    const rangePath = join(root, "range.vi");
    const rangeBytes = buildLabviewRsrc([
      { ident: "DFDS", sections: [Buffer.from("123456789")] },
    ]);
    const infoOffset = rangeBytes.readUInt32BE(16);
    const availableBytes = rangeBytes.length - infoOffset;
    rangeBytes.writeUInt32BE(infoOffset, 24);
    rangeBytes.writeUInt32BE(availableBytes + 10, 28);
    await writeFile(rangePath, rangeBytes);
    const range = await cli.run({
      arguments: ["inspect-labview-artifact", rangePath, "--json"],
    });
    expect(range.exitCode, range.stdout + range.stderr).toBe(1);
    const expectedRangeFailure = {
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_labview_artifact",
        path: rangePath,
        failure_kind: "truncated",
        format: "labview-rsrc",
        offset: infoOffset,
        field: "data offset",
        available_bytes: availableBytes,
        required_bytes: availableBytes + 10,
      },
    };
    expect(range.json).toMatchObject(expectedRangeFailure);
    const call = await cli.sharedMcpCall!();
    const rangeMcp = await call("inspect_labview_artifact", {
      path: rangePath,
    });
    expect(rangeMcp.isError).toBe(true);
    expect(parseMcpToolError(rangeMcp).error).toMatchObject(
      expectedRangeFailure,
    );

    const startsPath = join(root, "starts.vi");
    const startsBytes = buildLabviewRsrc([
      { ident: "LVSR", sections: [Buffer.from("x")] },
    ]);
    const info = startsBytes.readUInt32BE(16);
    const blockInfo = info + startsBytes.readUInt32BE(info + 44);
    const startsAt = blockInfo + startsBytes.readUInt32BE(blockInfo + 4 + 8);
    const listEnd = info + startsBytes.readUInt32BE(info + 48);
    startsBytes.writeUInt32BE(10, blockInfo + 4 + 4);
    await writeFile(startsPath, startsBytes);
    const starts = await cli.run({
      arguments: ["inspect-labview-artifact", startsPath, "--json"],
    });
    expect(starts.exitCode, starts.stdout + starts.stderr).toBe(1);
    expect(starts.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_labview_artifact",
        path: startsPath,
        failure_kind: "truncated",
        format: "labview-rsrc",
        offset: startsAt,
        field: "LVSR",
        available_bytes: listEnd - startsAt,
        required_bytes: 11 * 20,
      },
    });
  },
);
