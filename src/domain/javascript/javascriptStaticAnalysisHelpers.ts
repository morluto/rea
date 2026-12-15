import { posix } from "node:path";
import { fileURLToPath } from "node:url";

import * as t from "@babel/types";

import type {
  JavaScriptBundlerRegistration,
  JavaScriptSourceRange,
  JavaScriptStaticAnalysis,
  JavaScriptStaticPathContext,
  JavaScriptStaticStorage,
} from "./javascriptStaticAnalysisTypes.js";
import {
  readExactJavaScriptLiteral,
  stringValue,
  semanticStaticPropertyKey,
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import type { JavaScriptOpenReceiverFact } from "./javascriptSemanticReceiverFacts.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { unexaminedJavaScriptStaticCoverage } from "./javascriptStaticCoverage.js";
import { createSyntheticUrlRoot } from "./javascriptSyntheticUrlRoot.js";

/** Explicit result for source text that Babel cannot parse. */
export const failedJavaScriptStaticAnalysis = (): JavaScriptStaticAnalysis => ({
  parse_status: "failed",
  analysis_coverage: {
    ...unexaminedJavaScriptStaticCoverage(
      "JavaScript source could not be parsed.",
    ),
    syntax: { status: "failed", error_count: null },
  },
  parse_error_count: 1,
  visited_ast_nodes: 0,
  references: [],
  endpoints: [],
  storage: [],
  bundler_registrations: [],
  role_paths: [],
  source_map_urls: [],
  vendors: [],
  electron: {
    browser_windows: [],
    context_bridge_apis: [],
    ipc: [],
    sender_validations: [],
    utility_processes: [],
    native_addon_bindings: [],
    protocols: [],
  },
  limitations: [
    "JavaScript source could not be parsed; absence of findings is not evidence of absence.",
    "JavaScript syntax was parsed as data and was never evaluated.",
  ],
});

/** Normalize one Babel call/new argument into the inert node shared by inspectors. */
export const argumentNode = (
  argument:
    | t.Expression
    | t.SpreadElement
    | t.JSXNamespacedName
    | t.ArgumentPlaceholder
    | null
    | undefined,
): t.Node | undefined =>
  argument !== null && t.isNode(argument) ? argument : undefined;

/** Webpack 5/Rspack `*Chunk*` globals and webpack 4's default `webpackJsonp`. */
const CHUNK_RUNTIME_NAME = /(?:webpack|rspack)Chunk|webpackJsonp/iu;

/** Recognize the runtime name for a Webpack/Rspack push call. */
export const chunkRuntime = (call: t.CallExpression): string | undefined => {
  if (
    !t.isMemberExpression(call.callee) &&
    !t.isOptionalMemberExpression(call.callee)
  )
    return undefined;
  if (
    semanticStaticPropertyName(call.callee.property, call.callee.computed) !==
    "push"
  )
    return undefined;
  return findChunkRuntime(call.callee.object);
};

const findChunkRuntime = (node: t.Node): string | undefined => {
  const pending: t.Node[] = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) continue;
    if (t.isIdentifier(current) && CHUNK_RUNTIME_NAME.test(current.name))
      return current.name;
    if (
      t.isMemberExpression(current) ||
      t.isOptionalMemberExpression(current)
    ) {
      const property = semanticStaticPropertyName(
        current.property,
        current.computed,
      );
      if (CHUNK_RUNTIME_NAME.test(property)) return property;
      if (t.isNode(current.object)) pending.push(current.object);
      continue;
    }
    if (t.isAssignmentExpression(current)) {
      pending.push(current.right, current.left);
      continue;
    }
    if (t.isLogicalExpression(current) || t.isBinaryExpression(current)) {
      pending.push(current.right, current.left);
      continue;
    }
    const unwrapped = unwrapJavaScriptExpression(current).node;
    if (unwrapped !== current) pending.push(unwrapped);
  }
  return undefined;
};

/** Return a literal function factory from one module-table property. */
export const moduleFactory = (
  property: t.ObjectMethod | t.ObjectProperty | t.SpreadElement,
):
  | t.FunctionExpression
  | t.ArrowFunctionExpression
  | t.ObjectMethod
  | undefined => {
  if (t.isObjectMethod(property)) return property;
  if (
    t.isObjectProperty(property) &&
    (t.isFunctionExpression(property.value) ||
      t.isArrowFunctionExpression(property.value))
  )
    return property.value;
  return undefined;
};

/** One module-table slot: its key and, when literal, its factory. */
export interface ModuleTableEntry {
  readonly key: string;
  readonly factory:
    | t.FunctionExpression
    | t.ArrowFunctionExpression
    | t.ObjectMethod
    | undefined;
}

/**
 * List a literal module table's slots. Webpack writes an object keyed by
 * module id, or, when numeric ids are dense, a sparse array whose index is the
 * id, optionally offset as `Array(n).concat([...])`. Holes are absent ids.
 * Returns undefined for any other shape, including arrays with spreads, whose
 * indexes are not literal.
 */
