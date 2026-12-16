import { rm } from "node:fs/promises";
import { describe, expect } from "vitest";
import { z } from "zod";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import {
  createArmSliceFixture,
  expectArmSliceExtraction,
  expectArmSliceInventory,
} from "../../fixtures/machoArmSlices.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const envelope = z.object({ ok: z.literal(true), data: z.unknown() });

/** Compare Evidence apart from adapter-owned request facts. */
const sharedEvidence = (evidence: Evidence): Record<string, unknown> => {
  const shared: Record<string, unknown> = { ...evidence };
  delete shared.evidence_id;
  delete shared.caller_input_path;
  delete shared.parameters;
  return shared;
};

/** Normalize the fresh extraction destination chosen independently per adapter. */
const extractionParityView = (evidence: Evidence) => {
  const normalized = artifactExtractionResultSchema.parse(
    evidence.normalized_result,
  );
  const result: Record<string, unknown> = { ...normalized };
  result.output_root = "$OUTPUT_ROOT";
  return { ...sharedEvidence(evidence), normalized_result: result };
};

describe.skipIf(process.platform !== "darwin")(
  "ARM slice CLI and MCP with system lipo",
  () => {
    cliTest(
      "inspects and extracts exact ARM subtype slices through CLI and MCP",
      async ({ cli, onTestFinished }) => {
        const fixture = await createArmSliceFixture();
        const inspected = await cli.run({
          arguments: [
            "inspect-artifact",
            fixture.path,
            "--json",
            "--full-output",
          ],
          environment: { REA_LOG_LEVEL: "silent" },
        });
        expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
        const cliInspection = parseEvidence(
          envelope.parse(inspected.json).data,
        );
        const manifest = expectArmSliceInventory(
          cliInspection.normalized_result,
          fixture,
        );
        expect(cliInspection.caller_input_path).toBe(fixture.path);
        expect(cliInspection.parameters).toEqual({ input_path: fixture.path });
        const cliResult = await cli.run({
          arguments: [
            "extract-artifact",
            fixture.path,
            "--json",
            "--full-output",
          ],
          environment: { REA_LOG_LEVEL: "silent" },
        });
        expect(cliResult.exitCode, cliResult.stdout + cliResult.stderr).toBe(0);
        const cliExtractionEvidence = parseEvidence(
          envelope.parse(cliResult.json).data,
        );
        const extracted = artifactExtractionResultSchema.parse(
          cliExtractionEvidence.normalized_result,
        );
        onTestFinished(() =>
          rm(extracted.output_root, { recursive: true, force: true }),
        );
        expect(cliExtractionEvidence.caller_input_path).toBe(fixture.path);
        expect(cliExtractionEvidence.parameters).toEqual({
          input_path: fixture.path,
          output_root: expect.any(String),
        });
        expect(await expectArmSliceExtraction(extracted, fixture)).toEqual(
          manifest,
        );

        const call = await cli.sharedMcpCall!();
        onTestFinished(async () => {
          const closed = await call("close_binary", {});
          expect(
            closed.isError,
            JSON.stringify(closed.structuredContent),
          ).not.toBe(true);
        });
        const opened = await call("open_binary", { path: fixture.path });
        expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
        const mcpInspected = await call("inspect_artifact", {});
        expect(
          mcpInspected.isError,
          JSON.stringify(mcpInspected.content),
        ).not.toBe(true);
        const mcpInspection = parseEvidence(mcpInspected.structuredContent);
        const mcpManifest = expectArmSliceInventory(
          mcpInspection.normalized_result,
          fixture,
        );
        expect(mcpManifest).toEqual(manifest);
        expect(mcpInspection).not.toHaveProperty("caller_input_path");
        expect(mcpInspection.parameters).toEqual({ detail: "complete" });
        expect(sharedEvidence(mcpInspection)).toEqual(
          sharedEvidence(cliInspection),
        );
        const mcpResult = await call("extract_artifact", {});
        expect(mcpResult.isError, JSON.stringify(mcpResult.content)).not.toBe(
          true,
        );
        const mcpExtractionEvidence = parseEvidence(
          mcpResult.structuredContent,
        );
        const mcpExtracted = artifactExtractionResultSchema.parse(
          mcpExtractionEvidence.normalized_result,
        );
        onTestFinished(() =>
          rm(mcpExtracted.output_root, { recursive: true, force: true }),
        );
        expect(mcpExtractionEvidence).not.toHaveProperty("caller_input_path");
        expect(mcpExtractionEvidence.parameters).toEqual({});
        expect(await expectArmSliceExtraction(mcpExtracted, fixture)).toEqual(
          manifest,
        );
        expect(extractionParityView(mcpExtractionEvidence)).toEqual(
          extractionParityView(cliExtractionEvidence),
        );
      },
    );
  },
);
