import type { LiteralFeatureMatch } from "../domain/native/literalFeatureMatch.js";
import {
  searchProceduresFact,
  searchStringsFact,
} from "../domain/native/nativeOperationFacts.js";
import { executeFact } from "./AnalysisOperationFacts.js";
import type {
  AnalysisExecution,
  AnalysisOperation,
  AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  parseContainingProcedureResolution,
  type TraceContainingProcedure,
} from "../domain/native/nativeObservation.js";
import { err, ok, type Result } from "../domain/result.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { stopsTraversal } from "./CallRelationshipTraversal.js";
import { readCfStringRecord } from "./native/CfStringRecords.js";
import { readStringInteriorReferences } from "./native/StringInteriorReferences.js";
import type { EnhancedResult, TraceReference } from "./EnhancedToolTypes.js";

type AnalysisCall = (
  name: AnalysisOperation,
  arguments_: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
) => Promise<Result<JsonValue, AnalysisError>>;

type ObserveCall = (
  name: AnalysisOperation,
  arguments_: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
) => Promise<Result<AnalysisExecution, AnalysisError>>;

interface ReferenceTraceRequest {
  readonly matches: readonly LiteralFeatureMatch[];
  readonly containsQuery: (text: string) => boolean;
  readonly signal?: AbortSignal;
}

export interface LiteralTraceInput {
  readonly query: string;
  readonly case_sensitive: boolean;
}

