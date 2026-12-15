import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { optionalSettingParser } from "./optionalSetting.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";

import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";

/** Smallest phase budget. Zero is not a deadline, and Node's timer needs a positive delay. */
export const MCP_PHASE_BUDGET_FLOOR_MS = 1;

/** One MCP startup phase budget and where its effective milliseconds came from. */
export interface McpPhaseBudget {
  readonly setting: string;
  readonly phase: string;
  readonly milliseconds: number;
  readonly source: "default" | "setting";
  readonly defaultMilliseconds: number;
  readonly floorMilliseconds: number;
  readonly maximumMilliseconds: number;
}

/** Effective initialize, tools/list, first-catalog, and doctor budgets. */
export interface McpStartupBudgets {
  readonly initialize: McpPhaseBudget;
  readonly toolsList: McpPhaseBudget;
  readonly firstCatalog: McpPhaseBudget;
  readonly doctor: McpPhaseBudget;
}

interface McpPhaseBudgetDefinition {
  readonly key: keyof McpStartupBudgets;
  readonly setting: string;
  readonly phase: string;
  readonly defaultMilliseconds: number;
}

const phaseConstraint = (phase: McpPhaseBudgetDefinition): string =>
  `${phase.setting} must be a positive decimal integer from ${String(MCP_PHASE_BUDGET_FLOOR_MS)} to ${String(MAX_NODE_TIMER_DELAY_MS)} ms; the default is ${String(phase.defaultMilliseconds)} ms. Node schedules a delay above that maximum as 1 ms, so a larger value is refused.`;

const phaseSetting = (phase: McpPhaseBudgetDefinition) => {
  const constraint = phaseConstraint(phase);
  const schema = positiveDecimalIntegerSchema(
    MCP_PHASE_BUDGET_FLOOR_MS,
    MAX_NODE_TIMER_DELAY_MS,
    constraint,
  );
  return {
    phase,
    schema,
    parse: optionalSettingParser(phase.setting, schema, constraint),
  };
};

const phaseSettings = [
  phaseSetting({
    key: "initialize",
    setting: "REA_MCP_INITIALIZE_BUDGET_MS",
    phase: "MCP initialize phase budget",
    defaultMilliseconds: 15_000,
  }),
  phaseSetting({
    key: "toolsList",
    setting: "REA_MCP_TOOLS_LIST_BUDGET_MS",
    phase: "MCP tools/list phase budget",
    defaultMilliseconds: 5_000,
  }),
  phaseSetting({
    key: "firstCatalog",
    setting: "REA_MCP_FIRST_CATALOG_BUDGET_MS",
    phase: "MCP first-catalog phase budget",
    defaultMilliseconds: 20_000,
  }),
  phaseSetting({
    key: "doctor",
    setting: "REA_MCP_DOCTOR_DEADLINE_MS",
    phase: "MCP doctor startup deadline",
    defaultMilliseconds: 30_000,
  }),
] as const;

const [
  initializeSetting,
  toolsListSetting,
  firstCatalogSetting,
  doctorSetting,
] = phaseSettings;

/** Optional decimal millisecond count for the MCP initialize phase budget. */
export const mcpInitializeBudgetMsSchema = initializeSetting.schema;

/** Optional decimal millisecond count for the MCP tools/list phase budget. */
export const mcpToolsListBudgetMsSchema = toolsListSetting.schema;

/** Optional decimal millisecond count for the MCP first-catalog phase budget. */
export const mcpFirstCatalogBudgetMsSchema = firstCatalogSetting.schema;

/** Optional decimal millisecond count for the MCP doctor startup deadline. */
export const mcpDoctorDeadlineMsSchema = doctorSetting.schema;

const phaseBudget = (
  phase: McpPhaseBudgetDefinition,
  milliseconds: number | undefined,
): McpPhaseBudget => ({
  setting: phase.setting,
  phase: phase.phase,
  milliseconds: milliseconds ?? phase.defaultMilliseconds,
  source: milliseconds === undefined ? "default" : "setting",
  defaultMilliseconds: phase.defaultMilliseconds,
  floorMilliseconds: MCP_PHASE_BUDGET_FLOOR_MS,
  maximumMilliseconds: MAX_NODE_TIMER_DELAY_MS,
});

/**
 * Resolve every phase budget from one environment. Invalid values are
 * configuration errors and do not fall back to the defaults. Every invalid
 * setting is reported together.
 */
export const parseMcpStartupBudgets = (
  environment: Readonly<Record<string, string | undefined>>,
): Result<McpStartupBudgets, ConfigurationError> => {
  const issues: { setting: string; constraint: string }[] = [];
  const budgets = new Map<keyof McpStartupBudgets, McpPhaseBudget>();
  for (const { phase, parse } of phaseSettings) {
    const parsed = parse(environment[phase.setting]);
    if (!parsed.ok) issues.push(...parsed.error.settings);
    else budgets.set(phase.key, phaseBudget(phase, parsed.value));
  }
  if (issues.length > 0)
    return err(
      new ConfigurationError(
        issues.map(({ constraint }) => constraint).join(" "),
        {
          settings: issues,
        },
      ),
    );
  const initialize = budgets.get("initialize");
  const toolsList = budgets.get("toolsList");
  const firstCatalog = budgets.get("firstCatalog");
  const doctor = budgets.get("doctor");
  if (
    initialize === undefined ||
    toolsList === undefined ||
    firstCatalog === undefined ||
    doctor === undefined
  )
    throw new Error("MCP startup budget resolution dropped a phase");
  return ok({ initialize, toolsList, firstCatalog, doctor });
};

/**
 * Resolve the budgets from a composition root's selected environment. An
 * invalid setting is refused, not ignored.
 */
export const resolveMcpStartupBudgets = (
  environment: Readonly<Record<string, string | undefined>>,
): McpStartupBudgets => {
  const parsed = parseMcpStartupBudgets(environment);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

/** How to read and change one MCP startup phase budget. */
export const mcpPhaseBudgetRecovery = (budget: McpPhaseBudget): string =>
  [
    `The effective ${budget.setting} value for the ${budget.phase} is ${String(budget.milliseconds)} ms (source ${budget.source}; default ${String(budget.defaultMilliseconds)} ms, floor ${String(budget.floorMilliseconds)} ms, maximum ${String(budget.maximumMilliseconds)} ms).`,
    `Set ${budget.setting} in the environment that starts REA to a positive decimal integer from ${String(budget.floorMilliseconds)} to ${String(budget.maximumMilliseconds)}, then restart REA.`,
  ].join(" ");
