import { z } from "zod";

import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { RegexMatchingDeadline } from "../config/regexMatchingDeadline.js";
import type { RegexWorkerHeapRequest } from "../config/regexWorkerHeapRequest.js";
import { toolContract } from "../contracts/toolContracts.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisProtocolError,
} from "../domain/analysisErrorCore.js";
import {
  analysisSearchPredicate,
  analysisSearchQuerySchema,
  matchProcedureNames,
  type AnalysisSearchQuery,
} from "../domain/analysisSearch.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { EvidenceLocation } from "../domain/evidence.js";
import { combineFunctionRelationshipCoverage } from "../domain/functionCallCoverage.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { RelationshipCoverage } from "../domain/relationshipCoverage.js";
import { err, ok, type Result } from "../domain/result.js";
import { matchRegexValues } from "../process/RegexMatcher.js";
import type {
  BinaryNinjaBridgeRequestError,
  BinaryNinjaHeadlessBridgeProcess,
} from "./BinaryNinjaHeadlessBridgeProcess.js";
import {
  bridgeCallersSchema,
  bridgeContainingSchema,
  bridgeFunctionIdentitySchema,
  bridgeFunctionResultSchema,
  bridgeStringSchema,
  bridgeXrefsSchema,
  formatInstruction,
  projectAnalysisString,
  projectContainingProcedure,
  projectFunctionDossier,
  projectInstructionWindow,
  projectProcedureRow,
  type BinaryNinjaBridgeFunctionIdentity,
  type BinaryNinjaBridgeFunctionResult,
} from "./BinaryNinjaHeadlessProtocolValues.js";
import {
  BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
  binaryNinjaHeadlessLimitationsFor,
  type BinaryNinjaHeadlessOperation,
} from "./BinaryNinjaHeadlessProviderCapabilities.js";

const procedureAliases = ({ symbol }: BinaryNinjaBridgeFunctionIdentity) =>
  symbol === null ? [] : [symbol.short_name, symbol.full_name, symbol.raw_name];

export interface BinaryNinjaOperationOutcome {
  readonly result: JsonValue;
  readonly rawResult?: JsonValue;
  readonly limitations?: readonly string[];
  readonly locations?: readonly EvidenceLocation[];
  readonly relationshipCoverage?: RelationshipCoverage;
}

export interface BinaryNinjaRegexOptions {
  readonly regexMatchingDeadline?: RegexMatchingDeadline | undefined;
  readonly regexWorkerHeapRequest?: RegexWorkerHeapRequest | undefined;
}

type FunctionOperation =
  | "procedure_address"
  | "procedure_pseudo_code"
  | "procedure_assembly"
  | "procedure_callers"
  | "procedure_callees"
  | "read_function_instructions"
  | "analyze_function";

const functionDossierFacets = [
  "pseudocode",
  "assembly",
  "callers",
  "callees",
  "references",
  "blocks",
  "locals",
  "comments",
  "strings_names",
];
const identityReply = bridgeFunctionResultSchema.pick({ procedure: true });
const pseudocodeReply = bridgeFunctionResultSchema.pick({
  procedure: true,
  signature: true,
  pseudocode: true,
});
const assemblyReply = bridgeFunctionResultSchema.pick({
  procedure: true,
  assembly: true,
});
const calleesReply = bridgeFunctionResultSchema.pick({
  procedure: true,
  callees: true,
});

const canonicalAddress = (value: string): string =>
  `0x${BigInt(value).toString(16)}`;

