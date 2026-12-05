import { boundedList } from "../domain/boundedList.js";
import { withRequiredLimitedDirections } from "../domain/relationshipCoverage.js";
import { permitsCapabilityFallback } from "./CapabilityFallback.js";
import { withOverviewInventoryCoverage } from "../domain/native/inventoryCoverage.js";
import type { NativeCallGraph } from "../domain/native/nativeCallGraph.js";
import type {
  BatchDecompileItem,
  BatchProcedureIdentity,
} from "../domain/native/batchDecompile.js";
import type { nativeProcedureInputSchema } from "../domain/native/nativeProcedureInput.js";
import {
  cleanupStoppedTraversal,
  readCallRelationships,
  stopsTraversal,
} from "./CallRelationshipTraversal.js";
import { z } from "zod";

import {
  UPCOMING_DECOMPILES_WINDOW,
  type AnalysisExecution,
  type AnalysisOperation,
  type AnalysisOperationPort,
  type ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import {
  enhancedInputSchemas,
  type CallRelationshipDirection,
} from "../contracts/enhancedInputs.js";
import {
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  isAborted,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { parseFunctionDossier } from "../domain/native/functionDossier.js";
import type { AddressedName } from "../domain/native/nativeInventory.js";
import {
  listNamesFact,
  listProceduresFact,
  listStringsFact,
} from "../domain/native/nativeOperationFacts.js";
import { executeFact } from "./AnalysisOperationFacts.js";
import {
  parseSegments,
  projectBinaryOverview,
} from "../domain/native/nativeSegments.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  categorizeSwiftTypes,
  discoverObjcProtocols,
  projectObjcClassCandidates,
  selectObjcClassCandidates,
} from "../domain/symbolAnalysis.js";
import { inspectNativeDispatch } from "./native/NativeDispatchMetadataInspection.js";
import { traceNativeValues } from "./native/NativeValueTrace.js";
import { traceNativeUiAction } from "./native/NativeUiActionTrace.js";
import { decompileAll } from "./decompileDirectory/decompileAll.js";
import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import {
  nativeDispatchMetadataResultSchema,
  MAX_DISPATCH_METADATA_RECORDS,
} from "../domain/native/objcSwiftMetadata.js";
import { isMachOFormat } from "../domain/binaryTargetTypes.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import {
  machoTargetSelectionMatchesArchitecture,
  machoTargetSelectionMatchesFormat,
  profileMachoTargetSelection,
  sameMachoTargetSelection,
} from "../domain/apple/machoTargetSelection.js";

import {
  failedWithPartialResult,
  invalidEnhancedInput,
  type EnhancedResult,
  type ValidatedEnhancedCall,
} from "./EnhancedToolTypes.js";
import type { DirectEnhancedToolName } from "./oneShotOperationInput.js";
import { resolveAnalysisDocument } from "./AnalysisDocument.js";
import { traceCallPath } from "./CallPathTracing.js";
import { resolveNativeSymbol } from "./NativeSymbolSelection.js";
import {
  parseProcedureAddress,
  resolveProcedureAddress,
} from "./ProcedureAddressResolution.js";
import { traceLiteralFeature } from "./EnhancedLiteralTracing.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import { projectNativeApiInspection } from "./native/NativeApiInspection.js";
import { inspectProcedureHardwareInstructions } from "./firmware/HardwareInstructionChannelsService.js";

type BatchResolution = {
  readonly address: string;
  readonly result: Result<string, AnalysisError>;
};

type BatchReadyItem = {
  readonly address: string;
  readonly procedure: BatchProcedureIdentity;
  readonly providerProcedure: string;
};

/** Empty and non-text answers are malformed; null is a separate observation. */
const missingPseudocodeError = (pseudocode: JsonValue): AnalysisError =>
  new AnalysisOutputError(
    "procedure_pseudo_code",
    typeof pseudocode === "string"
      ? "provider returned empty pseudocode"
      : "provider returned non-text pseudocode",
  );

/** Complete and interrupted batches share one projection of admitted items. */
const batchDecompileResult = (items: BatchDecompileItem[]) => {
  const succeeded = items.filter(({ status }) => status === "ok").length;
  return {
    items,
    total: items.length,
    succeeded,
    failed: items.length - succeeded,
  };
};

