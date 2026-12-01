import { join } from "node:path";
import { expect, it } from "vitest";

import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { publishCliAnalysisEvidence } from "../../../src/cli/analysisEvidenceDelivery.js";
import { withCliEvidencePublication } from "../../../src/cli/cliEvidencePublication.js";
import {
  FAILURE_DELIVERY,
  OMITTED_FAILURE_DETAILS,
} from "../../../src/domain/agentResultBudget.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

/**
 * A failure far over the default agent budget whose large fact is not
 * Evidence, as a mid-extraction stop's partial artifact inventory is.
 */
const stopped = projectAnalysisError(
  new AnalysisResourceConstraintError(
    "extract_artifact",
    "capacity",
    "The fixture stopped mid-extraction.",
    { extracted_entries: 2000 },
  ),
);
const failure = {
  ...stopped,
  details: {
    ...stopped.details,
    partial_observation: {
      kind: "artifact-inventory",
      inventory: Array.from({ length: 2000 }, (_, index) => ({
        logical_path: `res/raw/item${String(index)}.txt`,
        size: index,
      })),
    },
  },
} as unknown as JsonValue;

const publish = (retention?: { directory: string; capBytes: number }) =>
  withCliEvidencePublication(
    () =>
      publishCliAnalysisEvidence(
        { ok: false, error: failure },
        {
          operation: "extract_artifact",
          signal: new AbortController().signal,
          detail: undefined,
          evidenceOutput: undefined,
        },
      ),
    retention === undefined ? {} : { retention },
  ) as Promise<unknown> as Promise<{
    readonly details: Record<string, unknown>;
    readonly [key: string]: unknown;
  }>;

it("saves an over-budget failure to the retained cache and prints its bounded summary", async () => {
  expect(Buffer.byteLength(JSON.stringify(failure))).toBeGreaterThan(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
  const root = await createTestTempDirectory("rea-cli-failure-budget-");
  const output = await publish({
    directory: join(root, "evidence"),
    capBytes: 1024 * 1024 * 1024,
  });
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
  expect(analysisErrorProjectionSchema.parse(output)).toBeDefined();
  expect(output).toMatchObject({ code: "resource_constraint" });
  expect(output.details[OMITTED_FAILURE_DETAILS]).toEqual([
    "partial_observation",
  ]);
  const delivery = output.details[FAILURE_DELIVERY] as {
    readonly retained: string;
    readonly evidence_id: string;
    readonly next: {
      readonly arguments: {
        readonly source: {
          readonly kind: "evidence-file";
          readonly path: string;
          readonly evidence_id: string;
        };
        readonly view: { readonly kind: "evidence-json"; readonly offset: 0 };
      };
    };
  };
  expect(delivery).toMatchObject({
    retained: "cache-file",
    complete_bytes: Buffer.byteLength(JSON.stringify(failure)),
  });

  // The saved cli_command_error Evidence pages back the complete failure.
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await inspectAnalysisView({
      ...delivery.next.arguments,
      view: { kind: "evidence-json", offset },
    });
    if (!page.ok) throw page.error;
    const { text, coverage } = page.value.normalized_result as unknown as {
      readonly text: string;
      readonly coverage: { readonly next_offset: number | null };
    };
    pages.push(text);
    offset = coverage.next_offset;
  }
  const retained = JSON.parse(pages.join("")) as {
    readonly operation: string;
    readonly normalized_result: unknown;
  };
  expect(retained.operation).toBe("cli_command_error");
  expect(retained.normalized_result).toEqual(failure);
});

it("prints the complete failure when the cache keeps nothing", async () => {
  expect(await publish()).toEqual(failure);
});
