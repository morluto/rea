import { knownCoverage } from "./coverageAccumulator.js";
import { resolveBundleClientSdkFindings } from "./javascript/javascriptClientSdkEndpoints.js";
import { buildJavaScriptRouteInventorySteps } from "./javascript/javascriptRouteInventory.js";
import { completeSemanticSteps } from "./javascript/javascriptSemanticTraversal.js";
import { RETURNED_REFERENCE_WIDENING_LIMITATION } from "./javascript/javascriptSemanticCoverage.js";
import type { WebPageInspection } from "./browserObservationSchemas.js";
import { browserOriginSchema } from "./browserObservation.js";
import {
  webBundleAnalysisSchema,
  type WebBundleAnalysis,
  type WebBundleCallSite,
} from "./webBundleAnalysis.js";
import {
  createWebBundleAnalysisAccumulator,
  isIncludedScript,
  type AnalysisAccumulator,
  type IncludedScript,
} from "./webBundleAnalyzerState.js";
import {
  webBundleScriptAnalysisSchema,
  type UnavailableWebScriptAnalysis,
  type WebBundleScriptAnalysis,
} from "./webBundleScriptAnalysis.js";
import { appendAll } from "./appendAll.js";
import { compositeKey } from "./unicodeCodePointOrder.js";
import { sourceMapExclusionLimitation } from "./webSourceMapCoverage.js";

export const buildCapturedWebBundleAnalysis = (
  inspection: WebPageInspection,
  sourceMaps: WebBundleAnalysis["observations"]["source_maps"],
  rawResults: readonly WebBundleScriptAnalysis[],
): WebBundleAnalysis => {
  const results = rawResults.map((result) =>
    webBundleScriptAnalysisSchema.parse(result),
  );
  const byKey = new Map<string, WebBundleScriptAnalysis>();
  for (const result of results) {
    if (byKey.has(result.script_key))
      throw new TypeError(
        `Duplicate script analysis result: ${result.script_key}`,
      );
    byKey.set(result.script_key, result);
  }
  const sourceScripts = inspection.scripts.items.filter(isIncludedScript);
  const expectedKeys = new Set(
    sourceScripts.map(({ script_key }) => script_key),
  );
  for (const key of byKey.keys())
    if (!expectedKeys.has(key))
      throw new TypeError(`Unexpected script analysis result: ${key}`);
  const orderedResults: WebBundleScriptAnalysis[] = sourceScripts.map(
    (script) =>
      byKey.get(script.script_key) ?? {
        status: "unavailable",
        script_key: script.script_key,
        reason: "worker_failure",
        detail: "No analysis result was returned for this captured script.",
      },
  );
  const unavailableAnalyses = orderedResults.filter(
    (result) => result.status === "unavailable",
  );
  const urlByScriptKey = new Map(
    sourceScripts.map((script) => [script.script_key, script.url]),
  );
  const accumulator = mergeScriptResults(orderedResults, urlByScriptKey);
  const semanticUnknowns = orderedResults.flatMap((result) =>
    result.status !== "analyzed" || result.semantic_limits === undefined
      ? []
      : result.semantic_limits.map(({ reason, limit }) => ({
          dimension: "javascript_analysis",
          reason,
          limit,
          remediation: `Increase ${limit.parameter} on the next analysis call.`,
          affected_script_keys: [result.script_key],
        })),
  );
  const attemptedScripts = orderedResults.filter(
    (result) =>
      !(result.status === "unavailable" && result.reason === "not_started"),
  ).length;
  const unavailable = inspection.scripts.items
    .filter((script) => !script.source.included)
    .map(({ script_key }) => script_key);
  const unavailableSourceReasons = [
    ...new Set(
      inspection.scripts.items.flatMap((script) =>
        script.source.included ? [] : [script.source.reason],
      ),
    ),
  ].sort();
  const omittedScripts = captureBudgetOmission(inspection, "scripts");
  const omittedSourceScripts = captureBudgetOmission(
    inspection,
    "script_sources",
  );
  const omittedSourceMaps =
    sourceMaps.status === "not_requested" || sourceMaps.excluded !== undefined
      ? undefined
      : captureBudgetOmission(inspection, "source_maps");
  const sourceMapIncomplete =
    sourceMaps.status === "partial" || sourceMaps.status === "unavailable";
  const partial =
    semanticUnknowns.length > 0 ||
    accumulator.failedScripts.length > 0 ||
    accumulator.recoveredScripts.length > 0 ||
    accumulator.widenedScripts.length > 0 ||
    unavailable.length > 0 ||
    unavailableAnalyses.length > 0 ||
    sourceMapIncomplete ||
    omittedScripts !== undefined ||
    omittedSourceScripts !== undefined ||
    omittedSourceMaps !== undefined;
  return webBundleAnalysisSchema.parse({
    route_inventory: completeSemanticSteps(
      buildJavaScriptRouteInventorySteps(
        inspection.scripts.items.map((script) => {
          const result = byKey.get(script.script_key);
          const analyzed = result?.status === "analyzed" ? result : undefined;
          return {
            key: script.script_key,
            path: null,
            url: script.url,
            container_sha256: null,
            sha256: script.source.included
              ? script.source.artifact.sha256
              : null,
            status:
              analyzed === undefined || analyzed.parse_status === "failed"
                ? ("unavailable" as const)
                : analyzed.parse_status === "recovered"
                  ? ("partial" as const)
                  : ("complete" as const),
            reason: !script.source.included
              ? script.source.reason
              : result?.status === "unavailable"
                ? result.reason
                : analyzed === undefined
                  ? "No route syntax result was returned"
                  : analyzed.parse_status === "failed"
                    ? "Script parsing failed"
                    : analyzed.parse_status === "recovered"
                      ? "Script parsing recovered from errors"
                      : null,
            facts: analyzed?.route_facts ?? null,
          };
        }),
        undefined,
        [
          ...(omittedScripts === undefined
            ? []
            : [
                {
                  unit: "script-records" as const,
                  ...omittedScripts,
                },
              ]),
          ...(omittedSourceScripts === undefined
            ? []
            : [
                {
                  unit: "script-sources" as const,
                  ...omittedSourceScripts,
                },
              ]),
        ],
      ),
    ),
    capture: buildCaptureObservation(
      inspection,
      sourceScripts,
      attemptedScripts,
    ),
    observations: {
      chunks: {
        nodes: sourceScripts.map(chunkNode),
        edges: accumulator.edges,
      },
      routes: accumulator.routes,
      endpoints: accumulator.endpoints,
      webmcp_declarations: accumulator.webMcp,
      source_maps: sourceMaps,
    },
    inferences: accumulator.inferences,
    unknowns: buildUnknowns({
      semanticUnknowns,
      unavailable,
      unavailableSourceReasons,
      failedScripts: accumulator.failedScripts,
      recoveredScripts: accumulator.recoveredScripts,
      widenedScripts: accumulator.widenedScripts,
      unresolvedEndpoints: accumulator.unresolvedEndpoints,
      unavailableAnalyses,
      sourceMaps,
      omittedScripts,
      omittedSourceScripts,
      omittedSourceMaps,
    }),
    completeness: {
      status: knownCoverage(!partial),
      parsed_scripts: accumulator.parsedScripts,
      parse_failures: accumulator.failedScripts.length,
      visited_ast_nodes: accumulator.visitedNodes,
    },
    limitations: bundleLimitations(),
  });
};

