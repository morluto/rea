import {
  isAlias,
  isCollection,
  isMap,
  isNode,
  isPair,
  isScalar,
  LineCounter,
  parseDocument,
  type Alias,
  type Node,
} from "yaml";

import {
  AnalysisInputError,
  measuredHeapConstraint,
} from "../../domain/analysisErrorCore.js";
import { getHeapStatistics } from "node:v8";
import { nativeJsonParseRequiredBytes } from "../JsonInputFile.js";
import { API_CONTRACT_OPERATION } from "../../domain/apiContract/apiContract.js";
import { apiContractAliasExpansionsLimit } from "../../domain/apiContract/apiContractQuery.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { err, ok, type Result } from "../../domain/result.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";

const YAML_VISITS_PER_CHECKPOINT = 256;

const aliasExpansionConstraint = (cause: unknown, maxAliasExpansions: number) =>
  parseLimitConstraint(
    API_CONTRACT_OPERATION,
    "capacity",
    decodeLimit(
      "openapi-yaml",
      "OpenAPI YAML alias expansion exceeded the per-call budget.",
      {
        name: "max_alias_expansions",
        maximum: maxAliasExpansions,
      },
      { cause },
    ),
    {
      retryable: false,
      limit: apiContractAliasExpansionsLimit(maxAliasExpansions),
    },
  );

function* yamlEntries(root: unknown, reverse = false): Generator<unknown> {
  const pending: { items: readonly unknown[]; visited: number }[] = [
    { items: [root], visited: 0 },
  ];
  while (pending.length > 0) {
    const frame = pending[pending.length - 1]!;
    if (frame.visited === frame.items.length) {
      pending.pop();
      continue;
    }
    const index = frame.visited++;
    const current =
      frame.items[reverse ? frame.items.length - index - 1 : index];
    yield current;
    if (isPair(current))
      pending.push({ items: [current.key, current.value], visited: 0 });
    else if (isCollection(current))
      pending.push({ items: current.items, visited: 0 });
  }
}

function* yamlAnchors(
  root: unknown,
  checkpoint: () => boolean,
): Generator<void, Map<string, readonly Node[]>> {
  const anchors = new Map<string, Node[]>();
  for (const node of yamlEntries(root)) {
    if (checkpoint()) yield;
    if (!isNode(node)) continue;
    const anchor = (node as { readonly anchor?: string }).anchor;
    if (anchor === undefined) continue;
    const bindings = anchors.get(anchor);
    if (bindings === undefined) anchors.set(anchor, [node]);
    else bindings.push(node);
  }
  return anchors;
}

const resolveAlias = (
  alias: Alias,
  anchors: Map<string, readonly Node[]>,
): Node | undefined => {
  const bindings = anchors.get(alias.source);
  if (bindings === undefined) return undefined;
  const position = alias.range?.[0] ?? Number.POSITIVE_INFINITY;
  let low = 0;
  let high = bindings.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const binding = bindings[middle];
    if (binding !== undefined && (binding.range?.[0] ?? 0) < position)
      low = middle + 1;
    else high = middle;
  }
  return low === 0 ? undefined : bindings[low - 1];
};

const indexYamlAlias = (node: Alias, target: Node | undefined): void => {
  const candidates = target === undefined ? [node] : [target, node];
  const resolve = node.resolve;
  node.resolve = (document, context) => {
    if (context === undefined)
      return target === undefined || isAlias(target) ? undefined : target;
    context.aliasResolveCache = candidates;
    return resolve.call(node, document, context);
  };
};

const invalidDocument = (path: string, message: string): AnalysisError =>
  new AnalysisInputError(
    API_CONTRACT_OPERATION,
    {
      remediationAction:
        "Save the OpenAPI document as JSON, or correct the YAML syntax and select it with --contract-format openapi-yaml.",
    },
    [
      {
        path: ["path"],
        reason: "invalid_format",
        message: `${message} (${path})`,
      },
    ],
  );

const duplicateKeyDiagnostic = (
  path: string,
  line: number | undefined,
): AnalysisError =>
  new AnalysisInputError(
    API_CONTRACT_OPERATION,
    {
      remediationAction:
        "Remove the repeated mapping key, or save the document as JSON where a repeated member resolves last-value-wins.",
    },
    [
      {
        path: ["path"],
        reason: "invalid_format",
        message: `OpenAPI YAML repeats a mapping key${line === undefined ? "" : ` at line ${String(line + 1)}`} (${path}). The JSON profile resolves a repeated member last-value-wins; YAML composition cannot express the same declaration, so no operation is inventoried until the key is unique.`,
      },
    ],
  );