export const moduleTableEntries = (
  table: t.Node | null | undefined,
  intrinsicArrayConcat?: (call: t.CallExpression) => boolean,
): readonly ModuleTableEntry[] | undefined => {
  if (t.isObjectExpression(table))
    return table.properties.map((property) => ({
      key: modulePropertyName(property),
      factory: moduleFactory(property),
    }));
  const array = moduleTableArray(table, intrinsicArrayConcat);
  if (array === undefined) return undefined;
  return array.elements.flatMap((element, index) =>
    element === null
      ? []
      : [
          {
            key: String(array.offset + index),
            factory:
              t.isFunctionExpression(element) ||
              t.isArrowFunctionExpression(element)
                ? element
                : undefined,
          },
        ],
  );
};

// ECMAScript Array lengths, including concat results, are uint32 values.
const MAXIMUM_ARRAY_LENGTH = 0xffffffff;

const moduleTableArray = (
  table: t.Node | null | undefined,
  intrinsicArrayConcat: ((call: t.CallExpression) => boolean) | undefined,
):
  | {
      readonly elements: t.ArrayExpression["elements"];
      readonly offset: number;
    }
  | undefined => {
  let offset = 0;
  let elements: t.Node | null | undefined = table;
  // `Array(n).concat([...])` places the first listed element at index n.
  if (
    t.isCallExpression(table) &&
    table.arguments.length === 1 &&
    t.isMemberExpression(table.callee) &&
    semanticStaticPropertyName(table.callee.property, table.callee.computed) ===
      "concat" &&
    t.isCallExpression(table.callee.object) &&
    t.isIdentifier(table.callee.object.callee, { name: "Array" }) &&
    table.callee.object.arguments.length === 1 &&
    t.isNumericLiteral(table.callee.object.arguments[0]) &&
    Number.isSafeInteger(table.callee.object.arguments[0].value) &&
    table.callee.object.arguments[0].value >= 0 &&
    table.callee.object.arguments[0].value <= MAXIMUM_ARRAY_LENGTH &&
    intrinsicArrayConcat?.(table) === true
  ) {
    offset = table.callee.object.arguments[0].value;
    elements = table.arguments[0];
  }
  if (
    !t.isArrayExpression(elements) ||
    elements.elements.some((element) => t.isSpreadElement(element)) ||
    offset + elements.elements.length > MAXIMUM_ARRAY_LENGTH
  )
    return undefined;
  return { elements: elements.elements, offset };
};

/** Derive a literal or explicitly computed module key. */
export const modulePropertyName = (
  property: t.ObjectMethod | t.ObjectProperty | t.SpreadElement,
): string => {
  if (!t.isObjectMethod(property) && !t.isObjectProperty(property))
    return `[unknown@${String(property.start ?? -1)}]`;
  const key = semanticStaticPropertyKey(property.key, property.computed);
  if (key !== null) return key;
  return property.computed
    ? `[computed@${String(property.start ?? -1)}]`
    : `[unknown@${String(property.start ?? -1)}]`;
};

/** Collect all unique static literal values from an array. */
export const staticArrayValues = (
  array: t.ArrayExpression,
): {
  readonly values: readonly string[];
  readonly unknown: number;
} => {
  const staticValues = array.elements.flatMap((element) => {
    const value = argumentValue(element);
    return value === undefined ? [] : [value];
  });
  const values = uniqueSorted(staticValues);
  return {
    values,
    unknown: array.elements.length - staticValues.length,
  };
};

type JavaScriptStaticPathIntrinsicFact =
  | "resolve"
  | "join"
  | "file-url-to-path"
  | "source-url"
  | "source-directory";

/** Classify whether inert path syntax is a module specifier or file expression. */
export interface JavaScriptStaticPathIntrinsicQuery {
  (
    node: t.Node,
    fact?: JavaScriptStaticPathIntrinsicFact,
    readConstant?: (read: t.Identifier) => t.Node | undefined,
  ): boolean;
  /**
   * Return the initializer of a single `const` binding when it runs before
   * every evaluation of this read. Other reads remain unknown.
   */
  readonly constantInitializer?: (read: t.Identifier) => t.Node | undefined;
  /**
   * Whether one expression that has substituted `substituted` constants may
   * substitute another. A refusal is recorded in the analysis coverage.
   */
  readonly admitConstantSubstitution?: (substituted: number) => boolean;
}

/**
 * Substitute each constant at most once while interpreting one expression, and
 * no more than the query admits in all (the semantic expression-depth bound).
 * Repeated reads such as `const twice = once + once` stay unknown, so
 * substitution cannot expand syntax or spelling beyond the source text. The
 * interpreters below recurse once per substituted constant, so the same bound
 * keeps a long chain of aliases from exhausting the call stack: a read past it
 * stays unknown.
 */
