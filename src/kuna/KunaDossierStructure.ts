import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { analysisErrorUserMessage } from "../domain/analysisErrorPresentation.js";
import {
  projectAnalysisError,
  projectAnalysisErrorWithoutCapturedOutput,
} from "../domain/analysisErrorProjection.js";
import { currentAnalysisSettingOverride } from "../domain/analysisOperationSnapshot.js";
import { DEFAULT_KUNA_REFERENCE_PROJECTION_BYTES } from "../domain/analysisResourceLimits.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import type { FunctionDossier } from "../domain/native/functionDossier.js";
import type { Result } from "../domain/result.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { jsonStringByteLength } from "../domain/jsonStringByteLength.js";
import {
  KUNA_FUNCTION_FLOW_OPERATION,
  type KunaFlowEntry,
  type KunaFunctionFlow,
} from "./KunaFlowFiles.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import type { KunaQueryWork } from "./KunaQueryWork.js";
import type { KunaReferences } from "./KunaReferenceFiles.js";
import type { KunaReferenceQueries } from "./KunaReferenceQueries.js";

type Coverage = NonNullable<FunctionDossier["scoped_coverage"]>;
type Facet = NonNullable<Coverage["cfg"]>;
type Edges = FunctionDossier["incoming_references"];
const projectionSetting = "kuna.reference_projection_bytes";
const failureMessageBytes = 1024;
const unavailableKind = {
  available: false as const,
  reason:
    "Kuna reports a coarse classification without detailed reference flags.",
};

const terminalError = (
  error: AnalysisError | undefined,
): AnalysisError | undefined =>
  error?.cleanupIncomplete || error instanceof AnalysisCancelledError
    ? error
    : undefined;

export const kunaStructureFailureReason = (
  error: AnalysisError,
  message = analysisErrorUserMessage(error),
): string =>
  jsonStringByteLength(message, failureMessageBytes) <= failureMessageBytes
    ? message
    : `Kuna acquisition failed (${error._tag}). See complete Evidence for diagnostics.`;

const coverage = (
  scope: Facet["scope"],
  producer: string,
  result: Result<{ sha256: string; bytes: number }, AnalysisError> | undefined,
  status: "partial" | "complete-within-window",
): Facet =>
  result?.ok
    ? {
        scope,
        status,
        source: {
          producer,
          sha256: result.value.sha256,
          bytes: result.value.bytes,
        },
      }
    : {
        scope,
        status: "unknown",
        reason:
          result === undefined
            ? "Acquisition was not attempted."
            : kunaStructureFailureReason(result.error),
      };

const procedureIdentity = (
  identity: { address: string; name: string } | null,
) =>
  identity === null
    ? null
    : {
        ...identity,
        classification: null,
        body: {
          available: false as const,
          reason: "Kuna's xrefs reply does not describe procedure body ranges.",
        },
      };

const edges = (observation: KunaReferences | undefined, budget: number) => {
  const rows: Edges = [];
  if (observation === undefined) return { rows, omitted: 0 };
  const pointers = observation.storedPointers ?? [];
  const total = observation.instructionReferences.length + pointers.length;
  let remaining = budget - 2;
  const admit = (row: Edges[number]) => {
    const bytes = jsonValueByteLength(row, remaining) + Number(rows.length > 0);
    if (bytes > remaining) return false;
    remaining -= bytes;
    rows.push(row);
    return true;
  };
  for (const row of observation.instructionReferences)
    if (
      !admit({
        source_address: row.from_address,
        target_address: row.to_address,
        source_procedure: procedureIdentity(row.from_function),
        target_procedure: procedureIdentity(row.to_function),
        kind: unavailableKind,
        classification: { kind: row.kind, provenance: "kuna-xrefs" },
      })
    )
      return { rows, omitted: total - rows.length };
  for (const row of pointers)
    if (
      !admit({
        source_address: row.from_address,
        target_address: row.to_address,
        source_procedure: null,
        target_procedure: null,
        kind: unavailableKind,
        classification: {
          kind: "pointer",
          width_bytes: row.width,
          provenance: row.source,
        },
      })
    )
      return { rows, omitted: total - rows.length };
  return { rows, omitted: 0 };
};

const blocks = (
  flow: KunaFunctionFlow | undefined,
): FunctionDossier["basic_blocks"] => {
  if (flow === undefined) return [];
  const starts = new Set(flow.blocks.map(({ start }) => start));
  return flow.blocks.map((block) => ({
    start: block.start,
    end: block.end,
    successors: [
      ...new Set(
        block.successors.flatMap(({ target }) =>
          target !== null && starts.has(target) ? [target] : [],
        ),
      ),
    ],
    successor_edges: block.successors.map((edge) =>
      edge.target === null
        ? { kind: edge.kind as "indirect" | "unresolved", target: null }
        : { kind: edge.kind as "branch" | "fallthrough", target: edge.target },
    ),
  }));
};

const referenceSource = (value: KunaReferences | undefined) =>
  value === undefined
    ? null
    : {
        target: value.target,
        direction: value.direction,
        examined_rows: value.rows,
        excluded_alias_rows: value.excludedAliasRows,
        target_aliases: value.targetAliases.map(({ name, address }) => ({
          name,
          address,
        })),
        walk_coverage: value.walkCoverage,
        pointer_coverage: value.pointerCoverage,
        pointer_coverage_reason: value.pointerCoverageReason,
      };

