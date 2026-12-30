import { isDeepStrictEqual } from "node:util";
import { appendAll } from "../domain/appendAll.js";
import { Budget } from "../domain/budget.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  JsonSchemaReferences,
  type JsonSchemaScope,
} from "./jsonSchemaReferences.js";
import {
  mapSchemaChildren,
  schemaArrays,
  schemaChildren,
  schemaMaps,
  schemaPointerSteps,
} from "./jsonSchemaKeywords.js";

const annotationKeys = new Set(["description", "examples", "default", "title"]);

const definitionKeys = new Set(["$defs", "definitions"]);
const resourceMetadataKeys = new Set(["$id", "$anchor", "$schema"]);
const jsonValueTypes = [
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "string",
];
export const jsonValueSchema = () => ({ type: [...jsonValueTypes], items: {} });
const EMPTY_SCHEMA_JSON = JSON.stringify(jsonValueSchema());

const utf8ByteLength = (text: string): number => {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) >= 0x80) return Buffer.byteLength(text, "utf8");
  }
  return len;
};

const enumValueTypes = (values: readonly unknown[]): readonly string[] => [
  ...new Set(
    values.map((value) => {
      if (value === null) return "null";
      if (Array.isArray(value)) return "array";
      if (typeof value === "object") return "object";
      return typeof value;
    }),
  ),
];

export const isSchemaObject = isRecord;

export const serializedBytes = (value: unknown): number =>
  utf8ByteLength(JSON.stringify(value));

export const schemaDepth = (value: unknown, depth = 0): number => {
  if (Array.isArray(value)) {
    let max = depth;
    for (let i = 0; i < value.length; i++) {
      const childDepth = schemaDepth(value[i], depth + 1);
      if (childDepth > max) max = childDepth;
    }
    return max;
  }
  if (!isSchemaObject(value)) return depth;
  let max = depth;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const childDepth = schemaDepth(value[key], depth + 1);
    if (childDepth > max) max = childDepth;
  }
  return max;
};

export const COMPACT_SCHEMA_MAX_DEPTH = 10;

type SchemaPosition = "schema" | "map" | "data";
type ObjectEmitMode = "normal" | "root" | "siblings" | "root-siblings";

export interface InlineWithinBudgetOptions {
  readonly stripAnnotations?: boolean;
  readonly references?: JsonSchemaReferences;
}

const childSchemaPosition = (
  key: string,
  position: SchemaPosition,
): SchemaPosition => {
  if (position === "map") return "schema";
  if (position !== "schema") return "data";
  if (schemaMaps.has(key)) return "map";
  return schemaArrays.has(key) || schemaChildren.has(key) ? "schema" : "data";
};

class BudgetedSchemaSerializer {
  readonly chunks: string[] = [];
  private readonly active = new Map<JsonSchemaScope, Set<string>>();

  constructor(
    private readonly budget: Budget,
    private readonly references: JsonSchemaReferences,
    private readonly strip: boolean,
  ) {}

  private emitAscii(text: string): boolean {
    if (!this.budget.tryCharge(text.length)) return false;
    this.chunks.push(text);
    return true;
  }

  private emitText(text: string): boolean {
    if (!this.budget.tryCharge(utf8ByteLength(text))) return false;
    this.chunks.push(text);
    return true;
  }

  private isStrippedAnnotation(key: string, isRoot: boolean): boolean {
    return (
      this.strip &&
      annotationKeys.has(key) &&
      !(isRoot && key === "description")
    );
  }

  private isSkippedKey(
    key: string,
    position: SchemaPosition,
    mode: ObjectEmitMode,
  ): boolean {
    if (position !== "schema") return false;
    if ((mode === "siblings" || mode === "root-siblings") && key === "$ref")
      return true;
    if (definitionKeys.has(key) || resourceMetadataKeys.has(key)) return true;
    const isRoot = mode === "root" || mode === "root-siblings";
    return this.isStrippedAnnotation(key, isRoot);
  }

