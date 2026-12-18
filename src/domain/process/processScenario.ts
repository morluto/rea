import { canonicalJsonSerializer } from "../canonicalDigest.js";
import { z } from "zod";
import { jsonRecordSchema } from "../jsonRecord.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";

const positiveBudget = z.int().safe().positive();
export const DEFAULT_PROCESS_OUTPUT_BYTES = 1_000_000;

export const processOutputBytesLimit = (
  effectiveValue: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "limits.output_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  default_value: DEFAULT_PROCESS_OUTPUT_BYTES,
  applies_at: "next_call",
});
export const processScenarioOutputBudgetProjectionSchema = z
  .object({ output_bytes: positiveBudget })
  .passthrough();
export const PROCESS_TERMINAL_CELL_BUDGET = 1_000_000;
export const PROCESS_TERMINAL_MIN_COLUMNS = 2;
const timedEventBase = { at_ms: z.int().safe().nonnegative() };
const timedControlEventSchemas = () =>
  [
    z.strictObject({
      ...timedEventBase,
      type: z.literal("resize"),
      columns: z.int().min(PROCESS_TERMINAL_MIN_COLUMNS).max(65_535),
      rows: z.int().min(1).max(65_535),
    }),
    z.strictObject({
      ...timedEventBase,
      type: z.literal("signal"),
      signal: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]),
    }),
  ] as const;
const reservedRunIdEnvironmentName = "REA_PROCESS_RUN_ID";
const ENVIRONMENT_NAME_CHARACTER = "[^=\\x00]";

const environmentNamePattern = (reserved: string): RegExp => {
  let rest = `${ENVIRONMENT_NAME_CHARACTER}+`;
  for (let index = reserved.length - 1; index >= 0; index -= 1) {
    const character = reserved[index] ?? "";
    const choice = `[^=\\x00${character}]${ENVIRONMENT_NAME_CHARACTER}*|${character}${rest}`;
    rest = index === 0 ? choice : `(?:${choice})?`;
  }
  return new RegExp(`^(?:${rest})$`, "u");
};

const environmentName = z
  .string()
  .min(1, "Environment names must not be empty")
  .regex(environmentNamePattern(reservedRunIdEnvironmentName), {
    error: (issue) =>
      issue.input === reservedRunIdEnvironmentName
        ? `${reservedRunIdEnvironmentName} is reserved by the process adapter`
        : "Environment names cannot contain '=' or NUL",
  });
const unsupportedPtyEnvironmentName = "__proto__";
const ptyEnvironmentName = environmentName.regex(
  environmentNamePattern(unsupportedPtyEnvironmentName),
  {
    error:
      "The installed PTY backend cannot preserve the __proto__ environment name; pass it through /usr/bin/env instead.",
  },
);
const childProcessString = z
  .string()
  .regex(
    /^[^\x00]*$/u,
    "Values passed to operating-system APIs cannot contain NUL",
  );
const processEnvironmentSchema = jsonRecordSchema(
  childProcessString,
  ptyEnvironmentName,
);

const fitsProcessTerminalCellBudget = (
  columns: number,
  rows: number,
  scrollback: number,
): boolean =>
  rows + scrollback <= Math.floor(PROCESS_TERMINAL_CELL_BUDGET / columns);

export const normalizationSchema = z.object({
  paths: z.boolean(),
  pids: z.boolean(),
  ports: z.boolean(),
  time_bucket_ms: positiveBudget,
  patterns: z.array(
    z.object({
      pattern: z.string(),
      replacement: z.string(),
    }),
  ),
});

const serializeCommitment = canonicalJsonSerializer(
  "Process capture commitment is not canonical JSON",
);

export const digestProcessCommitment = (value: unknown): string =>
  sha256Hex(serializeCommitment(value));

export const sensitiveProcessInputProjection = (data: string) => ({
  data: "",
  sensitive: true as const,
  input_bytes: Buffer.byteLength(data),
});

const committedScenarioEvents = (
  events: ProcessScenario["events"],
  includeSensitiveInputLength: boolean,
) =>
  events.map((event) =>
    event.type === "input" && event.sensitive
      ? {
          ...event,
          ...(includeSensitiveInputLength
            ? sensitiveProcessInputProjection(event.data)
            : { data: "" }),
        }
      : event,
  );

