import { join } from "node:path";
import { expect, it } from "vitest";

import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import {
  CliInputFailure,
  cliAnalysisFailure,
  type CliAnalysisFailure,
  cliFailureOutcome,
} from "../../../src/cliLogging.js";
import { publishCliEvidenceOutcome } from "../../../src/cli/analysisEvidenceDelivery.js";
import { withCliEvidencePublication } from "../../../src/cli/cliEvidencePublication.js";
import {
  FAILURE_DELIVERY,
  OMITTED_FAILURE_DETAILS,
} from "../../../src/domain/agentResultBudget.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";
// distinct-adapter: CLI calls publishCliEvidenceOutcome directly and checks retained cache-file delivery, complete failure fallback and interactive-terminal retrieval facts. MCP drives an in-memory client/server and checks session retention, resource links and property-based reply bounds.

const stopped = projectAnalysisError(
  new AnalysisResourceConstraintError(
    "extract_artifact",
    "capacity",
    "The fixture stopped mid-extraction.",
    { extracted_entries: 2000 },
  ),
);
const projection = {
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
};

const failure = cliAnalysisFailure(projection);
const labelled = cliAnalysisFailure(projection, "Analysis failed");

const publish = (
  outcome: CliAnalysisFailure,
  retention?: { directory: string; capBytes: number },
) =>
  withCliEvidencePublication(
    () =>
      publishCliEvidenceOutcome(outcome, {
        operation: "extract_artifact",
        signal: new AbortController().signal,
        detail: undefined,
        evidenceOutput: undefined,
      }),
    retention === undefined ? {} : { retention },
  );

it.for([
  ["unlabelled", failure, undefined],
  ["CLI-labelled", labelled, "Analysis failed"],
] as const)(
  "saves an over-budget %s failure to the retained cache and prints its bounded summary",
  async ([, original, label]) => {
    const printed = original.value;
    expect(Buffer.byteLength(JSON.stringify(printed))).toBeGreaterThan(
      DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    );
    const root = await createTestTempDirectory("rea-cli-failure-budget-");
    const { value: output, failure: outcome } = await publish(original, {
      directory: join(root, "evidence"),
      capBytes: 1024 * 1024 * 1024,
    });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
      DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    );
    expect(outcome?.kind).toBe("analysis");
    const { error, ...canonical } = output as Record<string, unknown>;
    expect(error).toBe(label);
    const { details } = analysisErrorProjectionSchema.parse(canonical);
    expect(output).toMatchObject({ code: "resource_constraint" });
    expect(details?.[OMITTED_FAILURE_DETAILS]).toEqual(["partial_observation"]);
    const delivery = details?.[FAILURE_DELIVERY] as {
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

it("keeps input fields on the CLI envelope and in the projected failure after retention", async () => {
  const operation = "extract_artifact";
  const root = await createTestTempDirectory("rea-cli-input-budget-");
  const source = {
    path: "fixtures/artifact.json",
    reason: "read-failed",
  } as const;
  const failure = cliFailureOutcome(
    new CliInputFailure(
      new AnalysisResourceConstraintError(
        operation,
        "capacity",
        "The fixture stopped mid-extraction.",
        { entries: "x".repeat(DEFAULT_AGENT_RESULT_BUDGET_BYTES) },
      ),
      source,
    ),
  );
  const retained = await withCliEvidencePublication(
    () =>
      publishCliEvidenceOutcome(failure, {
        operation,
        signal: new AbortController().signal,
        detail: undefined,
        evidenceOutput: undefined,
      }),
    {
      retention: {
        directory: join(root, "evidence"),
        capBytes: 1024 * 1024 * 1024,
      },
    },
  );
  const fields = { input_path: source.path, input_reason: source.reason };
  expect(retained.value).toMatchObject({
    error: "Application workflow failed",
    ...fields,
    details: {
      [FAILURE_DELIVERY]: {
        retained: "cache-file",
        complete_bytes: Buffer.byteLength(JSON.stringify(failure.value)),
      },
    },
  });
  expect(retained.failurePayload).toMatchObject({
    code: "resource_constraint",
    details: fields,
  });
  expect(Buffer.byteLength(JSON.stringify(retained.value))).toBeLessThanOrEqual(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
});

it("prints the complete failure when the cache keeps nothing", async () => {
  expect((await publish(failure)).value).toEqual(failure.value);
  expect((await publish(labelled)).value).toEqual(labelled.value);
});

it("prints a bounded failure's retrieval facts on an interactive terminal", async () => {
  const root = await createTestTempDirectory("rea-cli-failure-budget-tty-");
  const bounded = await publish(failure, {
    directory: join(root, "evidence"),
    capBytes: 1024 * 1024 * 1024,
  });
  const { details } = analysisErrorProjectionSchema.parse(bounded.value);
  const delivery = details?.[FAILURE_DELIVERY] as {
    readonly next: {
      readonly arguments: { readonly source: { readonly path: string } };
    };
  };
  const { output, text } = captureResultOutput(["extract-artifact"], true);
  if (output === undefined) throw new Error("Missing CLI result output");
  expect(
    await output.write(bounded, {
      command: "extract-artifact",
      duration: "1ms",
    }),
  ).toBe(true);
  const rendered = text();
  expect(rendered).toContain(`${FAILURE_DELIVERY}:`);
  expect(rendered).toContain(delivery.next.arguments.source.path);
  expect(rendered).not.toContain("Error (resource_constraint):");
});
