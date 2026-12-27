import { carrySessionExecutionProvenance } from "./binary/SessionEvidenceReuse.js";
import type { SelectorRecovery } from "../domain/selectorRecovery.js";
import { permitsCapabilityFallback } from "./CapabilityFallback.js";
import {
  listNamesFact,
  resolveContainingProcedureFact,
} from "../domain/native/nativeOperationFacts.js";
import {
  selectNativeSymbol,
  type NativeSymbolCandidate,
  type NativeSymbolMatch,
} from "../domain/native/nativeSymbolSelector.js";
import { executeFact } from "./AnalysisOperationFacts.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { classifyAnalysisError } from "../domain/analysisErrorClassification.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  AnalysisExecution,
  AnalysisOperation,
  AnalysisOperationPort,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import { resolveProcedureAddress } from "./ProcedureAddressResolution.js";

export type NativeSymbolOperation =
  | "xrefs"
  | "find_xrefs_to_name"
  | "procedure_callers"
  | "procedure_references";

export type NativeSymbolResolution =
  | {
      readonly status: "resolved";
      readonly address: string;
      readonly name: string;
      readonly match: NativeSymbolMatch | "procedure_lookup";
    }
  | {
      readonly status: "unresolved";
      readonly candidates: readonly NativeSymbolCandidate[];
    };

const selectorField = (operation: NativeSymbolOperation) =>
  operation === "find_xrefs_to_name"
    ? "name"
    : operation === "xrefs"
      ? "address"
      : "procedure";

const isLookupMiss = (error: AnalysisError): boolean =>
  !error.cleanupIncomplete &&
  !(
    error instanceof AnalysisInputError && error.ambiguousSelector !== undefined
  ) &&
  classifyAnalysisError(error).category === "invalid_input";

type NativeSymbolExecutionOptions = Pick<
  ExecutionOptions,
  "signal" | "snapshotContext"
>;

const lookupOptions = (
  options?: NativeSymbolExecutionOptions,
): NativeSymbolExecutionOptions => ({
  ...(options?.signal === undefined ? {} : { signal: options.signal }),
  ...(options?.snapshotContext === undefined
    ? {}
    : { snapshotContext: options.snapshotContext }),
});

export const resolveNativeSymbol = async (
  analysis: AnalysisOperationPort,
  selector: string,
  operation: NativeSymbolOperation,
  signal: AbortSignal | undefined,
  {
    procedureLookup,
    snapshotContext,
  }: {
    readonly procedureLookup: boolean;
    readonly snapshotContext?: ExecutionOptions["snapshotContext"];
  },
): Promise<Result<NativeSymbolResolution, AnalysisError>> => {
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const options = lookupOptions({
    ...(signal === undefined ? {} : { signal }),
    ...(snapshotContext === undefined ? {} : { snapshotContext }),
  });
  const inventory = await executeFact(analysis, listNamesFact, {}, options);
  if (!inventory.ok) {
    if (
      !procedureLookup ||
      !permitsCapabilityFallback(inventory.error) ||
      inventory.error.operation !== "list_names"
    )
      return inventory;
    return procedureLookupResolution(
      analysis,
      selector,
      signal,
      [],
      snapshotContext,
    );
  }
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const rows = inventory.value.fact;
  for (let index = 0; index < rows.length; index += 1)
    if (rows[index]!.address.length === 0)
      return err(
        new AnalysisOutputError(
          "list_names",
          `Invalid symbol inventory entry at index ${index}`,
        ),
      );
  const selection = selectNativeSymbol(rows, selector);
  if (selection.status === "resolved") return ok(selection);
  if (selection.status === "ambiguous")
    return err(
      new AnalysisInputError(
        operation,
        {
          conformsToInputContract: true,
          ambiguousSelector: {
            field: [selectorField(operation)],
            candidates: selection.candidates.map(({ address }) => address),
          },
          remediationAction:
            "Select an exact address from the candidates and retry with that address.",
        },
        [
          {
            path: [selectorField(operation)],
            reason: "invalid_value",
            message: `Analyzed symbol name ${JSON.stringify(selector)} is ambiguous at ${selection.candidates.map(({ address, name }) => (name === selector ? address : `${address} (${name})`)).join(", ")}. Select an exact address.`,
          },
        ],
      ),
    );
  return procedureLookup
    ? procedureLookupResolution(
        analysis,
        selector,
        signal,
        selection.candidates,
        snapshotContext,
      )
    : ok(selection);
};