  private hasSchemaField(
    value: Record<string, unknown>,
    isRoot: boolean,
    mode: "all" | "siblings",
  ): boolean {
    for (const key in value) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
      if (
        mode === "siblings" &&
        (key === "$ref" || resourceMetadataKeys.has(key))
      )
        continue;
      if (!this.isStrippedAnnotation(key, isRoot)) return true;
    }
    return false;
  }

  private isStrippedTarget(
    scope: JsonSchemaScope,
    path: readonly string[],
  ): boolean {
    const steps = schemaPointerSteps(path);
    const last = steps[steps.length - 1];
    return (
      last?.kind === "value" &&
      annotationKeys.has(last.keyword) &&
      !(
        last.keyword === "description" &&
        steps.length === 1 &&
        scope === this.references.rootScope
      )
    );
  }

  visit(
    value: unknown,
    position: SchemaPosition,
    scope: JsonSchemaScope | undefined,
    isRoot: boolean,
  ): boolean {
    if (Array.isArray(value)) {
      if (!this.emitAscii("[")) return false;
      for (let i = 0; i < value.length; i++) {
        if (i > 0 && !this.emitAscii(",")) return false;
        if (!this.visit(value[i], position, scope, false)) return false;
      }
      return this.emitAscii("]");
    }
    if (isSchemaObject(value)) {
      return position === "schema"
        ? this.visitSchemaObject(value, scope, isRoot)
        : this.visitObject(value, position, scope, "normal");
    }
    const serialized = JSON.stringify(value);
    return this.emitText(serialized === undefined ? "null" : serialized);
  }

  private visitSchemaObject(
    value: Record<string, unknown>,
    scope: JsonSchemaScope | undefined,
    isRoot: boolean,
  ): boolean {
    const currentScope = this.references.enter(value, scope);
    if (
      currentScope === undefined ||
      currentScope.dialect !== this.references.rootScope.dialect ||
      Object.hasOwn(value, "$dynamicRef") ||
      Object.hasOwn(value, "$recursiveRef") ||
      Object.hasOwn(value, "$dynamicAnchor") ||
      Object.hasOwn(value, "$recursiveAnchor")
    ) {
      return false;
    }
    if (!this.hasSchemaField(value, isRoot, "all"))
      return this.emitAscii(EMPTY_SCHEMA_JSON);
    if (Object.hasOwn(value, "$ref") && typeof value.$ref === "string")
      return this.visitReference(value, value.$ref, currentScope, isRoot);
    return this.visitObject(
      value,
      "schema",
      currentScope,
      isRoot ? "root" : "normal",
    );
  }

  private visitReference(
    value: Record<string, unknown>,
    ref: string,
    currentScope: JsonSchemaScope,
    isRoot: boolean,
  ): boolean {
    let scopeRefs = this.active.get(currentScope);
    if (scopeRefs?.has(ref)) return false;
    const target = this.references.resolve(currentScope, ref);
    if (target.kind !== "target") return false;
    const targetScope = target.scope;
    if (this.strip && this.isStrippedTarget(targetScope, target.path)) {
      return false;
    }
    const siblings = this.hasSchemaField(value, isRoot, "siblings");
    if (currentScope.dialect === "draft-07" && siblings) return false;
    if (scopeRefs === undefined) {
      scopeRefs = new Set();
      this.active.set(currentScope, scopeRefs);
    }
    scopeRefs.add(ref);
    const ok = !siblings
      ? this.visit(target.value, "schema", targetScope, false)
      : this.emitAscii('{"allOf":[') &&
        this.visit(target.value, "schema", targetScope, false) &&
        this.emitAscii(",") &&
        this.visitObject(
          value,
          "schema",
          currentScope,
          isRoot ? "root-siblings" : "siblings",
        ) &&
        this.emitAscii("]}");
    scopeRefs.delete(ref);
    return ok;
  }

  private visitObject(
    value: Record<string, unknown>,
    position: SchemaPosition,
    scope: JsonSchemaScope | undefined,
    mode: ObjectEmitMode,
  ): boolean {
    if (!this.emitAscii("{")) return false;
    let first = true;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const child = value[key];
      if (child === undefined) continue;
      if (this.isSkippedKey(key, position, mode)) continue;
      if (!first && !this.emitAscii(",")) return false;
      first = false;
      if (!this.emitText(JSON.stringify(key)) || !this.emitAscii(":"))
        return false;
      if (
        position === "schema" &&
        key === "not" &&
        isSchemaObject(child) &&
        !this.hasSchemaField(child, false, "all")
      ) {
        if (!this.emitAscii("{}")) return false;
        continue;
      }
      const childPosition = childSchemaPosition(key, position);
      if (!this.visit(child, childPosition, scope, false)) return false;
    }
    return this.emitAscii("}");
  }
}

