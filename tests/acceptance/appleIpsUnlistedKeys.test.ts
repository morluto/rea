import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";

const reportText = (
  thread: string,
  frame: string,
  image: string,
  malformedRows = false,
) => {
  const rows = malformedRows ? ",null,{}" : "";
  const frames = malformedRows ? ",null" : "";
  return `{"bug_type":"309","unknownMetadata":0}\n{"unknownBody":0,"faultingThread":0,"threads":[{${thread}"id":1,"frames":[{${frame}"imageIndex":0,"imageOffset":8,"symbol":"fixture_fault"}${frames}]}${rows}],"usedImages":[{${image}"arch":"arm64","base":4294967296,"uuid":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"}${rows}]}`;
};

cliTest(
  "retains immediate IPS row key names through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ips-unlisted-");
    const path = join(root, "report.ips");
    const bytes = reportText(
      '"unknownThread":{"hiddenThread":"VERIFY_THREAD"},"":null,',
      '"\\u0075nknownFrame":[{"hiddenFrame":"VERIFY_FRAME"}],',
      '"unknownImage":"VERIFY_IMAGE","__proto__":0,',
      true,
    );
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-apple-ips", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected stdio MCP session");
    const mcp = await call("inspect_apple_ips", { path });
    expect(mcp.isError, JSON.stringify(mcp.content)).not.toBe(true);
    for (const reply of [result.json, mcp.structuredContent]) {
      const report = contractNamed(
        BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
        "inspect_apple_ips",
      ).outputSchema.parse(reply).normalized_result;
      expect(report.artifact.sha256).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
      expect(report.metadata.unlisted_keys).toEqual(["unknownMetadata"]);
      expect(report.unlisted_body_keys).toEqual(["unknownBody"]);
      expect(report.threads[0]).toMatchObject({
        id: { decimal: "1", hex: "0x1" },
        unlisted_keys: ["unknownThread", ""],
        frames: [
          {
            unlisted_keys: ["unknownFrame"],
            recorded_symbol: "fixture_fault",
            runtime_address: { decimal: "4294967304", hex: "0x100000008" },
          },
          { unlisted_keys: [] },
        ],
      });
      expect(report.images[0]).toMatchObject({
        unlisted_keys: ["unknownImage", "__proto__"],
        uuid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
      });
      for (const index of [1, 2]) {
        expect(report.threads[index]).toMatchObject({ unlisted_keys: [] });
        expect(report.images[index]).toMatchObject({ unlisted_keys: [] });
      }
      expect(report.coverage).toMatchObject({
        status: "partial",
        threads: 3,
        frames: 2,
        images: 3,
      });
      expect(report.coverage.type_mismatches.map(({ path }) => path)).toEqual(
        expect.arrayContaining([
          "body.threads[0].frames[1]",
          "body.threads[1]",
          "body.usedImages[1]",
        ]),
      );
      const serialized = JSON.stringify(reply);
      for (const value of ["VERIFY_", "hiddenThread", "hiddenFrame"])
        expect(serialized).not.toContain(value);
    }
  },
);

cliTest.for([
  {
    refusal: "too many key names",
    members: Array.from(
      { length: 1025 },
      (_, i) => `"key${String(i)}":null,`,
    ).join(""),
    expected: {
      code: "resource_constraint",
      remediation: { action: expect.stringContaining("fixed allowance") },
      details: {
        resource: "capacity",
        reason: expect.stringContaining("report.ips"),
        reported_limits: { boundary: "unlisted_keys", maximum: 1024 },
      },
    },
  },
  {
    refusal: "an escaped duplicate key",
    members: '"extra":null,"\\u0065xtra":false,',
    expected: {
      code: "unsupported_target",
      details: { reason: expect.stringContaining("Duplicate JSON object key") },
    },
  },
])(
  "refuses IPS rows with $refusal through CLI and stdio MCP",
  async ({ members, expected }, { cli }) => {
    const root = await createTestTempDirectory("rea-ips-refused-row-");
    const path = join(root, "report.ips");
    await writeFile(path, reportText("", members, ""));
    const result = await cli.run({
      arguments: ["inspect-apple-ips", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject(expected);
    const call = await cli.sharedMcpCall!();
    const mcp = await call("inspect_apple_ips", { path });
    expect(mcp.isError).toBe(true);
    expect(parseMcpToolError(mcp).error).toMatchObject(expected);
  },
);
