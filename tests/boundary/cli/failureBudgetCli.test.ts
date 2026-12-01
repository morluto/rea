import { join } from "node:path";
import { expect, it } from "vitest";

import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { publishCliAnalysisEvidence } from "../../../src/cli/analysisEvidenceDelivery.js";
import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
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
import { captureOutput } from "../../support/cli/capturedOutput.js";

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

/** The same failure as provider-backed CLI commands print it, with their label. */
const labelled = {
  error: "Analysis failed",
  ...(failure as Record<string, JsonValue>),
} as JsonValue;

const publish = (
  printed: JsonValue,
  retention?: { directory: string; capBytes: number },
) =>
  withCliEvidencePublication(
    () =>
      publishCliAnalysisEvidence(
        { ok: false, error: printed },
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

it.for([
  ["unlabelled", failure, undefined],
  ["CLI-labelled", labelled, "Analysis failed"],
] as const)(
  "saves an over-budget %s failure to the retained cache and prints its bounded summary",
  async ([, printed, label]) => {
    expect(Buffer.byteLength(JSON.stringify(printed))).toBeGreaterThan(
      DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    );
    const root = await createTestTempDirectory("rea-cli-failure-budget-");
    const output = await publish(printed, {
      directory: join(root, "evidence"),
      capBytes: 1024 * 1024 * 1024,
    });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
      DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    );
    // The command's label stays on the bounded failure, apart from its
    // canonical fields.
    const { error, ...canonical } = output;
    expect(error).toBe(label);
    expect(analysisErrorProjectionSchema.parse(canonical)).toBeDefined();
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
      complete_bytes: Buffer.byteLength(JSON.stringify(printed)),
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
    expect(retained.normalized_result).toEqual(printed);
  },
);

it("prints the complete failure when the cache keeps nothing", async () => {
  expect(await publish(failure)).toEqual(failure);
  expect(await publish(labelled)).toEqual(labelled);
});

it("prints a bounded failure's retrieval facts on an interactive terminal", async () => {
  const root = await createTestTempDirectory("rea-cli-failure-budget-tty-");
  const bounded = await publish(failure, {
    directory: join(root, "evidence"),
    capBytes: 1024 * 1024 * 1024,
  });
  const delivery = bounded.details[FAILURE_DELIVERY] as {
    readonly next: {
      readonly arguments: { readonly source: { readonly path: string } };
    };
  };
  const { destination, text } = captureOutput(true);
  const output = createCliResultOutput(
    parseCliOutputArguments(["extract-artifact"]),
    destination,
  );
  if (output === undefined) throw new Error("Missing CLI result output");
  expect(
    await output.write(bounded as unknown as JsonValue, {
      command: "extract-artifact",
      duration: "1ms",
    }),
  ).toBe(true);
  // The structured failure is printed whole, not the concise human error,
  // so the saved record's path and paging call stay visible.
  const rendered = text();
  expect(rendered).toContain(`${FAILURE_DELIVERY}:`);
  expect(rendered).toContain(delivery.next.arguments.source.path);
  expect(rendered).not.toContain("Error (resource_constraint):");
});
