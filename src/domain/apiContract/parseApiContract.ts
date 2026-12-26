import { contractFactLimitFailure } from "./contractFactAllowance.js";
import { Budget } from "../budget.js";
import {
  escapeJsonPointerToken,
  jsonPointerSyntaxProblem,
  jsonPointerTokens,
} from "../jsonPointer.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  unsupportedTarget,
} from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { prefixedCanonicalId } from "../canonicalDigest.js";
import { err, ok, type Result } from "../result.js";
import { parseRecordedTransportUrl } from "../recordedTransportUrl.js";
import {
  API_CONTRACT_FACT_BYTES,
  API_CONTRACT_OPERATION,
  type ApiContract,
  type ApiContractArtifact,
  type ApiContractDiagnostic,
  type ApiContractOperation,
  type ApiContractResponseReference,
} from "./apiContract.js";
import { asRecord } from "../../kernel/isRecord.js";
import { openApiVersionMatch } from "./openApiIdentity.js";

const FORMAT_DOCUMENT_KIND: Record<ApiContract["format"], string> = {
  "openapi-json": "JSON",
  "openapi-yaml": "YAML",
};

const methods = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;
const modernMethods = [...methods, "query"];
const reservedAdditionalMethods = new Set(
  modernMethods.map((method) => method.toUpperCase()),
);
const pathMetadata = new Set([
  "$ref",
  "summary",
  "description",
  "servers",
  "parameters",
]);
const httpToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

interface OperationSlot {
  readonly path: string;
  readonly method: string;
  readonly pointer: string;
  readonly unresolvedReference: boolean;
  readonly referenced: boolean;
  readonly seenMethods: Set<string> | undefined;
}

type PathOperationContext = Omit<OperationSlot, "method">;

type ReferenceReason = NonNullable<
  ApiContract["path_item_references"][number]["reason"]
>;
type PathItemSource = {
  readonly item: Record<string, unknown>;
  readonly pointer: string;
};
type PathItemResolution =
  | {
      readonly sources: readonly PathItemSource[];
      readonly targetPointer: string;
    }
  | {
      readonly reason: ReferenceReason;
      readonly sources: readonly PathItemSource[];
    };

const recordedReference = (value: unknown) => {
  const credentials =
    typeof value === "string"
      ? parseRecordedTransportUrl(value).credentials
      : null;
  return {
    reference:
      typeof value !== "string" || credentials === "ambiguous"
        ? null
        : credentials === null
          ? value
          : value.slice(0, credentials.start) + value.slice(credentials.end),
    credential_redacted: credentials !== null,
  };
};

class ContractInventory {
  readonly operations: ApiContract["operations"] = [];
  readonly references: ApiContract["path_item_references"] = [];
  readonly responseReferences: ApiContractResponseReference[] = [];
  readonly sharedResponseRanges = new Map<
    string,
    { readonly start: number; readonly end: number }
  >();
  readonly checkedResponseSources = new Set<string>();
  readonly diagnostics: ApiContractDiagnostic[] = [];
  readonly #diagnosticPointers = new Map<
    ApiContractDiagnostic["code"],
    Set<string>
  >();
  readonly #retainedBytes: Budget;

  constructor(
    readonly artifact: ApiContractArtifact,
    readonly root: Record<string, unknown>,
    readonly modern: boolean,
    maxFactBytes: number,
  ) {
    this.#retainedBytes = new Budget(maxFactBytes);
  }

  reserve(bytes: number): Result<void, AnalysisError> {
    return this.#retainedBytes.tryCharge(bytes)
      ? ok(undefined)
      : err(
          contractFactLimitFailure(
            this.#retainedBytes.maximum,
            "API contract declarations exceed the retained-facts representation allowance.",
            "representation_bytes",
          ),
        );
  }

  invalidPathReference(pointer: string): Result<void, AnalysisError> {
    return this.diagnostic(
      "invalid-path-reference",
      pointer,
      "Path Item $ref must be a string; reference resolution was not attempted.",
    );
  }