/** Optional enrichment. Each acquisition keeps its own scope and outcome. */
export const acquireKunaDossierStructure = async (
  work: KunaQueryWork,
  references: KunaReferenceQueries,
  installation: KunaInstallation,
  entry: KunaFlowEntry,
  signal: AbortSignal | undefined,
  relationshipFailure: AnalysisError | undefined,
) => {
  const override = currentAnalysisSettingOverride(projectionSetting);
  const budget = override ?? DEFAULT_KUNA_REFERENCE_PROJECTION_BYTES;
  let terminal = signal?.aborted
    ? relationshipFailure
    : terminalError(relationshipFailure);
  const flow =
    terminal === undefined
      ? await work.functionFlow(installation, entry, signal)
      : undefined;
  if (flow?.ok === false) terminal = terminalError(flow.error);
  const pair =
    terminal === undefined
      ? await references.functionReferences(installation, entry.address, signal)
      : undefined;
  if (pair?.incoming.ok === false)
    terminal = terminalError(pair.incoming.error);
  if (pair?.outgoing?.ok === false)
    terminal ??= terminalError(pair.outgoing.error);
  const graph = flow?.ok === true ? flow.value : undefined;
  const incoming = pair?.incoming.ok === true ? pair.incoming.value : undefined;
  const outgoing =
    pair?.outgoing?.ok === true ? pair.outgoing.value : undefined;
  const inboundProjection = edges(incoming, budget);
  const outboundProjection = edges(outgoing, budget);
  const cfgCoverage = coverage(
    "bounded-reachability",
    KUNA_FUNCTION_FLOW_OPERATION,
    flow,
    graph?.coverage ?? "partial",
  );
  const referenceCoverage = (
    scope: "exact-target" | "outgoing-selection",
    producer: string,
    observation: Result<KunaReferences, AnalysisError> | undefined,
    omitted: number,
  ): Facet => {
    const result = coverage(scope, producer, observation, "partial");
    if (result.status === "unknown" || omitted === 0) return result;
    const limit = analysisSettingLimit(
      projectionSetting,
      budget,
      override === undefined ? "default" : "runtime",
    );
    return {
      ...result,
      omitted_rows: omitted,
      limit,
      remediation: {
        action:
          budget < limit.maximum
            ? `Raise ${projectionSetting} with update_analysis_settings, then repeat analyze_function with include_structure: true and page the new Evidence.`
            : `${projectionSetting} is at its maximum. Pagination can read the admitted rows in this Evidence; a separate xrefs query can inspect references to an exact address within its own limits.`,
      },
    };
  };
  const scoped_coverage: Coverage = {
    cfg:
      cfgCoverage.status !== "unknown" && graph !== undefined
        ? { ...cfgCoverage, window: { start: graph.start, end: graph.end } }
        : cfgCoverage,
    incoming_references: referenceCoverage(
      "exact-target",
      "kuna:xrefs-to",
      pair?.incoming,
      inboundProjection.omitted,
    ),
    outgoing_references: referenceCoverage(
      "outgoing-selection",
      "kuna:xrefs-from",
      pair?.outgoing,
      outboundProjection.omitted,
    ),
  };
  const failures = Object.fromEntries(
    (
      [
        ["relationships", relationshipFailure],
        ["cfg", flow?.ok === false ? flow.error : undefined],
        [
          "incoming_references",
          pair?.incoming.ok === false ? pair.incoming.error : undefined,
        ],
        [
          "outgoing_references",
          pair?.outgoing?.ok === false ? pair.outgoing.error : undefined,
        ],
      ] as const
    ).flatMap(([facet, error]) => {
      if (error === undefined) return [];
      // The enclosing error already retains the terminal command's capture.
      const projected =
        error === terminal
          ? projectAnalysisErrorWithoutCapturedOutput(error)
          : projectAnalysisError(error);
      // Command-exit messages can repeat a long stderr line already in the capture.
      const message =
        error instanceof ProviderAdapterError &&
        (error.capturedOutput?.stderr.length ?? 0) > failureMessageBytes
          ? kunaStructureFailureReason(error, projected.message)
          : projected.message;
      return [[facet, { ...projected, message }]];
    }),
  );
  return {
    terminal,
    basic_blocks: blocks(graph),
    incoming_references: inboundProjection.rows,
    outgoing_references: outboundProjection.rows,
    scoped_coverage,
    source: {
      cfg:
        graph === undefined
          ? null
          : {
              start: graph.start,
              end: graph.end,
              instruction_count: graph.instructionCount,
              notes: [...graph.notes],
              issues: graph.issues.map((issue) => ({ ...issue })),
            },
      incoming_references: referenceSource(incoming),
      outgoing_references: referenceSource(outgoing),
      ...(Object.keys(failures).length === 0 ? {} : { failures }),
    },
  };
};

export const KUNA_STRUCTURE_LIMITATION =
  "Kuna CFG coverage is entry-reachable within a byte window. Incoming references are exact-target only, and outgoing references follow Kuna's selection. Stored pointer widths describe relocation words; branch polarity, memory access widths, global sizes and indirect-call slot attribution remain unknown.";