const procedureLookupResolution = async (
  analysis: AnalysisOperationPort,
  selector: string,
  signal: AbortSignal | undefined,
  candidates: readonly NativeSymbolCandidate[],
  snapshotContext?: ExecutionOptions["snapshotContext"],
): Promise<Result<NativeSymbolResolution, AnalysisError>> => {
  const resolved = await resolveProcedureAddress(
    async (operation, parameters, signal) => {
      const result = await analysis.execute(
        operation,
        parameters,
        lookupOptions({
          ...(signal === undefined ? {} : { signal }),
          ...(snapshotContext === undefined ? {} : { snapshotContext }),
        }),
      );
      return result.ok ? ok(result.value.result) : result;
    },
    selector,
    signal,
  );
  if (resolved.ok)
    return ok({
      status: "resolved",
      address: resolved.value,
      name: selector,
      match: "procedure_lookup",
    });
  return isLookupMiss(resolved.error)
    ? ok({ status: "unresolved", candidates })
    : resolved;
};

const ADDRESS_SELECTOR = /^(?:[A-Za-z_][\w.-]*:)?0x[0-9a-f]+$/iu;

const unresolvedNameError = (
  operation: NativeSymbolOperation,
  selector: string,
  candidates: readonly NativeSymbolCandidate[],
): AnalysisInputError => {
  const xrefsInventory = operation === "xrefs";
  const relatedOperations = xrefsInventory
    ? (["list_names", "find_xrefs_to_name", "search_strings"] as const)
    : (["search_procedures", "list_names"] as const);
  const selectorRecovery: SelectorRecovery = [
    {
      kind: "operations",
      names: relatedOperations,
      prefix: xrefsInventory
        ? "Find an observed code or data name with "
        : "Find an observed name or address with ",
      suffix: xrefsInventory ? ", " : ", then retry. ",
    },
    ...(xrefsInventory
      ? [
          {
            kind: "operations" as const,
            names: ["xrefs"],
            prefix: "then retry ",
            suffix: " with that exact name or its hexadecimal address. ",
          },
        ]
      : []),
    {
      kind: "text",
      text: "An inventory miss leaves the symbol's presence in the artifact unknown.",
    },
  ];
  return new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      ...(candidates.length > 0
        ? {}
        : { related: { operations: [...relatedOperations] } }),
      userMessage:
        candidates.length > 0
          ? `No observed name equals ${JSON.stringify(selector)}.`
          : `No analyzed symbol is named ${JSON.stringify(selector)}.`,
      ...(candidates.length > 0
        ? {
            remediationAction: `Retry with one of the observed names or addresses: ${candidates.map(({ address, name }) => `${name} at ${address}`).join(", ")}. The provider does not report which library each name is imported from.`,
          }
        : { selectorRecovery }),
    },
    [
      {
        path: [selectorField(operation)],
        reason: "invalid_value",
        message:
          candidates.length > 0
            ? `No observed name equals ${JSON.stringify(selector)}; the provider reports the imported name without its library.`
            : xrefsInventory
              ? `Unknown analyzed symbol name ${JSON.stringify(selector)}. Use an exact analyzed code or data name or a hexadecimal address.`
              : `Unknown analyzed symbol name ${JSON.stringify(selector)}. Use an exact analyzed name or a hexadecimal address.`,
      },
    ],
  );
};

const refusesAddressFormatOnly = (error: AnalysisError): boolean =>
  error instanceof AnalysisInputError &&
  error.issues.length > 0 &&
  error.issues.every(
    ({ path, reason }) =>
      path.length === 1 && path[0] === "address" && reason === "invalid_format",
  );

const answersSymbolByAddress = async (
  analysis: AnalysisOperationPort,
  address: string,
  options: NativeSymbolExecutionOptions | undefined,
): Promise<Result<boolean, AnalysisError>> => {
  const containing = await executeFact(
    analysis,
    resolveContainingProcedureFact,
    { address },
    lookupOptions(options),
  );
  if (!containing.ok)
    return permitsCapabilityFallback(containing.error) ? ok(false) : containing;
  const fact = containing.value.fact;
  return ok(
    fact.found
      ? fact.procedure.address === address
      : fact.reason === "not_in_procedure",
  );
};

const nameSelector = (
  operation: AnalysisOperation,
  parameters: Readonly<Record<string, JsonValue>>,
): { operation: NativeSymbolOperation; selector: string } | undefined => {
  const field =
    operation === "xrefs"
      ? "address"
      : operation === "procedure_callers" ||
          operation === "procedure_references"
        ? "procedure"
        : undefined;
  if (field === undefined) return undefined;
  const selector = parameters[field];
  return typeof selector === "string" && !ADDRESS_SELECTOR.test(selector)
    ? { operation: operation as NativeSymbolOperation, selector }
    : undefined;
};

