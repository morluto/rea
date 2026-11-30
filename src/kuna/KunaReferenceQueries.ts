import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { FunctionDossier } from "../domain/native/functionDossier.js";
import type { RelationshipCoverage } from "../domain/relationshipCoverage.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import { capturedKunaOutput } from "./KunaCommand.js";
import { kunaProjectDeadline } from "./KunaConfiguration.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import {
  KUNA_XREF_OUTPUT_BYTES,
  KunaCallGraphReader,
  parseKunaReferences,
  type KunaCallGraph,
  type KunaGraphNode,
  type KunaReferenceDirection,
  type KunaReferences,
} from "./KunaReferenceFiles.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";
import type { KunaPendingQuery, KunaQueryWork } from "./KunaQueryWork.js";
import { kunaUnavailable } from "./KunaUnavailable.js";

/** Share one budget across both directions. Charge source bytes plus projection overhead. */
const XREF_CACHE_BYTES = 16 * 1024 * 1024;
/** Also bound metadata for empty results and queued native queries. */
const XREF_CACHE_ENTRIES = 128;
const PENDING_XREF_QUERIES = 8;
const xrefCacheCharge = (value: KunaReferences): number =>
  value.bytes +
  256 +
  value.instructionReferences.length * 192 +
  (value.storedPointers?.length ?? 0) * 8;

export interface KunaFunctionRelationships {
  readonly callers: readonly FunctionDossier["callers"][number][];
  readonly callees: readonly FunctionDossier["callees"][number][];
  readonly source: JsonValue;
  readonly callersCoverage: RelationshipCoverage;
  readonly calleesCoverage: RelationshipCoverage;
}

/** Lazy session facts, shared producers and bounded exact-address xref reuse. */
export class KunaReferenceQueries {
  #graph: KunaCallGraph | undefined;
  /** Deterministic buffer failures belong to the same session as its graph. */
  #graphFailure: AnalysisError | undefined;
  #pendingGraph: KunaPendingQuery<KunaCallGraph> | undefined;
  readonly #xrefs = new Map<string, KunaReferences>();
  readonly #pendingXrefs = new Map<string, KunaPendingQuery<KunaReferences>>();
  #xrefBytes = 0;
  constructor(private readonly work: KunaQueryWork) {}