/**
 * Composes direct provider operations into reverse-engineering tools.
 * Direct callers use `execute`; adapters that own validation use
 * `executeValidated` so an MCP input is parsed exactly once.
 */
export class EnhancedTools {
  constructor(private readonly analysis: AnalysisOperationPort) {}

  /** Parse direct workflow input and dispatch it with schema defaults. */
  execute(
    name: DirectEnhancedToolName,
    input: unknown,
    signal?: AbortSignal,
    progress?: ProgressReporter,
  ): EnhancedResult {
    switch (name) {
      case "binary_overview": {
        const parsed = enhancedInputSchemas.binary_overview.safeParse(input);
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "inspect_native_api": {
        const parsed = enhancedInputSchemas.inspect_native_api.safeParse(input);
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "inspect_procedure_hardware_instructions": {
        const parsed =
          enhancedInputSchemas.inspect_procedure_hardware_instructions.safeParse(
            input,
          );
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "inspect_native_dispatch_metadata": {
        const parsed =
          enhancedInputSchemas.inspect_native_dispatch_metadata.safeParse(
            input,
          );
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "trace_feature": {
        const parsed = enhancedInputSchemas.trace_feature.safeParse(input);
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "trace_native_values": {
        const parsed =
          enhancedInputSchemas.trace_native_values.safeParse(input);
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "trace_native_ui_action": {
        const parsed =
          enhancedInputSchemas.trace_native_ui_action.safeParse(input);
        return parsed.success
          ? this.executeValidated({ name, input: parsed.data }, signal)
          : invalidEnhancedInput(name, parsed.error, input);
      }
      case "decompile_all": {
        const parsed = enhancedInputSchemas.decompile_all.safeParse(input);
        return parsed.success
          ? this.executeValidated(
              { name, input: parsed.data },
              signal,
              progress,
            )
          : invalidEnhancedInput(name, parsed.error, input);
      }
    }
  }

  /** Dispatch input already parsed by a trusted adapter boundary. */
  executeValidated(
    call: ValidatedEnhancedCall,
    signal?: AbortSignal,
    progress?: ProgressReporter,
  ): EnhancedResult {
    switch (call.name) {
      case "inspect_native_dispatch_metadata":
        return inspectNativeDispatch(this.analysis, call.input.max_records, {
          signal,
          classIdentitiesOnly: call.input.objc_class_identities_only,
          objcClassImportAddresses: call.input.objc_class_import_addresses,
          objcClassImportAddressesComplete:
            call.input.objc_class_import_addresses_complete,
          maxInputBytes: call.input.max_input_bytes,
        });
      case "get_objc_classes":
        return this.#objcClasses(call.input, signal);
      case "get_objc_protocols":
        return this.#objcProtocols(signal);
      case "batch_decompile":
        return this.#batchDecompile(call.input.addresses, signal);
      case "decompile_all":
        return decompileAll(this.analysis, call.input, signal, progress);
      case "get_call_graph":
        return this.#callGraph(call.input, signal);
      case "analyze_swift_types":
        return this.#analyzeSwiftTypes(call.input, signal);
      case "find_xrefs_to_name":
        return this.#findXrefs(call.input, signal);
      case "binary_overview":
        return this.#binaryOverview(signal);
      case "analyze_function":
        return this.#analyzeFunction(call.input, signal);
      case "inspect_native_api":
        return this.#inspectNativeApi(call.input, signal);
      case "inspect_procedure_hardware_instructions":
        return this.#inspectHardwareInstructions(call.input, signal);
      case "trace_feature":
        return traceLiteralFeature(this.#observed, call.input, signal);
      case "trace_call_path":
        return traceCallPath(
          (name, arguments_, operationSignal, selectorOrigin) =>
            this.#call(name, arguments_, operationSignal, selectorOrigin),
          (name, arguments_, operationSignal, selectorOrigin) =>
            this.#observe(name, arguments_, operationSignal, selectorOrigin),
          call.input,
          signal,
        );
      case "trace_native_values":
        return traceNativeValues(this.analysis, call.input, signal);
      case "trace_native_ui_action": {
        return traceNativeUiAction(this.analysis, call.input, signal);
      }
    }
  }

  async #analyzeFunction(
    input: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): EnhancedResult {
    const result = await this.#call("analyze_function", input, signal);
    return result.ok ? parseFunctionDossier(result.value) : result;
  }

  async #inspectNativeApi(
    input: z.output<typeof nativeProcedureInputSchema>,
    signal?: AbortSignal,
  ): EnhancedResult {
    const result = await this.#call("analyze_function", input, signal);
    if (!result.ok) return result;
    const parsed = parseFunctionDossier(result.value);
    if (!parsed.ok) return parsed;
    return ok(
      ownedJsonValueSchema.parse(projectNativeApiInspection(parsed.value)),
    );
  }

  async #inspectHardwareInstructions(
    input: z.output<
      typeof enhancedInputSchemas.inspect_procedure_hardware_instructions
    >,
    signal?: AbortSignal,
  ): EnhancedResult {
    const inspected = await inspectProcedureHardwareInstructions(
      this.analysis,
      input,
      signal === undefined ? undefined : { signal },
    );
    if (!inspected.ok) return inspected;
    return ok(ownedJsonValueSchema.parse(inspected.value));
  }

  async #objcClasses(
    {
      pattern,
      max_input_bytes,
      max_records = MAX_DISPATCH_METADATA_RECORDS,
    }: z.output<typeof enhancedInputSchemas.get_objc_classes>,
    signal?: AbortSignal,
  ): EnhancedResult {
    const inventory = await executeFact(
      this.#observed,
      listNamesFact,
      {},
      signal === undefined ? {} : { signal },
    );
    if (!inventory.ok) return inventory;
    const namesExecution = inventory.value.execution;
    const nameSubject = namesExecution.subject;
    const isMacho =
      nameSubject !== null &&
      nameSubject !== undefined &&
      isMachOFormat(nameSubject.format);
    const unknownClassList = (reason: string) =>
      isMacho
        ? {
            file_declared_classes: [],
            class_list_coverage: { status: "unknown" as const, reason },
          }
        : {};
    const candidates = selectObjcClassCandidates(
      addressedNames(inventory.value.fact),
      pattern,
    );
    if (candidates.length === 0 && !isMacho)
      return ok(
        projectObjcClassCandidates(candidates, {
          bindings: [],
          coverage: { status: "not_applicable", reason: null },
        }),
      );

    const addresses = [...new Set(candidates.map(({ address }) => address))];
    const scanned = boundedList(addresses, max_records);
    const bindingsExecution = await this.#observe(
      "inspect_native_dispatch_metadata",
      {
        max_records,
        objc_class_identities_only: true,
        objc_class_import_addresses: [...scanned.items],
        objc_class_import_addresses_complete: scanned.omitted === 0,
        ...(max_input_bytes === undefined ? {} : { max_input_bytes }),
      },
      signal,
    );
    if (!bindingsExecution.ok) {
      if (
        !permitsCapabilityFallback(bindingsExecution.error) &&
        !(
          bindingsExecution.error instanceof AnalysisResourceConstraintError &&
          bindingsExecution.error.operation ===
            "inspect_native_dispatch_metadata" &&
          bindingsExecution.error.reportedLimits?.input_bytes !== undefined &&
          bindingsExecution.error.reportedLimits
            .maximum_selectable_input_bytes !== undefined &&
          !bindingsExecution.error.cleanupIncomplete
        )
      )
        return bindingsExecution;
      return ok({
        ...projectObjcClassCandidates(candidates, {
          bindings: [],
          coverage:
            candidates.length === 0
              ? { status: "not_applicable", reason: null }
              : { status: "unknown", reason: bindingsExecution.error.reason },
        }),
        ...unknownClassList(bindingsExecution.error.reason),
        ...(bindingsExecution.error instanceof AnalysisResourceConstraintError
          ? { metadata_error: projectAnalysisError(bindingsExecution.error) }
          : {}),
      });
    }

    const native = nativeDispatchMetadataResultSchema.safeParse(
      bindingsExecution.value.result,
    );
    const bindingSubject = bindingsExecution.value.subject;
    const namesSelection = profileMachoTargetSelection(
      namesExecution.analysisProfile,
    );
    const nativeSelection = native.success
      ? native.data.result.target_selection
      : undefined;
    const classList = (() => {
      if (!isMacho) return {};
      if (
        !native.success ||
        bindingSubject == null ||
        nameSubject.architecture === undefined ||
        nativeSelection === undefined ||
        bindingSubject.sha256 !== nameSubject.sha256 ||
        bindingSubject.architecture !== nameSubject.architecture ||
        bindingSubject.format !== nameSubject.format ||
        native.data.target_sha256 !== nameSubject.sha256 ||
        native.data.target_architecture !== nameSubject.architecture ||
        native.data.provider.id !== bindingsExecution.value.provider.id ||
        !machoTargetSelectionMatchesArchitecture(
          nativeSelection,
          nameSubject.architecture,
        ) ||
        !machoTargetSelectionMatchesFormat(
          nativeSelection,
          nameSubject.format,
        ) ||
        (nameSubject.format === "mach-o-universal" &&
          namesSelection === undefined) ||
        (namesSelection !== undefined &&
          namesExecution.analysisProfile?.provider.id !==
            namesExecution.provider.id) ||
        (namesSelection !== undefined &&
          !sameMachoTargetSelection(namesSelection, nativeSelection))
      )
        return unknownClassList(
          "The class-list reader did not prove the same Mach-O target and slice.",
        );
      const coverage = native.data.result.coverage.find(
        ({ facet }) => facet === "objc_class_list",
      );
      if (coverage === undefined)
        return unknownClassList(
          "The metadata reader reported no class-list coverage.",
        );
      const { facet: _facet, ...class_list_coverage } = coverage;
      const metadataStringBudget = native.data.result.coverage.find(
        ({ facet }) => facet === "metadata_string_budget",
      );
      return {
        ...(metadataStringBudget === undefined
          ? {}
          : { metadata_string_budget: metadataStringBudget }),
        class_list_coverage: {
          ...class_list_coverage,
          ...(native.data.result.objc_class_list_slots !== undefined
            ? { total_slots: native.data.result.objc_class_list_slots }
            : {}),
          ...(coverage.status === "complete" &&
          coverage.decoded < coverage.examined
            ? {
                status: "partial" as const,
                reason: "class_identity_unreadable",
              }
            : {}),
        },
        file_declared_classes:
          native.data.result.objc_class_list_entries?.filter((entry) =>
            entry.name.includes(pattern),
          ) ??
          native.data.result.objc_classes.flatMap((entry) =>
            entry.is_meta_class === false &&
            entry.decode?.status === "decoded" &&
            entry.name.includes(pattern) &&
            entry.location?.address != null
              ? [
                  {
                    name: entry.name,
                    file_declared_address: entry.location.address,
                  },
                ]
              : [],
          ),
      };
    })();
    if (candidates.length === 0)
      return ok({
        ...projectObjcClassCandidates(candidates, {
          bindings: [],
          coverage: { status: "not_applicable", reason: null },
        }),
        ...classList,
      });
    if (
      !native.success ||
      nameSubject === null ||
      nameSubject === undefined ||
      bindingSubject === null ||
      bindingSubject === undefined ||
      nameSubject.sha256 !== bindingSubject.sha256 ||
      nameSubject.architecture === undefined ||
      bindingSubject.architecture === undefined ||
      nameSubject.architecture !== bindingSubject.architecture ||
      !isMachOFormat(nameSubject.format) ||
      nameSubject.format !== bindingSubject.format ||
      native.data.target_sha256 !== nameSubject.sha256 ||
      native.data.target_architecture !== nameSubject.architecture ||
      native.data.provider.id !== bindingsExecution.value.provider.id ||
      namesExecution.analysisProfile?.provider.id !==
        namesExecution.provider.id ||
      nativeSelection === undefined ||
      !machoTargetSelectionMatchesArchitecture(
        nativeSelection,
        nameSubject.architecture,
      ) ||
      !machoTargetSelectionMatchesFormat(nativeSelection, nameSubject.format) ||
      !sameMachoTargetSelection(namesSelection, nativeSelection) ||
      native.data.result.objc_class_import_bindings === undefined ||
      native.data.result.objc_class_import_binding_coverage === undefined
    )
      return ok({
        ...projectObjcClassCandidates(candidates, {
          bindings: [],
          coverage: {
            status: "unknown",
            reason:
              "Native class-import facts did not prove matching artifact, architecture, and complete producer identity.",
          },
        }),
        ...classList,
      });

    const coverage = native.data.result.objc_class_import_binding_coverage;
    const inventoryLimitations = namesExecution.limitations;
    const inventoryIncomplete = inventoryLimitations.length > 0;
    const coverageReason = [
      coverage.reason,
      ...inventoryLimitations.map((limitation) => `list_names: ${limitation}`),
    ]
      .filter((reason): reason is string => reason !== null)
      .join("; ");
    return ok({
      ...projectObjcClassCandidates(candidates, {
        bindings: native.data.result.objc_class_import_bindings,
        coverage: {
          status:
            coverage.status === "not_requested"
              ? "unknown"
              : coverage.status === "complete" && inventoryIncomplete
                ? "partial"
                : coverage.status,
          reason: coverageReason.length === 0 ? null : coverageReason,
        },
      }),
      ...classList,
    });
  }

  async #objcProtocols(signal?: AbortSignal): EnhancedResult {
    const names = await this.#allAddressed("list_names", signal);
    return names.ok ? ok(discoverObjcProtocols(names.value)) : names;
  }

  async #batchDecompile(
    addresses: readonly string[],
    signal?: AbortSignal,
  ): EnhancedResult {
    const resolutions: BatchResolution[] = [];
    for (const address of addresses) {
      const result = await resolveProcedureAddress(
        this.#call.bind(this),
        address,
        signal,
      );
      if (!result.ok && stopsTraversal(result.error)) return result;
      resolutions.push({ address, result });
    }
    const identities = await this.#batchIdentities(resolutions, signal);
    if (!identities.ok) return identities;
    return this.#batchPseudocode(identities.value, signal);
  }