export const traceLiteralFeature = async (
  analysis: AnalysisOperationPort,
  input: LiteralTraceInput,
  signal?: AbortSignal,
): EnhancedResult => {
  const observe: ObserveCall = (name, arguments_, operationSignal) =>
    analysis.execute(
      name,
      arguments_,
      operationSignal === undefined ? {} : { signal: operationSignal },
    );
  const call: AnalysisCall = async (name, arguments_, operationSignal) => {
    const observed = await observe(name, arguments_, operationSignal);
    return observed.ok ? ok(observed.value.result) : observed;
  };
  const searched = await literalMatches(analysis, input, signal);
  if (!searched.ok) return searched;
  const folded = (text: string): string =>
    input.case_sensitive ? text : text.toLowerCase();
  const query = folded(input.query);
  const traced = await traceReferences(analysis, call, observe, {
    containsQuery: (text) => folded(text).includes(query),
    matches: searched.value.matches,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!traced.ok) return traced;
  return ok({
    query: input.query,
    search_mode: "literal",
    matches: searched.value.matches,
    references: traced.value.references,
    truncated: traced.value.truncated,
    residual_unknowns: traced.value.residual,
  });
};

const literalMatches = async (
  analysis: AnalysisOperationPort,
  input: LiteralTraceInput,
  signal?: AbortSignal,
): Promise<Result<{ matches: LiteralFeatureMatch[] }, AnalysisError>> => {
  const parameters = {
    pattern: input.query,
    mode: "literal",
    case_sensitive: input.case_sensitive,
  };
  const options = signal === undefined ? {} : { signal };
  const strings = await executeFact(
    analysis,
    searchStringsFact,
    parameters,
    options,
  );
  if (!strings.ok) return strings;
  const procedures = await executeFact(
    analysis,
    searchProceduresFact,
    parameters,
    options,
  );
  if (!procedures.ok) return procedures;
  return ok({
    matches: [
      ...strings.value.fact.map((item) => ({
        ...item,
        type: "string" as const,
      })),
      ...procedures.value.fact.map((item) => ({
        ...item,
        type: "procedure" as const,
      })),
    ],
  });
};

interface ReferenceTarget {
  readonly address: string;
  readonly matchedAddress: string;
  readonly literal?: string;
  readonly via?: TraceReference["via"];
}

const traceReferences = async (
  analysis: AnalysisOperationPort,
  call: AnalysisCall,
  observe: ObserveCall,
  request: ReferenceTraceRequest,
): Promise<
  Result<
    { references: TraceReference[]; residual: string[]; truncated: boolean },
    AnalysisError
  >
> => {
  const references: TraceReference[] = [];
  const residual: string[] = [];
  let truncated = false;
  const tracedTargets = new Set<string>();
  const containing = new Map<string, TraceContainingProcedure>();
  const imageCoverageGaps = new Set<string>();
  const unreadRecords = new Set<string>();
  const containingProcedureOf = async (
    source: string,
  ): Promise<Result<TraceContainingProcedure, AnalysisError>> => {
    const known = containing.get(source);
    if (known !== undefined) return ok(known);
    const resolved = await call(
      "resolve_containing_procedure",
      { address: source },
      request.signal,
    );
    let owner: TraceContainingProcedure;
    if (resolved.ok) {
      const parsed = parseContainingProcedureResolution(resolved.value);
      if (!parsed.ok) return parsed;
      owner = parsed.value;
    } else {
      if (
        !(resolved.error instanceof AnalysisCapabilityUnavailableError) ||
        resolved.error.operation !== "resolve_containing_procedure" ||
        resolved.error.cleanupIncomplete ||
        resolved.error.retryable
      )
        return resolved;
      if (request.signal?.aborted === true)
        return err(cancelledBy("trace_feature", request.signal));
      owner = {
        query_address: source,
        status: "unavailable",
        provider_id: resolved.error.providerId,
        reason: resolved.error.reason,
      };
      residual.push(
        `Containing procedure for ${source} is unavailable: ${resolved.error.reason}`,
      );
    }
    containing.set(source, owner);
    return ok(owner);
  };
  const targets: ReferenceTarget[] = request.matches.map((match) => ({
    address: match.address,
    matchedAddress: match.address,
    ...(match.type === "string" ? { literal: match.value } : {}),
  }));
  for (const target of targets) {
    if (tracedTargets.has(target.address)) continue;
    tracedTargets.add(target.address);
    const observed = await observe(
      "xrefs",
      { address: target.address },
      request.signal,
    );
    if (!observed.ok) return observed;
    if (observed.value.referencesTruncated === true) {
      truncated = true;
      residual.push(
        `References to ${target.address} were truncated by the provider; additional references may exist.`,
      );
    }
    for (const gap of observed.value.referenceCoverageGaps ?? []) {
      if (gap.scope === "observation") {
        residual.push(`References to ${target.address}: ${gap.description}`);
      } else {
        const key = JSON.stringify([observed.value.provider.id, gap.code]);
        if (!imageCoverageGaps.has(key)) {
          imageCoverageGaps.add(key);
          residual.push(gap.description);
        }
      }
    }
    const sources = observed.value.result;
    if (!Array.isArray(sources))
      return err(
        new AnalysisOutputError(
          "xrefs",
          "provider returned a non-array result",
        ),
      );
    const classifications = new Map<
      string,
      { kind: "stored_pointer"; provenance: string; width: number }[]
    >();
    for (const fact of observed.value.referenceClassifications ?? []) {
      if (fact.targetAddress !== target.address) continue;
      const values = classifications.get(fact.sourceAddress) ?? [];
      values.push({
        kind: fact.kind,
        provenance: fact.provenance,
        width: fact.width,
      });
      classifications.set(fact.sourceAddress, values);
    }
    for (const source of sources) {
      if (typeof source !== "string")
        return err(
          new AnalysisOutputError(
            "xrefs",
            "provider returned a non-address value",
          ),
        );
      const owner = await containingProcedureOf(source);
      if (!owner.ok) return owner;
      const containingProcedure = owner.value;
      references.push({
        target_address: target.matchedAddress,
        source_address: source,
        containing_procedure: containingProcedure,
        ...(target.via === undefined ? {} : { via: target.via }),
        ...(classifications.has(source)
          ? { source_classifications: classifications.get(source)! }
          : {}),
      });
      if (
        target.literal === undefined ||
        ("found" in containingProcedure && containingProcedure.found)
      )
        continue;
      const record = await readCfStringRecord(
        analysis,
        { source, text: target.literal, subject: observed.value.subject },
        request.signal,
      );
      if (!record.ok) {
        if (request.signal?.aborted === true)
          return err(
            record.error.cleanupIncomplete
              ? analysisErrorWithCancellation(
                  record.error,
                  cancelledBy("trace_feature", request.signal),
                )
              : cancelledBy("trace_feature", request.signal),
          );
        if (stopsTraversal(record.error)) return record;
        unreadRecords.add(
          record.error instanceof AnalysisCapabilityUnavailableError
            ? record.error.reason
            : record.error.message,
        );
      } else if (record.value.status === "unread")
        unreadRecords.add(record.value.reason);
      else if (record.value.status === "found")
        targets.push({
          address: record.value.address,
          matchedAddress: target.matchedAddress,
          via: { kind: "cfstring", record_address: record.value.address },
        });
    }
  }
  const interiorTraced = new Set<string>();
  const unreadStrings = new Set<string>();
  for (const match of request.matches) {
    if (interiorTraced.has(match.address)) continue;
    interiorTraced.add(match.address);
    const interior = await readStringInteriorReferences(
      analysis,
      match,
      request.containsQuery,
      request.signal,
    );
    if (!interior.ok) return interior;
    if (interior.value.status === "unread") {
      unreadStrings.add(interior.value.reason);
      continue;
    }
    if (interior.value.status === "unsupported") {
      residual.push(
        `Code that points into the middle of matched text is not listed: ${interior.value.reason}`,
      );
      break;
    }
    for (const { source, byteOffset } of interior.value.references) {
      const owner = await containingProcedureOf(source);
      if (!owner.ok) return owner;
      references.push({
        target_address: match.address,
        source_address: source,
        containing_procedure: owner.value,
        via: { kind: "string_interior", byte_offset: byteOffset },
      });
    }
  }
  for (const reason of unreadStrings)
    residual.push(
      `Some references into the middle of matched text could not be inspected: ${reason}`,
    );
  for (const reason of unreadRecords)
    residual.push(
      `Code that uses matched text through Objective-C string literals is not listed, because the literals could not be read: ${reason}`,
    );
  return ok({ references, residual, truncated });
};
