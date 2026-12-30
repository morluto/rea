import { appendAll } from "../domain/appendAll.js";
import {
  jsonPointerSyntaxProblem,
  jsonPointerTokens,
} from "../domain/jsonPointer.js";
import {
  JsonSchemaReferences,
  type JsonSchemaScope,
} from "./jsonSchemaReferences.js";
import { isRecord as isObject } from "../kernel/isRecord.js";
import { advertisedSchemaPatterns } from "./advertisedDialect.js";
import { projectPortablePattern } from "./portablePattern.js";
import {
  mapSchemaChildren,
  schemaArrays,
  schemaChildren,
  schemaMaps,
  schemaPointerSteps,
  schemaSubschemas,
} from "./jsonSchemaKeywords.js";

type SchemaNormalization = {
  readonly schema: unknown;
  readonly changed: boolean;
};

const hasReference = (schema: Readonly<Record<string, unknown>>): boolean =>
  ["$ref", "$dynamicRef", "$recursiveRef"].some(
    (keyword) => typeof schema[keyword] === "string",
  );

const REMOVABLE_KEYWORDS = new Set([
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedProperties",
  "unevaluatedItems",
]);

const DRAFT07_REDUCED_REFERENCE_KEYS = new Set([
  "$id",
  "$schema",
  "$anchor",
  "$defs",
  "definitions",
  "description",
  "title",
  "default",
  "examples",
  "$comment",
]);

const throughRemovableLocation = (
  root: unknown,
  path: readonly string[],
  draft07: boolean,
): boolean => {
  let value = root;
  for (const [index, step] of schemaPointerSteps(path).entries()) {
    if (
      draft07 &&
      step.kind !== "entry" &&
      isObject(value) &&
      hasReference(value) &&
      !DRAFT07_REDUCED_REFERENCE_KEYS.has(step.keyword)
    )
      return true;
    if (step.kind === "keyword" && REMOVABLE_KEYWORDS.has(step.keyword))
      return true;
    value =
      typeof value === "object" && value !== null
        ? Reflect.get(value, path[index]!)
        : undefined;
  }
  return false;
};

const throughRemovableTarget = (
  sourceScope: JsonSchemaScope | undefined,
  targetScope: JsonSchemaScope,
  targetPath: readonly string[],
): boolean => {
  if (
    throughRemovableLocation(
      targetScope.root,
      targetPath,
      targetScope.dialect === "draft-07",
    )
  )
    return true;
  const sourceAncestors = new Set<JsonSchemaScope>();
  for (
    let ancestor = sourceScope;
    ancestor !== undefined;
    ancestor = ancestor.parent
  )
    sourceAncestors.add(ancestor);
  for (
    let current: JsonSchemaScope | undefined = targetScope;
    current !== undefined && !sourceAncestors.has(current);
    current = current.parent
  ) {
    if (current.parent === undefined) break;
    if (
      current.parentPath === undefined ||
      throughRemovableLocation(
        current.parent.root,
        current.parentPath,
        current.parent.dialect === "draft-07",
      )
    )
      return true;
  }
  return false;
};

const hasNonPortablePatternProperty = (
  schema: Readonly<Record<string, unknown>>,
): boolean => {
  if (!isObject(schema.patternProperties)) return false;
  for (const key of Object.keys(schema.patternProperties)) {
    const projection = projectPortablePattern(key);
    if (projection.kind !== "exact" || projection.pattern !== key) return true;
  }
  return false;
};

