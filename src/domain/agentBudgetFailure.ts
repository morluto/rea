import {
  FAILURE_DELIVERY,
  OMITTED_FAILURE_DETAILS,
  TRUNCATED_FAILURE_FIELDS,
  type AgentBudgetDelivery,
} from "./agentResultBudget.js";
import type { AnalysisErrorProjection } from "./analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "./analysisErrorProjectionSchema.js";
import { createEvidence, type Evidence } from "./evidence.js";
import { jsonStringCharacterByteLength } from "./jsonStringByteLength.js";
import type { JsonValue } from "./jsonValue.js";
import {
  jsonValueByteLength,
  jsonValueByteLengthSteps,
} from "./jsonValueByteLength.js";
import { unknownTarget } from "./targetIdentity.js";

const FAILURE_EVIDENCE = {
  mcp: {
    operation: "mcp_tool_error",
    provider: { id: "rea-mcp", name: "REA MCP delivery", version: "1" },
  },
  cli: {
    operation: "cli_command_error",
    provider: { id: "rea-cli", name: "REA CLI delivery", version: "1" },
  },
} as const;

export const failureEvidence = (
  adapter: keyof typeof FAILURE_EVIDENCE,
  tool: string,
  result: JsonValue,
  rawResult?: JsonValue,
): Evidence => {
  const { operation, provider } = FAILURE_EVIDENCE[adapter];
  return createEvidence(unknownTarget("unsupported-subject"), provider, {
    operation,
    parameters: { tool_name: tool },
    result,
    ...(rawResult === undefined ? {} : { rawResult }),
  });
};

const ELLIPSIS = "…";
const ELLIPSIS_BYTES = jsonValueByteLength(ELLIPSIS);
const EMPTY_STRING_BYTES = jsonValueByteLength("");

const shortened = (
  text: string,
  bytes: number,
): { readonly text: string; readonly truncated: boolean } => {
  const originalBytes = jsonValueByteLength(text);
  if (originalBytes <= bytes) return { text, truncated: false };
  let end = 0;
  let used = ELLIPSIS_BYTES;
  while (end < text.length) {
    const size = jsonStringCharacterByteLength(text, end);
    if (used + size > bytes) break;
    used += size;
    end += size === 4 ? 2 : 1;
  }
  return used < originalBytes
    ? { text: text.slice(0, end) + ELLIPSIS, truncated: true }
    : { text, truncated: false };
};

interface FailureHeadFields {
  readonly message: string;
  readonly remediation: { readonly action: string };
}

interface TruncationCandidate<Head extends FailureHeadFields> {
  readonly head: Head;
  readonly truncated: readonly string[];
  readonly bytes: number;
}

const evaluateHeadLayout = <Head extends FailureHeadFields>(
  core: Head,
  messageBudget: number,
  remediationBudget: number,
  build: (
    head: Head,
    kept: ReadonlySet<string>,
    truncated: readonly string[],
  ) => AnalysisErrorProjection,
): TruncationCandidate<Head> | undefined => {
  const nextMessage = shortened(core.message, messageBudget);
  const nextRemediation = shortened(core.remediation.action, remediationBudget);
  const truncated = [
    ...(nextMessage.truncated ? ["message"] : []),
    ...(nextRemediation.truncated ? ["remediation.action"] : []),
  ];
  if (truncated.length === 0) return undefined;
  const head = {
    ...core,
    message: nextMessage.text,
    remediation: { action: nextRemediation.text },
  };
  return {
    head,
    truncated,
    bytes: jsonValueByteLength(build(head, new Set(), truncated) as JsonValue),
  };
};

const selectBestFallback = <Head extends FailureHeadFields>(
  candidates: readonly (TruncationCandidate<Head> | undefined)[],
  limitBytes: number,
): TruncationCandidate<Head> | undefined => {
  const valid = candidates.filter(
    (candidate): candidate is TruncationCandidate<Head> =>
      candidate !== undefined,
  );
  const fitting = valid.find((candidate) => candidate.bytes <= limitBytes);
  if (fitting !== undefined) return fitting;
  return valid.reduce<TruncationCandidate<Head> | undefined>(
    (best, candidate) =>
      best === undefined || candidate.bytes < best.bytes ? candidate : best,
    undefined,
  );
};