  diagnostic(
    code: ApiContractDiagnostic["code"],
    pointer: string,
    message: string,
  ): Result<void, AnalysisError> {
    const known = this.#diagnosticPointers.get(code);
    if (known?.has(pointer)) return ok(undefined);
    const admitted = this.reserve(1024 + pointer.length * 12);
    if (!admitted.ok) return admitted;
    if (known === undefined)
      this.#diagnosticPointers.set(code, new Set([pointer]));
    else known.add(pointer);
    this.diagnostics.push({
      diagnostic_id: prefixedCanonicalId("api_contract_diagnostic", [
        this.artifact.sha256,
        pointer,
        code,
      ]),
      source_pointer: pointer,
      code,
      message,
    });
    return ok(undefined);
  }

  reference(
    path: string,
    pointer: string,
    value: unknown,
    resolution?: PathItemResolution,
  ): Result<void, AnalysisError> {
    const admitted = this.reserve(
      1024 +
        path.length * 12 +
        pointer.length * 12 +
        (resolution && "targetPointer" in resolution
          ? resolution.targetPointer.length * 12
          : 0) +
        (typeof value === "string" ? value.length * 12 : 0),
    );
    if (!admitted.ok) return admitted;
    this.references.push({
      reference_id: prefixedCanonicalId("api_path_reference", [
        this.artifact.sha256,
        pointer,
      ]),
      path,
      source_pointer: pointer,
      ...recordedReference(value),
      ...(resolution && "targetPointer" in resolution
        ? {
            state: "resolved" as const,
            target_pointer: resolution.targetPointer,
          }
        : {
            state:
              typeof value === "string"
                ? ("unresolved" as const)
                : ("malformed" as const),
            ...(resolution && "reason" in resolution
              ? { reason: resolution.reason }
              : {}),
          }),
    });
    return typeof value === "string"
      ? ok(undefined)
      : this.invalidPathReference(pointer);
  }

  #recordOperation(
    slot: OperationSlot,
    malformed: boolean,
    declaredId: string | null,
  ): Result<ApiContractOperation | undefined, AnalysisError> {
    if (slot.seenMethods?.has(slot.method)) return ok(undefined);
    slot.seenMethods?.add(slot.method);
    const admitted = this.reserve(
      1536 +
        slot.path.length * 32 +
        slot.method.length * 24 +
        (slot.referenced ? slot.pointer.length * 12 : 0) +
        (declaredId?.length ?? 0) * 12,
    );
    if (!admitted.ok) return admitted;
    const reason: ApiContractOperation["reason"] = malformed
      ? "malformed-operation"
      : slot.unresolvedReference
        ? "unresolved-path-item-reference"
        : null;
    const operation: ApiContractOperation = {
      operation_id: prefixedCanonicalId("api_operation", [
        this.artifact.sha256,
        slot.pointer,
        ...(slot.referenced ? [slot.path] : []),
      ]),
      operation_key: prefixedCanonicalId("api_operation_key", [
        slot.path,
        slot.method,
      ]),
      method: slot.method,
      path: slot.path,
      declared_id: declaredId,
      source_pointer: slot.pointer,
      state: reason === null ? "declared" : "unknown",
      reason,
    };
    this.operations.push(operation);
    return ok(operation);
  }

  *operation(
    value: unknown,
    slot: OperationSlot,
  ): Generator<void, Result<void, AnalysisError>> {
    const object = asRecord(value);
    const declaredId =
      typeof object?.operationId === "string" ? object.operationId : null;
    const recorded = this.#recordOperation(
      slot,
      object === undefined,
      declaredId,
    );
    if (!recorded.ok) return recorded;
    if (object === undefined)
      return this.diagnostic(
        "invalid-operation",
        slot.pointer,
        "The method's value is not an Operation Object.",
      );
    if (Object.hasOwn(object, "operationId") && declaredId === null) {
      const diagnosed = this.diagnostic(
        "invalid-operation-id",
        `${slot.pointer}/operationId`,
        "operationId is present but is not a string; its identity remains unavailable.",
      );
      if (!diagnosed.ok) return diagnosed;
    }
    if (Object.hasOwn(object, "responses"))
      return yield* collectResponseReferences(
        object.responses,
        recorded.value,
        slot.pointer,
        this,
        slot.referenced,
      );
    return ok(undefined);
  }
}

