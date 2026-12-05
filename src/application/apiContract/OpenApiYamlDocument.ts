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

/**
 * The alias budget refusal. Recovery carries the caller-selectable limit, so
 * `parseLimitConstraint` names the parameter and its bounds rather than
 * spelling them again here; the `yaml` composer reports no expansion count, so
 * the refusal cannot state a value that would admit the document.
 */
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

/**
 * Walk the composed node tree without recursion. `yaml`'s own `visit` helper
 * descends recursively, so a document that nests deeper than the remaining
 * stack would throw `RangeError` instead of returning the typed refusal this
 * decoder owes its callers.
 */
function* yamlNodes(root: unknown): Generator<Node> {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (isPair(current)) {
      pending.push(current.key, current.value);
    } else if (isNode(current)) {
      yield current;
      if (isCollection(current))
        for (const item of current.items) pending.push(item);
    }
  }
}

/**
 * Anchor name to its bindings, ordered by source position. Built iteratively
 * for the same reason `yamlNodes` is: the recursive walk overflows on a deeply
 * nested document before the refusal can be reported.
 *
 * `yamlNodes` visits nodes in reverse serialization order, so the walk cannot
 * establish which binding a given alias sees: YAML scopes an anchor to the
 * bindings preceding the alias, and a later redefinition of the same name must
 * not shadow it. Ordering by `range` recovers that document order.
 */
const yamlAnchors = (root: unknown): Map<string, readonly Node[]> => {
  const anchors = new Map<string, Node[]>();
  for (const node of yamlNodes(root)) {
    const anchor = (node as { readonly anchor?: string }).anchor;
    if (anchor === undefined) continue;
    const bindings = anchors.get(anchor);
    if (bindings === undefined) anchors.set(anchor, [node]);
    else bindings.push(node);
  }
  for (const bindings of anchors.values())
    bindings.sort(
      (left, right) => (left.range?.[0] ?? 0) - (right.range?.[0] ?? 0),
    );
  return anchors;
};

/**
 * The binding an alias resolves to: the last anchor of that name starting
 * before the alias, which is the scope `toJS` projects.
 *
 * Bindings are sorted by source position, so the answer is the rightmost entry
 * below the alias. A document may rebind one name many times, and a linear scan
 * from the first binding turns the pre-`toJS` collision walk quadratic; search
 * instead.
 */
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

/** Restrict each library lookup to its preselected binding, while letting `yaml`
 * keep its own conversion, anchor bookkeeping and expansion limit. */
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

/**
 * Decode one OpenAPI YAML document into the same JSON-compatible value the
 * JSON profile produces. YAML aliases are expanded before validation, so the
 * alias bound is applied to the expanded shape rather than to source size.
 */
