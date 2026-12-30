import fastUri from "fast-uri";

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

export const rootDocumentPath = (
  scope: JsonSchemaScope,
  rootScope: JsonSchemaScope,
): readonly string[] | undefined => {
  const segments: (readonly string[])[] = [];
  let current: JsonSchemaScope | undefined = scope;
  while (current !== undefined && current !== rootScope) {
    if (current.parentPath === undefined) return undefined;
    segments.push(current.parentPath);
    current = current.parent;
  }
  return current === rootScope ? segments.reverse().flat() : undefined;
};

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
  readonly value: SchemaObject;
  readonly scope: JsonSchemaScope;
  readonly path: readonly string[];
};

type ReferenceSite = {
  readonly keyword: (typeof referenceKeywords)[number];
  readonly scope: JsonSchemaScope;
  readonly reference: string;
};

const isValidResourceId = (id: unknown): id is string =>
  typeof id === "string" &&
  id !== "" &&
  (!id.includes("#") || (id !== "#" && id.indexOf("#") === id.length - 1));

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

const resourceUri = (reference: string, base?: string): string | undefined => {
  const id = reference.replace(/#$/u, "");
  if (base !== undefined && URL.canParse(base))
    return URL.parse(id, base)?.href;
  const absolute = URL.parse(id);
  if (absolute !== null) return absolute.href;
  try {
    return fastUri.resolve(base ?? "", id);
  } catch {
    return undefined;
  }
};

const rootBaseUri = (
  id: unknown,
  dialect: Dialect | undefined,
): string | undefined => {
  const document =
    dialect === "draft-07" && typeof id === "string" ? id.split("#", 1)[0] : id;
  return isValidResourceId(document) ? resourceUri(document) : undefined;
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
  readonly #referenceSites: ReferenceSite[] = [];
  readonly #identities = new Map<string, JsonSchemaScope>();
  readonly #ambiguous = new WeakSet<JsonSchemaScope>();
  readonly #resolved = new WeakMap<
    JsonSchemaScope,
    Map<string, LocalReference>
  >();

  constructor(root: SchemaObject) {
    const dialect = dialectOf(root, "draft-2020-12");
    const baseUri = rootBaseUri(root.$id, dialect);
    this.rootScope = { root, baseUri, dialect };
    if (baseUri !== undefined) this.#identities.set(baseUri, this.rootScope);
    this.#collectReferenceSites(root);
  }

  #collectReferenceSites(root: SchemaObject): void {
    const pending: PendingNode[] = [
      { value: root, scope: this.rootScope, path: [] },
    ];
    const visited = new WeakMap<JsonSchemaScope, WeakSet<object>>();
    let deferred: ReferenceSite[] = [];
    while (pending.length > 0) {
      const batch = deferred;
      deferred = [];
      while (pending.length > 0) {
        const { value, scope: parent, path } = pending.pop()!;
        const scope = this.#scope(value, parent, path);
        if (scope === undefined) continue;
        let seen = visited.get(scope);
        if (seen === undefined) {
          seen = new WeakSet();
          visited.set(scope, seen);
        }
        if (seen.has(value)) continue;
        seen.add(value);
        for (const keyword of referenceKeywords) {
          const reference = value[keyword];
          if (!Object.hasOwn(value, keyword) || typeof reference !== "string")
            continue;
          const site = { scope, reference, keyword };
          this.#referenceSites.push(site);
          if (keyword === "$ref") batch.push(site);
        }
        enqueueSchemaChildren(
          value,
          scope,
          scope === parent ? path : [],
          pending,
        );
      }
      for (const site of batch) {
        const target = this.resolve(site.scope, site.reference);
        if (target.kind === "target" && isRecord(target.value)) {
          if (!visited.get(target.scope)?.has(target.value))
            pending.push({
              value: target.value,
              scope: target.scope,
              path: target.path,
            });
        } else if (target.kind === "unresolved" && target.reason === "external")
          deferred.push(site);
      }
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
    const baseUri = isValidResourceId(schema.$id)
      ? resourceUri(schema.$id, parent.baseUri)
      : undefined;
    if (baseUri !== undefined) {
      scope = {
        root: schema,
        baseUri,
        dialect: dialectOf(schema, parent.dialect),
        parent,
        ...(parentPath === undefined ? {} : { parentPath }),
      };
      const existing = this.#identities.get(baseUri);
      if (existing === undefined) this.#identities.set(baseUri, scope);
      else if (existing.root === schema) scope = existing;
      else {
        this.#ambiguous.add(existing);
        this.#ambiguous.add(scope);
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
    const hash = reference.indexOf("#");
    const resource =
      hash === 0 || reference === ""
        ? scope
        : this.#embeddedResourceScope(
            scope,
            hash < 0 ? reference : reference.slice(0, hash),
          );
    const resolved: LocalReference =
      resource === undefined
        ? { kind: "unresolved", reason: "external" }
        : resolveFragment(resource, hash < 0 ? "" : reference.slice(hash + 1));
    cachedByRef.set(reference, resolved);
    return resolved;
  }

  #embeddedResourceScope(
    scope: JsonSchemaScope,
    reference: string,
  ): JsonSchemaScope | undefined {
    const id = resourceUri(reference, scope.baseUri);
    if (id === undefined) return undefined;
    const found = this.#identities.get(id);
    return found === undefined ? undefined : this.enter(found.root, found);
  }
}

const resolveFragment = (
  scope: JsonSchemaScope,
  local: string,
): LocalReference => {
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
