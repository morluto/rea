import type { AnalysisCallerLifetime } from "./analysisErrorBase.js";
import type { ArtifactReaderLimitFact } from "./artifactReaderLimits.js";
import type {
  AnalysisParameterLimit,
  AnalysisSettingLimit,
} from "./analysisSettings.js";
import { analysisSettingDefinition } from "./analysisSettingDefinitions.js";
import { currentAnalysisRefusalSpelling } from "./analysisRefusalSpelling.js";
import {
  fixedAllowanceRemediation,
  type FixedAllowance,
} from "./fixedAllowanceRemediation.js";
import type { JsonValue } from "./jsonValue.js";

export type RefusalField = readonly (string | number)[];

export interface AmbiguousSelector {
  readonly field: RefusalField;
  readonly candidates: readonly JsonValue[];
}

export interface HostCapacityBudget {
  readonly effectiveBytes: number;
  readonly derivation: {
    readonly source: string;
    readonly observedBytes: number;
    readonly simultaneousCopies: number;
  };
  readonly recovery: "node-heap-startup";
}

export interface HostCapacityAdmission extends HostCapacityBudget {
  readonly requiredBytes: number | `${bigint}`;
  readonly representation: "wire" | "file";
}

export type AnalysisRefusal =
  | {
      readonly kind: "fixed_ceiling";
      readonly operation: string;
      readonly ceiling: FixedAllowance;
    }
  | {
      readonly kind: "adjustable_budget";
      readonly operation: string;
      readonly budget: AdjustableBudget;
    }
  | {
      readonly kind: "host_capacity";
      readonly operation: string;
      readonly capacity: HostCapacityAdmission;
    }
  | {
      readonly kind: "ambiguous_selector";
      readonly operation: string;
      readonly selector: AmbiguousSelector;
    };

export type AdjustableBudget = AnalysisSettingLimit | AnalysisParameterLimit;

const fieldName = (field: RefusalField): string => field.map(String).join(".");

const UNCHANGED = "Repeating the unchanged request is not expected to succeed.";

const budgetControl = (budget: AdjustableBudget): string =>
  "control_kind" in budget
    ? budget.parameter
    : (budget.parameter ?? budget.setting);

type AdjustableBudgetRefusal = {
  readonly kind: "adjustable_budget";
  readonly operation: string;
  readonly control: string;
  readonly setting?: AnalysisSettingLimit["setting"];
  readonly source?: NonNullable<AnalysisSettingLimit["source"]>;
  readonly effective_value: number | null;
  readonly unit: AdjustableBudget["unit"];
  readonly range: { readonly minimum: number; readonly maximum: number };
  readonly default_value?: number;
  readonly required_value?: number;
};

const adjustableBudgetFacts = (
  operation: string,
  budget: AdjustableBudget,
): AdjustableBudgetRefusal => ({
  kind: "adjustable_budget",
  operation,
  control: budgetControl(budget),
  ...("control_kind" in budget
    ? {}
    : {
        setting: budget.setting,
        ...(budget.source === undefined ? {} : { source: budget.source }),
      }),
  effective_value: budget.effective_value,
  unit: budget.unit,
  range: { minimum: budget.minimum, maximum: budget.maximum },
  ...("default_value" in budget ? { default_value: budget.default_value } : {}),
  ...(budget.required_value === undefined
    ? {}
    : { required_value: budget.required_value }),
});

const settingRoute = (
  setting: AnalysisSettingLimit["setting"],
  callerLifetime: AnalysisCallerLifetime,
): { readonly alone: string; readonly after: string } | undefined => {
  const { environment, updateMode } = analysisSettingDefinition(setting);
  if (callerLifetime === "invocation")
    return environment === undefined
      ? undefined
      : {
          alone: `Set ${environment} for the next invocation`,
          after: `To raise it for later invocations, set ${environment} in the environment that starts them.`,
        };
  if (updateMode === "runtime")
    return {
      alone: `Raise ${setting} with update_analysis_settings`,
      after: `To raise it for this session, set ${setting} with update_analysis_settings.`,
    };
  const seed = environment ?? setting;
  return {
    alone: `Set ${seed} in the environment that starts REA, then restart REA`,
    after: `To raise it for later calls, set ${seed} in the environment that starts REA, then restart REA.`,
  };
};

