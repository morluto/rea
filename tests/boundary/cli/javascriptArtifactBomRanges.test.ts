import { expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import {
  bomSourceCases,
  createBomArtifact,
  expectBomSourceRange,
} from "../../fixtures/javascriptArtifactBom.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "analyze-javascript-application preserves original BOM coordinates for asar",
  async ({ cli }) => {
    const sources = bomSourceCases.map((fixture) => ({
      fixture,
      bytes: Buffer.from(`\uFEFF${fixture.source}`),
    }));
    const input = await createBomArtifact("asar", {
      ...Object.fromEntries(
        sources.map(({ fixture, bytes }) => [fixture.path, bytes]),
      ),
      "dep.js": "export const dependency = true;",
    });
    const output = await cli.run({
      arguments: ["analyze-javascript-application", input, "--json"],
    });
    expect(output.exitCode).toBe(0);
    const { graph, statistics } =
      javascriptApplicationAnalysisResultSchema.parse(
        parseEvidence(output.json).normalized_result,
      );
    expect(statistics).toMatchObject({
      parse_failures: 0,
      invalid_utf8_files: 0,
    });
    for (const { fixture, bytes } of sources)
      expectBomSourceRange(graph, fixture, bytes);
  },
);