export function* decodeOpenApiYamlSteps(
  bytes: Uint8Array,
  path: string,
  maxAliasExpansions: number,
  aliasedCollections?: WeakSet<object>,
): Generator<void, Result<unknown, AnalysisError>> {
  const required = nativeJsonParseRequiredBytes(bytes.length);
  const available = getHeapStatistics().total_available_size;
  if (required > available)
    return err(
      measuredHeapConstraint(
        API_CONTRACT_OPERATION,
        "Insufficient parser headroom for the admitted YAML representation expansion.",
        {
          input_bytes: bytes.length,
          required_bytes: required,
          available_heap_bytes: available,
        },
        "Select a smaller complete document or free parser memory; paging a reply does not reduce YAML composition work.",
      ),
    );
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "preserve");
  } catch {
    return err(
      invalidDocument(
        path,
        "OpenAPI YAML is not valid UTF-8; expected decoded text without a byte-order mark",
      ),
    );
  }
  const lineCounter = new LineCounter();
  const document = parseDocument(text, {
    prettyErrors: false,
    uniqueKeys: false,
    lineCounter,
  });
  const duplicate = document.errors.find(
    (error) => error.code === "DUPLICATE_KEY",
  );
  if (duplicate !== undefined)
    return err(
      duplicateKeyDiagnostic(
        path,
        lineCounter.linePos(duplicate.pos[0]).line - 1,
      ),
    );
  const unresolvedTag = document.warnings.find(
    (warning) => warning.code === "TAG_RESOLVE_FAILED",
  );
  if (unresolvedTag !== undefined)
    return err(
      invalidDocument(
        path,
        `OpenAPI YAML could not be parsed: an application-defined tag at line ${String(
          lineCounter.linePos(unresolvedTag.pos[0]).line,
        )} has no resolver; the JSON profile cannot express a tagged scalar`,
      ),
    );
  if (document.errors.length > 0) {
    const [first] = document.errors;
    return err(
      invalidDocument(
        path,
        `OpenAPI YAML could not be parsed: ${first?.code ?? "unknown syntax error"}${
          first === undefined
            ? ""
            : ` at line ${String(lineCounter.linePos(first.pos[0]).line)}`
        }`,
      ),
    );
  }
  let visited = 0;
  const checkpoint = () => ++visited % YAML_VISITS_PER_CHECKPOINT === 0;
  const anchors = yield* yamlAnchors(document.contents, checkpoint);
  for (const node of yamlEntries(document.contents, true)) {
    if (checkpoint()) yield;
    if (isAlias(node)) indexYamlAlias(node, resolveAlias(node, anchors));
    if (!isMap<unknown, unknown>(node)) continue;
    const projected = new Set<string>();
    for (const pair of node.items) {
      if (checkpoint()) yield;
      const key = pair.key as Node;
      if (isCollection(key))
        return err(
          invalidDocument(
            path,
            "OpenAPI YAML uses a non-scalar mapping key; the JSON profile can only express string member names",
          ),
        );
      const resolved = isAlias(key) ? resolveAlias(key, anchors) : key;
      if (
        resolved === undefined ||
        !isScalar(resolved) ||
        isCollection(resolved)
      )
        return err(
          invalidDocument(
            path,
            "OpenAPI YAML uses a non-scalar mapping key; the JSON profile can only express string member names",
          ),
        );
      const scalar: {
        readonly value: unknown;
        readonly type?: string | undefined;
        readonly source?: string | undefined;
      } = resolved;
      if (
        typeof scalar.value === "number" &&
        scalar.source !== undefined &&
        String(scalar.value) !== scalar.source
      )
        return err(
          invalidDocument(
            path,
            "OpenAPI YAML uses a numeric mapping key the parser cannot project exactly; the JSON profile cannot name that member without changing its value",
          ),
        );
      const member =
        scalar.value === null
          ? ""
          : typeof scalar.value === "string" ||
              typeof scalar.value === "number" ||
              typeof scalar.value === "boolean"
            ? String(scalar.value)
            : undefined;
      if (member === undefined)
        return err(
          invalidDocument(
            path,
            "OpenAPI YAML uses a mapping key whose JSON member name cannot be derived without replaying the YAML serializer",
          ),
        );
      if (typeof scalar.value === "boolean")
        return err(
          invalidDocument(
            path,
            `OpenAPI YAML uses a boolean mapping key at line ${String(
              key.range?.[0] === undefined
                ? 1
                : lineCounter.linePos(key.range[0]).line,
            )}; the JSON profile cannot name that member without losing its source spelling`,
          ),
        );
      if (projected.has(member))
        return err(
          duplicateKeyDiagnostic(
            path,
            key.range?.[0] === undefined
              ? undefined
              : lineCounter.linePos(key.range[0]).line - 1,
          ),
        );
      projected.add(member);
    }
  }
  yield;
  let value: unknown;
  try {
    value = document.toJS({
      maxAliasCount: maxAliasExpansions,
      onAnchor(value: unknown, references) {
        if (references > 1 && typeof value === "object" && value !== null)
          aliasedCollections?.add(value);
      },
    });
  } catch (cause: unknown) {
    if (
      cause instanceof ReferenceError &&
      cause.message.includes("Excessive alias count")
    )
      return err(aliasExpansionConstraint(cause, maxAliasExpansions));
    return err(
      invalidDocument(
        path,
        cause instanceof ReferenceError &&
          cause.message.startsWith("Unresolved alias")
          ? "OpenAPI YAML has an unresolved alias; anchors must be defined before the alias that references them"
          : `OpenAPI YAML could not be composed into a document: ${cause instanceof Error ? cause.message : "unknown composition error"}`,
      ),
    );
  }
  if (document.contents === null)
    return err(invalidDocument(path, "OpenAPI YAML is empty"));
  return ok(value);
}