export const processScenarioCommitment = (
  scenario: ProcessScenario,
  executableSha256?: string,
): Readonly<Record<string, unknown>> => {
  const {
    dry_run: _dryRun,
    finalization_ms: finalizationMs,
    ...committed
  } = scenario;
  return {
    ...committed,
    ...(finalizationMs > 0 ? { finalization_ms: finalizationMs } : {}),
    events: committedScenarioEvents(scenario.events, true),
    executable_sha256: executableSha256 ?? null,
  };
};

export const processComparisonContract = (
  scenario: ProcessScenario,
): Readonly<Record<string, unknown>> => ({
  working_directory: scenario.working_directory,
  environment: scenario.environment,
  ambient_environment: "unknown",
  filesystem_observation_paths: scenario.filesystem_observation_paths,
  terminal: scenario.terminal,
  events: committedScenarioEvents(scenario.events, false),
  timeout_ms: scenario.timeout_ms,
  idle_timeout_ms: scenario.idle_timeout_ms,
  settle_ms: scenario.settle_ms,
  ...(scenario.finalization_ms > 0
    ? { finalization_ms: scenario.finalization_ms }
    : {}),
  limits: scenario.limits,
  normalization: scenario.normalization,
  terminal_observation_version: "deferred-rendered-journal-v1",
  ...(scenario.events.some((event) => event.type === "input" && event.sensitive)
    ? { sensitive_input_redaction_version: "literal-terminal-input-v1" }
    : {}),
  ...(scenario.normalization.pids
    ? { pid_normalization_version: "sampled-identifiers-v2" }
    : {}),
  ...(scenario.normalization.paths
    ? { path_normalization_version: "path-component-boundaries-v4" }
    : {}),
  ...(scenario.normalization.ports
    ? { port_normalization_version: "contextual-endpoints-v3" }
    : {}),
  ...(scenario.normalization.patterns.length > 0
    ? { pattern_normalization_version: "literal-replacements-v1" }
    : {}),
  rendered_line_format: "trailing-spaces-trimmed-v1",
});

export const processScenarioSchema = z
  .strictObject({
    executable: childProcessString.min(1),
    arguments: z.array(childProcessString).default([]),
    dry_run: z
      .boolean()
      .default(false)
      .describe(
        "Validate and return the resolved scenario without launching it. A planned result is not capture Evidence and records no process observation.",
      ),
    working_directory: childProcessString.default("."),
    environment: processEnvironmentSchema.default({}),
    filesystem_observation_paths: z
      .array(childProcessString.min(1))
      .default([]),
    terminal: z
      .strictObject({
        columns: z
          .int()
          .min(PROCESS_TERMINAL_MIN_COLUMNS)
          .max(65_535)
          .default(80),
        rows: z.int().min(1).max(65_535).default(24),
        scrollback: z.int().safe().nonnegative().default(1_000),
      })
      .describe(
        "The renderer requires at least 2 columns. The visible terminal and scrollback together must use at most 1,000,000 xterm renderer cells: columns × (rows + scrollback). Resize events use the same minimum width, scrollback and limit. This release has no runtime override.",
      )
      .default({ columns: 80, rows: 24, scrollback: 1_000 }),
    events: z
      .array(
        z.discriminatedUnion("type", [
          z.strictObject({
            ...timedEventBase,
            type: z.literal("input"),
            data: z.string(),
            sensitive: z.boolean().default(false),
          }),
          ...timedControlEventSchemas(),
        ]),
      )
      .default([]),
    timeout_ms: positiveBudget.default(30_000),
    idle_timeout_ms: positiveBudget.default(30_000),
    settle_ms: z.int().safe().nonnegative().default(100),
    finalization_ms: z
      .int()
      .safe()
      .nonnegative()
      .default(0)
      .describe(
        "Milliseconds a target may keep running after SIGTERM when timeout_ms or idle_timeout_ms fires, before SIGKILL; 0 sends SIGKILL immediately. Both signals reach the captured root only while its launch-time start identity still matches; cancellation ends the run at once.",
      ),
    limits: z
      .strictObject({
        output_bytes: positiveBudget.default(DEFAULT_PROCESS_OUTPUT_BYTES),
        files: positiveBudget.default(10_000),
        file_bytes: positiveBudget.default(10_000_000),
        processes: positiveBudget.default(1_000),
        filesystem_depth: z.int().safe().nonnegative().default(16),
      })
      .strict()
      .default({
        output_bytes: DEFAULT_PROCESS_OUTPUT_BYTES,
        files: 10_000,
        file_bytes: 10_000_000,
        processes: 1_000,
        filesystem_depth: 16,
      }),
    normalization: z
      .strictObject({
        paths: z.boolean().default(false),
        pids: z.boolean().default(true),
        ports: z.boolean().default(true),
        time_bucket_ms: positiveBudget.default(10),
        patterns: z
          .array(
            z.strictObject({
              pattern: z
                .string()
                .describe(
                  "Literal text to replace in captured output; not a regular expression.",
                ),
              replacement: z.string(),
            }),
          )
          .default([]),
      })
      .default({
        paths: false,
        pids: true,
        ports: true,
        time_bucket_ms: 10,
        patterns: [],
      }),
  })
  .superRefine((scenario, context) => {
    scenarioRefinements(scenario, context);
  });