const infoFacts = (
  root: Record<string, unknown>,
  inventory: ContractInventory,
): Result<ApiContract["info"], AnalysisError> => {
  const info = asRecord(root.info);
  const title = typeof info?.title === "string" ? info.title : null;
  const version = typeof info?.version === "string" ? info.version : null;
  const admitted = inventory.reserve(
    4096 +
      inventory.artifact.path.length * 12 +
      (title?.length ?? 0) * 12 +
      (version?.length ?? 0) * 12,
  );
  if (!admitted.ok) return admitted;
  if (info === undefined || title === null || version === null) {
    const diagnosed = inventory.diagnostic(
      "invalid-info",
      "/info",
      "Info title/version are not both present strings; usable metadata and operation slots are retained without claiming a valid OpenAPI document.",
    );
    if (!diagnosed.ok) return diagnosed;
  }
  return ok({ title, version });
};

function* additionalOperations(
  value: unknown,
  context: PathOperationContext,
  inventory: ContractInventory,
): Generator<void, Result<void, AnalysisError>> {
  const { pointer } = context;
  const operations = asRecord(value);
  if (operations === undefined)
    return inventory.diagnostic(
      "invalid-additional-operations",
      pointer,
      "additionalOperations must be an object mapping HTTP method tokens to Operation Objects.",
    );
  let examined = 0;
  for (const method in operations) {
    if (!Object.hasOwn(operations, method)) continue;
    if (examined++ % 128 === 0) yield;
    const admitted = inventory.reserve(512 + method.length * 24);
    if (!admitted.ok) return admitted;
    const source = `${pointer}/${escapeJsonPointerToken(method)}`;
    const reserved = reservedAdditionalMethods.has(method);
    const added =
      !httpToken.test(method) || reserved
        ? inventory.diagnostic(
            "invalid-additional-method",
            source,
            "The additional HTTP method is not a token or duplicates a fixed method; it is not treated as a valid operation.",
          )
        : yield* inventory.operation(operations[method], {
            ...context,
            method,
            pointer: source,
          });
    if (!added.ok) return added;
  }
  return ok(undefined);
}

const localPointer = (reference: string): string | undefined => {
  try {
    const pointer = decodeURIComponent(reference.slice(1));
    if (pointer.startsWith("/") && jsonPointerSyntaxProblem(pointer) === null)
      return pointer;
  } catch {
    // Invalid percent encoding cannot address a declaration.
  }
  return undefined;
};

const ARRAY_INDEX_TOKEN = /^(?:0|[1-9][0-9]*)$/u;

const pointerTarget = (
  root: Record<string, unknown>,
  pointer: string,
): unknown => {
  let value: unknown = root;
  for (const token of jsonPointerTokens(pointer)) {
    const container =
      asRecord(value) ?? (Array.isArray(value) ? value : undefined);
    if (container === undefined || !Object.hasOwn(container, token))
      return undefined;
    if (Array.isArray(container) && !ARRAY_INDEX_TOKEN.test(token))
      return undefined;
    value = (container as Record<string, unknown>)[token];
  }
  return value;
};

function* resolvePathItem(
  first: PathItemSource,
  root: Record<string, unknown>,
  inventory: ContractInventory,
): Generator<void, Result<PathItemResolution, AnalysisError>> {
  const sources = [first];
  const seen = new Set([first.item]);
  const fields = new Set<string>();
  let current = first;
  while (true) {
    yield;
    for (const key in current.item) {
      if (key === "$ref" || !Object.hasOwn(current.item, key)) continue;
      const admitted = inventory.reserve(32 + key.length * 2);
      if (!admitted.ok) return admitted;
      if (fields.has(key)) return ok({ reason: "conflicting-fields", sources });
      fields.add(key);
      if (fields.size % 128 === 0) yield;
    }
    if (!Object.hasOwn(current.item, "$ref"))
      return ok({ sources, targetPointer: sources[1]!.pointer });
    const reference = current.item.$ref;
    if (typeof reference !== "string")
      return ok({ reason: "invalid-target", sources });
    if (!reference.startsWith("#"))
      return ok({ reason: "external-reference", sources });
    const admitted = inventory.reserve(256 + reference.length * 24);
    if (!admitted.ok) return admitted;
    const pointer = localPointer(reference);
    if (pointer === undefined)
      return ok({ reason: "invalid-fragment", sources });
    const target = pointerTarget(root, pointer);
    if (target === undefined) return ok({ reason: "missing-target", sources });
    const item = asRecord(target);
    if (item === undefined) return ok({ reason: "invalid-target", sources });
    if (seen.has(item)) return ok({ reason: "cyclic-reference", sources });
    seen.add(item);
    current = { item, pointer };
    sources.push(current);
  }
}