const mergeScriptResults = (
  results: readonly WebBundleScriptAnalysis[],
  urlByScriptKey: ReadonlyMap<string, string>,
): AnalysisAccumulator => {
  const accumulator = createWebBundleAnalysisAccumulator();
  const routeKeys = new Map<string, BundleFinding>();
  const endpointKeys = new Map<string, BundleFinding>();
  const sdkInputUnits = results.flatMap((result) =>
    result.status === "analyzed" &&
    result.parse_status !== "failed" &&
    (result.observations.endpoints.some(
      (endpoint) => endpoint.sdk_profile !== undefined,
    ) ||
      (result.observations.sdk_clients?.length ?? 0) > 0 ||
      (result.observations.deferred_sdk_calls?.length ?? 0) > 0)
      ? [
          {
            id: result.script_key,
            ...(urlByScriptKey.get(result.script_key) === undefined
              ? {}
              : { url: urlByScriptKey.get(result.script_key)! }),
            endpoints: result.observations.endpoints,
            sdkClients: result.observations.sdk_clients ?? [],
            deferredCalls: (result.observations.deferred_sdk_calls ?? []).map(
              (call) => ({
                ...call,
                module_key: null,
                location: {
                  start: {
                    line: call.location.line ?? 1,
                    column: call.location.column ?? 0,
                  },
                  end: {
                    line: call.location.line ?? 1,
                    column: call.location.column ?? 0,
                  },
                },
              }),
            ),
          },
        ]
      : [],
  );
  const resolvedSdkByKey = new Map(
    (sdkInputUnits.length > 0
      ? resolveBundleClientSdkFindings(sdkInputUnits)
      : []
    ).map((unit) => [unit.id, unit]),
  );
  for (const result of results) {
    if (result.status === "unavailable") {
      if (result.partial === undefined) continue;
      accumulator.parsedScripts += 1;
      if (result.partial.parse_status === "recovered")
        accumulator.recoveredScripts.push(result.script_key);
      appendAll(accumulator.inferences, result.partial.inferences);
      continue;
    }
    accumulator.visitedNodes += result.visited_ast_nodes;
    if (result.parse_status === "failed") {
      accumulator.failedScripts.push(result.script_key);
      continue;
    }
    accumulator.parsedScripts += 1;
    if (result.parse_status === "recovered")
      accumulator.recoveredScripts.push(result.script_key);
    if (result.widened_return_references)
      accumulator.widenedScripts.push(result.script_key);
    appendAll(accumulator.edges, result.observations.edges);
    appendDeduplicatedFindings(
      accumulator.routes,
      result.observations.routes,
      routeKeys,
    );
    const resolvedSdk = resolvedSdkByKey.get(result.script_key);
    const endpoints: readonly BundleFinding[] =
      resolvedSdk === undefined
        ? result.observations.endpoints
        : [
            ...resolvedSdk.endpoints,
            ...resolvedSdk.promotedCalls.map((call): BundleFinding => ({
              value: call.resolvedValue,
              mechanism: call.mechanism,
              sdk_profile: call.profile,
              target_name: call.target_name,
              binding_evidence: call.binding_evidence,
              ...(call.method === undefined ? {} : { method: call.method }),
              ...(call.argument_keys === undefined
                ? {}
                : { argument_keys: [...call.argument_keys] }),
              location: {
                script_key: result.script_key,
                line: call.location.start.line,
                column: call.location.start.column,
              },
            })),
          ];
    appendDeduplicatedFindings(accumulator.endpoints, endpoints, endpointKeys);
    appendAll(
      accumulator.unresolvedEndpoints,
      result.observations.unresolved_endpoints,
    );
    appendAll(accumulator.webMcp, result.observations.webmcp_declarations);
    appendAll(accumulator.inferences, result.inferences);
  }
  return accumulator;
};