const answeredByAddress = (
  analysis: AnalysisOperationPort,
  operation: NativeSymbolOperation,
  parameters: Readonly<Record<string, JsonValue>>,
  answered: Result<AnalysisExecution, AnalysisError>,
  selector: string,
  resolution: Extract<NativeSymbolResolution, { status: "resolved" }>,
  options: NativeSymbolExecutionOptions | undefined,
): Result<AnalysisExecution, AnalysisError> => {
  if (!answered.ok || resolution.address === selector) return answered;
  const { evidenceId: _resolvedEvidenceId, ...execution } = answered.value;
  const resolvedExecution: AnalysisExecution = carrySessionExecutionProvenance(
    answered.value,
    {
      ...execution,
      limitations: [
        `REA resolved ${JSON.stringify(selector)} to ${resolution.name === selector ? "" : `${resolution.name} at `}${resolution.address} (${resolution.match}) and the provider answered by that address.`,
        ...execution.limitations,
      ],
    },
  );
  return analysis.retainResolvedExecution === undefined
    ? ok(resolvedExecution)
    : analysis.retainResolvedExecution(
        operation,
        parameters,
        resolvedExecution,
        options?.snapshotContext === undefined
          ? {}
          : { snapshotContext: options.snapshotContext },
      );
};

export const executeWithNativeSymbolSelection = async (
  analysis: AnalysisOperationPort,
  operation: AnalysisOperation,
  parameters: Readonly<Record<string, JsonValue>>,
  execute: (
    parameters: Readonly<Record<string, JsonValue>>,
  ) => Promise<Result<AnalysisExecution, AnalysisError>>,
  options?: NativeSymbolExecutionOptions,
): Promise<Result<AnalysisExecution, AnalysisError>> => {
  const named = nameSelector(operation, parameters);
  if (
    named === undefined ||
    analysis.isOperationAvailable?.(operation) === false
  )
    return execute(parameters);
  return named.operation === "xrefs"
    ? executeXrefs(analysis, parameters, execute, named.selector, options)
    : executeProcedure(analysis, parameters, execute, named, options);
};

const executeProcedure = async (
  analysis: AnalysisOperationPort,
  parameters: Readonly<Record<string, JsonValue>>,
  execute: (
    parameters: Readonly<Record<string, JsonValue>>,
  ) => Promise<Result<AnalysisExecution, AnalysisError>>,
  {
    operation,
    selector,
  }: { operation: NativeSymbolOperation; selector: string },
  options: NativeSymbolExecutionOptions | undefined,
): Promise<Result<AnalysisExecution, AnalysisError>> => {
  if (options?.signal?.aborted)
    return err(cancelledBy(operation, options.signal));
  const cached = analysis.lookupCachedExecution?.(
    operation,
    parameters,
    options?.snapshotContext === undefined
      ? {}
      : { snapshotContext: options.snapshotContext },
  );
  if (cached !== undefined) return ok(cached);
  const resolved = await resolveNativeSymbol(
    analysis,
    selector,
    operation,
    options?.signal,
    {
      procedureLookup: false,
      ...(options?.snapshotContext === undefined
        ? {}
        : { snapshotContext: options.snapshotContext }),
    },
  );
  if (!resolved.ok)
    return permitsCapabilityFallback(resolved.error)
      ? execute(parameters)
      : resolved;
  const resolution = resolved.value;
  if (resolution.status === "resolved") {
    const answers =
      resolution.match === "import_slot"
        ? ok(true)
        : await answersSymbolByAddress(analysis, resolution.address, options);
    if (!answers.ok) return answers;
    if (answers.value)
      return answeredByAddress(
        analysis,
        operation,
        parameters,
        await execute({ ...parameters, procedure: resolution.address }),
        selector,
        resolution,
        options,
      );
    return execute(parameters);
  }
  const provided = await execute(parameters);
  return !provided.ok &&
    resolution.candidates.length > 0 &&
    isLookupMiss(provided.error)
    ? err(unresolvedNameError(operation, selector, resolution.candidates))
    : provided;
};

const executeXrefs = async (
  analysis: AnalysisOperationPort,
  parameters: Readonly<Record<string, JsonValue>>,
  execute: (
    parameters: Readonly<Record<string, JsonValue>>,
  ) => Promise<Result<AnalysisExecution, AnalysisError>>,
  selector: string,
  options: NativeSymbolExecutionOptions | undefined,
): Promise<Result<AnalysisExecution, AnalysisError>> => {
  const first = await execute(parameters);
  if (first.ok || !isLookupMiss(first.error)) return first;
  const resolved = await resolveNativeSymbol(
    analysis,
    selector,
    "xrefs",
    options?.signal,
    {
      procedureLookup: true,
      ...(options?.snapshotContext === undefined
        ? {}
        : { snapshotContext: options.snapshotContext }),
    },
  );
  if (!resolved.ok)
    return permitsCapabilityFallback(resolved.error) ? first : resolved;
  const resolution = resolved.value;
  if (resolution.status === "unresolved")
    return resolution.candidates.length > 0 ||
      refusesAddressFormatOnly(first.error)
      ? err(unresolvedNameError("xrefs", selector, resolution.candidates))
      : first;
  if (resolution.address === selector) return first;
  return answeredByAddress(
    analysis,
    "xrefs",
    parameters,
    await execute({ ...parameters, address: resolution.address }),
    selector,
    resolution,
    options,
  );
};
