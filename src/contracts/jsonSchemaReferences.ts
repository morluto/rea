import {
  jsonPointerSyntaxProblem,
  jsonPointerTokens,
} from "../domain/jsonPointer.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  schemaArrays,
  schemaChildren,
  schemaMaps,
  schemaPointerSteps,
} from "./jsonSchemaKeywords.js";

type SchemaObject = Readonly<Record<string, unknown>>;
type Dialect = "draft-07" | "draft-2020-12";
const referenceKeywords = ["$ref", "$dynamicRef", "$recursiveRef"] as const;

export interface JsonSchemaScope {
  readonly root: SchemaObject;
  readonly baseUri: string | undefined;
  readonly dialect: Dialect | undefined;
  readonly parent?: JsonSchemaScope;
  readonly parentPath?: readonly string[];
}

type LocalReference =
  | {
      readonly kind: "target";
      readonly value: unknown;
      readonly path: readonly string[];
      readonly scope: JsonSchemaScope;
    }
  | { readonly kind: "anchor"; readonly scope: JsonSchemaScope }
  | {
      readonly kind: "unresolved";
      readonly reason:
        | "scope"
        | "external"
        | "fragment"
        | "pointer"
        | "resource-boundary"
        | "dynamic";
    };

type PendingNode = {
  readonly value: unknown;
  readonly scope: JsonSchemaScope;
  readonly path: readonly string[];
};

type DeferredExternalReference = {
  readonly scope: JsonSchemaScope;
  readonly reference: string;
};

const isValidResourceId = (id: unknown): id is string =>
  typeof id === "string" &&
  id !== "" &&
  (!id.includes("#") || (id !== "#" && id.indexOf("#") === id.length - 1));

type RelativeBase = {
  readonly namespace: string;
  readonly kind: "doc-self" | "doc-dir" | "root";
  readonly url: string;
};

const DOC_NAMESPACE = "doc";
const RELATIVE_ORIGIN = "https://relative.invalid";
const RELATIVE_DOC_DIR = `${RELATIVE_ORIGIN}/__root__/`;
const RELATIVE_DOC_SELF = `${RELATIVE_ORIGIN}/__self__`;
const DOC_SELF_BASE: RelativeBase = {
  namespace: DOC_NAMESPACE,
  kind: "doc-self",
  url: RELATIVE_DOC_SELF,
};

const isSingleDotSegment = (segment: string): boolean => {
  const lower = segment.toLowerCase();
  return lower === "." || lower === "%2e";
};

const isDoubleDotSegment = (segment: string): boolean => {
  const lower = segment.toLowerCase();
  return (
    lower === ".." || lower === ".%2e" || lower === "%2e." || lower === "%2e%2e"
  );
};

const escapesDocumentDirectory = (
  baseUrl: string,
  reference: string,
): boolean => {
  const cleaned = reference.replace(/[\t\r\n]/gu, "").split("?", 1)[0]!;
  if (cleaned.startsWith("\\")) return true;
  if (cleaned === "") return false;
  const relBase = new URL(baseUrl).pathname.slice("/__root__/".length);
  const lastSlash = relBase.lastIndexOf("/");
  let depth =
    lastSlash === -1 ? 0 : relBase.slice(0, lastSlash).split("/").length;
  const segments = cleaned.split(/[\\/]/u);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (isDoubleDotSegment(segment)) {
      depth -= 1;
      if (depth < 0) return true;
    } else if (!isSingleDotSegment(segment) && i < segments.length - 1) {
      depth += 1;
    }
  }
  return false;
};