type BundleFinding = AnalysisAccumulator["routes"][number];

const appendDeduplicatedFindings = (
  target: BundleFinding[],
  findings: readonly BundleFinding[],
  seen: Map<string, BundleFinding>,
): void => {
  for (const finding of findings) {
    const key = compositeKey([
      finding.value,
      finding.mechanism,
      finding.method ?? null,
      finding.resolution ?? null,
      finding.binding_evidence ?? null,
    ]);
    const retained = seen.get(key);
    if (retained === undefined) {
      seen.set(key, finding);
      target.push(finding);
      continue;
    }
    retained.occurrences = (retained.occurrences ?? 1) + 1;
    if (retained.script_keys === undefined) {
      retained.script_keys = [
        retained.location.script_key,
        finding.location.script_key,
      ];
    } else {
      retained.script_keys.push(finding.location.script_key);
    }
    if (
      finding.argument_keys !== undefined &&
      finding.argument_keys.length > 0
    ) {
      retained.argument_keys = [
        ...new Set([
          ...(retained.argument_keys ?? []),
          ...finding.argument_keys,
        ]),
      ].sort();
    }
  }
};

const buildCaptureObservation = (
  inspection: WebPageInspection,
  sourceScripts: IncludedScript[],
  attemptedScripts: number,
) => {
  const targetOrigin = browserOriginSchema.safeParse(inspection.target.origin);
  return {
    target_url: inspection.target.url,
    target_origin: targetOrigin.success ? targetOrigin.data : null,
    scripts_observed: inspection.scripts.total,
    scripts_analyzed: attemptedScripts,
    source_artifacts: sourceScripts.map(sourceArtifact),
  };
};

const sourceArtifact = (script: IncludedScript) => {
  if (!script.source.included) throw new TypeError("Filtered source changed");
  const { text: _text, ...artifact } = script.source.artifact;
  return { ...artifact, text_available: true };
};

const chunkNode = (script: IncludedScript) => {
  if (!script.source.included) throw new TypeError("Filtered source changed");
  return {
    script_key: script.script_key,
    url: script.url,
    artifact_sha256: script.source.artifact.sha256,
    bytes: script.source.artifact.bytes,
  };
};

