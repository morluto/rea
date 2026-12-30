import { z } from "zod";
import {
  DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  DEFAULT_CLI_RETAINED_EVIDENCE_BYTES,
  MAXIMUM_AGENT_RESULT_BUDGET_BYTES,
  MAXIMUM_CLI_RETAINED_EVIDENCE_BYTES,
  MINIMUM_AGENT_RESULT_BUDGET_BYTES,
  MINIMUM_CLI_RETAINED_EVIDENCE_BYTES,
} from "./analysisResourceLimits.js";
import { currentAnalysisSettingOverride } from "./analysisOperationSnapshot.js";
import type { JsonValue } from "./jsonValue.js";
import {
  jsonValueByteLength,
  jsonValueByteLengthSteps,
} from "./jsonValueByteLength.js";

export const AGENT_RESULT_BUDGET_SETTING =
  "delivery.agent_result_budget_bytes" as const;

export const ESTIMATED_JSON_BYTES_PER_TOKEN = 3;

export const AGENT_RESULT_BUDGET_ENVIRONMENT = "REA_AGENT_RESULT_BUDGET_BYTES";

const decimalInteger = /^[1-9]\d*$/u;
const seedConstraint = `${AGENT_RESULT_BUDGET_ENVIRONMENT} must be a decimal integer from ${String(MINIMUM_AGENT_RESULT_BUDGET_BYTES)} to ${String(MAXIMUM_AGENT_RESULT_BUDGET_BYTES)} bytes; the default is ${String(DEFAULT_AGENT_RESULT_BUDGET_BYTES)}.`;

export const agentResultBudgetBytesSchema = z
  .string()
  .regex(decimalInteger, { error: seedConstraint })
  .transform(Number)
  .pipe(
    z
      .int()
      .min(MINIMUM_AGENT_RESULT_BUDGET_BYTES, { error: seedConstraint })
      .max(MAXIMUM_AGENT_RESULT_BUDGET_BYTES, { error: seedConstraint }),
  );

export const CLI_RETAINED_EVIDENCE_SETTING =
  "delivery.cli_retained_evidence_bytes" as const;

export const CLI_RETAINED_EVIDENCE_ENVIRONMENT =
  "REA_CLI_RETAINED_EVIDENCE_BYTES";

const retentionConstraint = `${CLI_RETAINED_EVIDENCE_ENVIRONMENT} must be a decimal integer from ${String(MINIMUM_CLI_RETAINED_EVIDENCE_BYTES)} to ${String(MAXIMUM_CLI_RETAINED_EVIDENCE_BYTES)} bytes; 0 turns retention off and the default is ${String(DEFAULT_CLI_RETAINED_EVIDENCE_BYTES)}.`;

export const cliRetainedEvidenceBytesSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/u, { error: retentionConstraint })
  .transform(Number)
  .pipe(
    z
      .int()
      .min(MINIMUM_CLI_RETAINED_EVIDENCE_BYTES, { error: retentionConstraint })
      .max(MAXIMUM_CLI_RETAINED_EVIDENCE_BYTES, { error: retentionConstraint }),
  );

export const cliRetainedEvidenceBytes = (seed: string | undefined): number => {
  if (seed === undefined) return DEFAULT_CLI_RETAINED_EVIDENCE_BYTES;
  const parsed = cliRetainedEvidenceBytesSchema.safeParse(seed);
  return parsed.success ? parsed.data : 0;
};

export interface AgentResultBudget {
  readonly bytes: number;
  readonly source: "default" | "setting" | "runtime";
}

export const currentAgentResultBudget = (
  seed: string | undefined,
): AgentResultBudget | undefined => {
  const override = currentAnalysisSettingOverride(AGENT_RESULT_BUDGET_SETTING);
  if (override !== undefined) return { bytes: override, source: "runtime" };
  if (seed === undefined)
    return { bytes: DEFAULT_AGENT_RESULT_BUDGET_BYTES, source: "default" };
  const parsed = agentResultBudgetBytesSchema.safeParse(seed);
  return parsed.success ? { bytes: parsed.data, source: "setting" } : undefined;
};

export const estimatedJsonTokens = (bytes: number): number =>
  Math.ceil(bytes / ESTIMATED_JSON_BYTES_PER_TOKEN);

interface BudgetedSummaryInput {
  readonly detail: unknown;
  readonly evidence: JsonValue;
  readonly budget: AgentResultBudget | undefined;
  readonly retained: boolean;
  readonly pageable: boolean;
  readonly envelope?:
    | number
    | { readonly value: JsonValue; readonly framingBytes: number };
}