const depthPlaceholder = (
  node: Record<string, unknown>,
  depth: number,
): Record<string, unknown> | undefined => {
  const rawType = node.type;
  const types =
    typeof rawType === "string"
      ? [rawType]
      : Array.isArray(rawType)
        ? rawType.filter((type): type is string => typeof type === "string")
        : [];
  const deep = depth > COMPACT_SCHEMA_MAX_DEPTH - 3;
  const arrayBranch = deep
    ? { type: "array", items: {} }
    : { type: "array", items: jsonValueSchema() };
  let placeholder: Record<string, unknown> | undefined;
  if (types.length === 1)
    placeholder = types[0] === "array" ? arrayBranch : { type: types[0] };
  else if (types.length > 1 && !deep)
    placeholder = {
      anyOf: types.map((type) => (type === "array" ? arrayBranch : { type })),
    };
  else if (types.length === 0) {
    placeholder = {};
  }
  return placeholder !== undefined &&
    depth + schemaDepth(placeholder) <= COMPACT_SCHEMA_MAX_DEPTH
    ? placeholder
    : undefined;
};

export const pruneSchemaBeyondDepth = (
  schema: Record<string, unknown>,
): Record<string, unknown> | undefined => {
  let unsafe = false;
  const prune = (
    node: unknown,
    depth: number,
    unsafeContext: boolean,
  ): unknown => {
    if (!isSchemaObject(node)) return node;
    if (depth + schemaDepth(node) <= COMPACT_SCHEMA_MAX_DEPTH) return node;
    if (unsafeContext) {
      unsafe = true;
      return node;
    }
    if (depth >= COMPACT_SCHEMA_MAX_DEPTH - 3) {
      const placeholder = depthPlaceholder(node, depth);
      if (placeholder !== undefined) return placeholder;
    }
    const mapped = mapSchemaChildren(node, (child, keyword) =>
      prune(
        child,
        depth + (schemaChildren.has(keyword) ? 1 : 2),
        unsafeContext || keyword === "not" || keyword === "oneOf",
      ),
    );
    if (unsafe) return node;
    if (depth + schemaDepth(mapped) <= COMPACT_SCHEMA_MAX_DEPTH) return mapped;
    const placeholder = depthPlaceholder(node, depth);
    if (placeholder !== undefined) return placeholder;
    unsafe = true;
    return node;
  };
  const pruned = prune(schema, 0, false);
  return unsafe ? undefined : (pruned as Record<string, unknown>);
};

export const inlineWithinBudget = (
  root: Record<string, unknown>,
  budgetBytes: number,
  options?: InlineWithinBudgetOptions,
): Record<string, unknown> | undefined => {
  const limit = Number.isSafeInteger(budgetBytes)
    ? budgetBytes
    : budgetBytes > 0
      ? Number.MAX_SAFE_INTEGER
      : -1;
  if (limit < 0) return undefined;
  const references = options?.references ?? new JsonSchemaReferences(root);
  const identity: Record<string, unknown> = {};
  let hasIdentity = false;
  for (const key of resourceMetadataKeys) {
    if (Object.hasOwn(root, key) && root[key] !== undefined) {
      identity[key] = root[key];
      hasIdentity = true;
    }
  }
  const identityBytes = hasIdentity ? serializedBytes(identity) - 2 : 0;
  const budget = new Budget(limit);
  if (!budget.tryCharge(identityBytes)) return undefined;
  const serializer = new BudgetedSchemaSerializer(
    budget,
    references,
    options?.stripAnnotations === true,
  );
  if (!serializer.visit(root, "schema", references.rootScope, true))
    return undefined;
  const expanded: unknown = JSON.parse(serializer.chunks.join(""));
  if (!isSchemaObject(expanded)) return undefined;
  if (!hasIdentity) return expanded;
  const schema = { ...identity, ...expanded };
  return serializedBytes(schema) <= budgetBytes ? schema : undefined;
};