interface UnknownsInput {
  readonly semanticUnknowns: WebBundleAnalysis["unknowns"];
  readonly unavailable: string[];
  readonly unavailableSourceReasons: readonly string[];
  readonly failedScripts: readonly string[];
  readonly recoveredScripts: readonly string[];
  readonly widenedScripts: readonly string[];
  readonly unresolvedEndpoints: readonly WebBundleCallSite[];
  readonly unavailableAnalyses: readonly UnavailableWebScriptAnalysis[];
  readonly sourceMaps: WebBundleAnalysis["observations"]["source_maps"];
  readonly omittedScripts: CaptureBudgetOmission | undefined;
  readonly omittedSourceScripts: CaptureBudgetOmission | undefined;
  readonly omittedSourceMaps: CaptureBudgetOmission | undefined;
}

const captureOmissionUnknowns = (
  dimension: "script_inventory" | "script_source" | "source_maps",
  omission: CaptureBudgetOmission | undefined,
): WebBundleAnalysis["unknowns"] =>
  omission === undefined
    ? []
    : [{ dimension, reason: omission.reason, affected_script_keys: [] }];

const buildUnknowns = (input: UnknownsInput): WebBundleAnalysis["unknowns"] => [
  ...input.semanticUnknowns,
  ...captureOmissionUnknowns("script_inventory", input.omittedScripts),
  ...captureOmissionUnknowns("script_source", input.omittedSourceScripts),
  ...(input.unavailable.length === 0
    ? []
    : [
        {
          dimension: "script_source" as const,
          reason:
            input.unavailableSourceReasons.length === 0
              ? "Source artifact was not captured"
              : `Source artifacts were not captured: ${input.unavailableSourceReasons.join("; ")}`,
          affected_script_keys: input.unavailable,
        },
      ]),
  ...(input.failedScripts.length === 0
    ? []
    : [
        {
          dimension: "javascript_ast" as const,
          reason: "One or more source artifacts could not be parsed",
          affected_script_keys: [...input.failedScripts],
        },
      ]),
  ...(input.unavailableAnalyses.length === 0
    ? []
    : groupUnavailableAnalyses(input.unavailableAnalyses).map(
        ({
          reason,
          detail,
          limit,
          remediation,
          refusedPhase,
          affectedScriptKeys,
        }) => ({
          dimension: "javascript_analysis" as const,
          reason: analysisUnavailableReason(reason, detail),
          affected_script_keys: affectedScriptKeys,
          ...(limit === undefined ? {} : { limit }),
          ...(remediation === undefined ? {} : { remediation }),
          ...(refusedPhase === undefined
            ? {}
            : { refused_phase: refusedPhase }),
        }),
      )),
  ...(input.unresolvedEndpoints.length === 0
    ? []
    : [
        {
          dimension: "endpoints" as const,
          reason:
            "A browser request's endpoint could not be resolved from its URL argument.",
          affected_script_keys: [
            ...new Set(
              input.unresolvedEndpoints.map(
                ({ location }) => location.script_key,
              ),
            ),
          ],
          call_sites: [...input.unresolvedEndpoints],
        },
      ]),
  ...(input.widenedScripts.length === 0
    ? []
    : [
        {
          dimension: "javascript_ast" as const,
          reason: RETURNED_REFERENCE_WIDENING_LIMITATION,
          affected_script_keys: [...input.widenedScripts],
        },
      ]),
  ...(input.recoveredScripts.length === 0
    ? []
    : [
        {
          dimension: "javascript_ast" as const,
          reason:
            "The parser recovered from errors in one or more source artifacts; findings may be incomplete",
          affected_script_keys: [...input.recoveredScripts],
        },
      ]),
  ...captureOmissionUnknowns("source_maps", input.omittedSourceMaps),
  ...sourceMapUnknowns(input.sourceMaps),
];

const sourceMapUnknowns = (
  sourceMaps: WebBundleAnalysis["observations"]["source_maps"],
): WebBundleAnalysis["unknowns"] => {
  const excluded = (sourceMaps.excluded ?? []).filter(
    ({ count }) => count !== 0,
  );
  const unretainedKeys = sourceMaps.items
    .filter(({ status }) => status !== "included")
    .map(({ script_key }) => script_key)
    .sort();
  const fetchIncomplete =
    excluded.length === 0
      ? sourceMaps.status === "partial" || sourceMaps.status === "unavailable"
      : unretainedKeys.length > 0 ||
        sourceMaps.processed < sourceMaps.requested;
  return [
    ...excluded.map((exclusion) => ({
      dimension: "source_maps" as const,
      reason: sourceMapExclusionLimitation(exclusion),
      affected_script_keys: [],
    })),
    ...(fetchIncomplete
      ? [
          {
            dimension: "source_maps" as const,
            reason:
              (excluded.length === 0 ? sourceMaps.limitation : undefined) ??
              "One or more requested source maps were unavailable or incomplete",
            affected_script_keys: unretainedKeys,
          },
        ]
      : []),
  ];
};