const substitutingConstantsOnce = (
  pathIntrinsics: JavaScriptStaticPathIntrinsicQuery | undefined,
): JavaScriptStaticPathIntrinsicQuery | undefined => {
  const constantInitializer = pathIntrinsics?.constantInitializer;
  if (pathIntrinsics === undefined || constantInitializer === undefined)
    return pathIntrinsics;
  let substituted = new Set<t.Node>();
  const readConstant = (
    read: t.Identifier,
    substitutions: Set<t.Node>,
  ): t.Node | undefined => {
    const initializer = constantInitializer(read);
    if (initializer === undefined || substitutions.has(initializer))
      return undefined;
    if (
      pathIntrinsics.admitConstantSubstitution?.(substitutions.size) === false
    )
      return undefined;
    substitutions.add(initializer);
    return initializer;
  };
  return Object.assign(
    (node: t.Node, fact?: JavaScriptStaticPathIntrinsicFact) => {
      if (fact !== "source-directory") return pathIntrinsics(node, fact);
      // A failed directory probe must leave aliases for ordinary path parsing.
      // Successful proofs charge nested filename aliases to the same budget.
      const tentative = new Set(substituted);
      const proven = pathIntrinsics(node, fact, (read) =>
        readConstant(read, tentative),
      );
      if (proven) substituted = tentative;
      return proven;
    },
    {
      constantInitializer: (read: t.Identifier) =>
        readConstant(read, substituted),
    },
  );
};

export const staticPathResolutionContext = (
  node: t.Node,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): JavaScriptStaticPathContext =>
  isFilesystemPathExpression(node, substitutingConstantsOnce(pathIntrinsics))
    ? "filesystem-expression"
    : "module-specifier";

interface StaticPathFact {
  readonly path: string;
  readonly base: "source-directory" | "literal-path" | "unknown";
  /** Produced by an admitted path call, so relative text still names a file. */
  readonly pathCall?: true;
}

/** Project path text only after its source-directory or literal base is proven. */
export const staticPath = (
  node: t.Node,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): string | undefined => staticFileExpressionPath(node, pathIntrinsics)?.path;

/** Parse spelling and its source-directory provenance together at the owning boundary. */
const staticPathFact = (
  raw: t.Node,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): StaticPathFact | undefined => {
  const node = unwrapJavaScriptExpression(raw).node;
  const value = stringValue(node);
  if (value !== undefined) return { path: value, base: "literal-path" };
  if (t.isIdentifier(node)) {
    // The initializer keeps its own syntax, so a source-directory base survives.
    const initializer = pathIntrinsics?.constantInitializer?.(node);
    return initializer === undefined
      ? undefined
      : staticPathFact(initializer, pathIntrinsics);
  }
  const operands = concatenationOperands(node);
  if (operands !== undefined)
    return staticConcatenation(operands, pathIntrinsics);
  if (t.isCallExpression(node) || t.isNewExpression(node)) {
    const fact = staticCallPath(node, pathIntrinsics);
    return fact === undefined ? undefined : { ...fact, pathCall: true };
  }
  return undefined;
};

/** Admit file expressions only when the normalized spelling retains a proven base. */
export const staticFileExpressionPath = (
  node: t.Node,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
):
  | {
      readonly path: string;
      readonly base: "source-directory" | "literal-path";
    }
  | undefined => {
  const fact = staticPathFact(node, substitutingConstantsOnce(pathIntrinsics));
  return fact === undefined || fact.base === "unknown"
    ? undefined
    : { path: fact.path, base: fact.base };
};

/**
 * Source-ordered operands of a `+` chain or of a template literal, whose text
 * is its cooked value. Empty template text adds nothing, so `${__dirname}/a`
 * starts with the directory like `__dirname + "/a"`. A template with an
 * invalid escape has no value and is not a concatenation.
 */
const concatenationOperands = (
  root: t.Node,
): readonly (string | t.Node)[] | undefined => {
  if (
    !t.isTemplateLiteral(root) &&
    !t.isBinaryExpression(root, { operator: "+" })
  )
    return undefined;
  const pending: (string | t.Node)[] = [root];
  const operands: (string | t.Node)[] = [];
  while (pending.length > 0) {
    const operand = pending.pop()!;
    if (typeof operand === "string") {
      operands.push(operand);
      continue;
    }
    const node = unwrapJavaScriptExpression(operand).node;
    if (t.isBinaryExpression(node, { operator: "+" })) {
      pending.push(node.right, node.left);
      continue;
    }
    if (!t.isTemplateLiteral(node)) {
      operands.push(node);
      continue;
    }
    // Stack order preserves cooked text and substitutions before normalization.
    for (let index = node.quasis.length - 1; index >= 0; index--) {
      const text = node.quasis[index]?.value.cooked;
      if (text === null || text === undefined) return undefined;
      const expression = node.expressions[index];
      if (expression !== undefined) pending.push(expression);
      if (text !== "") pending.push(text);
    }
  }
  return operands;
};

/**
 * Concatenate inert text. A leading source directory contributes no text:
 * `__dirname + "/preload.js"` names a file inside it, while text without a
 * leading separator extends the directory's own name and stays unknown. A
 * leading path call keeps its context: `path.join("a", "b") + ".js"` is a file.
 */