const compareAddresses = (left: string, right: string): number => {
  const difference = BigInt(left) - BigInt(right);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

const callerCoverage = (references = false): RelationshipCoverage => ({
  status: "unknown",
  limited_directions: ["callers"],
  reason: references
    ? "These procedures contain recorded references to a target without a function body. A reference alone does not establish a call. Indirect references can be missing."
    : "Binary Ninja reports observed caller sites. Unresolved indirect callers may be missing.",
});

const calleeCoverage = (
  result: Pick<BinaryNinjaBridgeFunctionResult, "callees">,
): RelationshipCoverage => {
  const unresolved = result.callees.unresolved_sites.length;
  return unresolved === 0
    ? { status: "complete" }
    : {
        status: "partial",
        limited_directions: ["callees"],
        limitations: [
          `${String(unresolved)} call sites have no target resolved by Binary Ninja and are reported as unresolved calls.`,
        ],
      };
};

export const parseBinaryNinjaHeadlessInput = (
  operation: BinaryNinjaHeadlessOperation,
  parameters: Readonly<Record<string, JsonValue>>,
  target: BinaryTarget,
): Result<Readonly<Record<string, JsonValue>>, AnalysisInputError> => {
  const parsed = toolContract(operation).inputSchema.safeParse(parameters);
  if (!parsed.success)
    return err(
      analysisInputErrorFromIssues(operation, parsed.error.issues, parameters, {
        cause: parsed.error,
      }),
    );
  const issue = (
    path: string,
    reason: "missing_argument" | "invalid_format" | "invalid_value",
    message: string,
  ) =>
    err(
      new AnalysisInputError(operation, undefined, [
        { path: [path], reason, message },
      ]),
    );
  const value: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(parsed.data))
    if (entry !== undefined) value[key] = jsonValueSchema.parse(entry);
  if (
    typeof value.document === "string" &&
    value.document !== target.path &&
    value.document !== target.sourcePath
  )
    return issue(
      "document",
      "invalid_value",
      "The document must be the admitted target path; omit document or pass that path.",
    );
  if (
    (operation === "xrefs" || operation === "resolve_containing_procedure") &&
    value.address === undefined
  )
    return issue(
      "address",
      "missing_argument",
      "Headless Binary Ninja analysis requires an explicit 0x-prefixed address.",
    );
  for (const key of ["address", "procedure"]) {
    const selector = value[key];
    if (selector === undefined) continue;
    if (
      typeof selector !== "string" ||
      !/^0[xX][0-9a-fA-F]+$/u.test(selector) ||
      (key === "address" && !selector.startsWith("0x"))
    ) {
      if (key === "procedure") continue;
      return issue(
        key,
        "invalid_format",
        "Binary Ninja addresses are 0x-prefixed hexadecimal.",
      );
    }
    if (selector.slice(2).replace(/^0+/u, "").length > 16)
      return issue(
        key,
        "invalid_value",
        "Use a Binary Ninja address between 0x0 and 0xffffffffffffffff.",
      );
  }
  if (typeof value.procedure === "string" && value.procedure.length === 0)
    return issue(
      "procedure",
      "invalid_value",
      "Supply a function name or 0x entry address.",
    );
  if (value.mode === "regex" && typeof value.pattern === "string")
    try {
      new RegExp(value.pattern, value.case_sensitive === true ? "u" : "iu");
    } catch (cause: unknown) {
      return err(
        new AnalysisInputError(operation, { cause }, [
          {
            path: ["pattern"],
            reason: "invalid_format",
            message: "Supply a valid ECMAScript Unicode regular expression.",
          },
        ]),
      );
    }
  return ok(value);
};

export const binaryNinjaRequestFailure = (
  operation: string,
  cause: BinaryNinjaBridgeRequestError,
  options: ExecutionOptions | undefined,
): AnalysisError => {
  const selectorPaths: Record<string, "procedure" | "address"> = {
    function_not_found: "procedure",
    function_ambiguous: "procedure",
    invalid_address: "address",
  };
  const path = selectorPaths[cause.code];
  if (path === undefined)
    return new ProviderAdapterError(
      BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY.id,
      operation,
      {
        cause,
        userMessage: cause.message,
        diagnostics: { bridge_code: cause.code, bridge_details: cause.details },
      },
    );
  if (options?.selectorOrigin === "provider")
    return new AnalysisProtocolError(
      `Binary Ninja could not resolve a provider-reported selector: ${cause.message}`,
      { cause, diagnostics: cause.details },
    );
  const selected = cause.details[path];
  return new AnalysisInputError(operation, { cause }, [
    {
      path: [path],
      reason: "invalid_value",
      message:
        typeof selected === "string"
          ? `${cause.message}: ${selected}`
          : cause.message,
    },
  ]);
};