  async #batchIdentities(
    resolutions: readonly BatchResolution[],
    signal?: AbortSignal,
  ): Promise<Result<BatchReadyItem[], AnalysisError>> {
    const ready: BatchReadyItem[] = [];
    for (const { address, result } of resolutions) {
      if (!result.ok) {
        ready.push({
          address,
          providerProcedure: address,
          procedure: {
            status: "unknown",
            error: projectAnalysisError(result.error),
          },
        });
        continue;
      }
      const identity = await this.#batchProcedureIdentity(result.value, signal);
      if (!identity.ok) return identity;
      ready.push({
        address,
        providerProcedure: result.value,
        procedure: identity.value,
      });
    }
    return ok(ready);
  }

  async #batchPseudocode(
    ready: readonly BatchReadyItem[],
    signal?: AbortSignal,
  ): EnhancedResult {
    const items: BatchDecompileItem[] = [];
    // Index after the last item a read-ahead window already named.
    let namedUntil = 0;
    for (const [
      index,
      { address, procedure, providerProcedure },
    ] of ready.entries()) {
      // Every item sends its own request, so a window planned here always
      // starts with the function this request carries. Each item is named in
      // one window only; later items in it are served from the provider's
      // prepared results, or decompiled by their own request if not.
      let upcomingDecompiles: readonly string[] | undefined;
      if (index >= namedUntil) {
        const window = ready
          .slice(index, index + UPCOMING_DECOMPILES_WINDOW)
          .map((item) => item.providerProcedure);
        namedUntil = index + window.length;
        if (window.length > 1) upcomingDecompiles = window;
      }
      const observed = await this.#observe(
        "procedure_pseudo_code",
        { procedure: providerProcedure },
        signal,
        procedure.status === "resolved" ? "provider" : undefined,
        upcomingDecompiles,
      );
      if (!observed.ok) {
        if (stopsTraversal(observed.error))
          return items.length > 0 || observed.error.cleanupIncomplete
            ? failedWithPartialResult(
                observed.error,
                batchDecompileResult(items),
              )
            : err(observed.error);
        items.push({
          address,
          procedure,
          status: "error",
          error: projectAnalysisError(observed.error),
        });
        continue;
      }
      const { result: pseudocode, pseudocodeAbsence } = observed.value;
      // Each item keeps its own observation's caveats, so repeated selectors
      // that the provider answered differently stay distinguishable; the batch
      // Evidence still aggregates them.
      const limitations = [...new Set(observed.value.limitations)];
      const itemLimitations = limitations.length === 0 ? {} : { limitations };
      if (typeof pseudocode === "string" && pseudocode.length > 0) {
        items.push({
          address,
          procedure,
          status: "ok",
          pseudocode,
          ...itemLimitations,
        });
        continue;
      }
      if (pseudocode === null) {
        items.push({
          address,
          procedure,
          status: "unavailable",
          reason: "no_pseudocode",
          ...(pseudocodeAbsence === undefined
            ? {}
            : { pseudocode_absence: pseudocodeAbsence }),
          ...itemLimitations,
        });
        continue;
      }
      items.push({
        address,
        procedure,
        status: "error",
        error: projectAnalysisError(missingPseudocodeError(pseudocode)),
        ...itemLimitations,
      });
    }
    return ok(batchDecompileResult(items));
  }

  async #batchProcedureIdentity(
    address: string,
    signal?: AbortSignal,
  ): Promise<Result<BatchProcedureIdentity, AnalysisError>> {
    const observed = await this.#call("address_name", { address }, signal);
    if (!observed.ok && stopsTraversal(observed.error))
      return err(observed.error);
    const named =
      observed.ok &&
      (typeof observed.value === "string" || observed.value === null);
    return ok({
      status: "resolved" as const,
      address,
      name: named ? observed.value : null,
      ...(named
        ? {}
        : {
            name_error: projectAnalysisError(
              observed.ok
                ? new AnalysisOutputError(
                    "address_name",
                    "provider returned an invalid entry label",
                  )
                : observed.error,
            ),
          }),
    });
  }

  async #callGraph(
    input: {
      readonly address: string;
      readonly direction: CallRelationshipDirection;
      readonly max_depth?: number | undefined;
      readonly max_nodes?: number | undefined;
    },
    signal?: AbortSignal,
  ): EnhancedResult {
    const limitations = new Set<string>();
    const resolved = await this.#observe(
      "procedure_address",
      { procedure: input.address },
      signal,
    );
    if (!resolved.ok) return resolved;
    for (const limitation of resolved.value.limitations)
      limitations.add(limitation);
    const parsedAddress = parseProcedureAddress(resolved.value.result);
    if (!parsedAddress.ok) return parsedAddress;
    const startAddress = parsedAddress.value;
    const discovered = new Set([startAddress]);
    const queue: Array<{ address: string; depth: number }> = [
      { address: startAddress, depth: 0 },
    ];
    let queueIndex = 0;
    let expandedNodes = 0;
    let depthLimitRecorded = false;
    const graph: Record<string, JsonValue[]> = {};
    const sortedLimitations = () =>
      [...limitations].sort(compareUnicodeCodePoints);

    while (queueIndex < queue.length) {
      if (input.max_nodes !== undefined && expandedNodes >= input.max_nodes) {
        const remaining = queue.length - queueIndex;
        limitations.add(
          `Call graph traversal stopped at caller-selected max_nodes ${String(input.max_nodes)} with ${String(remaining)} queued procedure(s) unexpanded. Raise or omit max_nodes to inspect further.`,
        );
        break;
      }
      const current = queue[queueIndex++];
      if (current === undefined) continue;
      expandedNodes += 1;
      const read = await readCallRelationships(
        this.#observe.bind(this),
        input.direction,
        current.address,
        signal,
      );
      if (read.status === "stopped") {
        if (!read.error.cleanupIncomplete) return err(read.error);
        limitations.add(
          cleanupStoppedTraversal(current.address, queue.length - queueIndex),
        );
        return failedWithPartialResult(read.error, {
          graph,
          limitations: sortedLimitations(),
        });
      }
      const nodes = (graph[String(current.depth)] ??= []);
      if (read.status !== "observed") {
        nodes.push({
          address: current.address,
          status: "error",
          error: projectAnalysisError(read.error),
        } satisfies NativeCallGraph["graph"][string][number]);
        continue;
      }
      const { execution, related } = read;
      for (const limitation of execution.limitations)
        limitations.add(limitation);
      const reportedCoverage = execution.relationshipCoverage;
      const directionFallback: ["callers"] | ["callees"] =
        input.direction === "backward" ? ["callers"] : ["callees"];
      const coverage =
        reportedCoverage === undefined
          ? {
              status: "unknown" as const,
              reason: "Provider did not report relationship coverage.",
              limited_directions: directionFallback,
            }
          : withRequiredLimitedDirections(reportedCoverage, directionFallback);
      // relationship_coverage already carries reported limitations, its
      // reason and its diagnostics. A node keeps only the provider's own
      // caveats that no coverage classified.
      const nodeLimitations =
        reportedCoverage === undefined
          ? [...new Set(execution.limitations)].sort(compareUnicodeCodePoints)
          : [];
      nodes.push({
        address: current.address,
        status: "ok",
        calls: [...related],
        relationship_coverage: coverage,
        ...(nodeLimitations.length === 0
          ? {}
          : { limitations: nodeLimitations }),
      } satisfies NativeCallGraph["graph"][string][number]);
      for (const address of related) {
        if (!discovered.has(address)) {
          if (
            input.max_depth !== undefined &&
            current.depth >= input.max_depth
          ) {
            if (!depthLimitRecorded) {
              limitations.add(
                `Call graph traversal stopped at caller-selected max_depth ${String(input.max_depth)}; deeper call relationships were not expanded. Raise or omit max_depth to inspect further.`,
              );
              depthLimitRecorded = true;
            }
            continue;
          }
          discovered.add(address);
          queue.push({ address, depth: current.depth + 1 });
        }
      }
    }
    return ok({ graph, limitations: sortedLimitations() });
  }

  async #analyzeSwiftTypes(
    input: z.output<typeof enhancedInputSchemas.analyze_swift_types>,
    signal?: AbortSignal,
  ): EnhancedResult {
    const procedures = await this.#allAddressed("list_procedures", signal);
    if (!procedures.ok) return procedures;
    const symbols = await this.#allAddressed("list_names", signal);
    if (!symbols.ok && !permitsCapabilityFallback(symbols.error))
      return symbols;
    const result = categorizeSwiftTypes(
      procedures.value,
      input,
      symbols.ok ? symbols.value : [],
    );
    return ok(
      symbols.ok
        ? result
        : {
            ...result,
            symbol_inventory_error: projectAnalysisError(symbols.error),
            limitations: [
              ...result.limitations,
              "The provider's symbol inventory is unavailable; demangled procedures could not be joined to their Swift aliases.",
            ],
          },
    );
  }

  async #findXrefs(
    input: {
      readonly name: string;
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    },
    signal?: AbortSignal,
  ): EnhancedResult {
    const { name, limit, offset } = input;
    const resolved = await resolveNativeSymbol(
      this.analysis,
      name,
      "find_xrefs_to_name",
      signal,
      { procedureLookup: true },
    );
    if (!resolved.ok) return resolved;
    const resolution = resolved.value;
    if (resolution.status === "unresolved")
      return ok({
        status: "unresolved",
        name,
        reason: "name_not_found",
        ...(resolution.candidates.length === 0
          ? {}
          : { candidates: resolution.candidates.map((item) => ({ ...item })) }),
      });

    const observed = await this.#observe(
      "xrefs",
      { address: resolution.address },
      signal,
    );
    if (!observed.ok) return observed;
    const { result: xrefs, referencesTruncated } = observed.value;
    if (!Array.isArray(xrefs) || xrefs.some((xref) => typeof xref !== "string"))
      return err(
        new AnalysisOutputError(
          "xrefs",
          "provider returned an invalid address list",
        ),
      );
    const hasPaging = limit !== undefined || offset !== undefined;
    const start = offset ?? 0;
    const page = hasPaging
      ? xrefs.slice(start, limit === undefined ? undefined : start + limit)
      : xrefs;
    return ok({
      status: "resolved",
      name,
      ...(resolution.name === name ? {} : { resolved_name: resolution.name }),
      address: resolution.address,
      xrefs: page,
      ...(hasPaging
        ? {
            observed_xrefs: xrefs.length,
            total_xrefs: referencesTruncated === false ? xrefs.length : null,
            provider_truncated: referencesTruncated ?? null,
            truncated:
              page.length < xrefs.length ? true : (referencesTruncated ?? null),
          }
        : {}),
    });
  }

  async #binaryOverview(signal?: AbortSignal): EnhancedResult {
    const direct = await this.#call(
      "read_binary_inventory_summary",
      {},
      signal,
    );
    if (direct.ok) return ok(withOverviewInventoryCoverage(direct.value));
    if (!permitsCapabilityFallback(direct.error)) return direct;
    const document = await resolveAnalysisDocument(
      this.analysis,
      undefined,
      signal,
    );
    if (!document.ok) return document;
    const options = signal === undefined ? {} : { signal };
    const [segmentsResult, proceduresResult, stringsResult] = await Promise.all(
      [
        this.#call("list_segments", {}, signal),
        executeFact(this.#observed, listProceduresFact, {}, options),
        executeFact(this.#observed, listStringsFact, {}, options),
      ],
    );
    if (!segmentsResult.ok && !permitsCapabilityFallback(segmentsResult.error))
      return segmentsResult;
    if (!proceduresResult.ok) return proceduresResult;
    if (!stringsResult.ok) return stringsResult;

    const segments = segmentsResult.ok
      ? parseSegments(segmentsResult.value)
      : undefined;
    if (segments !== undefined && !segments.ok) return segments;

    return ok(
      withOverviewInventoryCoverage(
        projectBinaryOverview({
          document: document.value,
          ...(segments?.ok ? { segments: segments.value } : {}),
          procedure_count: proceduresResult.value.fact.length,
          string_count: stringsResult.value.fact.length,
        }),
      ),
    );
  }

  async #allAddressed(
    tool: "list_names" | "list_procedures",
    signal?: AbortSignal,
  ) {
    const inventory = await executeFact(
      this.#observed,
      tool === "list_names" ? listNamesFact : listProceduresFact,
      {},
      signal === undefined ? {} : { signal },
    );
    return inventory.ok ? ok(addressedNames(inventory.value.fact)) : inventory;
  }

  /** This tool's port: every call goes through `#observe`'s cancellation checks. */
  readonly #observed: AnalysisOperationPort = {
    execute: (name, arguments_, options) =>
      this.#observe(name, arguments_, options?.signal, options?.selectorOrigin),
  };

  async #call(
    name: AnalysisOperation,
    arguments_: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
    selectorOrigin?: ExecutionOptions["selectorOrigin"],
  ): Promise<Result<JsonValue, AnalysisError>> {
    const execution = await this.#observe(
      name,
      arguments_,
      signal,
      selectorOrigin,
    );
    return execution.ok ? ok(execution.value.result) : execution;
  }

  async #observe(
    name: AnalysisOperation,
    arguments_: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
    selectorOrigin?: ExecutionOptions["selectorOrigin"],
    upcomingDecompiles?: ExecutionOptions["upcomingDecompiles"],
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (isAborted(signal)) return err(cancelledBy(name, signal));
    const execution = await this.analysis.execute(name, arguments_, {
      ...(signal === undefined ? {} : { signal }),
      ...(selectorOrigin === undefined ? {} : { selectorOrigin }),
      ...(upcomingDecompiles === undefined ? {} : { upcomingDecompiles }),
    });
    if (!execution.ok) return execution;
    if (isAborted(signal)) return err(cancelledBy(name, signal));
    return execution;
  }
}

const addressedNames = (
  rows: readonly {
    readonly address: string;
    readonly value: string;
    readonly objc_class_label?: "hopper_legacy_class_object";
  }[],
): AddressedName[] =>
  rows.map(({ address, value: name, objc_class_label }) => ({
    address,
    name,
    ...(objc_class_label === undefined ? {} : { objc_class_label }),
  }));
