import {
  JsonSchemaReferences,
  type JsonSchemaScope,
} from "./jsonSchemaReferences.js";
import { isDeepStrictEqual } from "node:util";

import { hasAdvertisedInputDialectViolation } from "./advertisedDialect.js";
import { summarizeUnionProperty } from "./compactJsonSchema.js";
import type { SchemaAnnotations } from "../domain/schemaAnnotations.js";
import { isRecord as isObject } from "../kernel/isRecord.js";
import { setJsonProperty } from "../kernel/setJsonProperty.js";
import {
  schemaArrays,
  schemaChildren,
  schemaMaps,
  schemaPointerSteps,
  schemaSubschemas,
} from "./jsonSchemaKeywords.js";

export type PropertyDescriber = (
  property: string,
  schema: Readonly<Record<string, unknown>>,
) => string | undefined;

const referencedDescription = (
  references: JsonSchemaReferences,
  schema: Readonly<Record<string, unknown>>,
  inherited: JsonSchemaScope | undefined,
): string | undefined => {
  let value: unknown = schema;
  let scope = inherited;
  const active = new Set<object>();
  while (isObject(value)) {
    scope = references.enter(value, scope);
    if (
      typeof value.description === "string" &&
      (typeof value.$ref !== "string" || scope?.dialect !== "draft-07")
    )
      return value.description;
    if (typeof value.$ref !== "string" || active.has(value)) return undefined;
    active.add(value);
    const target = references.resolve(scope, value.$ref);
    if (target.kind !== "target") return undefined;
    value = target.value;
    scope = target.scope;
  }
  return undefined;
};

const describeSchema = (
  root: unknown,
  references: JsonSchemaReferences,
  describeProperty: PropertyDescriber,
): unknown => {
  const visit = (
    schema: unknown,
    inherited: JsonSchemaScope | undefined,
    propertyDescription?: string,
  ): unknown => {
    if (!isObject(schema)) return schema;
    const scope = references.enter(schema, inherited);
    const described = Object.fromEntries(
      Object.entries(schema).map(([key, value]) => {
        if (schemaMaps.has(key) && isObject(value))
          return [
            key,
            Object.fromEntries(
              Object.entries(value).map(([name, child]) => {
                const description =
                  key === "properties" && isObject(child)
                    ? (referencedDescription(references, child, scope) ??
                      describeProperty(name, child))
                    : undefined;
                return [name, visit(child, scope, description)];
              }),
            ),
          ];
        if (
          Array.isArray(value) &&
          (schemaArrays.has(key) || schemaChildren.has(key))
        )
          return [key, value.map((child) => visit(child, scope))];
        if (schemaChildren.has(key)) return [key, visit(value, scope)];
        return [key, value];
      }),
    );
    return propertyDescription === undefined
      ? described
      : { ...described, description: propertyDescription };
  };
  return visit(root, references.rootScope);
};

const ownsScope = (schema: Readonly<Record<string, unknown>>): boolean =>
  [
    "$id",
    "$schema",
    "$anchor",
    "$dynamicAnchor",
    "$recursiveAnchor",
    "$dynamicRef",
    "$recursiveRef",
  ].some((key) => Object.hasOwn(schema, key));

const containsScope = (value: unknown): boolean =>
  isObject(value) &&
  (ownsScope(value) ||
    schemaSubschemas(value, { includeDefinitions: true }).some(containsScope));

type ObjectBranch = Readonly<Record<string, unknown>> & {
  readonly type: "object";
  readonly properties: Readonly<Record<string, unknown>>;
};
const isObjectBranch = (value: unknown): value is ObjectBranch =>
  isObject(value) && value.type === "object" && isObject(value.properties);
type BranchPurpose = "flatten" | "summarize";