export class BinaryNinjaHeadlessOperationRunner {
  constructor(
    private readonly bridge: BinaryNinjaHeadlessBridgeProcess,
    private readonly target: BinaryTarget,
    private readonly regexOptions: BinaryNinjaRegexOptions,
  ) {}

  async run(
    operation: BinaryNinjaHeadlessOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<BinaryNinjaOperationOutcome> {
    const signal = options?.signal;
    switch (operation) {
      case "list_documents":
        return { result: [this.target.path] };
      case "list_procedures":
      case "search_procedures":
        return this.#procedures(operation, parameters, signal);
      case "list_strings":
      case "search_strings":
        return this.#strings(operation, parameters, signal);
      case "xrefs":
        return this.#xrefs(parameters, signal);
      case "resolve_containing_procedure":
        return this.#containing(parameters, signal);
      default:
        return this.#function(operation, parameters, options);
    }
  }

  async #procedures(
    operation: "list_procedures" | "search_procedures",
    parameters: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal | undefined,
  ): Promise<BinaryNinjaOperationOutcome> {
    const raw = await this.bridge.request("functions", {}, signal);
    const rows = z.array(bridgeFunctionIdentitySchema).parse(raw);
    if (operation === "list_procedures")
      return { result: rows.map(projectProcedureRow), rawResult: raw };

    const query = analysisSearchQuerySchema.parse(parameters);
    let matches: (name: string) => boolean;
    if (query.mode === "literal") matches = analysisSearchPredicate(query);
    else {
      const names = new Set<string>();
      for (const row of rows) {
        names.add(row.name);
        for (const alias of procedureAliases(row)) names.add(alias);
      }
      const values = [...names];
      const indices = await this.#matchRegex(operation, query, values, signal);
      const accepted = new Set(indices.map((index) => values[index]!));
      matches = (name) => accepted.has(name);
    }
    const result = [];
    for (const row of rows) {
      const found = matchProcedureNames(
        projectProcedureRow(row),
        procedureAliases(row),
        matches,
      );
      if (found !== undefined) result.push(found);
    }
    return { result, rawResult: raw };
  }

