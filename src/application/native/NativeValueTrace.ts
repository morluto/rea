import { decompilerWarningLimitation } from "../../domain/native/decompilerCompleteness.js";
import { functionDossierSchema } from "../../domain/native/functionDossier.js";
import { nativeCallTargetsSchema } from "../../domain/native/nativeInstruction.js";
import {
  nativeValueTraceInputSchema,
  nativeValueTraceSchema,
} from "../../domain/native/nativeValueTrace.js";
import { createAnalysisExecutionEvidence } from "../../domain/analysisObservation.js";
import { jsonValueByteLength } from "../../domain/jsonValueByteLength.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { err, ok } from "../../domain/result.js";
import type { AnalysisOperationPort } from "../../ports/AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { stopsTraversal } from "../CallRelationshipTraversal.js";
import {
  failedWithPartialResult,
  type EnhancedResult,
} from "../EnhancedToolTypes.js";
import {
  renderSourceLimitations,
  type SourceLimitation,
} from "../SourceLimitations.js";
import {
  bindNativeValueTraceCalls,
  type NativeValueTraceCall,
} from "./NativeValueTraceBindings.js";
import { createValueTraceBudget } from "./NativeValueTraceBudget.js";

const CLEANUP_STOPPED_VALUE_TRACE =
  "Trace stopped because the provider did not confirm cleanup of resources it owns";

const unexaminedThunkTarget = (
  dossier: typeof functionDossierSchema._output,
  represented: (target: string) => boolean,
): string | null => {
  const classification = dossier.procedure.classification;
  if (
    classification === null ||
    !classification.thunk ||
    classification.thunk_target === null ||
    represented(classification.thunk_target)
  )
    return null;
  return classification.thunk_target;
};

const thunkTargetUnknown = (procedure: string, target: string) => ({
  procedure,
  address: null,
  related_procedure: target,
  reason: `Thunk target ${target} is not represented in this thunk's value-flow model and was not traced`,
});

const UNRECORDED_NATIVE_VALUE_FLOW =
  "Native def-use was not recorded for this procedure.";

