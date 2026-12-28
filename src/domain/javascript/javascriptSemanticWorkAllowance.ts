import { z } from "zod";
import { Budget } from "../budget.js";
import type { AnalysisCapturedOutput } from "../analysisErrorBase.js";
import { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import {
  DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES,
  MAXIMUM_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES,
} from "../analysisResourceLimits.js";
import { analysisSettingLimit } from "../analysisSettingDefinitions.js";
import type { AnalysisSettingLimit } from "../analysisSettings.js";

export const JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES_ENVIRONMENT =
  "REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES";

export const JAVASCRIPT_MEMBER_MUTATION_WORK_LIMIT =
  "javascript_member_mutation_alias_state_limit";

export const javaScriptRefusedPhaseSchema = z.literal("member-mutations");

export interface JavaScriptMemberMutationAllowance {
  readonly aliasStates: number;
  readonly source: NonNullable<AnalysisSettingLimit["source"]>;
}

export const DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE: JavaScriptMemberMutationAllowance =
  {
    aliasStates: DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES,
    source: "default",
  };

export const javaScriptMemberMutationAllowanceSchema = z.strictObject({
  alias_states: z
    .int()
    .min(1)
    .max(MAXIMUM_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES),
  source: z.enum(["default", "setting", "runtime", "request"]),
});
type JavaScriptMemberMutationAllowanceField = z.output<
  typeof javaScriptMemberMutationAllowanceSchema
>;

export const javaScriptMemberMutationAllowanceField = (
  allowance: JavaScriptMemberMutationAllowance,
): JavaScriptMemberMutationAllowanceField => ({
  alias_states: allowance.aliasStates,
  source: allowance.source,
});

export const javaScriptMemberMutationAllowanceFromField = (
  field: JavaScriptMemberMutationAllowanceField,
): JavaScriptMemberMutationAllowance => ({
  aliasStates: field.alias_states,
  source: field.source,
});

export const javaScriptMemberMutationRefusal = (
  operation: string,
  allowance: JavaScriptMemberMutationAllowance,
  limits: Readonly<Record<string, unknown>> = {},
  capturedOutput?: AnalysisCapturedOutput,
): AnalysisResourceConstraintError => {
  return new AnalysisResourceConstraintError(
    operation,
    "cpu",
    `JavaScript member-mutation analysis scheduled more than ${String(allowance.aliasStates)} alias states for one source`,
    {
      ...limits,
      [JAVASCRIPT_MEMBER_MUTATION_WORK_LIMIT]: allowance.aliasStates,
    },
    {
      retryable: false,
      limit: analysisSettingLimit(
        "javascript.member_mutation_alias_states",
        allowance.aliasStates,
        allowance.source,
      ),
      ...(capturedOutput === undefined ? {} : { capturedOutput }),
    },
  );
};

export const isJavaScriptMemberMutationRefusal = (
  cause: unknown,
): cause is AnalysisResourceConstraintError =>
  cause instanceof AnalysisResourceConstraintError &&
  reportsJavaScriptMemberMutationRefusal(cause.reportedLimits);

export const reportsJavaScriptMemberMutationRefusal = (
  limits: Readonly<Record<string, unknown>> | null | undefined,
): boolean =>
  typeof limits?.[JAVASCRIPT_MEMBER_MUTATION_WORK_LIMIT] === "number";

export class JavaScriptSemanticWorkMeter {
  readonly #aliasStates: Budget;

  constructor(
    readonly allowance: JavaScriptMemberMutationAllowance = DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE,
  ) {
    this.#aliasStates = new Budget(allowance.aliasStates);
  }

  charge(units = 1): void {
    this.#aliasStates.charge(units, () =>
      javaScriptMemberMutationRefusal(
        "analyze_javascript_semantics",
        this.allowance,
      ),
    );
  }
}