const responseStatus = /^(?:default|[1-5](?:[0-9][0-9]|XX))$/u;

function* resolveResponse(
  object: Record<string, unknown>,
  inventory: ContractInventory,
): Generator<
  void,
  Result<
    Pick<
      ApiContractResponseReference,
      "state" | "reason" | "target_pointer" | "description"
    >,
    AnalysisError
  >
> {
  if (typeof object.$ref !== "string")
    return ok({ state: "malformed", reason: "invalid-target" });
  const seen = new Set([object]);
  let current = object;
  for (;;) {
    const reference = current.$ref;
    if (typeof reference !== "string")
      return ok({ state: "unresolved", reason: "invalid-target" });
    if (!reference.startsWith("#"))
      return ok({ state: "unresolved", reason: "external-reference" });
    const admitted = inventory.reserve(256 + reference.length * 24);
    if (!admitted.ok) return admitted;
    const pointer = localPointer(reference);
    if (pointer === undefined)
      return ok({ state: "unresolved", reason: "invalid-fragment" });
    const target = pointerTarget(inventory.root, pointer);
    if (target === undefined)
      return ok({ state: "unresolved", reason: "missing-target" });
    const item = asRecord(target);
    if (item === undefined)
      return ok({ state: "unresolved", reason: "invalid-target" });
    if (seen.has(item))
      return ok({ state: "unresolved", reason: "cyclic-reference" });
    seen.add(item);
    if (!Object.hasOwn(item, "$ref")) {
      const description =
        typeof item.description === "string" ? item.description : undefined;
      if (
        description === undefined &&
        (!inventory.modern || Object.hasOwn(item, "description"))
      )
        return ok({ state: "unresolved", reason: "invalid-target" });
      const retained = inventory.reserve(
        12 * ((description?.length ?? 0) + pointer.length),
      );
      if (!retained.ok) return retained;
      return ok({
        state: "resolved",
        target_pointer: pointer,
        ...(description === undefined ? {} : { description }),
      });
    }
    current = item;
    if (seen.size % 128 === 0) yield;
  }
}

const reserveResponseBinding = (
  inventory: ContractInventory,
  operation: ApiContractOperation,
  textLength: number,
) =>
  inventory.reserve(
    1536 + 12 * (operation.path.length + operation.method.length + textLength),
  );