export const traceNativeValues = async (
  analysis: AnalysisOperationPort,
  parameters: unknown,
  signal?: AbortSignal,
): EnhancedResult => {
  const input = nativeValueTraceInputSchema.parse(parameters);
  const procedures: typeof nativeValueTraceSchema._output.procedures = [];
  const unknowns: typeof nativeValueTraceSchema._output.unknowns = [];
  const sourceLimitations: SourceLimitation[] = [];
  const callBindings: NativeValueTraceCall[] = [];
  const procedureAddresses = new Map<string, string>();
  const completeParameterProcedures = new Set<string>();
  const pending = [{ procedure: input.procedure, depth: 0 }];
  const attempted = new Set<string>();
  const visited = new Set<string>();
  const thunkTargets: { procedure: string; target: string }[] = [];
  const unexpanded: {
    caller: string;
    address: string;
    destination: string;
    reason: "max_depth" | "ambiguous_call_candidates";
  }[] = [];
  const budget = createValueTraceBudget(input, unknowns);
  const { nodes, edges } = budget;
  let targetSha256: string | undefined;
  let decompilations = 0;
  let callSites = 0;
  let stopped: AnalysisError | undefined;
  const endsTrace = (
    error: AnalysisError,
    procedure: string,
    address: string | null,
  ): boolean => {
    if (!stopsTraversal(error)) {
      unknowns.push({ procedure, address, reason: error.message });
      return false;
    }
    if (error.cleanupIncomplete)
      budget.narrow("cleanup_incomplete", {
        procedure,
        address,
        reason: CLEANUP_STOPPED_VALUE_TRACE,
      });
    return true;
  };
  let pendingIndex = 0;
  while (pendingIndex < pending.length) {
    if (signal?.aborted) return err(cancelledBy("trace_native_values", signal));
    const next = pending[pendingIndex++];
    if (
      next === undefined ||
      attempted.has(next.procedure) ||
      visited.has(next.procedure)
    )
      continue;
    if (decompilations >= input.max_functions) {
      budget.narrow("max_functions", {
        procedure: next.procedure,
        address: null,
        reason: "decompilation budget reached",
      });
      pendingIndex -= 1;
      break;
    }
    attempted.add(next.procedure);
    const execution = await analysis.execute(
      "analyze_function",
      { procedure: next.procedure },
      {
        ...(signal === undefined ? {} : { signal }),
        ...(next.depth > 0 ? { selectorOrigin: "provider" as const } : {}),
        retainEvidence: true,
      },
    );
    decompilations++;
    if (!execution.ok) {
      if (next.depth === 0) return err(execution.error);
      if (endsTrace(execution.error, next.procedure, null)) {
        stopped = execution.error;
        break;
      }
      continue;
    }
    const partialEvidence = () =>
      createAnalysisExecutionEvidence(
        "analyze_function",
        { procedure: next.procedure },
        execution.value,
        "observed",
      );
    const parsed = functionDossierSchema.safeParse(execution.value.result);
    if (!parsed.success || execution.value.subject == null)
      return err(
        new AnalysisOutputError(
          "trace_native_values",
          "Function dossier lacks validated facts or artifact identity",
          parsed.success ? undefined : { cause: parsed.error },
        ).retainPartialObservation(partialEvidence()),
      );
    const dossier = parsed.data;
    const address = dossier.procedure.address;
    targetSha256 ??= execution.value.subject.sha256;
    if (execution.value.subject.sha256 !== targetSha256)
      return err(
        new AnalysisOutputError(
          "trace_native_values",
          "Cross-function target digest mismatch",
        ).retainPartialObservation(partialEvidence()),
      );
    const evidenceId = execution.value.evidenceId;
    if (evidenceId === undefined)
      return err(
        new AnalysisCapabilityUnavailableError(
          "rea",
          "trace_native_values",
          "The function observation has no Evidence retention owner.",
        ).retainPartialObservation(partialEvidence()),
      );
    procedureAddresses.set(next.procedure, address);
    procedureAddresses.set(address, address);
    if (visited.has(address)) continue;
    visited.add(next.procedure);
    visited.add(address);
    procedures.push({
      address,
      depth: next.depth,
      evidence_id: evidenceId,
      provider: execution.value.provider.id,
      analysis_profile_digest: execution.value.analysisProfile?.digest ?? null,
    });
    const warning = decompilerWarningLimitation(
      dossier.decompiler_completeness,
    );
    if (warning !== undefined) {
      unknowns.push({ procedure: address, address: null, reason: warning });
      sourceLimitations.push({
        provider: execution.value.provider,
        operation: "analyze_function",
        limitation: `${address}: ${warning}`,
      });
    }
    const flow = dossier.native_value_flow;
    if (flow !== null)
      sourceLimitations.push(
        ...flow.limitations.map((limitation) => ({
          provider: execution.value.provider,
          operation: "analyze_function" as const,
          limitation,
        })),
      );
    if (flow === null || !flow.available) {
      unknowns.push({
        procedure: address,
        address: null,
        reason: flow?.reason ?? UNRECORDED_NATIVE_VALUE_FLOW,
      });
      const thunkTarget = unexaminedThunkTarget(dossier, () => false);
      if (thunkTarget !== null)
        thunkTargets.push({ procedure: address, target: thunkTarget });
      continue;
    }
    if (flow.truncated)
      budget.narrow("provider_pcode_truncated", {
        procedure: address,
        address: null,
        reason: "Provider p-code was truncated",
      });
    const ids = new Set<string>();
    const retainedCalls = new Set<string>();
    const operationIds = new Set(flow.operations.map(({ id }) => id));
    const parameterIds = new Map<number, string>();
    const qualified = (id: string) => `${address}/${id}`;
    for (const operation of flow.operations) {
      if (
        operation.block_membership === "detached" ||
        (operation.block_membership === "unavailable" && operation.is_dead)
      )
        continue;
      const node = {
        id: qualified(operation.id),
        procedure: address,
        evidence_id: evidenceId,
        operation,
        kind: "operation" as const,
        parameter: null,
      };
      if (!budget.retainNode(node)) break;
      ids.add(operation.id);
    }
    for (const parameter of flow.parameters) {
      const parameterId = `parameter:${parameter.ordinal}`;
      let localId = parameterId;
      for (let suffix = 1; operationIds.has(localId); suffix++)
        localId = `${parameterId}#${suffix}`;
      const id = qualified(localId);
      if (
        !budget.retainNode({
          id,
          procedure: address,
          evidence_id: evidenceId,
          kind: "parameter",
          operation: null,
          parameter,
        })
      )
        break;
      parameterIds.set(parameter.ordinal, id);
    }
    if (
      !flow.truncated &&
      parameterIds.size === flow.parameters.length &&
      !budget.exhausted()
    )
      completeParameterProcedures.add(address);
    for (const use of flow.parameter_uses) {
      const source = parameterIds.get(use.ordinal);
      if (!ids.has(use.use) || source === undefined) continue;
      if (
        !budget.retainEdge(
          {
            source,
            target: qualified(use.use),
            input_index: use.input_index,
            kind: "parameter-use",
            status: "derived",
            evidence_id: evidenceId,
          },
          address,
        )
      )
        break;
    }
    for (const edge of flow.def_use) {
      if (!ids.has(edge.definition) || !ids.has(edge.use)) continue;
      if (
        !budget.retainEdge(
          {
            source: qualified(edge.definition),
            target: qualified(edge.use),
            input_index: edge.input_index,
            kind: "def-use",
            status: "derived",
            evidence_id: evidenceId,
          },
          address,
        )
      )
        break;
    }
    for (const operation of flow.operations) {
      if (
        !ids.has(operation.id) ||
        !["CALL", "CALLIND"].includes(operation.opcode)
      )
        continue;
      if (budget.edgesExhausted()) break;
      if (callSites >= input.max_call_sites) {
        budget.narrow("max_call_sites", {
          procedure: address,
          address: operation.address,
          reason: "Call-site resolution budget reached",
        });
        break;
      }
      callSites++;
      const resolved = await analysis.execute(
        "resolve_native_call_targets",
        { address: operation.address },
        signal === undefined ? {} : { signal },
      );
      if (!resolved.ok) {
        if (endsTrace(resolved.error, address, operation.address)) {
          stopped = resolved.error;
          break;
        }
        continue;
      }
      const targets = nativeCallTargetsSchema.safeParse(resolved.value.result);
      if (!targets.success)
        return err(
          new AnalysisOutputError(
            "resolve_native_call_targets",
            "Invalid static call resolution",
            { cause: targets.error },
          ).retainPartialObservation(
            createAnalysisExecutionEvidence(
              "resolve_native_call_targets",
              { address: operation.address },
              resolved.value,
              "observed",
            ),
          ),
        );
      sourceLimitations.push(
        ...targets.data.limitations.map((limitation) => ({
          provider: resolved.value.provider,
          operation: "resolve_native_call_targets" as const,
          limitation,
        })),
      );
      if (targets.data.targets.length === 0)
        unknowns.push({
          procedure: address,
          address: operation.address,
          reason: `Call target ${targets.data.status}`,
        });
      const bindingDestinations = new Set<string>();
      for (const target of targets.data.targets) {
        const destination = target.procedure ?? target.address;
        if (
          !budget.retainEdge(
            {
              source: qualified(operation.id),
              target: destination,
              input_index: null,
              kind: "call",
              status: target.status,
              evidence_id: evidenceId,
            },
            address,
          )
        )
          break;
        retainedCalls.add(destination);
        if (
          target.status !== "candidate" &&
          !bindingDestinations.has(destination)
        ) {
          bindingDestinations.add(destination);
          callBindings.push({
            caller: address,
            callee: destination,
            call: qualified(operation.id),
            address: operation.address,
            argument_count: Math.max(0, operation.inputs.length - 1),
            output: operation.output !== null,
            evidence_id: evidenceId,
          });
        }
        if (next.depth < input.max_depth && target.status !== "candidate")
          pending.push({ procedure: destination, depth: next.depth + 1 });
        else
          unexpanded.push({
            caller: address,
            address: operation.address,
            destination,
            reason:
              target.status === "candidate"
                ? "ambiguous_call_candidates"
                : "max_depth",
          });
      }
    }
    const thunkTarget = unexaminedThunkTarget(
      dossier,
      (target) =>
        retainedCalls.has(target) ||
        flow.operations.some(
          (operation) => ids.has(operation.id) && operation.address === target,
        ),
    );
    if (thunkTarget !== null)
      thunkTargets.push({ procedure: address, target: thunkTarget });
    if (stopped !== undefined || budget.exhausted()) break;
  }
  if (stopped !== undefined && !stopped.cleanupIncomplete) return err(stopped);
  if (targetSha256 === undefined)
    return err(
      new AnalysisOutputError(
        "trace_native_values",
        "No seed function could be analyzed",
      ),
    );
  const queued = new Set<string>();
  for (let index = pendingIndex; index < pending.length; index += 1) {
    const entry = pending[index];
    if (entry !== undefined) queued.add(entry.procedure);
  }
  for (const skipped of unexpanded) {
    const { destination } = skipped;
    if (
      visited.has(destination) ||
      attempted.has(destination) ||
      queued.has(destination)
    )
      continue;
    budget.narrow(skipped.reason, {
      procedure: skipped.caller,
      address: skipped.address,
      reason:
        skipped.reason === "ambiguous_call_candidates"
          ? "Ambiguous call candidates were not traversed"
          : "Call depth budget reached",
    });
  }
  for (const { procedure, target } of thunkTargets) {
    if (visited.has(target) || attempted.has(target) || queued.has(target))
      continue;
    unknowns.push(thunkTargetUnknown(procedure, target));
  }
  bindNativeValueTraceCalls({
    budget,
    calls: callBindings,
    procedureAddresses,
    completeParameterProcedures,
    unknowns,
  });
  const page = nodes.slice(input.offset, input.offset + input.limit);
  const pageIds = new Set(page.map(({ id }) => id));
  const pageTruncated = page.length !== nodes.length;
  const traversal = budget.traversal();
  const result = nativeValueTraceSchema.parse({
    seed: input.procedure,
    target_sha256: targetSha256,
    nodes: page,
    edges: edges.filter(({ source }) => pageIds.has(source)),
    procedures,
    unknowns,
    total_nodes: nodes.length,
    total_edges: edges.length,
    decompilations,
    next_offset:
      input.offset + page.length < nodes.length
        ? input.offset + page.length
        : null,
    page_truncated: pageTruncated,
    traversal,
    truncated: pageTruncated || traversal.status === "truncated",
    limitations: [
      "Static decompiler def-use graphs cover recovered block members; when membership is unavailable they exclude operations marked dead. Logical CALL argument positions bind to recovered HighParam ordinals and RETURN values bind to recovered CALL outputs; these are decompiler-derived dependencies, not original source or runtime observations. Missing parameters, variadic arguments and alias dependencies remain unknown.",
      "LOAD and STORE are memory operations; object fields, persistent state and RNG semantics are not inferred from names or pseudocode.",
      "A procedure the provider classifies as a thunk keeps the provider's model for that stub, and the classification alone does not traverse its target: a target reached through a retained call edge is traversed like any other destination, while a target the model neither contains nor calls, and no other path reaches, is reported in unknowns with its identity in related_procedure. Thunk targets are not loaded or executed by this trace.",
      "Traversal caps depth, decompilations, call-site resolutions, nodes, edges and node payloads (8388608 bytes, 8 MiB); traversal.reasons names each cap or policy this trace reached. This release has no runtime override for the 8388608-byte node-payload allowance. Complete serialized output is bounded to 33554432 bytes (32 MiB) and that output allowance has no runtime override. Pagination reruns analysis and returns edges whose source is on the node page; endpoints outside the page retain stable identities.",
      ...renderSourceLimitations(sourceLimitations),
    ],
  });
  const maxResultBytes = 32 * 1024 * 1024;
  const oversized =
    jsonValueByteLength(result, maxResultBytes) > maxResultBytes;
  if (stopped !== undefined)
    return oversized ? err(stopped) : failedWithPartialResult(stopped, result);
  if (oversized)
    return err(
      new AnalysisOutputError(
        "trace_native_values",
        "Graph output exceeds 33554432 bytes (32 MiB). This release has no runtime override. Lower max_nodes, max_edges, or the page limit.",
      ),
    );
  if (signal?.aborted) return err(cancelledBy("trace_native_values", signal));
  return ok(result);
};