const normalizationContext = (root: Readonly<Record<string, unknown>>) => {
  const references = new JsonSchemaReferences(root);
  type Fact = {
    changed: boolean;
    lostEvaluation: boolean;
    dependents: Set<Fact>;
    evaluationDependents: Set<Fact>;
    opaqueReference?: Fact;
  };
  const sites = new Map<JsonSchemaScope | undefined, WeakSet<object>>();
  const pending: { schema: unknown; scope: JsonSchemaScope | undefined }[] = [
    { schema: root, scope: references.rootScope },
  ];
  const entries: {
    schema: Readonly<Record<string, unknown>>;
    scope: JsonSchemaScope | undefined;
  }[] = [];
  while (pending.length > 0) {
    const entry = pending.pop()!;
    if (!isObject(entry.schema)) continue;
    const scope = references.enter(entry.schema, entry.scope);
    let seen = sites.get(scope);
    if (seen === undefined) sites.set(scope, (seen = new WeakSet()));
    if (seen.has(entry.schema)) continue;
    seen.add(entry.schema);
    entries.push({ schema: entry.schema, scope });
    for (const schema of schemaSubschemas(entry.schema, {
      includeDefinitions: true,
    }))
      pending.push({ schema, scope });
  }
  const indexed = new Map<JsonSchemaScope | undefined, WeakMap<object, Fact>>();
  const work: {
    schema: Readonly<Record<string, unknown>>;
    scope: JsonSchemaScope | undefined;
    fact: Fact;
  }[] = [];
  const changed: Fact[] = [];
  const markChanged = (fact: Fact): void => {
    if (fact.changed) return;
    fact.changed = true;
    changed.push(fact);
  };
  const untracked: Fact[] = [];
  const factAt = (
    schema: unknown,
    inherited: JsonSchemaScope | undefined,
  ): Fact | undefined => {
    if (!isObject(schema)) return undefined;
    const scope = references.enter(schema, inherited);
    let facts = indexed.get(scope);
    if (facts === undefined) indexed.set(scope, (facts = new WeakMap()));
    const existing = facts.get(schema);
    if (existing !== undefined) return existing;
    const fact: Fact = {
      changed: false,
      lostEvaluation: false,
      dependents: new Set(),
      evaluationDependents: new Set(),
    };
    facts.set(schema, fact);
    work.push({ schema, scope, fact });
    return fact;
  };
  for (const { schema, scope } of entries) factAt(schema, scope);
  for (let index = 0; index < work.length; index++) {
    const { schema, scope, fact } = work[index]!;
    const ignoresSiblings =
      scope?.dialect === "draft-07" && typeof schema.$ref === "string";
    const projection =
      typeof schema.pattern === "string"
        ? projectPortablePattern(schema.pattern)
        : undefined;
    const inSites = sites.get(scope)?.has(schema) === true;
    const patternChanged =
      (projection !== undefined &&
        (projection.kind !== "exact" ||
          (!inSites && projection.pattern !== schema.pattern))) ||
      (!inSites && hasNonPortablePatternProperty(schema));
    if (!ignoresSiblings && patternChanged) markChanged(fact);
    if (typeof schema.$ref === "string") {
      const target = references.resolve(scope, schema.$ref);
      if (target.kind === "target") {
        const dependency = factAt(target.value, target.scope);
        dependency?.dependents.add(fact);
        dependency?.evaluationDependents.add(fact);
        if (throughRemovableTarget(scope, target.scope, target.path))
          untracked.push(fact);
        else if (
          dependency !== undefined &&
          isObject(target.value) &&
          !sites
            .get(references.enter(target.value, target.scope))
            ?.has(target.value)
        )
          fact.opaqueReference = dependency;
      } else untracked.push(fact);
    }
    if (
      scope?.dialect !== "draft-07" &&
      (typeof schema.$dynamicRef === "string" ||
        typeof schema.$recursiveRef === "string")
    )
      untracked.push(fact);
    if (!ignoresSiblings)
      for (const child of schemaSubschemas(schema, {
        includeDefinitions: false,
      }))
        factAt(child, scope)?.dependents.add(fact);
    if (!ignoresSiblings)
      for (const key of [
        "allOf",
        "anyOf",
        "oneOf",
        "if",
        "then",
        "else",
        "dependentSchemas",
        "dependencies",
      ]) {
        const value = schema[key];
        const children = Array.isArray(value)
          ? value
          : schemaMaps.has(key) && isObject(value)
            ? Object.values(value)
            : [value];
        for (const child of children)
          factAt(child, scope)?.evaluationDependents.add(fact);
      }
  }
  if (changed.length > 0)
    for (const fact of untracked) {
      fact.opaqueReference = fact;
      markChanged(fact);
    }
  for (let index = 0; index < changed.length; index++)
    for (const dependent of changed[index]!.dependents) markChanged(dependent);
  const lost: Fact[] = [];
  for (const { schema, scope, fact } of work)
    if (
      sites.get(scope)?.has(schema) &&
      (fact.opaqueReference?.changed ||
        (!(scope?.dialect === "draft-07" && typeof schema.$ref === "string") &&
          factAt(schema.if, scope)?.changed))
    ) {
      fact.lostEvaluation = true;
      lost.push(fact);
    }
  for (let index = 0; index < lost.length; index++)
    for (const dependent of lost[index]!.evaluationDependents)
      if (!dependent.lostEvaluation) {
        dependent.lostEvaluation = true;
        lost.push(dependent);
      }
  return {
    references,
    hasChanges: changed.length > 0,
    changed: (schema: object, scope: JsonSchemaScope | undefined) =>
      indexed.get(scope)?.get(schema)?.changed === true,
    lostEvaluation: (schema: object, scope: JsonSchemaScope | undefined) =>
      indexed.get(scope)?.get(schema)?.lostEvaluation === true,
    reduceReference: (schema: object, scope: JsonSchemaScope | undefined) =>
      indexed.get(scope)?.get(schema)?.opaqueReference?.changed === true,
  };
};