interface CaptureBudgetOmission {
  readonly count: number | null;
  readonly reason: string;
}

const captureBudgetLabels = {
  scripts: "script records",
  script_sources: "script source artifacts",
  source_maps: "source-map declarations",
} as const;

const captureBudgetOmission = (
  inspection: WebPageInspection,
  section: keyof typeof captureBudgetLabels,
): CaptureBudgetOmission | undefined => {
  const exclusions = inspection.completeness.excluded.filter(
    (exclusion) =>
      exclusion.section === section &&
      exclusion.reason === "resource_budget_exhausted" &&
      exclusion.count !== 0,
  );
  if (exclusions.length === 0) return undefined;
  const count = exclusions.some(({ count }) => count === null)
    ? null
    : exclusions.reduce((sum, { count }) => sum + (count ?? 0), 0);
  return {
    count,
    reason: captureBudgetReason(captureBudgetLabels[section], count),
  };
};

const groupUnavailableAnalyses = (
  unavailable: UnknownsInput["unavailableAnalyses"],
): {
  readonly reason: (typeof unavailable)[number]["reason"];
  readonly detail: string | undefined;
  readonly limit: (typeof unavailable)[number]["limit"];
  readonly remediation: string | undefined;
  readonly refusedPhase:
    | NonNullable<(typeof unavailable)[number]["partial"]>["refused_phase"]
    | undefined;
  readonly affectedScriptKeys: string[];
}[] => {
  const groups = new Map<
    string,
    {
      readonly entry: (typeof unavailable)[number];
      readonly affectedScriptKeys: string[];
    }
  >();
  for (const entry of unavailable) {
    const key = JSON.stringify([
      entry.reason,
      entry.detail ?? null,
      entry.limit ?? null,
      entry.remediation ?? null,
      entry.partial?.refused_phase ?? null,
    ]);
    const group = groups.get(key);
    if (group === undefined)
      groups.set(key, { entry, affectedScriptKeys: [entry.script_key] });
    else group.affectedScriptKeys.push(entry.script_key);
  }
  return [...groups.values()].map(({ entry, affectedScriptKeys }) => ({
    reason: entry.reason,
    detail: entry.detail,
    limit: entry.limit,
    remediation: entry.remediation,
    refusedPhase: entry.partial?.refused_phase,
    affectedScriptKeys,
  }));
};

const analysisUnavailableReason = (
  reason: UnknownsInput["unavailableAnalyses"][number]["reason"],
  detail: string | undefined,
): string =>
  `Analysis was unavailable for captured scripts (${reason}); findings from those scripts are unknown.${detail === undefined ? "" : ` Worker detail: ${JSON.stringify(detail)}`}`;

const captureBudgetReason = (label: string, count: number | null): string =>
  count === null
    ? `Capture omitted an unknown number of ${label} because its resource budget was exhausted.`
    : `Capture omitted ${String(count)} ${label} because its resource budget was exhausted.`;

export const CROSS_SCRIPT_DEDUP_LIMITATION =
  "Routes and endpoints are deduplicated across scripts by value and mechanism; the retained entry keeps the first occurrence's location, and occurrences and script_keys record the scripts that contained the same finding.";

const bundleLimitations = (): WebBundleAnalysis["limitations"] => [
  "Static bundle analysis covers page scripts only; worker sources are available through inspect_web_page and script export, and are not analyzed here.",
  "Static bundle findings are observations or bounded inferences; REA does not execute captured JavaScript.",
  "Bare string arguments of unbound HTTP-method-named calls are low-confidence endpoint candidates; form, translation, storage and other APIs can use the same syntax. URL-shaped findings still do not prove network execution.",
  'Endpoint candidates are deduplicated by script, value and detector; basis retains only the first matching source coordinate. They are not a complete call-site inventory or a runtime occurrence count. completeness.status="complete" describes examination of captured source, not a call-site census.',
  CROSS_SCRIPT_DEDUP_LIMITATION,
  "String-built routes and endpoints, encrypted configuration, and server-side behavior may remain unknown.",
  "Page-declared WebMCP metadata is untrusted and is never registered or invoked as an REA tool.",
];