function* collectResponseReferences(
  value: unknown,
  operation: ApiContractOperation | undefined,
  operationPointer: string,
  inventory: ContractInventory,
  referenced: boolean,
): Generator<void, Result<void, AnalysisError>> {
  const pointer = `${operationPointer}/responses`;
  const responses = asRecord(value);
  if (responses === undefined)
    return inventory.diagnostic(
      "invalid-operation-responses",
      pointer,
      "Operation responses must be an object mapping status codes to Response or Reference Objects; its references could not be inventoried.",
    );
  const rows = inventory.responseReferences;
  const cached =
    referenced && operation !== undefined
      ? inventory.sharedResponseRanges.get(operationPointer)
      : undefined;
  if (cached !== undefined && operation !== undefined) {
    for (let index = cached.start; index < cached.end; index++) {
      if ((index - cached.start) % 128 === 0) yield;
      const row = rows[index]!;
      const admitted = reserveResponseBinding(
        inventory,
        operation,
        row.status.length +
          row.source_pointer.length +
          (row.reference?.length ?? 0) +
          (row.target_pointer?.length ?? 0) +
          (row.description?.length ?? 0),
      );
      if (!admitted.ok) return admitted;
      rows.push({
        ...row,
        operation_id: operation.operation_id,
        path: operation.path,
        method: operation.method,
      });
    }
    return ok(undefined);
  }
  const sourceChecked =
    referenced && inventory.checkedResponseSources.has(operationPointer);
  if (sourceChecked && operation === undefined) return ok(undefined);
  const start = rows.length;
  let examined = 0;
  for (const status in responses) {
    if (!Object.hasOwn(responses, status) || status.startsWith("x-")) continue;
    if (examined++ % 128 === 0) yield;
    const examinedAdmission = inventory.reserve(512 + status.length * 24);
    if (!examinedAdmission.ok) return examinedAdmission;
    const response = asRecord(responses[status]);
    let source: string | undefined;
    if (
      !sourceChecked &&
      (response === undefined || !responseStatus.test(status))
    ) {
      source = `${pointer}/${escapeJsonPointerToken(status)}`;
      const diagnosed = inventory.diagnostic(
        "invalid-operation-responses",
        source,
        response === undefined
          ? "A responses entry must be a Response or Reference Object."
          : "A response status must be default, a status code, or a range such as 2XX.",
      );
      if (!diagnosed.ok) return diagnosed;
    }
    if (response === undefined) continue;
    if (operation === undefined || !Object.hasOwn(response, "$ref")) continue;
    source ??= `${pointer}/${escapeJsonPointerToken(status)}`;
    const reference = response.$ref;
    const admitted = reserveResponseBinding(
      inventory,
      operation,
      status.length +
        source.length +
        (typeof reference === "string" ? reference.length : 0),
    );
    if (!admitted.ok) return admitted;
    const resolved = yield* resolveResponse(response, inventory);
    if (!resolved.ok) return resolved;
    rows.push({
      operation_id: operation.operation_id,
      path: operation.path,
      method: operation.method,
      status,
      source_pointer: `${source}/$ref`,
      ...recordedReference(reference),
      ...resolved.value,
    });
  }
  if (referenced) {
    inventory.checkedResponseSources.add(operationPointer);
    if (operation !== undefined)
      inventory.sharedResponseRanges.set(operationPointer, {
        start,
        end: rows.length,
      });
  }
  return ok(undefined);
}

function* pathItem(
  value: unknown,
  context: {
    inventory: ContractInventory;
    root: Record<string, unknown>;
    path: string;
    pointer: string;
    modern: boolean;
  },
): Generator<void, Result<void, AnalysisError>> {
  const { inventory, root, path, pointer, modern } = context;
  const item = asRecord(value);
  if (item === undefined)
    return inventory.diagnostic(
      "invalid-path-item",
      pointer,
      "Path Item must be an object; its operations are unknown.",
    );
  const first = { item, pointer };
  const hasReference = Object.hasOwn(item, "$ref");
  let sources: readonly PathItemSource[] = [first];
  let unresolvedReference = hasReference;
  if (hasReference) {
    const resolved =
      typeof item.$ref === "string"
        ? yield* resolvePathItem(first, root, inventory)
        : ok(undefined);
    if (!resolved.ok) return resolved;
    const added = inventory.reference(
      path,
      `${pointer}/$ref`,
      item.$ref,
      resolved.value,
    );
    if (!added.ok) return added;
    if (resolved.value !== undefined) {
      sources = resolved.value.sources;
      unresolvedReference = "reason" in resolved.value;
    }
  }
  const seenMethods = unresolvedReference ? new Set<string>() : undefined;
  for (const source of sources) {
    const referenced = source !== first;
    if (
      referenced &&
      Object.hasOwn(source.item, "$ref") &&
      typeof source.item.$ref !== "string"
    ) {
      const diagnostic = inventory.invalidPathReference(
        `${source.pointer}/$ref`,
      );
      if (!diagnostic.ok) return diagnostic;
    }
    const added = yield* pathItemFields(
      source.item,
      {
        path,
        pointer: source.pointer,
        unresolvedReference,
        referenced,
        seenMethods,
      },
      inventory,
      modern,
    );
    if (!added.ok) return added;
  }
  return ok(undefined);
}