const normalizeAdvertisedSchema = (
  value: unknown,
  context?: ReturnType<typeof normalizationContext>,
  inherited?: JsonSchemaScope,
): SchemaNormalization => {
  if (!isObject(value)) return { schema: value, changed: false };
  const owner = context ?? normalizationContext(value);
  const scope = owner.references.enter(
    value,
    context === undefined ? owner.references.rootScope : inherited,
  );
  const normalize = (child: unknown) =>
    normalizeAdvertisedSchema(child, owner, scope);
  const node: Record<string, unknown> = { ...value };
  const changed = owner.changed(value, scope);
  const normalizeMap = (map: Readonly<Record<string, unknown>>) =>
    Object.fromEntries(
      Object.entries(map).map(([name, child]) => [
        name,
        normalize(child).schema,
      ]),
    );

  for (const [key, child] of Object.entries(value)) {
    if (schemaMaps.has(key) && isObject(child)) {
      node[key] = normalizeMap(child);
    } else if (
      schemaArrays.has(key) &&
      key !== "anyOf" &&
      key !== "oneOf" &&
      Array.isArray(child)
    ) {
      node[key] = child.map(normalize).map((result) => result.schema);
    } else if (
      schemaChildren.has(key) &&
      key !== "not" &&
      key !== "if" &&
      key !== "then" &&
      key !== "else"
    ) {
      const results = Array.isArray(child)
        ? child.map(normalize)
        : [normalize(child)];
      const nestedChanged = results.some((result) => result.changed);
      if (
        key === "contains" &&
        nestedChanged &&
        value.maxContains !== undefined
      ) {
        delete node.maxContains;
        node.contains = results[0]?.schema;
      } else {
        node[key] = Array.isArray(child)
          ? results.map((result) => result.schema)
          : results[0]?.schema;
      }
    }
  }

  if (typeof node.pattern === "string") {
    const projected = projectPortablePattern(node.pattern);
    if (projected.kind === "unexpressible") delete node.pattern;
    else node.pattern = projected.pattern;
  }

  const negated = Object.hasOwn(value, "not")
    ? normalize(value.not)
    : undefined;
  if (negated?.changed) {
    delete node.not;
  } else if (negated !== undefined) {
    node.not = negated.schema;
  }

  const conditional = Object.hasOwn(value, "if")
    ? normalize(value.if)
    : undefined;
  const thenBranch = Object.hasOwn(value, "then")
    ? normalize(value.then)
    : undefined;
  const elseBranch = Object.hasOwn(value, "else")
    ? normalize(value.else)
    : undefined;
  if (conditional?.changed) {
    delete node.if;
    delete node.then;
    delete node.else;
  } else {
    if (conditional !== undefined) node.if = conditional.schema;
    if (thenBranch !== undefined) {
      node.then = thenBranch.schema;
    }
    if (elseBranch !== undefined) {
      node.else = elseBranch.schema;
    }
  }

  for (const combinator of ["anyOf", "oneOf"] as const) {
    const branches = value[combinator];
    if (!Array.isArray(branches)) continue;
    const normalized = branches.map(normalize);
    const schemas = normalized.map((result) => result.schema);
    const branchesChanged = normalized.some((result) => result.changed);
    if (combinator === "oneOf" && branchesChanged) {
      delete node.oneOf;
      if (Array.isArray(node.anyOf)) {
        const existingAllOf = Array.isArray(node.allOf) ? node.allOf : [];
        node.allOf = [...existingAllOf, { anyOf: schemas }];
      } else {
        node.anyOf = schemas;
      }
      continue;
    }
    node[combinator] = schemas;
  }

  if (owner.lostEvaluation(value, scope)) {
    delete node.unevaluatedProperties;
    delete node.unevaluatedItems;
  }
  if (owner.reduceReference(value, scope)) {
    if (scope?.dialect === "draft-07") {
      for (const key of Object.keys(node))
        if (!DRAFT07_REDUCED_REFERENCE_KEYS.has(key)) delete node[key];
    } else {
      delete node.$ref;
      delete node.$dynamicRef;
      delete node.$recursiveRef;
    }
    node.description = [
      node.description,
      "This referenced schema is advertised in reduced form; the server validates the complete canonical value.",
    ]
      .filter((text) => typeof text === "string")
      .join(" ");
  }
  return { schema: node, changed };
};