export function* budgetedSummaryBytesSteps(
  input: BudgetedSummaryInput,
  cooperative = false,
): Generator<void, number | undefined> {
  const { budget, evidence } = input;
  if (
    input.detail !== undefined ||
    budget === undefined ||
    !input.retained ||
    !input.pageable
  )
    return undefined;
  const envelope = input.envelope ?? 0;
  const envelopeBytes =
    typeof envelope === "number"
      ? envelope
      : envelope.framingBytes +
        (cooperative
          ? yield* jsonValueByteLengthSteps(envelope.value)
          : jsonValueByteLength(envelope.value));
  const remaining = Math.max(0, budget.bytes - envelopeBytes);
  const completeBytes = cooperative
    ? yield* jsonValueByteLengthSteps(evidence)
    : jsonValueByteLength(evidence);
  return completeBytes > remaining ? completeBytes : undefined;
}

export const budgetedSummaryBytes = (
  input: BudgetedSummaryInput,
): number | undefined => {
  const step = budgetedSummaryBytesSteps(input).next();
  if (!step.done) throw new Error("Synchronous Evidence sizing yielded");
  return step.value;
};

export const PARTIAL_OBSERVATION_DELIVERY = "partial_observation_delivery";

interface FailureEnvelopeInput {
  readonly [key: string]: JsonValue | undefined;
  readonly details?: JsonValue | undefined;
}

export const failureEnvelope = (failure: FailureEnvelopeInput): JsonValue => {
  const details =
    failure.details !== null &&
    typeof failure.details === "object" &&
    !Array.isArray(failure.details)
      ? { ...failure.details, partial_observation: null }
      : failure.details;
  return {
    ...failure,
    ...(details === undefined ? {} : { details }),
  } as JsonValue;
};

export const failureEnvelopeBytes = (failure: FailureEnvelopeInput): number =>
  jsonValueByteLength(failureEnvelope(failure));

const sizeAndBudget = (
  completeBytes: number,
  budget: AgentResultBudget,
): string =>
  `${String(completeBytes)} bytes (about ${String(estimatedJsonTokens(completeBytes))} tokens, estimated at ${String(ESTIMATED_JSON_BYTES_PER_TOKEN)} bytes per token), over the agent result budget of ${String(budget.bytes)} bytes (${AGENT_RESULT_BUDGET_SETTING}, source ${budget.source})`;

export const FAILURE_DELIVERY = "failure_delivery";
export const OMITTED_FAILURE_DETAILS = "omitted_details";
export const TRUNCATED_FAILURE_FIELDS = "truncated_fields";

export type AgentBudgetRecovery =
  | { readonly kind: "session" }
  | { readonly kind: "evidence-file"; readonly path: string | undefined }
  | {
      readonly kind: "cache-file";
      readonly path: string | undefined;
      readonly reason?: string;
      readonly withoutDeliveryOptions?: true;
    }
  | { readonly kind: "not-retained"; readonly reason?: string };

export const EVIDENCE_OUTPUT_PLACEHOLDER = "<new-bundle-path>";

export const agentBudgetDeliverySchema = z.strictObject({
  kind: z.literal("agent-budget-summary"),
  setting: z.literal(AGENT_RESULT_BUDGET_SETTING),
  budget_bytes: z.int().positive(),
  budget_source: z.enum(["default", "setting", "runtime"]),
  budget_minimum: z.int().positive(),
  budget_maximum: z.int().positive(),
  complete_bytes: z.int().positive(),
  estimated_complete_tokens: z.int().positive(),
  evidence_id: z.string().min(1),
  retained: z.enum(["session", "evidence-file", "cache-file", "not-retained"]),
  next: z
    .strictObject({
      operation: z.literal("inspect_analysis_view"),
      arguments: z.strictObject({
        source: z.record(z.string(), z.string()),
        retain_page: z.literal(false).optional(),
        view: z.strictObject({
          kind: z.literal("evidence-json"),
          offset: z.literal(0),
        }),
      }),
    })
    .optional(),
  rerun: z
    .strictObject({
      complete: z.array(z.string()).readonly(),
      retained: z.array(z.string()).readonly(),
    })
    .optional(),
  retention_failure: z.string().optional(),
  note: z.string().min(1),
});

export type AgentBudgetDelivery = Readonly<
  z.output<typeof agentBudgetDeliverySchema>
>;

const RERUN_ARGUMENTS: NonNullable<AgentBudgetDelivery["rerun"]> = {
  complete: ["--detail", "complete"],
  retained: ["--evidence_output", EVIDENCE_OUTPUT_PLACEHOLDER],
};

const pageSource = (
  evidenceId: string,
  recovery: AgentBudgetRecovery,
): Readonly<Record<string, string>> | undefined => {
  if (recovery.kind === "session")
    return { kind: "retained-evidence", evidence_id: evidenceId };
  if (
    (recovery.kind === "evidence-file" || recovery.kind === "cache-file") &&
    recovery.path !== undefined
  )
    return {
      kind: "evidence-file",
      path: recovery.path,
      evidence_id: evidenceId,
    };
  return undefined;
};