const objectBranch = (
  references: JsonSchemaReferences,
  branch: unknown,
  purpose: BranchPurpose,
): ObjectBranch | undefined => {
  let resolved = branch;
  let targetScope = references.rootScope;
  if (isObject(branch) && typeof branch.$ref === "string") {
    if (Object.keys(branch).length !== 1) return undefined;
    const target = references.resolve(references.rootScope, branch.$ref);
    if (target.kind !== "target") return undefined;
    resolved = target.value;
    targetScope = target.scope;
  }
  if (!isObjectBranch(resolved)) return undefined;
  const scope = references.enter(resolved, targetScope);
  if (scope === undefined) return undefined;
  if (purpose === "flatten") {
    if (scope !== references.rootScope || ownsScope(resolved)) return undefined;
    if (
      resolved !== branch &&
      Object.values(resolved.properties).some(containsScope)
    )
      return undefined;
    return resolved;
  }
  return {
    ...resolved,
    properties: Object.fromEntries(
      Object.entries(resolved.properties).map(([name, value]) => [
        name,
        summarizeUnionProperty(value, references, scope),
      ]),
    ),
  };
};

const rootObjectAlternatives = (
  root: Readonly<Record<string, unknown>>,
  references: JsonSchemaReferences,
  keyword: "anyOf" | "oneOf",
  purpose: BranchPurpose,
) => {
  const alternatives = root[keyword];
  if (!Array.isArray(alternatives) || alternatives.length === 0)
    return undefined;
  const branches = alternatives.map((branch) =>
    objectBranch(references, branch, purpose),
  );
  return branches.every((branch) => branch !== undefined)
    ? branches
    : undefined;
};

const isClosedObjectBranch = (branch: ObjectBranch): boolean =>
  branch.additionalProperties === false &&
  (!isObject(branch.patternProperties) ||
    Object.keys(branch.patternProperties).length === 0);

const requiredProperties = (
  branch: Readonly<Record<string, unknown>>,
): readonly string[] =>
  Array.isArray(branch.required)
    ? branch.required.filter((name) => typeof name === "string")
    : [];

const sharedRequiredProperties = (
  branches: readonly ObjectBranch[],
): readonly string[] => {
  const [first = [], ...others] = branches.map(requiredProperties);
  if (first.length === 0 || others.length === 0) return first;
  const otherSets = others.map((names) => new Set(names));
  return first.filter((name) => otherSets.every((names) => names.has(name)));
};

const inputGroup = (
  branch: ObjectBranch,
  selectorValues: ReadonlyMap<string, string> = new Map(),
): string => {
  const required = requiredProperties(branch);
  const requiredSet = new Set(required);
  const optional = Object.keys(branch.properties)
    .filter((name) => !requiredSet.has(name))
    .map((name) => `[${name}]`);
  return [
    ...required.map((name) => {
      const values = selectorValues.get(name);
      return values === undefined ? name : `${name}=${values}`;
    }),
    ...optional,
  ].join(" + ");
};

const literalValues = (
  branch: ObjectBranch,
  name: string,
): readonly unknown[] | undefined => {
  const schema = branch.properties[name];
  if (!isObject(schema)) return undefined;
  if (Object.hasOwn(schema, "const")) return [schema.const];
  return Array.isArray(schema.enum) ? schema.enum : undefined;
};

const inputGroups = (
  branches: readonly ObjectBranch[],
  required: readonly string[],
): readonly string[] => {
  const groups = new Map<string, [ObjectBranch, ...ObjectBranch[]]>();
  for (const branch of branches) {
    const shape = inputGroup(branch);
    const members = groups.get(shape);
    if (members === undefined) groups.set(shape, [branch]);
    else members.push(branch);
  }
  if (groups.size < 2) return [...groups.keys()];
  const selectors = required.filter((name) =>
    branches.every((branch) => literalValues(branch, name) !== undefined),
  );
  if (selectors.length === 0) return [...groups.keys()];
  return [...groups.values()].map((members) => {
    const values = new Map(
      selectors.map((name) => [
        name,
        [
          ...new Set(
            members.flatMap((branch) =>
              (literalValues(branch, name) ?? []).map((value) =>
                typeof value === "string" ? value : JSON.stringify(value),
              ),
            ),
          ),
        ].join("|"),
      ]),
    );
    return inputGroup(members[0], values);
  });
};

const inputGroupGuidance = (
  branches: readonly ObjectBranch[],
  required: readonly string[],
): string | undefined => {
  const groups = inputGroups(branches, required);
  return groups.length > 1
    ? `Provide a complete input group: ${groups.join("; ")}.`
    : undefined;
};

const shallowUnionTypes = new Set([
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "null",
]);