const resolveRelativeBase = (
  base: RelativeBase,
  reference: string,
): RelativeBase | undefined => {
  const path = reference.split("#", 1)[0]!.trimStart();
  if (path === "" || path.startsWith("//")) return undefined;
  try {
    if (path.startsWith("/")) {
      const resolved = new URL(path, RELATIVE_ORIGIN);
      resolved.hash = "";
      if (resolved.origin !== RELATIVE_ORIGIN) return undefined;
      return { namespace: base.namespace, kind: "root", url: resolved.href };
    }
    if (base.kind === "doc-self") {
      if (path.startsWith("?")) {
        const resolved = new URL(path, RELATIVE_DOC_SELF);
        resolved.hash = "";
        if (resolved.origin !== RELATIVE_ORIGIN) return undefined;
        return {
          namespace: base.namespace,
          kind: "doc-self",
          url: resolved.href,
        };
      }
      if (escapesDocumentDirectory(RELATIVE_DOC_DIR, path)) return undefined;
      const resolved = new URL(path, RELATIVE_DOC_DIR);
      resolved.hash = "";
      if (
        resolved.origin !== RELATIVE_ORIGIN ||
        !resolved.href.startsWith(RELATIVE_DOC_DIR)
      )
        return undefined;
      return { namespace: base.namespace, kind: "doc-dir", url: resolved.href };
    }
    if (base.kind === "doc-dir" && escapesDocumentDirectory(base.url, path))
      return undefined;
    const resolved = new URL(path, base.url);
    resolved.hash = "";
    if (resolved.origin !== RELATIVE_ORIGIN) return undefined;
    if (base.kind === "doc-dir" && !resolved.href.startsWith(RELATIVE_DOC_DIR))
      return undefined;
    return { namespace: base.namespace, kind: base.kind, url: resolved.href };
  } catch {
    return undefined;
  }
};

const relativeIdentityKey = (base: RelativeBase): string =>
  `${base.namespace}:${base.kind}:${base.url}`;

const dialectOf = (
  schema: SchemaObject,
  inherited: Dialect | undefined,
): Dialect | undefined =>
  schema.$schema === undefined
    ? inherited
    : schema.$schema === "http://json-schema.org/draft-07/schema#" ||
        schema.$schema === "http://json-schema.org/draft-07/schema"
      ? "draft-07"
      : schema.$schema === "https://json-schema.org/draft/2020-12/schema"
        ? "draft-2020-12"
        : undefined;

const sameResourceFragment = (
  reference: string,
  baseUri: string | undefined,
): string | undefined => {
  if (reference.startsWith("#")) return reference.slice(1);
  if (baseUri === undefined || !URL.canParse(reference, baseUri))
    return undefined;
  const resource = new URL(reference, baseUri);
  const base = new URL(baseUri);
  resource.hash = "";
  base.hash = "";
  if (resource.href !== base.href) return undefined;
  const hash = reference.indexOf("#");
  return hash === -1 ? "" : reference.slice(hash + 1);
};

const pushObjectChildren = (
  items: readonly unknown[],
  scope: JsonSchemaScope,
  path: readonly string[],
  pending: PendingNode[],
): void => {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isRecord(item))
      pending.push({ value: item, scope, path: [...path, String(i)] });
  }
};

const enqueueSchemaChildren = (
  value: SchemaObject,
  scope: JsonSchemaScope,
  path: readonly string[],
  pending: PendingNode[],
): void => {
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = value[key];
    if (schemaMaps.has(key)) {
      if (!isRecord(child)) continue;
      for (const name in child) {
        if (!Object.hasOwn(child, name)) continue;
        const item = child[name];
        if (isRecord(item))
          pending.push({ value: item, scope, path: [...path, key, name] });
      }
    } else if (schemaArrays.has(key)) {
      if (Array.isArray(child))
        pushObjectChildren(child, scope, [...path, key], pending);
    } else if (schemaChildren.has(key)) {
      if (Array.isArray(child))
        pushObjectChildren(child, scope, [...path, key], pending);
      else if (isRecord(child))
        pending.push({ value: child, scope, path: [...path, key] });
    }
  }
};