function* pathItemFields(
  item: Record<string, unknown>,
  context: PathOperationContext,
  inventory: ContractInventory,
  modern: boolean,
): Generator<void, Result<void, AnalysisError>> {
  const { pointer } = context;
  const fixedMethods: readonly string[] = modern ? modernMethods : methods;
  let examined = 0;
  for (const key in item) {
    if (!Object.hasOwn(item, key)) continue;
    if (examined++ % 128 === 0) yield;
    if (fixedMethods.includes(key)) {
      const added = yield* inventory.operation(item[key], {
        ...context,
        method: key.toUpperCase(),
        pointer: `${pointer}/${key}`,
      });
      if (!added.ok) return added;
    } else if (key === "additionalOperations" && modern) {
      const added = yield* additionalOperations(
        item[key],
        { ...context, pointer: `${pointer}/${key}` },
        inventory,
      );
      if (!added.ok) return added;
    } else if (!pathMetadata.has(key) && !key.startsWith("x-")) {
      const admitted = inventory.reserve(512 + key.length * 24);
      if (!admitted.ok) return admitted;
      const diagnosed = inventory.diagnostic(
        "unknown-path-item-field",
        `${pointer}/${escapeJsonPointerToken(key)}`,
        "This field is not an operation or a recognized Path Item field in the selected OpenAPI minor version.",
      );
      if (!diagnosed.ok) return diagnosed;
    }
  }
  return ok(undefined);
}

interface ContractReportContext {
  readonly openapi: string;
  readonly format: ApiContract["format"];
  readonly info: ApiContract["info"];
  readonly pathsState: ApiContract["source_coverage"]["paths_state"];
  examined: number;
}

const contractReport = (
  inventory: ContractInventory,
  context: ContractReportContext,
  incomplete = false,
): ApiContract => {
  const artifact = inventory.artifact;
  let declared = 0;
  for (const operation of inventory.operations)
    if (operation.state === "declared") declared++;
  let unresolved = 0;
  for (const reference of inventory.references)
    if (reference.state !== "resolved") unresolved++;
  return {
    contract_id: `api_contract_${artifact.sha256}`,
    format: context.format,
    openapi: context.openapi,
    artifact,
    info: context.info,
    operations: inventory.operations,
    path_item_references: inventory.references,
    response_references: inventory.responseReferences,
    diagnostics: inventory.diagnostics,
    summary: {
      operation_slots: inventory.operations.length,
      declared,
      unknown: inventory.operations.length - declared,
      unresolved_path_items: unresolved,
      response_references: inventory.responseReferences.length,
      diagnostics: inventory.diagnostics.length,
    },
    source_coverage: {
      scope: "path-operations",
      status:
        incomplete ||
        unresolved > 0 ||
        inventory.diagnostics.length > 0 ||
        inventory.responseReferences.some((row) => row.state !== "resolved")
          ? "partial"
          : "complete-within-scope",
      paths_state: context.pathsState,
      path_entries_examined: context.examined,
      reference_resolution: "same-document-path-items-and-operation-responses",
      schema_validation: "not-performed",
      duplicate_json_members:
        context.format === "openapi-yaml" ? "rejected" : "last-value-wins",
    },
    limitations: [
      ...(incomplete
        ? [
            "Traversal stopped before the inventory was complete. Row counts describe retained facts; path_entries_examined counts fully traversed entries, excluding an interrupted entry whose rows may be retained.",
          ]
        : []),
      "Operations are document declarations, not evidence of runtime implementation, reachability or authorization.",
      "Operations are inventoried under paths, including reachable same-document Path Items. Callbacks, webhooks, standalone components, servers, parameters, schemas, request contracts, inline responses and security are outside this inventory.",
      "Path Item resolution follows same-document JSON Pointer fragments. External, invalid, cyclic, missing or conflicting targets leave adjacent inline operations unknown.",
      "Operation response references follow same-document JSON Pointer chains to the declared description. Response content, headers, links and schema validity are outside this inventory.",
      "Transport userinfo credentials are excluded from reference URIs. credential_redacted marks the exclusion; an ambiguous credential span leaves the displayed reference unknown. Other reference text is preserved.",
      "This is a structural inventory, not full OpenAPI schema validation. operationId values are preserved without assuming uniqueness; operation_key matches exact method/path spelling, not semantic equivalence across APIs.",
      context.format === "openapi-yaml"
        ? "YAML is composed into the same JSON-compatible shape before this inventory; comments, anchors after alias expansion, tags and document styles are not retained. A repeated mapping key is rejected rather than resolved last-value-wins. Original bytes remain in the caller-selected artifact, identified by SHA-256; this Evidence does not embed the complete source document."
        : "Source JSON members use last-value-wins parsing. Original bytes remain in the caller-selected artifact, identified by SHA-256; this Evidence does not embed the complete source document.",
    ],
  };
};