const staticConcatenation = (
  operands: readonly (string | t.Node)[],
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): StaticPathFact | undefined => {
  const [first] = operands;
  const anchored =
    typeof first !== "string" && isDirectoryPath(first, pathIntrinsics);
  let text = "";
  let literal = true;
  let pathCall = false;
  const parts = anchored ? operands.slice(1) : operands;
  for (const [index, operand] of parts.entries()) {
    const value: StaticPathFact | undefined =
      typeof operand === "string"
        ? { path: operand, base: "literal-path" }
        : staticPathFact(operand, pathIntrinsics);
    if (value === undefined) return undefined;
    // Read with its text, so a constant spends the substitution bound once.
    if (!anchored && index === 0) pathCall = value.pathCall === true;
    text += value.path;
    literal &&= value.base === "literal-path";
  }
  if (!anchored)
    return {
      path: text,
      base: literal ? "literal-path" : "unknown",
      ...(pathCall ? { pathCall } : {}),
    };
  return text.startsWith("/")
    ? {
        path: posix.join(".", text),
        base: literal ? "source-directory" : "unknown",
      }
    : undefined;
};

const staticCallPath = (
  node: t.CallExpression | t.NewExpression,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): StaticPathFact | undefined => {
  if (t.isCallExpression(node) && pathIntrinsics?.(node.callee))
    return staticResolvedPath(node, pathIntrinsics);
  if (
    t.isCallExpression(node) &&
    pathIntrinsics?.(node.callee, "file-url-to-path")
  )
    return staticFileUrlPathFact(node, pathIntrinsics);
  if (!t.isCallExpression(node) || !pathIntrinsics?.(node.callee, "join"))
    return undefined;
  const parts: StaticPathFact[] = [];
  for (const argument of node.arguments) {
    if (isDirectoryPath(argumentNode(argument), pathIntrinsics)) {
      // join never resets at an absolute segment after the source directory.
      parts.push({ path: ".", base: "source-directory" });
      continue;
    }
    const value = t.isNode(argument)
      ? staticPathFact(argument, pathIntrinsics)
      : undefined;
    if (value === undefined) return undefined;
    parts.push(value);
  }
  if (parts.length === 0) return undefined;
  const first = parts.findIndex(({ path }) => path !== "");
  const sourceAnchors = parts.flatMap(({ base }, index) =>
    base === "source-directory" ? [index] : [],
  );
  const base = parts.some(({ base }) => base === "unknown")
    ? "unknown"
    : sourceAnchors.length === 0
      ? "literal-path"
      : sourceAnchors.length === 1 && sourceAnchors[0] === first
        ? "source-directory"
        : "unknown";
  return { path: posix.join(...parts.map(({ path }) => path)), base };
};

/** Normalized path facts from a source-relative file URL expression. */
export interface JavaScriptStaticSourceUrlPath {
  readonly path: string;
  readonly directory: boolean;
}