export class JsonSchemaReferences {
  readonly rootScope: JsonSchemaScope;
  readonly #scopes = new WeakMap<
    object,
    WeakMap<JsonSchemaScope, JsonSchemaScope | undefined>
  >();
  readonly #referenceSites: {
    scope: JsonSchemaScope;
    reference: string;
    keyword: string;
  }[] = [];
  readonly #identities = new Map<string, JsonSchemaScope>();
  readonly #relativeIdentities = new Map<string, JsonSchemaScope>();
  readonly #relativeBases = new WeakMap<JsonSchemaScope, RelativeBase>();
  readonly #ambiguous = new WeakSet<JsonSchemaScope>();
  readonly #resolved = new WeakMap<
    JsonSchemaScope,
    Map<string, LocalReference>
  >();
  #detachedScopes = 0;

  constructor(root: SchemaObject) {
    let baseUri: string | undefined;
    if (typeof root.$id === "string" && URL.canParse(root.$id)) {
      const url = new URL(root.$id);
      url.hash = "";
      baseUri = url.href;
    }
    this.rootScope = {
      root,
      baseUri,
      dialect: dialectOf(root, "draft-2020-12"),
    };
    if (baseUri !== undefined) this.#identities.set(baseUri, this.rootScope);
    else if (root.$id === undefined || root.$id === "") {
      this.#relativeBases.set(this.rootScope, DOC_SELF_BASE);
    } else if (isValidResourceId(root.$id)) {
      const rootRelative =
        resolveRelativeBase(DOC_SELF_BASE, root.$id) ??
        this.#detachedRelativeBase(root.$id);
      this.#relativeBases.set(this.rootScope, rootRelative);
      this.#relativeIdentities.set(
        relativeIdentityKey(rootRelative),
        this.rootScope,
      );
    }
    this.#registerEmbeddedScopes(root);
    this.#collectReferenceSites(root);
  }

  #registerEmbeddedScopes(root: SchemaObject): void {
    const pending: PendingNode[] = [
      { value: root as unknown, scope: this.rootScope, path: [] },
    ];
    const visited = new WeakMap<JsonSchemaScope, WeakSet<object>>();
    while (pending.length > 0) {
      const { value, scope: parent, path } = pending.pop()!;
      if (!isRecord(value)) continue;
      const scope = this.#scope(value, parent, path);
      if (scope === undefined) continue;
      let seen = visited.get(scope);
      if (seen === undefined) {
        seen = new WeakSet();
        visited.set(scope, seen);
      }
      if (seen.has(value)) continue;
      seen.add(value);
      enqueueSchemaChildren(
        value,
        scope,
        scope === parent ? path : [],
        pending,
      );
    }
  }

  #collectReferenceSites(root: SchemaObject): void {
    const pending: PendingNode[] = [
      { value: root as unknown, scope: this.rootScope, path: [] },
    ];
    const visited = new WeakMap<JsonSchemaScope, WeakSet<object>>();
    let deferredExternal: DeferredExternalReference[] = [];
    while (pending.length > 0 || deferredExternal.length > 0) {
      while (pending.length > 0) {
        const { value, scope: parent, path } = pending.pop()!;
        if (!isRecord(value)) continue;
        const scope = this.#scope(value, parent, path);
        if (scope === undefined) continue;
        let seen = visited.get(scope);
        if (seen === undefined) {
          seen = new WeakSet();
          visited.set(scope, seen);
        }
        if (seen.has(value)) continue;
        seen.add(value);
        this.#recordReferenceSites(value, scope, pending, deferredExternal);
        enqueueSchemaChildren(
          value,
          scope,
          scope === parent ? path : [],
          pending,
        );
      }
      if (deferredExternal.length === 0) break;
      const remaining: DeferredExternalReference[] = [];
      let progressed = false;
      for (const entry of deferredExternal) {
        const target = this.resolve(entry.scope, entry.reference);
        if (target.kind === "target" && isRecord(target.value)) {
          pending.push({
            value: target.value,
            scope: target.scope,
            path: target.path,
          });
          progressed = true;
        } else if (
          target.kind === "unresolved" &&
          target.reason === "external"
        ) {
          remaining.push(entry);
        }
      }
      deferredExternal = remaining;
      if (!progressed) break;
    }
  }

  #recordReferenceSites(
    value: SchemaObject,
    scope: JsonSchemaScope,
    pending: PendingNode[],
    deferredExternal: DeferredExternalReference[],
  ): void {
    for (const keyword of referenceKeywords) {
      if (!Object.hasOwn(value, keyword) || typeof value[keyword] !== "string")
        continue;
      const reference = value[keyword];
      this.#referenceSites.push({ scope, reference, keyword });
      if (keyword !== "$ref") continue;
      const target = this.resolve(scope, reference);
      if (target.kind === "target" && isRecord(target.value))
        pending.push({
          value: target.value,
          scope: target.scope,
          path: target.path,
        });
      else if (target.kind === "unresolved" && target.reason === "external")
        deferredExternal.push({ scope, reference });
    }
  }

  enter(
    schema: SchemaObject,
    parent: JsonSchemaScope | undefined,
  ): JsonSchemaScope | undefined {
    if (parent === undefined) return undefined;
    const scope = this.#scope(schema, parent);
    for (let current = scope; current !== undefined; current = current.parent)
      if (this.#ambiguous.has(current)) return undefined;
    return scope?.dialect === undefined ? undefined : scope;
  }

  #scope(
    schema: SchemaObject,
    parent: JsonSchemaScope,
    parentPath?: readonly string[],
  ): JsonSchemaScope | undefined {
    if (schema === parent.root) return parent;
    if (schema.$id === undefined) return parent;
    let cached = this.#scopes.get(schema);
    if (cached?.has(parent)) return cached.get(parent);
    if (cached === undefined) {
      cached = new WeakMap();
      this.#scopes.set(schema, cached);
    }
    let scope: JsonSchemaScope | undefined;
    if (isValidResourceId(schema.$id)) {
      let baseUri: string | undefined;
      try {
        if (parent.baseUri !== undefined || URL.canParse(schema.$id)) {
          const url = new URL(schema.$id, parent.baseUri);
          url.hash = "";
          baseUri = url.href;
        }
        scope = {
          root: schema,
          baseUri,
          dialect: dialectOf(schema, parent.dialect),
          parent,
          ...(parentPath === undefined ? {} : { parentPath }),
        };
        let identities = this.#identities;
        let identity = baseUri;
        if (identity === undefined) {
          const parentBase = this.#relativeBases.get(parent);
          const resolvedBase =
            parentBase === undefined
              ? undefined
              : resolveRelativeBase(parentBase, schema.$id);
          const nextBase =
            resolvedBase ?? this.#detachedRelativeBase(schema.$id);
          this.#relativeBases.set(scope, nextBase);
          identity = relativeIdentityKey(nextBase);
          identities = this.#relativeIdentities;
        }
        if (identity !== undefined) {
          const existing = identities.get(identity);
          if (existing !== undefined && existing.root !== schema) {
            this.#ambiguous.add(existing);
            this.#ambiguous.add(scope);
          } else if (existing !== undefined) scope = existing;
          else identities.set(identity, scope);
        }
      } catch {
        // An opaque or unknown URI base must not be replaced with a guessed scope.
      }
    }
    cached.set(parent, scope);
    return scope;
  }

  *references(): IterableIterator<{
    readonly scope: JsonSchemaScope;
    readonly target: LocalReference;
  }> {
    for (const { scope, reference, keyword } of this.#referenceSites)
      yield {
        scope,
        target:
          keyword === "$ref"
            ? this.resolve(scope, reference)
            : { kind: "unresolved", reason: "dynamic" },
      };
  }

  resolve(
    scope: JsonSchemaScope | undefined,
    reference: string,
  ): LocalReference {
    if (scope === undefined || this.enter(scope.root, scope) === undefined)
      return { kind: "unresolved", reason: "scope" };
    let cachedByRef = this.#resolved.get(scope);
    if (cachedByRef !== undefined) {
      const cached = cachedByRef.get(reference);
      if (
        cached !== undefined &&
        !(cached.kind === "unresolved" && cached.reason === "external") &&
        !(
          (cached.kind === "target" || cached.kind === "anchor") &&
          this.enter(cached.scope.root, cached.scope) === undefined
        )
      )
        return cached;
    } else {
      cachedByRef = new Map();
      this.#resolved.set(scope, cachedByRef);
    }
    let resolved = resolveLocalReference(scope, reference);
    if (resolved.kind === "unresolved" && resolved.reason === "external") {
      const resource = this.#embeddedResourceScope(scope, reference);
      if (resource !== undefined) {
        const fragment = reference.split("#", 2)[1] ?? "";
        const local = resolveLocalReference(resource, `#${fragment}`);
        if (local.kind === "target" || local.kind === "anchor")
          resolved = local;
      }
    }
    cachedByRef.set(reference, resolved);
    return resolved;
  }

  #embeddedResourceScope(
    scope: JsonSchemaScope,
    reference: string,
  ): JsonSchemaScope | undefined {
    let resource: URL | undefined;
    try {
      resource = new URL(reference, scope.baseUri);
      resource.hash = "";
    } catch {}
    const found =
      resource !== undefined
        ? this.#identities.get(resource.href)
        : scope.baseUri === undefined
          ? this.#resolveRelativeScope(scope, reference)
          : undefined;
    if (found === undefined) return undefined;
    for (
      let current: JsonSchemaScope | undefined = found;
      current !== undefined;
      current = current.parent
    )
      if (this.#ambiguous.has(current)) return undefined;
    return found;
  }

  #detachedRelativeBase(id: string): RelativeBase {
    const withoutHash = id.split("#", 1)[0]!.trimStart();
    const queryIndex = withoutHash.indexOf("?");
    const rawPath =
      queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
    const query = queryIndex === -1 ? "" : withoutHash.slice(queryIndex);
    const namespace = `scoped:${++this.#detachedScopes}`;
    if (rawPath.endsWith("/")) {
      const url =
        query === "" ? RELATIVE_DOC_DIR : `${RELATIVE_DOC_DIR}${query}`;
      return { namespace, kind: "doc-dir", url };
    }
    const lastSegment = rawPath.slice(rawPath.lastIndexOf("/") + 1);
    if (
      lastSegment !== "" &&
      !isSingleDotSegment(lastSegment) &&
      !isDoubleDotSegment(lastSegment) &&
      !rawPath.startsWith("//")
    ) {
      try {
        const resolved = new URL(`${lastSegment}${query}`, RELATIVE_DOC_DIR);
        resolved.hash = "";
        if (
          resolved.origin === RELATIVE_ORIGIN &&
          resolved.href.startsWith(RELATIVE_DOC_DIR)
        ) {
          return { namespace, kind: "doc-dir", url: resolved.href };
        }
      } catch {}
    }
    if (query !== "") {
      try {
        const resolved = new URL(query, RELATIVE_DOC_SELF);
        resolved.hash = "";
        if (resolved.origin === RELATIVE_ORIGIN) {
          return { namespace, kind: "doc-self", url: resolved.href };
        }
      } catch {}
    }
    return { namespace, kind: "doc-self", url: RELATIVE_DOC_SELF };
  }

  #resolveRelativeScope(
    scope: JsonSchemaScope,
    reference: string,
  ): JsonSchemaScope | undefined {
    const base = this.#relativeBases.get(scope);
    if (base === undefined) return undefined;
    const resolvedBase = resolveRelativeBase(base, reference);
    return resolvedBase === undefined
      ? undefined
      : this.#relativeIdentities.get(relativeIdentityKey(resolvedBase));
  }
}