const quantity = (
  value: number | string,
  unit: AdjustableBudget["unit"],
): string => (unit === "count" ? String(value) : `${String(value)} ${unit}`);

export const artifactReaderLimitRemediation = (
  operation: string,
  limit: ArtifactReaderLimitFact,
): string => {
  const {
    parameter,
    unit,
    maximum,
    required_value: required,
    lower_bound: lowerBound,
  } = limit;
  const control = currentAnalysisRefusalSpelling().control(
    parameter,
    operation,
  );
  const cap = quantity(maximum, unit);
  if (!limit.can_increase)
    return `No supported increase to ${control} can admit this observation. The maximum is ${cap}. Keep the complete input, check its declared dimensions and use a reader that supports them if valid.`;
  const amount = required ?? lowerBound;
  const next =
    amount === undefined
      ? `Select a larger ${control}`
      : `Set ${control} to at least ${quantity(amount, unit)}`;
  const more =
    lowerBound === undefined ? "" : " A later read may require more.";
  return `${next} (maximum ${cap}) and retry the same complete artifact.${more} Changing the output page size does not raise this limit.`;
};

const adjustableBudgetRemediation = (
  facts: AdjustableBudgetRefusal,
  projectedLifetime: AnalysisCallerLifetime,
): string => {
  const spelling = currentAnalysisRefusalSpelling();
  const callerLifetime = spelling.callerLifetime ?? projectedLifetime;
  const {
    operation,
    control,
    setting,
    source,
    unit,
    range: { minimum, maximum },
    effective_value: value,
    required_value: required,
  } = facts;
  const range = quantity(`${String(minimum)}..${String(maximum)}`, unit);
  const spelledControl =
    setting !== undefined && control === setting
      ? control
      : spelling.control(control, operation);
  const effective =
    value === null
      ? `The effective ${control} value is unknown`
      : `${operation} reached its ${control} budget of ${quantity(value, unit)}${source === undefined ? "" : ` (source ${source})`}`;
  if (setting === undefined && value !== null && value > maximum)
    return `${operation} used a ${control} of ${quantity(value, unit)}, above the largest value that fits. Pass a smaller ${spelledControl} on ${spelling.call(operation)} (range ${range}), then retry.`;
  if (value !== null && value >= maximum)
    return `${effective}. ${spelledControl} is already at its maximum (${range}); narrow the request or select a smaller input. ${UNCHANGED}`;
  if (required !== undefined && required > maximum)
    return `${effective}. The request requires ${quantity(required, unit)}, above the ${spelledControl} maximum (${range}); narrow the request or select a smaller input. ${UNCHANGED}`;
  const atLeast =
    required === undefined ? "" : `at least ${quantity(required, unit)}; `;
  const bounds = `(${atLeast}range ${range}), then retry.`;
  const route =
    setting === undefined ? undefined : settingRoute(setting, callerLifetime);
  if (setting !== undefined && control === setting)
    return `${effective}. ${route?.alone ?? `Set ${setting} for the next invocation`} ${bounds}`;
  const perCall = `${effective}. Pass a larger ${spelledControl} on ${spelling.call(operation)} ${bounds}`;
  return route === undefined ? perCall : `${perCall} ${route.after}`;
};