export const decodeOpenApiYaml = (
  bytes: Uint8Array,
  path: string,
  maxAliasExpansions: number,
  aliasedCollections?: WeakSet<object>,
): Result<unknown, AnalysisError> => {
  // YAML composition allocates the decoded text, the composed document and its
  // JSON-compatible projection before any retained-fact allowance applies, so
  // admit the expansion against available heap first. The JSON profile bills a
  // fixture-backed snapshot twice; a YAML document keeps only one copy, so the
  // shared estimate covers it once.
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
    // Comments, styles and YAML 1.1 scalar dialects stay unread; the document
    // is composed to the same JSON-compatible shape the JSON profile parses.
    // `prettyErrors` stays off: it splices the offending source excerpt into
    // every `message`, and those messages reach public diagnostics. A line is
    // derived from `pos` through `lineCounter` instead.
    prettyErrors: false,
    // A repeated key cannot express the JSON profile's last-value-wins member.
    // The scan below rejects duplicates in linear time over the projected
    // member names; the parser's own check compares every pair, so enabling it
    // would run that quadratic scan first and outside the step/cancellation
    // accounting.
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
  // An application-defined tag that nothing resolves is reported as a warning
  // and then dropped from `toJS`, which would report the untouched scalar as a
  // normal fact. The JSON profile cannot express such a tag either, so the
  // document is refused rather than projected with a value it never wrote.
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
    // The parser's own `message` can embed the offending source text, so the
    // public diagnostic names the position and the error code instead.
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
  // `toJS` projects a mapping key by coercion, so a sequence or mapping key
  // would become a property name no source document wrote, and two distinct
  // keys could collapse onto one member. The JSON profile only accepts string
  // member names, so refuse the document instead of inventing one.
  const anchors = yamlAnchors(document.contents);
  for (const node of yamlNodes(document.contents)) {
    if (isAlias(node)) indexYamlAlias(node, resolveAlias(node, anchors));
    if (!isMap<unknown, unknown>(node)) continue;
    const projected = new Set<string>();
    for (const pair of node.items) {
      const key = pair.key as Node;
      if (isCollection(key))
        return err(
          invalidDocument(
            path,
            "OpenAPI YAML uses a non-scalar mapping key; the JSON profile can only express string member names",
          ),
        );
      // `Alias.resolve(document)` walks the whole document recursively and can
      // overflow on a deeply nested one, so keys resolve from this iterative
      // table built before the scan. Each alias binds to the last anchor of that
      // name preceding it, which is the scope `yaml` itself resolves against.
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
      // A numeric or boolean key is a YAML scalar; it is projected to its
      // string form, which is the only JSON member name available. `responses`
      // uses numeric status codes (`200:`) as a matter of course, so refusing
      // non-string keys outright would reject valid documents. Callers that
      // read a key as a token (`additionalOperations` methods) validate it.
      // Distinct source keys can share one projected member name: `1` and
      // `"1"` both become the property `"1"`, and an alias key can name one a
      // literal already names. The scan below rejects both here, in linear
      // time, before `toJS` would keep only the later value.
      //
      // A boolean key is different: no JSON member name carries the source
      // spelling `TRUE`, and `additionalOperations` would read the projected
      // `"true"` as a declared HTTP method, so the member would name a
      // declaration the source never wrote. Numeric keys earn their coercion
      // from `responses`; boolean keys have no such caller.
      //
      // The name has to match `toJS`'s own projection (`stringifyKey`): a null
      // key becomes the empty member name, not `"null"`, so an unquoted `null`
      // and a quoted `"null"` are distinct members. The parser has already
      // resolved the scalar to a JavaScript number, so any key whose compiled
      // value does not round-trip to the member name it projects would name a
      // member the source never wrote.
      //
      // The node type cannot decide this: an explicit `!!int "9007199254740993"`
      // is tagged `QUOTE_DOUBLE` yet still compiles to the rounded number, so
      // the check is on the resolved value and its source text, not on PLAIN.
      // A quoted string keeps its exact text, so it round-trips and passes.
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
      // `toJS` names a null key as the empty member name, not `"null"`, and a
      // key that compiles to any other object (a `%YAML 1.1` timestamp becomes
      // a `Date`) through its serializer, not `String`. This decoder cannot
      // reproduce that projection, and a quoted key carrying the serializer's
      // spelling would otherwise evade `projected` and be overwritten by
      // `toJS` as a repeated member, so the document is refused instead.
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
    // The `yaml` composer raises the same ReferenceError for an unresolved
    // alias and for an alias expansion past its count bound. Only the latter
    // is a resource refusal with a caller-selectable limit; the former stays
    // an input error.
    if (
      cause instanceof ReferenceError &&
      cause.message.includes("Excessive alias count")
    )
      return err(aliasExpansionConstraint(cause, maxAliasExpansions));
    // An unresolved alias reference and an alias expansion over the count
    // bound both throw out of `toJS`; they are expected refusals of this
    // document, not defects of the process. The thrown message names the alias
    // source verbatim, which can carry credentials in a URL, so the alias
    // failure is stated without echoing the document.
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
};