  async #strings(
    operation: "list_strings" | "search_strings",
    parameters: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal | undefined,
  ): Promise<BinaryNinjaOperationOutcome> {
    const raw = await this.bridge.request(
      "strings",
      operation === "list_strings" && typeof parameters.address === "string"
        ? { address: canonicalAddress(parameters.address) }
        : {},
      signal,
    );
    const rows = z.array(bridgeStringSchema).parse(raw);
    const items = rows.map(projectAnalysisString);
    const undecodable = rows.filter(
      (row) => row.decoding_failure !== undefined,
    ).length;
    return {
      result:
        operation === "list_strings"
          ? items
          : await this.#searchStrings(parameters, items, signal),
      rawResult: raw,
      limitations:
        undecodable === 0
          ? []
          : [
              `${String(undecodable)} strings could not be decoded from their Binary Ninja string type and retain a Latin-1 rendering with an explicit decoding unknown.`,
            ],
    };
  }

  async #xrefs(
    parameters: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal | undefined,
  ): Promise<BinaryNinjaOperationOutcome> {
    const address = canonicalAddress(String(parameters.address));
    const raw = await this.bridge.request("xrefs", { address }, signal);
    const xrefs = bridgeXrefsSchema.parse(raw);
    const sources = [
      ...new Set([
        ...xrefs.code.map((reference) => reference.address),
        ...xrefs.data,
      ]),
    ].sort(compareAddresses);
    return {
      result: sources,
      rawResult: raw,
      locations: [{ kind: "address", address }],
    };
  }

  async #containing(
    parameters: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal | undefined,
  ): Promise<BinaryNinjaOperationOutcome> {
    const address = canonicalAddress(String(parameters.address));
    const raw = await this.bridge.request("containing", { address }, signal);
    const containing = bridgeContainingSchema.parse(raw);
    return {
      result: projectContainingProcedure(containing),
      rawResult: raw,
      locations: [{ kind: "address", address }],
      ...(containing.functions.length > 1
        ? {
            limitations: [
              `${String(containing.functions.length)} Binary Ninja functions contain this address; the lowest entry is reported.`,
            ],
          }
        : {}),
    };
  }

  async #function(
    operation: FunctionOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<BinaryNinjaOperationOutcome> {
    const request = async <
      T extends
        | Pick<BinaryNinjaBridgeFunctionResult, "procedure">
        | { target: { address: string } },
    >(
      facets: string[],
      schema: z.ZodType<T>,
    ) => {
      const rawResult = await this.bridge.request(
        "function",
        { procedure: String(parameters.procedure), facets },
        options?.signal,
      );
      const result = schema.parse(rawResult);
      const { address } =
        "procedure" in result ? result.procedure : result.target;
      const locations: EvidenceLocation[] = [{ kind: "address", address }];
      return { result, rawResult, locations };
    };
    switch (operation) {
      case "procedure_address": {
        const { result, ...facts } = await request([], identityReply);
        return { ...facts, result: result.procedure.address };
      }
      case "procedure_pseudo_code": {
        const { result, ...facts } = await request(
          ["pseudocode"],
          pseudocodeReply,
        );
        return { ...facts, result: result.pseudocode.join("\n") };
      }
      case "procedure_assembly":
      case "read_function_instructions": {
        const { result, ...facts } = await request(["assembly"], assemblyReply);
        return {
          ...facts,
          result:
            operation === "procedure_assembly"
              ? result.assembly.map(formatInstruction).join("\n")
              : projectInstructionWindow(
                  result,
                  binaryNinjaHeadlessLimitationsFor(operation, "result"),
                ),
        };
      }
      case "procedure_callers": {
        const { result, ...facts } = await request(
          ["callers"],
          bridgeCallersSchema,
        );
        return {
          ...facts,
          result: result.callers.map((caller) => caller.procedure.address),
          relationshipCoverage: callerCoverage("target" in result),
        };
      }
      case "procedure_callees": {
        const { result, ...facts } = await request(["callees"], calleesReply);
        const coverage = calleeCoverage(result);
        return {
          ...facts,
          result: result.callees.resolved.map(({ target }) =>
            target.kind === "function"
              ? target.procedure.address
              : target.address,
          ),
          relationshipCoverage: coverage,
          ...(coverage.status === "partial"
            ? { limitations: coverage.limitations }
            : {}),
        };
      }
      case "analyze_function": {
        const { result, ...facts } = await request(
          functionDossierFacets,
          bridgeFunctionResultSchema,
        );
        const limitations = binaryNinjaHeadlessLimitationsFor(
          operation,
          "result",
        );
        const coverage = combineFunctionRelationshipCoverage(
          callerCoverage(),
          calleeCoverage(result),
        );
        return {
          result: projectFunctionDossier(
            result,
            [
              ...limitations,
              ...(coverage.status === "partial"
                ? coverage.limitations
                : coverage.status === "unknown"
                  ? [coverage.reason]
                  : []),
            ],
            this.bridge.maxReplyBytes,
          ),
          ...facts,
          relationshipCoverage: coverage,
        };
      }
    }
  }

  async #searchStrings<T extends { readonly value: string }>(
    parameters: Readonly<Record<string, JsonValue>>,
    items: readonly T[],
    signal: AbortSignal | undefined,
  ): Promise<T[]> {
    const query = analysisSearchQuerySchema.parse(parameters);
    if (query.mode === "literal") {
      const matches = analysisSearchPredicate(query);
      return items.filter(({ value }) => matches(value));
    }
    const indices = await this.#matchRegex(
      "search_strings",
      query,
      items.map(({ value }) => value),
      signal,
    );
    return indices.map((index) => items[index]!);
  }

  async #matchRegex(
    operation: "search_procedures" | "search_strings",
    query: AnalysisSearchQuery,
    values: string[],
    signal: AbortSignal | undefined,
  ) {
    const matched = await matchRegexValues({
      operation,
      pattern: query.pattern,
      caseSensitive: query.case_sensitive,
      values,
      signal,
      deadline: this.regexOptions.regexMatchingDeadline,
      heapRequest: this.regexOptions.regexWorkerHeapRequest,
    });
    if (!matched.ok) throw matched.error;
    return matched.value;
  }
}
