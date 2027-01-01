import { prefixedCanonicalId } from "../canonicalDigest.js";
import { isRecord } from "../../kernel/isRecord.js";
import type { ApiContractArtifact } from "./apiContract.js";
import type {
  GraphqlField,
  GraphqlSource,
  GraphqlType,
} from "./graphqlContract.js";
import type { GraphqlInventory } from "./GraphqlInventory.js";

const typeKinds: ReadonlyMap<string, GraphqlType["kind"]> = new Map([
  ["OBJECT", "object"],
  ["INTERFACE", "interface"],
  ["INPUT_OBJECT", "input-object"],
  ["SCALAR", "scalar"],
  ["ENUM", "enum"],
  ["UNION", "union"],
]);
const namedKinds = new Set(typeKinds.keys());

const pointerSource = (
  artifact: ApiContractArtifact,
  pointer: string,
): GraphqlSource => ({
  role: "schema",
  sha256: artifact.sha256,
  start_utf16: null,
  end_utf16: null,
  line: null,
  column: null,
  source_pointer: pointer,
});

const graphqlName = /^[_A-Za-z][_0-9A-Za-z]*$/;

const nameOf = (value: unknown): string | undefined =>
  isRecord(value) &&
  typeof value.name === "string" &&
  graphqlName.test(value.name)
    ? value.name
    : undefined;

interface TypeReference {
  readonly rendered: string;
  readonly named: string;
}

const typeReference = (value: unknown): TypeReference | undefined => {
  const wrappers: string[] = [];
  let node = value;
  for (let depth = 0; depth < 128; depth++) {
    if (!isRecord(node) || typeof node.kind !== "string") return undefined;
    if (node.kind === "NON_NULL" || node.kind === "LIST") {
      wrappers.push(node.kind);
      node = node.ofType;
      continue;
    }
    if (!namedKinds.has(node.kind)) return undefined;
    const named = nameOf(node);
    if (named === undefined) return undefined;
    let rendered = named;
    for (let index = wrappers.length - 1; index >= 0; index--)
      rendered =
        wrappers[index] === "NON_NULL" ? rendered + "!" : "[" + rendered + "]";
    return { rendered, named };
  }
  return undefined;
};