  async relationships(
    installation: KunaInstallation,
    address: string,
    operation: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<KunaFunctionRelationships, AnalysisError>> {
    const graph = await this.#loadGraph(installation, operation, signal);
    return graph.ok
      ? this.#relationships(graph.value, address, operation)
      : graph;
  }

  /** Only a validated graph can establish that an inventory-missing entry exists. */
  async functionAt(
    installation: KunaInstallation,
    address: string,
    operation: string,
    signal: AbortSignal | undefined,
  ): Promise<
    Result<
      { readonly address: string; readonly source: JsonValue } | undefined,
      AnalysisError
    >
  > {
    const graph = await this.#loadGraph(installation, operation, signal);
    if (!graph.ok) return graph;
    const node = graph.value.nodes.get(address);
    return ok(
      node === undefined
        ? undefined
        : {
            address: node.address,
            source: this.#source(graph.value, node),
          },
    );
  }

  async #loadGraph(
    installation: KunaInstallation,
    operation: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<KunaCallGraph, AnalysisError>> {
    if (this.#graphFailure !== undefined) return err(this.#graphFailure);
    if (this.#graph === undefined) {
      if (this.#pendingGraph?.signal.aborted === true) {
        const retired = await this.work.retire(
          this.#pendingGraph,
          signal,
          operation,
        );
        if (!retired.ok) return retired;
        return this.#loadGraph(installation, operation, signal);
      }
      if (this.#pendingGraph === undefined) {
        // Read in the requesting operation's snapshot, refused as a value.
        const deadline = readRuntimeSetting(() =>
          kunaProjectDeadline(installation.configuration),
        );
        if (!deadline.ok) return deadline;
        const pending = this.work.start<KunaCallGraph>(
          (producerSignal) =>
            this.work.scan(
              {
                installation,
                operation: "kuna:call-graph",
                arguments: (input) => [
                  "decompile-graph",
                  input,
                  "--functions",
                  "",
                ],
                deadline: deadline.value,
              },
              new KunaCallGraphReader(),
              producerSignal,
              (failure) => {
                this.#graphFailure = failure;
              },
            ),
          (value) => {
            this.#graph = value;
          },
        );
        this.#pendingGraph = pending;
        const release = () => {
          if (this.#pendingGraph === pending) this.#pendingGraph = undefined;
        };
        void pending.promise.then(release, release);
      }
      return this.work.wait(this.#pendingGraph, signal, operation);
    }
    return ok(this.#graph);
  }

  #relationships(
    graph: KunaCallGraph,
    address: string,
    operation: string,
  ): Result<KunaFunctionRelationships, AnalysisError> {
    const node = graph.nodes.get(address);
    if (node === undefined)
      return err(
        kunaUnavailable(
          operation,
          `Kuna's graph has no function node at ${address}; its relationships are unknown.`,
        ),
      );
    const identities = (
      addresses: readonly string[],
    ): readonly FunctionDossier["callers"][number][] =>
      addresses.map((entryAddress) => {
        const entry = graph.nodes.get(entryAddress)!; // The parser proved both endpoints.
        return {
          address: entry.address,
          name: entry.name,
          classification: null,
          body: {
            available: false,
            reason: "Kuna's graph reports no observed body ranges.",
          },
        };
      });
    const calleeDiscovery =
      node.kind === "data"
        ? {
            discovery: {
              callees: {
                status: "partial" as const,
                reason:
                  "Kuna classifies this graph node as data and does not analyze it as a function body.",
              },
            },
          }
        : {};
    return ok({
      callers: identities(graph.callers.get(address) ?? []),
      callees: identities(graph.callees.get(address) ?? []),
      callersCoverage: graph.hasIndirectCalls
        ? {
            status: "partial",
            limited_directions: ["callers"],
            limitations: [
              "Kuna reports unresolved indirect calls in the image; additional callers cannot be excluded.",
            ],
          }
        : { status: "complete" },
      calleesCoverage: node.hasIndirectCalls
        ? {
            status: "partial",
            limited_directions: ["callees"],
            limitations: [
              "Kuna reports indirect calls in this function without every target; additional callees remain unknown.",
            ],
            ...calleeDiscovery,
          }
        : { status: "complete", ...calleeDiscovery },
      source: this.#source(graph, node),
    });
  }

  #source(graph: KunaCallGraph, node: KunaGraphNode): JsonValue {
    return {
      kind: "kuna-call-graph",
      schema_version: 4,
      sha256: graph.sha256,
      bytes: graph.bytes,
      functions: graph.nodes.size,
      edges: graph.edgeCount,
      has_indirect_calls: graph.hasIndirectCalls,
      function: {
        address: node.address,
        kind: node.kind,
        has_indirect_calls: node.hasIndirectCalls,
        forwards_to: node.forwardsTo,
        forwarding_target_in_graph:
          node.forwardsTo === null ? null : graph.nodes.has(node.forwardsTo),
      },
    };
  }

  incoming(
    installation: KunaInstallation,
    address: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<KunaReferences, AnalysisError>> {
    return this.#references(installation, address, "to", signal);
  }

  /** Run both directions with independently retained success or failure. */
  async functionReferences(
    installation: KunaInstallation,
    address: string,
    signal: AbortSignal | undefined,
  ): Promise<{
    readonly incoming: Result<KunaReferences, AnalysisError>;
    readonly outgoing?: Result<KunaReferences, AnalysisError>;
  }> {
    const incoming = signal?.aborted
      ? err(cancelledBy("xrefs", signal))
      : await this.incoming(installation, address, signal);
    // An unsettled child still owns native admission. Cancellation likewise
    // stops acquisition before another command is requested.
    if (
      signal?.aborted ||
      (!incoming.ok &&
        (incoming.error.cleanupIncomplete ||
          incoming.error instanceof AnalysisCancelledError))
    )
      return { incoming };
    const outgoing = await this.#references(
      installation,
      address,
      "from",
      signal,
    );
    return { incoming, outgoing };
  }

  async #references(
    installation: KunaInstallation,
    address: string,
    direction: KunaReferenceDirection,
    signal: AbortSignal | undefined,
  ): Promise<Result<KunaReferences, AnalysisError>> {
    const key = `${direction}:${address}`;
    const operation = direction === "to" ? "xrefs" : "kuna:outgoing-xrefs";
    const cached = this.#xrefs.get(key);
    if (cached !== undefined) {
      this.#xrefs.delete(key);
      this.#xrefs.set(key, cached);
      return ok(cached);
    }
    let pending = this.#pendingXrefs.get(key);
    if (pending?.signal.aborted === true) {
      const retired = await this.work.retire(pending, signal, operation);
      if (!retired.ok) return retired;
      return this.#references(installation, address, direction, signal);
    }
    if (pending === undefined) {
      if (this.#pendingXrefs.size >= PENDING_XREF_QUERIES)
        return err(
          new AnalysisResourceConstraintError(
            operation,
            "capacity",
            "The session's native reference-query queue is full; await an existing query before starting another.",
            { limit_queries: PENDING_XREF_QUERIES },
            { measuredExhaustion: true },
          ),
        );
      const deadline = readRuntimeSetting(() =>
        kunaProjectDeadline(installation.configuration),
      );
      if (!deadline.ok) return deadline;
      pending = this.work.start<KunaReferences>(
        async (producerSignal) => {
          const run = await this.work.run({
            installation,
            operation,
            arguments: (input) => [
              "xrefs",
              input,
              `--${direction}`,
              address,
              "--json",
            ],
            deadline: deadline.value,
            outputBytes: KUNA_XREF_OUTPUT_BYTES,
            signal: producerSignal,
          });
          if (!run.ok) return run;
          return this.#parsed(
            parseKunaReferences(
              run.value.stdout.text,
              run.value.input,
              address,
              direction,
            ),
            direction === "to" ? "incoming references" : "outgoing references",
            run.value,
          );
        },
        (value) => this.#cache(key, value),
      );
      this.#pendingXrefs.set(key, pending);
      const current = pending;
      const release = () => {
        if (this.#pendingXrefs.get(key) === current)
          this.#pendingXrefs.delete(key);
      };
      void pending.promise.then(release, release);
    }
    return this.work.wait(pending, signal, operation);
  }

  #cache(key: string, value: KunaReferences): void {
    this.#xrefs.set(key, value);
    this.#xrefBytes += xrefCacheCharge(value);
    while (
      this.#xrefBytes > XREF_CACHE_BYTES ||
      this.#xrefs.size > XREF_CACHE_ENTRIES
    ) {
      const oldest = this.#xrefs.entries().next().value;
      if (oldest === undefined) break;
      this.#xrefs.delete(oldest[0]);
      this.#xrefBytes -= xrefCacheCharge(oldest[1]);
    }
  }

  /** Release parsed facts after the session has drained all owned producers. */
  clear(): void {
    this.#graph = undefined;
    this.#graphFailure = undefined;
    this.#pendingGraph = undefined;
    this.#xrefs.clear();
    this.#pendingXrefs.clear();
    this.#xrefBytes = 0;
  }

  #parsed<T>(
    parsed: Result<
      T,
      { readonly code: string; readonly field?: string | undefined }
    >,
    label: string,
    snapshot: Parameters<typeof capturedKunaOutput>[0],
  ): Result<T, AnalysisError> {
    if (parsed.ok) return parsed;
    const { code, field } = parsed.error;
    return err(
      new ProviderAdapterError(KUNA_PROVIDER_ID, "kuna:references", {
        capturedOutput: capturedKunaOutput(snapshot),
        diagnostics: {
          code,
          ...(field === undefined ? {} : { field }),
        },
        userMessage: `Kuna's ${label} cannot be used: ${code}`,
      }),
    );
  }
}