type ScenarioRefinementTarget = Pick<
  ProcessScenario,
  "timeout_ms" | "finalization_ms" | "settle_ms" | "terminal" | "events"
>;

const scenarioRefinements = (
  scenario: ScenarioRefinementTarget,
  context: z.RefinementCtx,
): void => {
  const lifecycleBudget =
    BigInt(scenario.timeout_ms) +
    BigInt(scenario.finalization_ms) +
    BigInt(scenario.settle_ms);
  if (lifecycleBudget > BigInt(Number.MAX_SAFE_INTEGER))
    context.addIssue({
      code: "custom",
      message: `timeout_ms + finalization_ms + settle_ms must stay at or below ${String(Number.MAX_SAFE_INTEGER)} ms, the largest total exactly representable as a JavaScript number`,
      path: ["timeout_ms"],
    });
  if (
    !fitsProcessTerminalCellBudget(
      scenario.terminal.columns,
      scenario.terminal.rows,
      scenario.terminal.scrollback,
    )
  )
    context.addIssue({
      code: "custom",
      path: ["terminal"],
      message: `terminal columns × (rows + scrollback) must not exceed ${String(PROCESS_TERMINAL_CELL_BUDGET)} renderer cells. This release has no runtime override.`,
    });
  for (let index = 1; index < scenario.events.length; index += 1) {
    const event = scenario.events[index];
    const previous = scenario.events[index - 1];
    if (eventsOutOfOrder(event, previous)) {
      context.addIssue({
        code: "custom",
        message: "events must be ordered by at_ms",
        path: ["events", index],
      });
    }
  }
  for (const [index, event] of scenario.events.entries()) {
    if (
      event.type === "resize" &&
      !fitsProcessTerminalCellBudget(
        event.columns,
        event.rows,
        scenario.terminal.scrollback,
      )
    )
      context.addIssue({
        code: "custom",
        path: ["events", index],
        message: `resize event at ${String(event.at_ms)} ms exceeds the ${String(PROCESS_TERMINAL_CELL_BUDGET)}-cell renderer budget with the selected scrollback. This release has no runtime override.`,
      });
    if (event.at_ms > scenario.timeout_ms) {
      context.addIssue({
        code: "custom",
        message: `event at ${String(event.at_ms)} ms occurs after the ${String(scenario.timeout_ms)} ms scenario timeout`,
        path: ["events", index],
      });
    }
  }
};

const eventsOutOfOrder = (
  event: { readonly at_ms: number } | undefined,
  previous: { readonly at_ms: number } | undefined,
): boolean =>
  event !== undefined && previous !== undefined && event.at_ms < previous.at_ms;

export const processScenarioPlanProjection = (
  scenario: ProcessScenario | Omit<ProcessScenario, "dry_run">,
) => {
  const { dry_run: _dryRun, ...rest } = scenario as ProcessScenario;
  return {
    ...rest,
    events: committedScenarioEvents(rest.events, true),
  };
};

export type ProcessScenario = z.infer<typeof processScenarioSchema>;

const processScenarioPlanEventSchema = z.union([
  z.strictObject({
    ...timedEventBase,
    type: z.literal("input"),
    data: z.string(),
    sensitive: z.literal(false).default(false),
    input_bytes: z.never().optional(),
  }),
  z.strictObject({
    ...timedEventBase,
    type: z.literal("input"),
    data: z.literal(""),
    sensitive: z.literal(true),
    input_bytes: z.int().safe().nonnegative(),
  }),
  ...timedControlEventSchemas(),
]);

const {
  dry_run: _dryRun,
  events: _events,
  ...processScenarioPlanShape
} = processScenarioSchema.shape;

export const processScenarioPlanSchema = z.strictObject({
  status: z.literal("planned"),
  scenario: z
    .strictObject({
      ...processScenarioPlanShape,
      events: z.array(processScenarioPlanEventSchema).default([]),
    })
    .superRefine(scenarioRefinements),
  ambient_environment: z.literal("inherited-at-run"),
});