const recoveryNote = (recovery: AgentBudgetRecovery): string => {
  if (recovery.kind === "session")
    return `It is retained in this session: next pages its exact JSON through inspect_analysis_view (follow coverage.next_offset); the producer's own views select facts more cheaply. Pass detail complete for all of it inline, or raise ${AGENT_RESULT_BUDGET_SETTING} with update_analysis_settings.`;
  if (recovery.kind === "evidence-file")
    return "It is in the --evidence_output bundle: rea inspect-analysis-view with next.arguments pages its exact JSON. Pass --detail complete for all of it inline.";
  if (recovery.kind === "cache-file")
    return recovery.reason === undefined
      ? `It was saved to REA's private retained-Evidence cache, named by its Evidence ID: rea inspect-analysis-view with next.arguments pages its exact JSON. The cache keeps at most ${CLI_RETAINED_EVIDENCE_SETTING} bytes in total and removes records unused for 7 days. ${recovery.withoutDeliveryOptions === true ? "Add --no-retain to print all of it inline and write nothing." : "Pass --detail complete for all of it inline, --evidence_output <path> to save it elsewhere, or --no-retain to write nothing."}`
      : `The saved bundle exceeded ${CLI_RETAINED_EVIDENCE_SETTING} and could not be removed (see retention_failure), so it remains in REA's private retained-Evidence cache: rea inspect-analysis-view with next.arguments pages its exact JSON.`;
  return `This invocation retained nothing and wrote nothing (no --evidence_output, and --no-retain, ${CLI_RETAINED_EVIDENCE_SETTING} 0, or a failed save named by retention_failure): rerun the same command with rerun.complete (--detail complete) for all of it inline, or with rerun.retained (--evidence_output ${EVIDENCE_OUTPUT_PLACEHOLDER}) to save it for inspect-analysis-view.`;
};

const failureRecoveryNote = (recovery: AgentBudgetRecovery): string => {
  if (recovery.kind === "session")
    return `It is retained in this session: next pages its exact JSON through inspect_analysis_view (follow coverage.next_offset). Raise ${AGENT_RESULT_BUDGET_SETTING} with update_analysis_settings to receive larger failures inline.`;
  if (recovery.kind === "not-retained") return "It was not retained.";
  return "It was saved as an Evidence bundle: rea inspect-analysis-view with next.arguments pages its exact JSON.";
};

export const agentBudgetDelivery = (input: {
  readonly operation: string;
  readonly evidenceId: string;
  readonly completeBytes: number;
  readonly budget: AgentResultBudget;
  readonly recovery: AgentBudgetRecovery;
  readonly failure?: { readonly tool: string };
  readonly withheld?: true | "retention";
}): AgentBudgetDelivery => {
  const { budget, completeBytes, evidenceId, recovery } = input;
  const source = pageSource(evidenceId, recovery);
  return {
    kind: "agent-budget-summary",
    setting: AGENT_RESULT_BUDGET_SETTING,
    budget_bytes: budget.bytes,
    budget_source: budget.source,
    budget_minimum: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
    budget_maximum: MAXIMUM_AGENT_RESULT_BUDGET_BYTES,
    complete_bytes: completeBytes,
    estimated_complete_tokens: estimatedJsonTokens(completeBytes),
    evidence_id: evidenceId,
    retained: recovery.kind,
    ...(source === undefined
      ? {}
      : {
          next: {
            operation: "inspect_analysis_view" as const,
            arguments: {
              source,
              view: { kind: "evidence-json" as const, offset: 0 as const },
              ...(source.kind === "retained-evidence"
                ? { retain_page: false as const }
                : {}),
            },
          },
        }),
    ...(recovery.kind === "not-retained" ? { rerun: RERUN_ARGUMENTS } : {}),
    ...((recovery.kind === "not-retained" || recovery.kind === "cache-file") &&
    recovery.reason !== undefined
      ? { retention_failure: recovery.reason }
      : {}),
    note:
      input.withheld === "retention"
        ? `Complete ${input.operation} Evidence ${evidenceId} is ${sizeAndBudget(completeBytes, budget)}, and its summary could not be retained, so neither was delivered. Nothing was truncated. ${recoveryNote(recovery)}`
        : input.withheld === true
          ? `Complete ${input.operation} Evidence ${evidenceId} is ${sizeAndBudget(completeBytes, budget)}, and its summary is over the budget too, so neither was delivered. Nothing was truncated. ${recoveryNote(recovery)}`
          : input.failure === undefined
            ? `Complete ${input.operation} Evidence ${evidenceId} is ${sizeAndBudget(completeBytes, budget)}, so its summary was delivered. Nothing was truncated. ${recoveryNote(recovery)}`
            : `The complete ${input.failure.tool} failure is ${sizeAndBudget(completeBytes, budget)}, so a bounded summary of it was delivered: details.${OMITTED_FAILURE_DETAILS} names the detail fields left out and details.${TRUNCATED_FAILURE_FIELDS} any shortened text. ${input.operation} Evidence ${evidenceId} holds every fact. ${failureRecoveryNote(recovery)}`,
  };
};

export const agentBudgetSummaryResultOf = <Summary extends z.ZodType>(
  summary: Summary,
) => z.strictObject({ summary, delivery: agentBudgetDeliverySchema });