export const analysisRefusalRemediation = (
  refusal: AnalysisRefusal,
  callerLifetime: AnalysisCallerLifetime = "continuing",
): string => {
  switch (refusal.kind) {
    case "fixed_ceiling": {
      const { ceiling } = refusal;
      const base = fixedAllowanceRemediation(ceiling.name, ceiling.kind);
      const value =
        ceiling.limit === undefined || ceiling.unit === undefined
          ? ""
          : ` The allowance is ${String(ceiling.limit)} ${ceiling.unit}; this release has no runtime override.`;
      return ceiling.narrowing === undefined
        ? `${base}${value}`
        : `${base}${value} ${ceiling.narrowing}`;
    }
    case "adjustable_budget": {
      const facts = adjustableBudgetFacts(refusal.operation, refusal.budget);
      const recovery = adjustableBudgetRemediation(facts, callerLifetime);
      const context =
        facts.setting === undefined
          ? undefined
          : analysisSettingDefinition(facts.setting).budgetRecoveryContext;
      return context === undefined ? recovery : `${recovery} ${context}`;
    }
    case "host_capacity": {
      const { capacity } = refusal;
      const lifetime =
        currentAnalysisRefusalSpelling().callerLifetime ?? callerLifetime;
      const route =
        lifetime === "invocation"
          ? "Start the next REA invocation"
          : "Restart REA";
      const allowance = `${refusal.operation} needs ${String(capacity.requiredBytes)} ${capacity.representation} bytes, above the host allowance of ${String(capacity.effectiveBytes)} bytes (source ${capacity.derivation.source}: ${String(capacity.derivation.observedBytes)} bytes divided among ${String(capacity.derivation.simultaneousCopies)} simultaneous copies).`;
      const restart = `${route} with a larger Node --max-old-space-size`;
      const next =
        capacity.representation === "file"
          ? `${restart} if the host can accommodate the file, or choose a smaller input.`
          : `${restart} and retry when the resulting allowance covers the answer.`;
      return `${allowance} ${next} ${UNCHANGED}`;
    }
    case "ambiguous_selector": {
      const { field, candidates } = refusal.selector;
      return `Set ${fieldName(field)} to exactly one of the ${String(candidates.length)} candidates in details.refusal.candidates, then retry ${refusal.operation}. ${UNCHANGED}`;
    }
  }
};

export const analysisRefusalMessage = (
  refusal: AnalysisRefusal,
): string | undefined =>
  refusal.kind === "ambiguous_selector"
    ? `${fieldName(refusal.selector.field)} matches ${String(refusal.selector.candidates.length)} candidates; ${refusal.operation} needs exactly one.`
    : undefined;

export const analysisRefusalDetails = (
  refusal: AnalysisRefusal,
): Readonly<Record<string, JsonValue>> => {
  switch (refusal.kind) {
    case "fixed_ceiling": {
      const { ceiling } = refusal;
      return {
        kind: refusal.kind,
        operation: refusal.operation,
        allowance: ceiling.name,
        allowance_kind: ceiling.kind,
        ...(ceiling.limit === undefined ? {} : { limit: ceiling.limit }),
        ...(ceiling.unit === undefined ? {} : { unit: ceiling.unit }),
        ...(ceiling.narrowing === undefined
          ? {}
          : { narrowing: ceiling.narrowing }),
      };
    }
    case "adjustable_budget":
      return adjustableBudgetFacts(refusal.operation, refusal.budget);
    case "host_capacity":
      return {
        kind: refusal.kind,
        operation: refusal.operation,
        representation: refusal.capacity.representation,
        effective_value: refusal.capacity.effectiveBytes,
        required_value: refusal.capacity.requiredBytes,
        unit: "bytes",
        derivation: {
          source: refusal.capacity.derivation.source,
          observed_bytes: refusal.capacity.derivation.observedBytes,
          simultaneous_copies: refusal.capacity.derivation.simultaneousCopies,
        },
        recovery: refusal.capacity.recovery,
        applies_at: "next_startup",
      };
    case "ambiguous_selector":
      return {
        kind: refusal.kind,
        operation: refusal.operation,
        field: [...refusal.selector.field],
        candidates: [...refusal.selector.candidates],
      };
  }
};
