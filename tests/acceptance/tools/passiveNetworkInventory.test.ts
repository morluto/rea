import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { webCaptureDiffSchema } from "../../../src/domain/webCaptureDiffSchemas.js";
import {
  passiveNetworkCapture,
  unselectBodyShapes,
} from "../../fixtures/passiveNetworkCapture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "reports added and unknown requests from capture files through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-passive-inventory-");
    const before = unselectBodyShapes(passiveNetworkCapture());
    const unknown = structuredClone(before);
    unknown.network.requests[0]!.resource_type = null;
    const added = unselectBodyShapes(passiveNetworkCapture(["/a", "/b"]));
    const call = await cli.sharedMcpCall!();
    for (const [after, network] of [
      [
        added,
        {
          status: "changed",
          total_changes: 1,
          changes: [
            { identity: expect.stringMatching(/^net_/u), change: "added" },
          ],
        },
      ],
      [unknown, { status: "unknown", total_changes: 0, changes: [] }],
    ] as const) {
      const sides = [{ inspection: before }, { inspection: after }] as const;
      const paths = [join(root, "before.json"), join(root, "after.json")];
      const texts = sides.map((side) => JSON.stringify(side));
      for (const [index, path] of paths.entries())
        await writeFile(path, texts[index]!);
      const output = await cli.run({
        arguments: ["compare-web-captures", ...paths, "--json"],
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const response = await call("compare_web_captures", {
        before: sides[0],
        after: sides[1],
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      for (const value of [output.json, response.structuredContent]) {
        const evidence = parseEvidence(value);
        expect(evidence.operation).toBe("compare_web_captures");
        expect(
          webCaptureDiffSchema.parse(evidence.normalized_result),
        ).toMatchObject({
          overall_status: network.status,
          dimensions: { network },
        });
      }
      expect(
        await Promise.all(paths.map((path) => readFile(path, "utf8"))),
      ).toEqual(texts);
    }
  },
);