function* collectPaths(
  sourcePaths: Record<string, unknown>,
  root: Record<string, unknown>,
  inventory: ContractInventory,
  context: ContractReportContext,
  modern: boolean,
): Generator<void, Result<void, AnalysisError>> {
  for (const path in sourcePaths) {
    if (!Object.hasOwn(sourcePaths, path) || path.startsWith("x-")) continue;
    yield;
    const admitted = inventory.reserve(512 + path.length * 16);
    if (!admitted.ok) return admitted;
    const pointer = `/paths/${escapeJsonPointerToken(path)}`;
    const read = path.startsWith("/")
      ? yield* pathItem(sourcePaths[path], {
          inventory,
          root,
          path,
          pointer,
          modern,
        })
      : inventory.diagnostic(
          "invalid-path-key",
          pointer,
          "A Paths entry must start with /; it was not interpreted as an endpoint.",
        );
    if (!read.ok) return read;
    context.examined++;
  }
  return ok(undefined);
}

export function* parseApiContractSteps(
  value: unknown,
  artifact: ApiContractArtifact,
  sourceFormat: ApiContract["format"] = "openapi-json",
  maxFactBytes = API_CONTRACT_FACT_BYTES,
): Generator<void, Result<ApiContract, AnalysisError>> {
  const root = asRecord(value);
  const documentKind = FORMAT_DOCUMENT_KIND[sourceFormat];
  if (root === undefined || typeof root.openapi !== "string")
    return err(
      new AnalysisInputError(API_CONTRACT_OPERATION, undefined, [
        {
          path: ["path"],
          reason: "invalid_format",
          message: `Expected an OpenAPI ${documentKind} document with an openapi version string.`,
        },
      ]),
    );
  const version = openApiVersionMatch(root.openapi);
  if (version === null)
    return err(
      unsupportedTarget(
        API_CONTRACT_OPERATION,
        artifact.path,
        "openapi",
        `Only OpenAPI 3.0, 3.1 and 3.2 ${documentKind} documents are supported.`,
      ),
    );
  const modern = version[1] === "2";
  const inventory = new ContractInventory(artifact, root, modern, maxFactBytes);
  const versionAdmitted = inventory.reserve(root.openapi.length * 12);
  if (!versionAdmitted.ok) return versionAdmitted;
  const info = infoFacts(root, inventory);
  if (!info.ok) return info;
  const paths = asRecord(root.paths);
  const pathsState =
    paths !== undefined
      ? "object"
      : Object.hasOwn(root, "paths")
        ? "malformed"
        : "absent";
  const context: ContractReportContext = {
    openapi: root.openapi,
    format: sourceFormat,
    info: info.value,
    pathsState,
    examined: 0,
  };
  const interrupted = (error: AnalysisError) => {
    const retainedRows =
      inventory.operations.length +
      inventory.references.length +
      inventory.responseReferences.length +
      inventory.diagnostics.length;
    if (retainedRows > 0)
      error.retainPartialObservation(contractReport(inventory, context, true));
    return err(error);
  };
  if (
    pathsState === "malformed" ||
    (pathsState === "absent" && version[1] === "0")
  ) {
    const diagnosed = inventory.diagnostic(
      "invalid-paths",
      "/paths",
      "paths must be an object and is required for OpenAPI 3.0; a missing or malformed inventory is not proof of zero operations.",
    );
    if (!diagnosed.ok) return interrupted(diagnosed.error);
  }
  try {
    const read = yield* collectPaths(
      paths ?? {},
      root,
      inventory,
      context,
      modern,
    );
    if (!read.ok) return interrupted(read.error);
  } catch (cause: unknown) {
    if (cause instanceof AnalysisCancelledError) return interrupted(cause);
    throw cause;
  }
  return ok(contractReport(inventory, context));
}