export function* collectGraphqlIntrospectionFacts(
  document: unknown,
  artifact: ApiContractArtifact,
  inventory: GraphqlInventory,
): Generator<void, Record<string, unknown> | undefined> {
  inventory.schemaDeclarations = "partial";
  let partial = false;
  const diagnose = (code: string, message: string, pointer: string) => {
    partial = true;
    inventory.diagnostic(
      code,
      message,
      "schema",
      pointerSource(artifact, pointer),
    );
  };
  if (!isRecord(document)) {
    diagnose(
      "introspection-schema-unavailable",
      "The supplied JSON is not an introspection result object with a __schema member.",
      "",
    );
    return undefined;
  }
  if (Object.hasOwn(document, "errors")) {
    if (Array.isArray(document.errors) && document.errors.length > 0)
      diagnose(
        "introspection-errors-present",
        "The introspection result carries errors alongside its data; the schema view may be incomplete.",
        "/errors",
      );
    else
      diagnose(
        "introspection-errors-malformed",
        "The introspection result carries an errors member that is not a non-empty array; the schema view may be incomplete.",
        "/errors",
      );
  }
  const data = isRecord(document.data) ? document.data : undefined;
  const schema = isRecord(document.__schema)
    ? document.__schema
    : data !== undefined && isRecord(data.__schema)
      ? data.__schema
      : undefined;
  if (schema === undefined) {
    diagnose(
      "introspection-schema-unavailable",
      "The supplied JSON has no __schema object at the top level or under data.",
      data === undefined ? "" : "/data",
    );
    return undefined;
  }
  const base = schema === document.__schema ? "/__schema" : "/data/__schema";
  const referenced = new Map<string, string>();
  const reference = (name: string, pointer: string) => {
    if (!referenced.has(name)) referenced.set(name, pointer);
  };
  const roots: GraphqlInventory["roots"] = {
    query: null,
    mutation: null,
    subscription: null,
  };
  for (const [key, member] of [
    ["query", "queryType"],
    ["mutation", "mutationType"],
    ["subscription", "subscriptionType"],
  ] as const) {
    if (!Object.hasOwn(schema, member)) {
      if (key !== "query")
        diagnose(
          "introspection-root-unavailable",
          `The introspection result does not supply ${member}; whether a ${key} root exists is unknown.`,
          `${base}/${member}`,
        );
      continue;
    }
    const value = schema[member];
    if (value === null) continue;
    const name = nameOf(value);
    if (name === undefined) {
      diagnose(
        "introspection-root-malformed",
        `The introspection ${member} entry has no usable type name.`,
        `${base}/${member}`,
      );
      continue;
    }
    roots[key] = name;
    reference(name, `${base}/${member}`);
  }
  inventory.roots = roots;
  if (roots.query === null)
    diagnose(
      "introspection-query-root-unavailable",
      "The introspection result names no query root type; the schema view is incomplete.",
      base,
    );
  const types = schema.types;
  if (!Array.isArray(types)) {
    diagnose(
      "introspection-types-unavailable",
      "The introspection result has no types array; type declarations are unavailable.",
      `${base}/types`,
    );
    return schema;
  }
  const declared = new Set<string>();
  let examined = 0;
  for (let index = 0; index < types.length; index++) {
    const entry: unknown = types[index];
    const pointer = `${base}/types/${index}`;
    const name = nameOf(entry);
    const kind =
      isRecord(entry) && typeof entry.kind === "string"
        ? typeKinds.get(entry.kind)
        : undefined;
    if (!isRecord(entry) || name === undefined || kind === undefined) {
      diagnose(
        "introspection-type-malformed",
        "This introspection type entry has no usable name or recognized kind and was not inventoried.",
        pointer,
      );
      if (name !== undefined) {
        if (declared.has(name)) {
          inventory.ambiguousTypeNames.add(name);
          diagnose(
            "introspection-type-duplicate",
            `The introspection result declares type ${name} more than once; bindings to it stay ambiguous.`,
            pointer,
          );
        }
        declared.add(name);
      }
      if (++examined % 128 === 0) yield;
      continue;
    }
    if (declared.has(name)) {
      inventory.ambiguousTypeNames.add(name);
      diagnose(
        "introspection-type-duplicate",
        `The introspection result declares type ${name} more than once; occurrences are retained and bindings to it stay ambiguous.`,
        pointer,
      );
    }
    declared.add(name);
    const interfaces: string[] = [];
    if (kind === "object" || kind === "interface") {
      if (Array.isArray(entry.interfaces)) {
        for (
          let memberIndex = 0;
          memberIndex < entry.interfaces.length;
          memberIndex++
        ) {
          const memberName = nameOf(entry.interfaces[memberIndex]);
          if (memberName === undefined)
            diagnose(
              "introspection-interface-malformed",
              `An interface entry on type ${name} has no usable type name.`,
              `${pointer}/interfaces/${memberIndex}`,
            );
          else {
            interfaces.push(memberName);
            reference(memberName, `${pointer}/interfaces/${memberIndex}`);
          }
          if (++examined % 128 === 0) yield;
        }
      } else
        diagnose(
          "introspection-interfaces-unavailable",
          `The introspection result does not supply interfaces for type ${name}; its interface coverage is incomplete.`,
          `${pointer}/interfaces`,
        );
    }
    const members: string[] = [];
    if (kind === "union" || kind === "interface") {
      if (Array.isArray(entry.possibleTypes)) {
        for (
          let memberIndex = 0;
          memberIndex < entry.possibleTypes.length;
          memberIndex++
        ) {
          const memberName = nameOf(entry.possibleTypes[memberIndex]);
          if (memberName === undefined)
            diagnose(
              "introspection-possible-type-malformed",
              `A possible-type entry on type ${name} has no usable type name.`,
              `${pointer}/possibleTypes/${memberIndex}`,
            );
          else {
            reference(memberName, `${pointer}/possibleTypes/${memberIndex}`);
            if (kind === "union") members.push(memberName);
          }
          if (++examined % 128 === 0) yield;
        }
      } else
        diagnose(
          "introspection-possible-types-unavailable",
          `The introspection result does not supply possible types for type ${name}; its coverage is incomplete.`,
          `${pointer}/possibleTypes`,
        );
    }
    if (kind === "enum" && !Array.isArray(entry.enumValues))
      diagnose(
        "introspection-enum-values-unavailable",
        `The introspection result does not supply enum values for type ${name}; its coverage is incomplete.`,
        `${pointer}/enumValues`,
      );
    const source = pointerSource(artifact, pointer);
    const row: GraphqlType = {
      type_id: prefixedCanonicalId("graphql_type", source),
      name,
      kind,
      extension: false,
      interfaces,
      members,
      source,
    };
    inventory.retain(inventory.types, row);
    const fieldMember =
      kind === "object" || kind === "interface"
        ? "fields"
        : kind === "input-object"
          ? "inputFields"
          : undefined;
    if (fieldMember !== undefined) {
      const fieldEntries = entry[fieldMember];
      if (!Array.isArray(fieldEntries))
        diagnose(
          "introspection-fields-unavailable",
          `The introspection result does not supply ${fieldMember} for type ${name}; its field coverage is incomplete.`,
          `${pointer}/${fieldMember}`,
        );
      else
        for (
          let fieldIndex = 0;
          fieldIndex < fieldEntries.length;
          fieldIndex++
        ) {
          const fieldEntry: unknown = fieldEntries[fieldIndex];
          const fieldPointer = `${pointer}/${fieldMember}/${fieldIndex}`;
          const fieldName = nameOf(fieldEntry);
          const referenceType = isRecord(fieldEntry)
            ? typeReference(fieldEntry.type)
            : undefined;
          if (fieldName === undefined || referenceType === undefined) {
            diagnose(
              "introspection-field-malformed",
              `A field entry on type ${name} has no usable name or type reference and was not inventoried.`,
              fieldPointer,
            );
            if (fieldName !== undefined) {
              const fieldKey = name + "." + fieldName;
              if (inventory.fieldDeclarationsByKey.has(fieldKey))
                diagnose(
                  "introspection-field-duplicate",
                  `The introspection result declares field ${fieldKey} more than once; bindings to it stay ambiguous.`,
                  fieldPointer,
                );
              inventory.fieldDeclarationsByKey.set(fieldKey, null);
            }
            if (++examined % 128 === 0) yield;
            continue;
          }
          const fieldSource = pointerSource(artifact, fieldPointer);
          const fact: GraphqlField = {
            field_id: prefixedCanonicalId("graphql_field", fieldSource),
            field_key: name + "." + fieldName,
            owner_type_id: row.type_id,
            owner_type_name: name,
            kind: kind === "input-object" ? "input" : "output",
            name: fieldName,
            type_ref: referenceType.rendered,
            named_type: referenceType.named,
            source: fieldSource,
          };
          inventory.retain(inventory.fields, fact);
          if (inventory.fieldDeclarationsByKey.has(fact.field_key)) {
            inventory.fieldDeclarationsByKey.set(fact.field_key, null);
            diagnose(
              "introspection-field-duplicate",
              `The introspection result declares field ${fact.field_key} more than once; occurrences are retained and bindings to it stay ambiguous.`,
              fieldPointer,
            );
          } else
            inventory.fieldDeclarationsByKey.set(fact.field_key, {
              fieldId: fact.field_id,
              typeRef: fact.type_ref,
              fieldKind: fact.kind,
              ownerKind: kind,
            });
          reference(referenceType.named, fieldPointer);
          if (++examined % 128 === 0) yield;
        }
    }
    if (++examined % 128 === 0) yield;
  }
  for (const [name, pointer] of referenced) {
    if (!declared.has(name))
      diagnose(
        "introspection-type-missing",
        `The introspection result references type ${name} without declaring it; the schema view is incomplete and no definition was guessed.`,
        pointer,
      );
    if (++examined % 128 === 0) yield;
  }
  if (!partial) inventory.schemaDeclarations = "complete";
  return schema;
}