const staticFileUrlPathFact = (
  node: t.CallExpression | t.NewExpression,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): StaticPathFact | undefined => {
  if (node.arguments.length !== 1) return undefined;
  const rawArgument = argumentNode(node.arguments[0]);
  if (rawArgument === undefined) return undefined;
  const argument = unwrapJavaScriptExpression(rawArgument).node;
  if (t.isNewExpression(argument) && pathIntrinsics?.(argument, "source-url")) {
    const resolved = staticSourceRelativeUrlPath(argument, pathIntrinsics);
    return resolved === undefined
      ? undefined
      : { path: resolved.path, base: "source-directory" };
  }
  // A URL whose spelling dropped an unproven base names some other path.
  const fact = staticPathFact(argument, pathIntrinsics);
  const value = fact?.base === "unknown" ? undefined : fact?.path;
  const rawPath = value?.split(/[?#]/u, 1)[0] ?? "";
  if (
    value === undefined ||
    !/^file:/iu.test(value) ||
    value !== value.trim() ||
    value.includes("\\") ||
    [...value].some((character) => character.charCodeAt(0) < 32) ||
    /%(?:2f|5c)/iu.test(rawPath)
  )
    return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "file:") return undefined;
    // Canonical analysis paths use POSIX spelling so results do not depend on
    // the analyzer host. Drive and UNC paths need an explicit target platform.
    const path = fileURLToPath(url, { windows: false });
    return /^\/[a-z]:/iu.test(path)
      ? undefined
      : { path, base: "literal-path" };
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

/**
 * String text of a literal, or of a `const` chain that ends at one. Each read
 * spends the query's substitution bound; other expressions stay unknown.
 */
const constantStringValue = (
  raw: t.Node | undefined,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): string | undefined => {
  let node =
    raw === undefined ? undefined : unwrapJavaScriptExpression(raw).node;
  while (t.isIdentifier(node)) {
    const initializer = pathIntrinsics?.constantInitializer?.(node);
    node =
      initializer === undefined
        ? undefined
        : unwrapJavaScriptExpression(initializer).node;
  }
  return stringValue(node);
};

/**
 * Decode a source-relative URL after the caller proves constructor and base
 * identity. With a constant query, its first argument may also be a `const`
 * chain that ends at a string literal.
 */
export const staticSourceRelativeUrlPath = (
  node: t.NewExpression,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): JavaScriptStaticSourceUrlPath | undefined => {
  const value = constantStringValue(node.arguments[0], pathIntrinsics);
  if (
    value === undefined ||
    (value.split(/[?#]/u, 1)[0] ?? "") === "" ||
    value !== value.trim() ||
    value.includes("\\") ||
    [...value].some((character) => character.charCodeAt(0) < 32) ||
    /^[a-z][a-z0-9+.-]*:/iu.test(value) ||
    value.startsWith("//") ||
    /%(?:2e|2f|5c)/iu.test(value.split(/[?#]/u, 1)[0] ?? "")
  )
    return undefined;
  const anchor = createSyntheticUrlRoot(value);
  const resolve = (root: string): URL =>
    new URL(value, `file://${root}entry.js`);
  try {
    const resolved = resolve(anchor.root);
    const path = fileURLToPath(resolved, { windows: false });
    if (value.startsWith("/"))
      return { path, directory: resolved.pathname.endsWith("/") };
    const relativePath = anchor.relativePath(path, (root) =>
      fileURLToPath(resolve(root), { windows: false }),
    );
    if (relativePath === null) return undefined;
    const relative = relativePath || ".";
    // Keep the established explicit source-directory observation spelling.
    return {
      path:
        value.startsWith("./") &&
        relative !== "." &&
        !relative.startsWith("../")
          ? `./${relative}`
          : relative,
      directory: resolved.pathname.endsWith("/"),
    };
  } catch (cause: unknown) {
    // Malformed escapes and non-file URL forms remain unknown.
    void cause;
    return undefined;
  }
};

const staticResolvedPath = (
  node: t.CallExpression | t.NewExpression,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): StaticPathFact | undefined => {
  const parts: string[] = [];
  let base: StaticPathFact["base"] | undefined;
  // Node walks right-to-left and never inspects arguments before its anchor.
  for (let index = node.arguments.length - 1; index >= 0; index -= 1) {
    const argument = node.arguments[index];
    if (isDirectoryPath(argumentNode(argument), pathIntrinsics)) {
      base = "source-directory";
      break;
    }
    const value = t.isNode(argument)
      ? staticPathFact(argument, pathIntrinsics)
      : undefined;
    if (value === undefined || value.base === "unknown") return undefined;
    parts.push(value.path);
    if (value.base === "source-directory" || posix.isAbsolute(value.path)) {
      base = value.base;
      break;
    }
  }
  // Relative-only calls depend on the target process cwd, which is unknown.
  if (base === undefined) return undefined;
  const path = posix.join(...parts.reverse());
  return { path: path === "/" ? path : path.replace(/\/$/u, ""), base };
};

const isFilesystemPathExpression = (
  node: t.Node,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): boolean => {
  node = unwrapJavaScriptExpression(node).node;
  const value = stringValue(node);
  if (value !== undefined) return value.startsWith("/");
  if (t.isIdentifier(node)) {
    // A constant is what it holds. The identity checks below only read names,
    // so a constant that happens to be called `__filename` must not match them.
    const initializer = pathIntrinsics?.constantInitializer?.(node);
    if (initializer !== undefined)
      return isFilesystemPathExpression(initializer, pathIntrinsics);
  }
  if (isFileIdentity(node) || isDirectoryPath(node, pathIntrinsics))
    return true;
  const operands = concatenationOperands(node);
  if (operands !== undefined) {
    const fact = staticConcatenation(operands, pathIntrinsics);
    return (
      fact?.base === "source-directory" ||
      (fact?.base === "literal-path" &&
        (fact.path.startsWith("/") || fact.pathCall === true))
    );
  }
  if (t.isCallExpression(node) || t.isNewExpression(node)) {
    if (!t.isCallExpression(node)) return false;
    const native =
      pathIntrinsics?.(node.callee) ||
      pathIntrinsics?.(node.callee, "join") ||
      pathIntrinsics?.(node.callee, "file-url-to-path");
    return (
      native === true && staticCallPath(node, pathIntrinsics) !== undefined
    );
  }
  return false;
};

/** `__dirname` or the dirname of the source file, as a string. */
const isDirectoryPath = (
  node: t.Node | undefined,
  pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery,
): boolean => {
  if (node !== undefined) node = unwrapJavaScriptExpression(node).node;
  return (
    node !== undefined && pathIntrinsics?.(node, "source-directory") === true
  );
};

/** Whether the expression denotes the current module's URL. */
export const isImportMetaUrl = (node: t.Node | undefined): boolean => {
  if (node === undefined) return false;
  const expression = unwrapJavaScriptExpression(node).node;
  if (!t.isMemberExpression(expression)) return false;
  const object = unwrapJavaScriptExpression(expression.object).node;
  return (
    t.isMetaProperty(object) &&
    object.meta.name === "import" &&
    object.property.name === "meta" &&
    semanticStaticPropertyName(expression.property, expression.computed) ===
      "url"
  );
};

const isFileIdentity = (node: t.Node | undefined): boolean => {
  if (node !== undefined) node = unwrapJavaScriptExpression(node).node;
  if (t.isIdentifier(node, { name: "__filename" }) || isImportMetaUrl(node))
    return true;
  if (!t.isCallExpression(node)) return false;
  const name = calleeName(node.callee);
  return (
    (name === "fileURLToPath" || name.endsWith(".fileURLToPath")) &&
    isFileIdentity(argumentNode(node.arguments[0]))
  );
};

const XHR_METHODS = new Set([
  "CONNECT",
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "TRACE",
]);

/** Legacy URL/path shapes that bypass the overloaded lookup exclusions. */
const isRequestUrlOrPathLiteral = (value: string): boolean =>
  /^(?:https?|wss?):\/\//iu.test(value) ||
  value.startsWith("/") ||
  value.startsWith("./") ||
  value.startsWith("../");

/**
 * Browsing-context and document `open` take a URL or type first and a target
 * name second. The name is only a spelling, since `parent` or `self` may be a
 * local XHR binding, so it never overrides a literal HTTP method.
 */
const WINDOW_OPEN_CALL =
  /(?:^|\.)(?:window|self|globalThis|top|parent|opener|frames|document)\.open$/u;

/** Node `fs.open` flag strings, which are never request URLs. */
export const FS_OPEN_FLAGS: ReadonlySet<string> = new Set([
  "a",
  "a+",
  "as",
  "as+",
  "ax",
  "ax+",
  "r",
  "r+",
  "rs",
  "rs+",
  "sa",
  "sa+",
  "sr",
  "sr+",
  "w",
  "w+",
  "wx",
  "wx+",
  "xa",
  "xa+",
  "xw",
  "xw+",
]);

/**
 * Encodings Node's `Buffer` accepts, so an `encoding` stream option can be decided.
 *
 * `Buffer.isEncoding` is the authority, but this module is the pure domain layer and
 * does not reach for Node globals. The set is the documented list; a value outside it
 * is one Node rejects at the call site.
 */
export const BUFFER_ENCODINGS: ReadonlySet<string> = new Set([
  "ascii",
  "base64",
  "base64url",
  "binary",
  "hex",
  "latin1",
  "ucs-2",
  "ucs2",
  "utf-16le",
  "utf8",
  "utf-8",
  "utf16le",
]);

/** Reserved browsing-context names (ASCII case-insensitive). */
const BROWSING_CONTEXT_KEYWORDS = new Set([
  "_blank",
  "_parent",
  "_self",
  "_top",
]);

/**
 * Read `XMLHttpRequest.open(method, url)`. `fs.open(path, "r")` and
 * `window.open(url, "_blank")` share the callee name. A literal method must
 * be an HTTP method; with a computed method, the second literal is a URL
 * unless it is provably an fs flag or a browsing-context keyword, or the
 * receiver is spelled as a browsing context or storage. XHR normalizes the standard
 * methods' case; extension methods such as WebDAV `PROPFIND` are
 * conventionally uppercase tokens.
 */
const xhrOpenUrl = (
  name: string,
  methodNode: t.Node | null | undefined,
  urlNode: t.Node | null | undefined,
  receiverFact?: JavaScriptOpenReceiverFact,
): string | undefined => {
  const url = stringValue(urlNode);
  if (url === undefined) return undefined;
  // A lexical fact is stronger than the receiver's spelling. In particular,
  // browser Window and Document globals overload `open` with URL/content APIs.
  if (receiverFact === "window") return undefined;
  const method = stringValue(methodNode);
  // IndexedDB and Cache Storage `open` take a name and a version, so a
  // receiver spelled as storage needs a standard HTTP method literal.
  const storage =
    receiverFact === "local-indexed-db" ||
    receiverFact === "local-cache-storage" ||
    receiverFact === "indexed-db" ||
    receiverFact === "cache-storage" ||
    storageKind(name) !== undefined;
  if (method === undefined)
    return storage ||
      (receiverFact === undefined && WINDOW_OPEN_CALL.test(name)) ||
      FS_OPEN_FLAGS.has(url) ||
      BROWSING_CONTEXT_KEYWORDS.has(url.toLowerCase())
      ? undefined
      : url;
  return XHR_METHODS.has(method.toUpperCase()) ||
    ((!storage ||
      receiverFact === "local-indexed-db" ||
      receiverFact === "local-cache-storage") &&
      /^[A-Z][A-Z-]*$/u.test(method))
    ? url
    : undefined;
};

const KEYED_COLLECTION_CONSTRUCTORS = new Set([
  "FormData",
  "Headers",
  "Map",
  "Set",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
]);

/**
 * Whether a get/delete receiver is spelled as a keyed collection: a
 * constructed Map, Set, Headers, FormData, or URLSearchParams, or a
 * `headers`/`searchParams` property. Spelling alone does not prove the
 * binding, so callers keep URL and path literals as requests.
 */
const isKeyedCollectionReceiver = (callee: t.Node): boolean => {
  callee = unwrapJavaScriptExpression(callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  const receiver = unwrapJavaScriptExpression(callee.object).node;
  if (t.isNewExpression(receiver)) {
    const constructor = unwrapJavaScriptExpression(receiver.callee).node;
    return (
      t.isIdentifier(constructor) &&
      KEYED_COLLECTION_CONSTRUCTORS.has(constructor.name)
    );
  }
  if (
    !t.isMemberExpression(receiver) &&
    !t.isOptionalMemberExpression(receiver)
  )
    return false;
  const property = semanticStaticPropertyName(
    receiver.property,
    receiver.computed,
  );
  return (
    property === "headers" ||
    property === "headersList" ||
    property === "searchParams"
  );
};

/** A literal endpoint shape or an argument whose callee spelling is unproven. */
export interface JavaScriptEndpointArgument {
  readonly kind: "endpoint" | "candidate";
  readonly value: string;
}

/** Classify one literal without treating a generic method name as network identity. */
export const endpointArgument = (
  name: string,
  args: readonly (
    | t.Expression
    | t.SpreadElement
    | t.JSXNamespacedName
    | t.ArgumentPlaceholder
  )[],
  callee: t.Node,
  receiverFact?: JavaScriptOpenReceiverFact,
): JavaScriptEndpointArgument | undefined => {
  const candidate = (
    value: string | undefined,
  ): JavaScriptEndpointArgument | undefined =>
    value === undefined ? undefined : { kind: "candidate", value };
  if (receiverFact === "window") return undefined;
  if (
    name === "fetch" ||
    name.endsWith(".fetch") ||
    name === "WebSocket" ||
    name === "EventSource" ||
    name.endsWith(".EventSource")
  )
    return candidate(stringValue(args[0]));
  if (name.endsWith(".open")) {
    const value = xhrOpenUrl(name, args[0], args[1], receiverFact);
    if (value === undefined) return undefined;
    return { kind: "candidate", value };
  }
  const method = ["get", "post", "put", "patch", "delete", "request"].find(
    (candidate) => name === candidate || name.endsWith(`.${candidate}`),
  );
  if (method !== undefined) {
    const value = stringValue(args[0]);
    // Only get and delete also belong to the keyed-collection APIs, whose
    // keys are header, field, and parameter names rather than URLs or paths.
    // Configuration `get` reads setting keys.
    if (value === undefined) return undefined;
    if (
      (method === "get" || method === "delete") &&
      !isRequestUrlOrPathLiteral(value) &&
      (isKeyedCollectionReceiver(callee) ||
        (method === "get" &&
          (receiverFact === "configuration" ||
            receiverFact === "extension-state")))
    )
      return undefined;
    // Method-first clients such as superagent, needle, and Angular
    // `HttpClient` call `request(method, url)`. When a standard method token
    // precedes an exact string, that string is the candidate target. With a
    // computed target, the token itself remains the candidate.
    const target =
      method === "request" && XHR_METHODS.has(value.toUpperCase())
        ? stringValue(args[1])
        : undefined;
    return { kind: "candidate", value: target ?? value };
  }
  if (name === "sendBeacon" || name.endsWith(".sendBeacon"))
    return candidate(stringValue(args[0]));
  if (name === "loadURL" || name.endsWith(".loadURL")) {
    const value = stringValue(args[0]);
    return value === undefined ? undefined : { kind: "candidate", value };
  }
  return undefined;
};

/** Spelling-only candidate exclusion for overloaded open calls; not API identity. */
const storageKind = (
  name: string,
): JavaScriptStaticStorage["kind"] | undefined => {
  if (name.includes("localStorage.")) return "local-storage";
  if (name.includes("sessionStorage.")) return "session-storage";
  if (name.endsWith("indexedDB.open")) return "indexed-db";
  if (name.endsWith("caches.open")) return "cache-storage";
  return undefined;
};

/**
 * Bundlers call an import as `(0, ns.name)(...)`, which drops only the
 * receiver. Read the final operand only when every discarded operand is an
 * exact literal: any other operand may replace the callee before it is read.
 */
const receiverlessCallee = (node: t.Node): t.Node => {
  node = unwrapJavaScriptExpression(node).node;
  while (t.isSequenceExpression(node)) {
    const final = node.expressions.at(-1);
    if (
      final === undefined ||
      !node.expressions
        .slice(0, -1)
        .every((operand) => readExactJavaScriptLiteral(operand).found)
    )
      return node;
    node = unwrapJavaScriptExpression(final).node;
  }
  return node;
};

/**
 * Produce a dotted callee name through type-erased expression wrappers and
 * receiverless bundler calls. The name is spelling only; receiver and global
 * identity proofs read the original callee.
 */
export const calleeName = (node: t.Node): string => {
  node = receiverlessCallee(node);
  const segments: string[] = [];
  while (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    // Dynamic keys retain their syntax identity instead of inventing a name.
    segments.push(memberPropertyName(node));
    if (!t.isNode(node.object)) break;
    node = unwrapJavaScriptExpression(node.object).node;
  }
  const base = t.isIdentifier(node) ? node.name : "";
  segments.push(base);
  segments.reverse();
  const first = segments.findIndex((segment) => segment !== "");
  return first === -1 ? "" : segments.slice(first).join(".");
};

/** Read a member property only when its syntax commits an exact name. */
const memberPropertyName = (
  node: t.MemberExpression | t.OptionalMemberExpression,
): string =>
  semanticStaticPropertyKey(node.property, node.computed) ??
  (node.computed ? `[computed@${String(node.property.start ?? -1)}]` : "");

/** Return a string or numeric argument literal. */
export const argumentValue = (
  node: t.Node | null | undefined,
): string | undefined => {
  if (node === null || node === undefined) return undefined;
  const value = unwrapJavaScriptExpression(node).node;
  return t.isNumericLiteral(value) ? String(value.value) : stringValue(value);
};

/** Prefix a static argument value when one is available. */
export const prefixedArgument = (
  prefix: string,
  node: t.Node | null | undefined,
): string | undefined => {
  const value = argumentValue(node);
  return value === undefined ? undefined : `${prefix}${value}`;
};

/** Retain the exact source span represented by an AST node. */
export const sourceSlice = (source: string, node: t.Node): string =>
  typeof node.start !== "number" || typeof node.end !== "number"
    ? ""
    : source.slice(node.start, node.end);

/** Convert Babel locations into the stable graph source-range shape. */
export const range = (node: t.Node): JavaScriptSourceRange => ({
  start: {
    line: node.loc?.start.line ?? 1,
    column: node.loc?.start.column ?? 0,
  },
  end: {
    line: node.loc?.end.line ?? node.loc?.start.line ?? 1,
    column: node.loc?.end.column ?? node.loc?.start.column ?? 0,
  },
});

/** Convert exact text offsets into a source range without slicing/splitting prefixes. */
export const rangeForOffsets = (
  source: string,
  start: number,
  end: number,
): JavaScriptSourceRange => {
  const startPoint = advancePoint(source, 0, start, 1, 0);
  const endPoint =
    end >= start
      ? advancePoint(source, start, end, startPoint.line, startPoint.column)
      : advancePoint(source, 0, end, 1, 0);
  return { start: startPoint, end: endPoint };
};

/** Compare two exact source ranges. */
export const sourceRangesEqual = (
  left: JavaScriptSourceRange | null,
  right: JavaScriptSourceRange,
): boolean =>
  left !== null &&
  left.start.line === right.start.line &&
  left.start.column === right.start.column &&
  left.end.line === right.end.line &&
  left.end.column === right.end.column;

// Match JavaScript line terminators, treating CRLF as a single newline.
const advancePoint = (
  source: string,
  from: number,
  to: number,
  line: number,
  column: number,
): { line: number; column: number } => {
  const limit = Math.max(0, Math.min(to, source.length));
  let currentLine = line;
  let currentColumn = column;
  for (let i = Math.max(0, from); i < limit; i += 1) {
    const code = source.charCodeAt(i);
    if (code === 0x0d) {
      if (i + 1 < limit && source.charCodeAt(i + 1) === 0x0a) i += 1;
      currentLine += 1;
      currentColumn = 0;
    } else if (code === 0x0a || code === 0x2028 || code === 0x2029) {
      currentLine += 1;
      currentColumn = 0;
    } else {
      currentColumn += 1;
    }
  }
  return { line: currentLine, column: currentColumn };
};

/** Observe known bundler/framework marker strings without claiming dependency use. */
export const detectVendors = (source: string): string[] =>
  vendorPatterns.flatMap(({ name, patterns }) =>
    patterns.some((pattern) => source.includes(pattern)) ? [name] : [],
  );

/** Commit the static semantic content used to deduplicate registrations. */
export const registrationKey = (
  registration: JavaScriptBundlerRegistration,
): string =>
  // Collision-free tuple: chunk/module keys are variable-length source-derived
  // lists, so NUL-joins would collapse ["a\0b"] with ["a", "b"].
  compositeKey([
    registration.runtime,
    registration.chunk_keys,
    String(registration.unknown_chunk_keys),
    // Equal factory tables can be registered with different runtime callbacks.
    // Both early collection and finalization must retain those recovered facts.
    registration.runtime_require_name,
    registration.runtime_module_cache_status,
    registration.entry_module_keys,
    String(registration.unknown_entry_module_keys),
    registration.async_chunk_keys,
    String(registration.unknown_async_chunk_keys),
    registration.modules.map(({ module_key: key, source_sha256: digest }) => [
      key,
      digest,
    ]),
  ]);

/** Recognized route-construction call suffixes. */
export const STATIC_ROUTE_CALL_NAMES = [
  "route",
  "addRoute",
  "useRoutes",
  "createBrowserRouter",
  "createHashRouter",
] as const;

const vendorPatterns = [
  // Keep in step with CHUNK_RUNTIME_NAME: a minified chunk may spell webpack
  // only through its runtime global.
  {
    name: "webpack",
    patterns: ["__webpack_require__", "webpackChunk", "webpackJsonp"],
  },
  { name: "Rspack", patterns: ["__webpack_require__.f", "rspackChunk"] },
  { name: "Vite", patterns: ["__vite__", "import.meta.hot"] },
  { name: "Rollup", patterns: ["ROLLUP_FILE_URL", "import.meta.ROLLUP"] },
  { name: "esbuild", patterns: ["__commonJS", "__esm"] },
  { name: "React", patterns: ["React.createElement", "react/jsx-runtime"] },
  { name: "Vue", patterns: ["__VUE__", "createApp("] },
  { name: "Next.js", patterns: ["__NEXT_DATA__", "/_next/"] },
  { name: "Angular", patterns: ["ɵɵdefineComponent"] },
  { name: "Svelte", patterns: ["svelte/internal"] },
  {
    name: "Supabase",
    patterns: ["@supabase/supabase-js", "supabase-js", "PostgrestClient"],
  },
] as const;