export const schemaChoices = (
  schema: unknown,
): readonly unknown[] | undefined => {
  if (!isSchemaObject(schema)) return undefined;
  if (Object.hasOwn(schema, "const")) return [schema.const];
  return Array.isArray(schema.enum) ? schema.enum : undefined;
};

const intersectChoices = (
  left: readonly unknown[] | undefined,
  right: readonly unknown[] | undefined,
): readonly unknown[] | undefined => {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const allowed = new Set(right);
  return left.filter(
    (value) =>
      allowed.has(value) ||
      (typeof value === "object" &&
        value !== null &&
        right.some((option) => isDeepStrictEqual(value, option))),
  );
};

export const resolveScopedSchema = (
  value: unknown,
  references: JsonSchemaReferences,
  rootScope: JsonSchemaScope,
):
  | {
      readonly value: unknown;
      readonly scope: JsonSchemaScope;
      readonly siblingChoices: readonly unknown[] | undefined;
    }
  | undefined => {
  let siblingChoices: readonly unknown[] | undefined;
  let resolved = value;
  let scope: JsonSchemaScope | undefined = rootScope;
  const active = new Set<object>();
  while (isSchemaObject(resolved)) {
    if (active.has(resolved)) return undefined;
    scope = references.enter(resolved, scope);
    if (scope === undefined) return undefined;
    if (typeof resolved.$ref !== "string") break;
    if (scope.dialect === "draft-2020-12")
      siblingChoices = intersectChoices(
        siblingChoices,
        schemaChoices(resolved),
      );
    active.add(resolved);
    const target = references.resolve(scope, resolved.$ref);
    if (target.kind !== "target") return undefined;
    resolved = target.value;
    scope = target.scope;
  }
  return { value: resolved, scope, siblingChoices };
};

const collectAlternatives = <Item>(
  observe: (
    schema: Record<string, unknown>,
    scope: JsonSchemaScope,
  ) => readonly Item[] | undefined | null,
  combine: (items: Item[]) => readonly Item[] = (items) => items,
) => {
  const collect = (
    value: unknown,
    references: JsonSchemaReferences,
    inherited: JsonSchemaScope,
    active = new Set<object>(),
  ): readonly Item[] | undefined => {
    const resolved = resolveScopedSchema(value, references, inherited);
    if (
      resolved === undefined ||
      !isSchemaObject(resolved.value) ||
      active.has(resolved.value)
    )
      return undefined;
    const { value: schema, scope } = resolved;
    const observed = observe(schema, scope);
    if (observed !== null) return observed;
    const alternatives = Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : [];
    if (alternatives.length === 0) return undefined;
    active.add(schema);
    const nested = alternatives.map((branch) =>
      collect(branch, references, scope, active),
    );
    active.delete(schema);
    return nested.some((items) => items === undefined)
      ? undefined
      : combine(nested.flatMap((items) => items ?? []));
  };
  return collect;
};

const detectedTypes = collectAlternatives<string>(
  (schema) => {
    if (typeof schema.type === "string") return [schema.type];
    if (
      Array.isArray(schema.type) &&
      schema.type.every((type) => typeof type === "string")
    )
      return schema.type;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const enumTypes = enumValueTypes(schema.enum);
      if (enumTypes.every((type) => jsonValueTypes.includes(type)))
        return enumTypes;
    }
    return null;
  },
  (types) => [...new Set(types)],
);

interface ScopedSchema {
  readonly schema: Record<string, unknown>;
  readonly scope: JsonSchemaScope;
}

