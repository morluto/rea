import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { exportedReturnFields } from "../../fixtures/javascriptReturnShapes.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { javascriptDirectoryCliArguments } from "../../support/cli/javascriptApplication.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

cliTest(
  "analyzes wide receiver returns without losing escaped reference facts",
  async ({ cli }) => {
    const width = 300_000;
    const object = Array.from(
      { length: width },
      (_, index) => `p${index}:0`,
    ).join(",");
    const wide = {
      wideObject: `{${object},last:shared}`,
      wideArray: `[${"0,".repeat(width)}shared]`,
    };
    const root = await createTestTempDirectory("rea-return-shapes-");
    await writeFile(
      join(root, "app.js"),
      Object.entries(wide)
        .map(
          ([name, value]) =>
            `export function ${name}(){const shared={x:1};const box={wide(){return ${value}},noop(){}};box.noop();return {x:shared.x,keep:7};}`,
        )
        .join("\n"),
    );
    const analyzed = await cli.run({
      arguments: javascriptDirectoryCliArguments(root),
    });
    expect(analyzed.exitCode, analyzed.stderr).toBe(0);
    const fields = exportedReturnFields(
      parseEvidence(analyzed.json).normalized_result,
    );
    for (const name of Object.keys(wide))
      expect(fields(name)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "/x", state: "unknown" }),
          expect.objectContaining({
            path: "/keep",
            state: "literal",
            value: 7,
          }),
        ]),
      );
  },
);

cliTest(
  "keeps a captured parameter unknown when comparing export shapes through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-captured-comparison-");
    const evidence = [];
    for (const [side, body] of [
      ["left", 'const saved=x; x=2; return {type:"ok",value:saved};'],
      ["right", 'return {type:"ok",value:2};'],
    ] as const) {
      const directory = join(root, side);
      await mkdir(directory);
      await writeFile(
        join(directory, "main.mjs"),
        `export function read(x) { ${body} }`,
      );
      const response = await cli.run({
        arguments: ["analyze-javascript-application", directory, "--json"],
      });
      expect(response.exitCode, response.stderr).toBe(0);
      evidence.push(parseEvidence(response.json));
    }
    const [left, right] = evidence;
    if (left === undefined || right === undefined)
      throw new Error("Missing source Evidence");
    const input = {
      left,
      right,
      left_module_path: "main.mjs",
      left_export_name: "read",
      right_module_path: "main.mjs",
      right_export_name: "read",
    };
    const path = join(root, "comparison.json");
    await writeFile(path, JSON.stringify(input));
    const response = await cli.run({
      arguments: ["compare-javascript-export-shapes", path, "--json"],
    });
    expect(response.exitCode, response.stderr).toBe(0);
    const comparison = parseEvidence(response.json);
    expect(comparison.evidence_links).toEqual([
      left.evidence_id,
      right.evidence_id,
    ]);
    expect(comparison.normalized_result).toMatchObject({
      summary: {
        added: 0,
        removed: 0,
        changed: 0,
        unknown: 1,
      },
      changes: [expect.objectContaining({ path: "/value", status: "unknown" })],
    });
    const harness = closedAfterTest(await createApplicationMcpHarness());
    const reply = await harness.client.callTool({
      name: "compare_javascript_export_shapes",
      arguments: input,
    });
    expect(reply.isError).not.toBe(true);
    expect(parseEvidence(reply.structuredContent)).toEqual(comparison);
    const retained = await harness.client.callTool({
      name: "compare_javascript_export_shapes",
      arguments: {
        ...input,
        left: { kind: "retained-evidence", evidence_id: left.evidence_id },
        right: { kind: "retained-evidence", evidence_id: right.evidence_id },
      },
    });
    expect(retained.isError).not.toBe(true);
    expect(parseEvidence(retained.structuredContent)).toEqual(comparison);
  },
);