export const presentOutputJsonSchema = (
  root: Record<string, unknown>,
): Record<string, unknown> => {
  let widened = false;
  let rewritten = false;
  for (const { pattern } of advertisedSchemaPatterns(root)) {
    const projection = projectPortablePattern(pattern);
    if (projection.kind !== "exact") widened = true;
    else if (projection.pattern !== pattern) rewritten = true;
  }
  if (widened)
    return normalizeAdvertisedSchema(root).schema as Record<string, unknown>;
  if (hasNonSubschemaReference(root)) {
    const context = normalizationContext(root);
    if (context.hasChanges)
      return normalizeAdvertisedSchema(
        root,
        context,
        context.references.rootScope,
      ).schema as Record<string, unknown>;
  }
  return rewritten
    ? (replaceExactPatterns(root) as Record<string, unknown>)
    : root;
};

const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/u;

const stepArrayEntry = (
  container: readonly unknown[],
  path: readonly string[],
  index: number,
):
  | { readonly kind: "next"; readonly value: unknown }
  | { readonly kind: "outside" | "missing" } => {
  if (index + 1 >= path.length) return { kind: "outside" };
  const entry = path[index + 1]!;
  if (!ARRAY_INDEX.test(entry) || !Object.hasOwn(container, entry))
    return { kind: "missing" };
  return { kind: "next", value: container[Number(entry)] };
};

const pointsOutsideSubschemasIn = (
  root: unknown,
  path: readonly string[],
): boolean => {
  let current: unknown = root;
  let index = 0;
  while (index < path.length) {
    if (!isObject(current)) return false;
    const keyword = path[index]!;
    if (!Object.hasOwn(current, keyword)) return false;
    const container = current[keyword];
    if (schemaMaps.has(keyword)) {
      if (!isObject(container) || index + 1 >= path.length) return true;
      const entry = path[index + 1]!;
      if (!Object.hasOwn(container, entry)) return false;
      current = container[entry];
      index += 2;
      continue;
    }
    if (schemaArrays.has(keyword)) {
      if (!Array.isArray(container)) return true;
      const stepped = stepArrayEntry(container, path, index);
      if (stepped.kind !== "next") return stepped.kind === "outside";
      current = stepped.value;
      index += 2;
      continue;
    }
    if (schemaChildren.has(keyword)) {
      if (!Array.isArray(container)) {
        current = container;
        index += 1;
        continue;
      }
      const stepped = stepArrayEntry(container, path, index);
      if (stepped.kind !== "next") return stepped.kind === "outside";
      current = stepped.value;
      index += 2;
      continue;
    }
    return true;
  }
  return false;
};

const targetPointsOutsideSubschemas = (
  scope: JsonSchemaScope,
  path: readonly string[],
): boolean => {
  if (pointsOutsideSubschemasIn(scope.root, path)) return true;
  for (
    let current: JsonSchemaScope | undefined = scope;
    current !== undefined;
    current = current.parent
  ) {
    const parent = current.parent;
    if (parent === undefined) break;
    if (
      current.parentPath === undefined ||
      pointsOutsideSubschemasIn(parent.root, current.parentPath)
    )
      return true;
  }
  return false;
};

const pointsOutsideRootSubschemas = (
  root: Record<string, unknown>,
  reference: string,
): boolean => {
  if (!reference.startsWith("#/")) return false;
  let fragment: string;
  try {
    fragment = decodeURIComponent(reference.slice(1));
  } catch {
    return false;
  }
  if (jsonPointerSyntaxProblem(fragment) !== null) return false;
  return pointsOutsideSubschemasIn(root, jsonPointerTokens(fragment));
};

const hasNonSubschemaReference = (root: Record<string, unknown>): boolean => {
  const pending: unknown[] = [root];
  const visited = new WeakSet<object>();
  const refs: string[] = [];
  let hasId = false;
  while (pending.length > 0) {
    const value = pending.pop();
    if (!isObject(value) || visited.has(value)) continue;
    visited.add(value);
    if (typeof value.$id === "string") hasId = true;
    if (typeof value.$ref === "string") refs.push(value.$ref);
    appendAll(pending, schemaSubschemas(value, { includeDefinitions: true }));
  }
  if (refs.length === 0) return false;
  if (!hasId && refs.every((ref) => ref.startsWith("#/")))
    return refs.some((ref) => pointsOutsideRootSubschemas(root, ref));
  const references = new JsonSchemaReferences(root);
  for (const { target } of references.references()) {
    if (target.kind !== "target") continue;
    if (targetPointsOutsideSubschemas(target.scope, target.path)) return true;
  }
  return false;
};

const replaceExactPatterns = (schema: unknown): unknown => {
  if (!isObject(schema)) return schema;
  const rebuilt = mapSchemaChildren(
    schema as Record<string, unknown>,
    replaceExactPatterns,
  );
  if (typeof rebuilt.pattern !== "string") return rebuilt;
  const projection = projectPortablePattern(rebuilt.pattern);
  if (projection.kind !== "exact" || projection.pattern === rebuilt.pattern)
    return rebuilt;
  return { ...rebuilt, pattern: projection.pattern };
};