const arrayItemAlternatives = collectAlternatives<ScopedSchema>(
  (schema, scope) => {
    const types =
      typeof schema.type === "string"
        ? [schema.type]
        : Array.isArray(schema.type)
          ? schema.type
          : undefined;
    if (types === undefined) return null;
    if (!types.includes("array")) return [];
    return isSchemaObject(schema.items) && schema.prefixItems === undefined
      ? [{ schema: schema.items, scope }]
      : undefined;
  },
);

const REDUCED_ITEM_MAX_DEPTH = 3;

const typedAlternatives = (types: readonly string[]): Record<string, unknown> =>
  types.length === 1
    ? { type: types[0] }
    : { anyOf: types.map((type) => ({ type })) };

const reducedItemSchema = (
  alternatives: readonly ScopedSchema[] | undefined,
  references: JsonSchemaReferences,
  depth = 1,
): Record<string, unknown> => {
  if (
    alternatives === undefined ||
    alternatives.length === 0 ||
    depth > REDUCED_ITEM_MAX_DEPTH
  )
    return {};
  const types: string[] = [];
  for (const { schema, scope } of alternatives) {
    const detected = detectedTypes(schema, references, scope);
    if (detected === undefined || detected.length === 0) return {};
    appendAll(types, detected);
  }
  const unique = [...new Set(types)];
  if (!unique.includes("array")) return typedAlternatives(unique);
  if (unique.length > 1) return {};
  const nested: ScopedSchema[] = [];
  for (const { schema, scope } of alternatives) {
    const items = arrayItemAlternatives(schema, references, scope);
    if (items === undefined) return { type: "array", items: {} };
    appendAll(nested, items);
  }
  return {
    type: "array",
    items: reducedItemSchema(nested, references, depth + 1),
  };
};

const reducedPropertyTypes = (
  value: unknown,
  references: JsonSchemaReferences,
  rootScope: JsonSchemaScope,
): Record<string, unknown> => {
  const types = detectedTypes(value, references, rootScope);
  if (types === undefined || types.length === 0) return {};
  if (!types.includes("array")) return typedAlternatives(types);
  const array = {
    type: "array",
    items: reducedItemSchema(
      arrayItemAlternatives(value, references, rootScope),
      references,
    ),
  };
  return types.length === 1
    ? array
    : {
        anyOf: types.map((type) => (type === "array" ? array : { type })),
      };
};

export const summarizeUnionProperty = (
  value: unknown,
  references: JsonSchemaReferences,
  scope: JsonSchemaScope,
): unknown => {
  if (!isSchemaObject(value)) return value;
  const target = resolveScopedSchema(value, references, scope);
  if (target === undefined) return undefined;
  const resolved = target.value;
  if (resolved === false) return false;
  const choices = intersectChoices(
    target.siblingChoices,
    schemaChoices(resolved),
  );
  const type =
    isSchemaObject(resolved) && resolved.type !== undefined
      ? resolved.type
      : references.enter(value, scope)?.dialect === "draft-2020-12"
        ? value.type
        : undefined;
  const description = isSchemaObject(resolved)
    ? (resolved.description ?? value.description)
    : value.description;
  const shape =
    isSchemaObject(resolved) && resolved.type === "array"
      ? reducedPropertyTypes(resolved, references, target.scope)
      : { type };
  return {
    ...shape,
    description,
    ...(choices?.length ? { enum: choices } : {}),
  };
};

export const resolveRootProperty = (
  value: unknown,
  references: JsonSchemaReferences,
): unknown =>
  resolveScopedSchema(value, references, references.rootScope)?.value;

const SCALAR_RULE_KEYS = [
  "enum",
  "const",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
] as const;
const SCALAR_TYPES: ReadonlySet<string> = new Set([
  "string",
  "integer",
  "number",
  "boolean",
]);

const onlyScalarRules = (schema: unknown): schema is Record<string, unknown> =>
  isSchemaObject(schema) &&
  Object.keys(schema).every((key) =>
    (SCALAR_RULE_KEYS as readonly string[]).includes(key),
  );