const shallowUnionProperty = (
  name: string,
  branches: readonly ObjectBranch[],
): Record<string, unknown> | undefined => {
  const types = new Set<string>();
  const descriptions = new Set<unknown>();
  let array: Readonly<Record<string, unknown>> | undefined;
  for (const branch of branches) {
    const { properties } = branch;
    if (!Object.hasOwn(properties, name)) {
      if (!isClosedObjectBranch(branch)) return undefined;
      continue;
    }
    const property = properties[name];
    if (property === false) continue;
    if (
      !isObject(property) ||
      typeof property.type !== "string" ||
      !shallowUnionTypes.has(property.type)
    )
      return undefined;
    if (property.type === "array") {
      if (
        array !== undefined &&
        !isDeepStrictEqual(array.items, property.items)
      )
        return undefined;
      array = property;
    }
    types.add(property.type);
    descriptions.add(property.description);
  }
  const [type] = types;
  if (type === undefined || (types.size === 1 && type === "null"))
    return undefined;
  if (array !== undefined && types.size !== 1) return undefined;
  const [description] = descriptions;
  return {
    type: types.size === 1 ? type : [...types],
    ...(array === undefined ? {} : { items: array.items }),
    ...(descriptions.size === 1 && typeof description === "string"
      ? { description }
      : {}),
  };
};

export const rootUnionSchemaForReduction = (
  root: Record<string, unknown>,
  references: JsonSchemaReferences,
  guidanceBudgetBytes: number,
): Record<string, unknown> => {
  if (root.properties !== undefined || root.additionalProperties === false)
    return root;
  const branches =
    rootObjectAlternatives(root, references, "anyOf", "summarize") ??
    rootObjectAlternatives(root, references, "oneOf", "summarize");
  if (branches === undefined) return root;
  const names = new Set(
    branches.flatMap((branch) => Object.keys(branch.properties)),
  );
  const guidance =
    guidanceBudgetBytes > 0 && names.size > 0
      ? (inputGroupGuidance(branches, sharedRequiredProperties(branches)) ??
        `Declared input parameters are ${[...names].join(", ")}.`)
      : undefined;
  const description =
    guidance !== undefined &&
    Buffer.byteLength(guidance, "utf8") <= guidanceBudgetBytes
      ? [root.description, guidance]
          .filter((text) => typeof text === "string")
          .join(" ")
      : root.description;
  return {
    ...root,
    description,
    properties: Object.fromEntries(
      [...names].flatMap((name) => {
        const property = shallowUnionProperty(name, branches);
        if (property === undefined) return [];
        if (
          property.type === "array" &&
          hasAdvertisedInputDialectViolation(
            {
              type: "object",
              properties: {
                [name]: { type: property.type, items: property.items },
              },
            },
            { skipRootBounds: true },
          )
        )
          return [];
        return [[name, property]];
      }),
    ),
  };
};

const omitNestedDefaults = (
  schema: unknown,
  referencedOwners: ReadonlySet<object>,
): unknown => {
  if (Array.isArray(schema))
    return schema.map((child) => omitNestedDefaults(child, referencedOwners));
  if (!isObject(schema)) return schema;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "default" && !referencedOwners.has(schema)) continue;
    let projected = value;
    if (schemaMaps.has(key) && isObject(value)) {
      const mapped: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value))
        setJsonProperty(
          mapped,
          name,
          omitNestedDefaults(child, referencedOwners),
        );
      projected = mapped;
    } else if (
      (schemaArrays.has(key) && Array.isArray(value)) ||
      schemaChildren.has(key)
    ) {
      projected = omitNestedDefaults(value, referencedOwners);
    }
    setJsonProperty(output, key, projected);
  }
  return output;
};

const referencedDefaultOwners = (
  references: JsonSchemaReferences,
): ReadonlySet<object> => {
  const owners = new Set<object>();
  for (const { target } of references.references()) {
    if (target.kind !== "target") continue;
    const steps = schemaPointerSteps(target.path);
    const last = steps.at(-1);
    if (last?.kind !== "value" || last.keyword !== "default") continue;
    let owner: unknown = target.scope.root;
    for (const key of target.path.slice(0, steps.length - 1)) {
      if (owner === null || typeof owner !== "object") break;
      owner = Reflect.get(owner, key);
    }
    if (isObject(owner)) owners.add(owner);
  }
  return owners;
};