const resolveLocalReference = (
  scope: JsonSchemaScope,
  reference: string,
): LocalReference => {
  const local = sameResourceFragment(reference, scope.baseUri);
  if (local === undefined) return { kind: "unresolved", reason: "external" };
  let fragment: string;
  try {
    fragment = decodeURIComponent(local);
  } catch {
    return { kind: "unresolved", reason: "fragment" };
  }
  if (fragment === "")
    return { kind: "target", value: scope.root, path: [], scope };
  if (!fragment.startsWith("/")) return { kind: "anchor", scope };
  let value: unknown = scope.root;
  if (jsonPointerSyntaxProblem(fragment) !== null)
    return { kind: "unresolved", reason: "pointer" };
  const path = jsonPointerTokens(fragment);
  let steps: ReturnType<typeof schemaPointerSteps> | undefined;
  for (const [index, key] of path.entries()) {
    if (
      value === null ||
      typeof value !== "object" ||
      !Object.hasOwn(value, key) ||
      (Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/u.test(key))
    )
      return { kind: "unresolved", reason: "pointer" };
    if (value !== scope.root && isRecord(value) && "$id" in value) {
      steps ??= schemaPointerSteps(path);
      const step = steps[index - 1];
      if (step?.kind !== "keyword" || !schemaMaps.has(step.keyword))
        return { kind: "unresolved", reason: "resource-boundary" };
    }
    value = Reflect.get(value, key);
  }
  return { kind: "target", value, path, scope };
};