const literalUnionValues = (
  schema: Record<string, unknown>,
  references: JsonSchemaReferences,
  rootScope: JsonSchemaScope,
): readonly unknown[] | undefined => {
  if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0)
    return undefined;
  const values: unknown[] = [];
  const types = new Set<unknown>();
  for (const member of schema.anyOf) {
    const resolved = resolveScopedSchema(member, references, rootScope)?.value;
    if (!isSchemaObject(resolved)) return undefined;
    types.add(resolved.type);
    const choices = schemaChoices(resolved);
    if (choices === undefined) return undefined;
    appendAll(values, choices);
  }
  const [type] = types;
  return types.size === 1 && typeof type === "string" && SCALAR_TYPES.has(type)
    ? values
    : undefined;
};

const scalarRules = (
  value: unknown,
  references: JsonSchemaReferences,
  rootScope: JsonSchemaScope,
): Record<string, unknown> => {
  const resolvedTarget = resolveScopedSchema(value, references, rootScope);
  if (resolvedTarget === undefined || !isSchemaObject(resolvedTarget.value))
    return {};
  const { value: resolved, scope } = resolvedTarget;
  const literals = literalUnionValues(resolved, references, scope);
  if (literals !== undefined) return { enum: literals };
  if (typeof resolved.type !== "string" || !SCALAR_TYPES.has(resolved.type))
    return {};
  const rules: Record<string, unknown> = {};
  for (const key of SCALAR_RULE_KEYS)
    if (Object.hasOwn(resolved, key)) rules[key] = resolved[key];
  if (Array.isArray(resolved.allOf)) {
    const members = resolved.allOf.filter(onlyScalarRules);
    if (members.length > 0) rules.allOf = members;
  }
  return rules;
};

const propertyDependencies = (value: unknown) => {
  if (!isSchemaObject(value)) return undefined;
  const entries = Object.entries(value).filter(([, dependency]) =>
    Array.isArray(dependency),
  );
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

export const reduceToShallowProperties = (
  schema: Record<string, unknown>,
  reducedAnnotation: string,
  references: JsonSchemaReferences = new JsonSchemaReferences(schema),
  {
    keepScalarRules = true,
    keepDescription = () => true,
    scope: rootScope = references.rootScope,
  }: {
    readonly keepScalarRules?: boolean;
    readonly keepDescription?: (name: string, property: unknown) => boolean;
    readonly scope?: JsonSchemaScope;
  } = {},
): Record<string, unknown> => {
  const properties = isSchemaObject(schema.properties) ? schema.properties : {};
  const description = [
    typeof schema.description === "string" ? schema.description : undefined,
    reducedAnnotation,
  ]
    .filter((text) => text !== undefined)
    .join(" ");
  const shallow = Object.fromEntries(
    Object.entries(properties).map(([name, value]) => {
      const description =
        isSchemaObject(value) &&
        typeof value.description === "string" &&
        keepDescription(name, value)
          ? { description: value.description }
          : {};
      return [
        name,
        {
          ...reducedPropertyTypes(value, references, rootScope),
          ...(keepScalarRules ? scalarRules(value, references, rootScope) : {}),
          ...description,
        },
      ];
    }),
  );
  return {
    ...(typeof schema.$schema === "string" ? { $schema: schema.$schema } : {}),
    type: "object",
    description,
    properties: shallow,
    ...(Array.isArray(schema.required)
      ? { required: [...schema.required] }
      : {}),
    ...(typeof schema.minProperties === "number"
      ? { minProperties: schema.minProperties }
      : {}),
    ...(schema.additionalProperties === false &&
    !(
      isSchemaObject(schema.patternProperties) &&
      Object.keys(schema.patternProperties).length > 0
    )
      ? { additionalProperties: false }
      : {}),
    ...Object.fromEntries(
      ["dependentRequired", "dependencies"].flatMap((key) => {
        const dependencies = propertyDependencies(schema[key]);
        return dependencies === undefined ? [] : [[key, dependencies]];
      }),
    ),
  };
};