const rootDocumentPath = (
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

const survivesRootUnionFlattening = (
  scope: JsonSchemaScope,
  path: readonly string[],
  rootScope: JsonSchemaScope,
): boolean => {
  const scopePath =
    scope === rootScope ? path : rootDocumentPath(scope, rootScope);
  if (scopePath === undefined || scopePath.length === 0) return false;
  if (
    scopePath[0] === "additionalProperties" ||
    scopePath[0] === "dependencies" ||
    scopePath[0] === "dependentRequired"
  )
    return false;
  if (scopePath[0] === "anyOf" || scopePath[0] === "oneOf") {
    if (
      scope === rootScope ||
      scopePath[2] !== "properties" ||
      scopePath.length < 4
    )
      return false;
    const last = schemaPointerSteps(scopePath.slice(4)).at(-1);
    if (last?.kind === "value" && last.keyword === "default") return false;
  }
  return true;
};

const flattenableRootBranches = (
  root: Record<string, unknown>,
  references: JsonSchemaReferences,
) => {
  if (root.properties !== undefined) return undefined;
  if (Array.isArray(root.anyOf) && Array.isArray(root.oneOf)) return undefined;
  const branches = rootObjectAlternatives(
    root,
    references,
    Array.isArray(root.anyOf) ? "anyOf" : "oneOf",
    "flatten",
  );
  if (branches === undefined || !branches.every(isClosedObjectBranch))
    return undefined;
  for (const { scope, target } of references.references()) {
    if (target.kind === "unresolved") {
      if (target.reason === "dynamic" || scope === references.rootScope)
        return undefined;
    } else if (
      !survivesRootUnionFlattening(
        target.scope,
        target.kind === "anchor" ? [] : target.path,
        references.rootScope,
      )
    )
      return undefined;
  }
  return branches;
};

const flattenRootObjectUnion = (
  root: Record<string, unknown>,
  references: JsonSchemaReferences,
  branches: readonly ObjectBranch[],
): Record<string, unknown> => {
  const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = root;
  const variants = new Map<string, unknown[]>();
  for (const branch of branches)
    for (const [name, schema] of Object.entries(branch.properties)) {
      const known = variants.get(name) ?? [];
      if (!known.some((seen) => isDeepStrictEqual(seen, schema)))
        known.push(schema);
      variants.set(name, known);
    }
  const required = sharedRequiredProperties(branches);
  const referencedOwners = referencedDefaultOwners(references);
  for (const [name, schemas] of variants) {
    const properties = branches.map((branch) => branch.properties[name]);
    const ownedByEveryGroup = properties.every(isObject);
    const defaults = properties.map((property) =>
      isObject(property) ? property.default : undefined,
    );
    if (
      defaults.every(
        (value) => value !== undefined && isDeepStrictEqual(value, defaults[0]),
      )
    )
      continue;
    const withoutDefaults: unknown[] = [];
    for (const schema of schemas) {
      const withoutDefault = ownedByEveryGroup
        ? isObject(schema) &&
          Object.hasOwn(schema, "default") &&
          !referencedOwners.has(schema)
          ? Object.fromEntries(
              Object.entries(schema).filter(([key]) => key !== "default"),
            )
          : schema
        : omitNestedDefaults(schema, referencedOwners);
      if (
        !withoutDefaults.some((known) =>
          isDeepStrictEqual(known, withoutDefault),
        )
      )
        withoutDefaults.push(withoutDefault);
    }
    variants.set(name, withoutDefaults);
  }
  const fewestRequired = Math.min(
    ...branches.map((branch) => requiredProperties(branch).length),
  );
  const description = [
    typeof rest.description === "string" ? rest.description : undefined,
    inputGroupGuidance(branches, required),
  ].filter((text) => text !== undefined);
  const {
    dependencies: _dependencies,
    dependentRequired: _dependentRequired,
    ...presentation
  } = rest;
  return {
    ...presentation,
    type: "object",
    ...(description.length > 0 ? { description: description.join(" ") } : {}),
    properties: Object.fromEntries(
      [...variants].map(([name, schemas]) => [
        name,
        schemas.length === 1 ? schemas[0] : { anyOf: schemas },
      ]),
    ),
    ...(required.length > 0 ? { required } : {}),
    ...(fewestRequired > 0 ? { minProperties: fewestRequired } : {}),
    additionalProperties: false,
  };
};

const discriminatorBranches = (
  branches: readonly ObjectBranch[],
  discriminator: string,
) => {
  if (branches.length !== 2)
    throw new TypeError(
      "A presented root discriminator requires two object alternatives",
    );
  const requiredBranch = branches.find((branch) =>
    requiredProperties(branch).includes(discriminator),
  );
  const fallback = branches.find(
    (branch) => !requiredProperties(branch).includes(discriminator),
  );
  const literals = (branch: ObjectBranch | undefined) => {
    const values =
      branch === undefined ? undefined : literalValues(branch, discriminator);
    return values?.every((value) => typeof value === "string")
      ? values
      : undefined;
  };
  const selectedValues = literals(requiredBranch),
    otherwiseValues = literals(fallback);
  const selected = selectedValues?.[0];
  if (
    requiredBranch === undefined ||
    fallback === undefined ||
    selectedValues === undefined ||
    otherwiseValues === undefined ||
    selected === undefined ||
    otherwiseValues.length === 0 ||
    selectedValues.some((value) => otherwiseValues.includes(value))
  )
    throw new TypeError(
      "A presented root discriminator requires distinct literals and one default alternative",
    );
  return { requiredBranch, fallback, selectedValues, selected };
};
const presentDiscriminatedRoot = (
  canonical: Record<string, unknown>,
  discriminator: string | undefined,
): Record<string, unknown> => {
  if (
    discriminator !== undefined &&
    (canonical.if !== undefined ||
      canonical.then !== undefined ||
      canonical.else !== undefined)
  )
    return canonical;
  const references = new JsonSchemaReferences(canonical);
  const branches = flattenableRootBranches(canonical, references);
  if (
    branches === undefined ||
    (discriminator !== undefined && branches.some(containsScope))
  )
    return canonical;
  const flattened = flattenRootObjectUnion(canonical, references, branches);
  if (discriminator === undefined) return flattened;
  const { requiredBranch, fallback, selectedValues, selected } =
    discriminatorBranches(branches, discriminator);
  const properties = Object.fromEntries(
    Object.entries(
      isObject(flattened.properties) ? flattened.properties : {},
    ).map(([key, schema]) => {
      if (!isObject(schema) || !Array.isArray(schema.anyOf))
        return [key, schema];
      const possible = schema.anyOf.filter(
        (alternative) =>
          alternative !== false &&
          !(
            isObject(alternative) &&
            isObject(alternative.not) &&
            Object.keys(alternative.not).length === 0
          ),
      );
      return [key, possible.length === 1 ? possible[0] : schema];
    }),
  );
  const commonRequired = new Set(requiredProperties(flattened));
  const constraints = (branch: ObjectBranch) => {
    const { properties: own } = branch;
    const differences = Object.fromEntries(
      Object.entries(properties).flatMap(([key, schema]) => {
        if (key === discriminator || isDeepStrictEqual(schema, own[key]))
          return [];
        return [[key, Object.hasOwn(own, key) ? own[key] : false]];
      }),
    );
    const required = requiredProperties(branch).filter(
      (key) => !commonRequired.has(key),
    );
    return {
      ...(Object.keys(differences).length === 0
        ? {}
        : { properties: differences }),
      ...(required.length === 0 ? {} : { required }),
    };
  };
  const { description: _description, ...presentation } = flattened;
  return {
    ...presentation,
    properties,
    ...(canonical.description === undefined
      ? {}
      : { description: canonical.description }),
    if: {
      properties: {
        [discriminator]:
          selectedValues.length === 1
            ? { const: selected }
            : { enum: selectedValues },
      },
      required: [discriminator],
    },
    then: constraints(requiredBranch),
    else: constraints(fallback),
  };
};

export const presentInputJsonSchema = (
  root: Record<string, unknown>,
  describeProperty: PropertyDescriber,
  annotations: Pick<SchemaAnnotations, "rootDiscriminator"> = {},
): Record<string, unknown> => {
  const flattened = presentDiscriminatedRoot(
    root,
    annotations.rootDiscriminator,
  );
  const references = new JsonSchemaReferences(flattened);
  const described = describeSchema(flattened, references, describeProperty);
  return isObject(described) ? { ...described } : flattened;
};