const truncateFailureHead = <Head extends FailureHeadFields>(
  core: Head,
  limitBytes: number,
  build: (
    head: Head,
    kept: ReadonlySet<string>,
    truncated: readonly string[],
  ) => AnalysisErrorProjection,
): { readonly head: Head; readonly truncated: readonly string[] } => {
  const bareBytes = jsonValueByteLength(
    build(core, new Set(), []) as JsonValue,
  );
  if (bareBytes <= limitBytes) return { head: core, truncated: [] };
  const frameBytes = (fields: readonly string[]) =>
    jsonValueByteLength(
      build(
        { ...core, message: "", remediation: { action: "" } },
        new Set(),
        fields,
      ) as JsonValue,
    ) -
    2 * EMPTY_STRING_BYTES;
  const messageBytes = jsonValueByteLength(core.message);
  const remediationBytes = jsonValueByteLength(core.remediation.action);
  const singleMessageAvailable = limitBytes - frameBytes(["message"]);
  const singleRemediationAvailable =
    limitBytes - frameBytes(["remediation.action"]);
  const singleMessage = () =>
    evaluateHeadLayout(
      core,
      singleMessageAvailable - remediationBytes,
      remediationBytes,
      build,
    );
  const singleRemediation = () =>
    evaluateHeadLayout(
      core,
      messageBytes,
      singleRemediationAvailable - messageBytes,
      build,
    );
  let chosen: TruncationCandidate<Head> | undefined;
  if (remediationBytes <= Math.floor(singleMessageAvailable / 2)) {
    chosen = singleMessage();
  } else if (messageBytes <= Math.floor(singleRemediationAvailable / 2)) {
    chosen = singleRemediation();
  } else {
    const available =
      limitBytes - frameBytes(["message", "remediation.action"]);
    const messageBudget = Math.floor(available / 2);
    const twoField = evaluateHeadLayout(
      core,
      messageBudget,
      available - messageBudget,
      build,
    );
    chosen =
      twoField !== undefined && twoField.bytes <= limitBytes
        ? twoField
        : selectBestFallback(
            remediationBytes <= messageBytes
              ? [singleMessage(), singleRemediation(), twoField]
              : [singleRemediation(), singleMessage(), twoField],
            limitBytes,
          );
  }
  return chosen !== undefined && chosen.bytes < bareBytes
    ? { head: chosen.head, truncated: chosen.truncated }
    : { head: core, truncated: [] };
};

export function* boundedFailureSummarySteps(
  failure: AnalysisErrorProjection,
  limitBytes: number,
  delivery: AgentBudgetDelivery,
  cooperative = false,
): Generator<void, AnalysisErrorProjection> {
  const { details = {}, ...core } = failure;
  const keys = Object.keys(details);
  const build = (
    head: typeof core,
    kept: ReadonlySet<string>,
    truncated: readonly string[],
  ): AnalysisErrorProjection =>
    ({
      ...head,
      details: {
        ...Object.fromEntries(
          keys
            .filter((key) => kept.has(key))
            .map((key) => [key, details[key] as JsonValue]),
        ),
        [OMITTED_FAILURE_DETAILS]: keys.filter((key) => !kept.has(key)),
        ...(truncated.length === 0
          ? {}
          : { [TRUNCATED_FAILURE_FIELDS]: truncated }),
        [FAILURE_DELIVERY]: delivery as unknown as JsonValue,
      },
    }) as unknown as AnalysisErrorProjection;
  function* size(value: JsonValue, budget?: number): Generator<void, number> {
    return cooperative
      ? yield* jsonValueByteLengthSteps(value, budget)
      : jsonValueByteLength(value, budget);
  }

  const { head, truncated } = truncateFailureHead(core, limitBytes, build);
  const kept = new Set<string>();
  const candidates: { key: string; bytes: number }[] = [];
  for (const key of keys) {
    const bytes = yield* size(details[key] as JsonValue, limitBytes + 1);
    if (bytes <= limitBytes) candidates.push({ key, bytes });
  }
  for (const { key } of candidates.sort(
    (left, right) => left.bytes - right.bytes,
  )) {
    kept.add(key);
    if (
      (yield* size(build(head, kept, truncated) as JsonValue, limitBytes + 1)) >
      limitBytes
    )
      kept.delete(key);
  }
  const conforms = (candidate = build(head, kept, truncated)) =>
    analysisErrorProjectionSchema.safeParse(candidate).success;
  const summary = build(head, kept, truncated);
  if (kept.size === keys.length || conforms(summary)) return summary;

  const restored: string[] = [];
  const omitted: { key: string; bytes: number }[] = [];
  for (const key of keys) {
    if (kept.has(key)) continue;
    omitted.push({ key, bytes: yield* size(details[key] as JsonValue) });
  }
  for (const { key } of omitted.sort(
    (left, right) => left.bytes - right.bytes,
  )) {
    if (conforms()) break;
    kept.add(key);
    restored.push(key);
  }
  for (const key of restored.reverse()) {
    kept.delete(key);
    if (!conforms()) kept.add(key);
  }
  return build(head, kept, truncated);
}

export const boundedFailureSummary = (
  failure: AnalysisErrorProjection,
  limitBytes: number,
  delivery: AgentBudgetDelivery,
): AnalysisErrorProjection => {
  const summary = boundedFailureSummarySteps(
    failure,
    limitBytes,
    delivery,
  ).next();
  if (!summary.done)
    throw new Error("Synchronous failure summary sizing yielded");
  return summary.value;
};
