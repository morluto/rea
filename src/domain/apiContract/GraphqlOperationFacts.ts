import { prefixedCanonicalId } from "../canonicalDigest.js";
import {
  Kind,
  SchemaMetaFieldDef,
  TypeInfo,
  TypeMetaFieldDef,
  TypeNameMetaFieldDef,
  isExecutableDefinitionNode,
  isInterfaceType,
  isObjectType,
  type DocumentNode,
  type ExecutableDefinitionNode,
  type GraphQLSchema,
  type FieldNode,
  type FragmentSpreadNode,
  type SelectionSetNode,
} from "graphql";
import { appendToMapList } from "../appendToMapList.js";
import type {
  GraphqlDefinition,
  GraphqlReference,
  GraphqlSpread,
} from "./graphqlContract.js";
import type { GraphqlSourceDocument } from "./GraphqlDocuments.js";
import { GraphqlInventory, graphqlSource } from "./GraphqlInventory.js";

interface DefinitionContext {
  readonly progress: { examined: number };
  readonly definitionId: string;
  readonly input: GraphqlSourceDocument;
  readonly inventory: GraphqlInventory;
  readonly info: TypeInfo | undefined;
  readonly fragments: ReadonlyMap<string, readonly GraphqlDefinition[]>;
}

const reference = (
  node: FieldNode,
  parentId: string | null,
  ambiguousScope: boolean,
  { definitionId, input, inventory, info }: DefinitionContext,
): GraphqlReference => {
  const field = info?.getFieldDef(),
    parent = info?.getParentType();
  const fieldKey =
    field == null || parent == null
      ? undefined
      : parent.name + "." + field.name;
  const syntheticMetaField =
    field === SchemaMetaFieldDef ||
    field === TypeMetaFieldDef ||
    field === TypeNameMetaFieldDef;
  const declaration =
    fieldKey === undefined
      ? undefined
      : inventory.fieldDeclarationsByKey.get(fieldKey);
  const ambiguousField =
    !ambiguousScope && !syntheticMetaField && declaration === null;
  const parentKind =
    parent == null
      ? undefined
      : isObjectType(parent)
        ? "object"
        : isInterfaceType(parent)
          ? "interface"
          : undefined;
  const matchingDeclaration =
    declaration != null &&
    declaration.fieldKind === "output" &&
    declaration.ownerKind === parentKind &&
    declaration.typeRef === String(field?.type)
      ? declaration
      : undefined;
  const position = field?.astNode?.loc?.start;
  const fieldId =
    ambiguousScope || ambiguousField || syntheticMetaField
      ? undefined
      : ((position === undefined
          ? undefined
          : inventory.fieldIdsByStart.get(position)) ??
        matchingDeclaration?.fieldId);
  const source = graphqlSource(input.artifact, "operations", node);
  const state =
    fieldId !== undefined
      ? "resolved"
      : !ambiguousScope && !ambiguousField && field != null
        ? "model-only"
        : "unknown";
  const reason =
    fieldId !== undefined
      ? null
      : ambiguousScope
        ? "ambiguous-parent-scope"
        : ambiguousField
          ? "ambiguous-field-declaration"
          : field != null
            ? inventory.format === "graphql-introspection-json"
              ? "no-schema-source"
              : "no-sdl-source"
            : info === undefined
              ? "schema-model-unavailable"
              : parent == null
                ? "parent-type-unavailable"
                : "unknown-field";
  return {
    reference_id: prefixedCanonicalId("graphql_reference", source),
    definition_id: definitionId,
    parent_reference_id: parentId,
    field_name: node.name.value,
    response_key: node.alias?.value ?? node.name.value,
    parent_type_name: ambiguousScope ? null : (parent?.name ?? null),
    schema_field_id: fieldId ?? null,
    result_type:
      ambiguousScope || ambiguousField || field == null
        ? null
        : String(field.type),
    state,
    reason,
    source,
  };
};

const spread = (
  node: FragmentSpreadNode,
  parentId: string | null,
  { definitionId, input, inventory, fragments }: DefinitionContext,
) => {
  const candidates = fragments.get(node.name.value) ?? [];
  const source = graphqlSource(input.artifact, "operations", node);
  const row: GraphqlSpread = {
    spread_id: prefixedCanonicalId("graphql_spread", source),
    definition_id: definitionId,
    parent_reference_id: parentId,
    name: node.name.value,
    target_definition_id:
      candidates.length === 1 ? candidates[0]!.definition_id : null,
    matching_definitions: candidates.length,
    state:
      candidates.length === 1
        ? "resolved"
        : candidates.length === 0
          ? "missing"
          : "ambiguous",
    source,
  };
  inventory.retain(inventory.spreads, row);
};

function* collectSelections(
  set: SelectionSetNode,
  context: DefinitionContext,
  parentId: string | null,
  ambiguousScope = false,
): Generator<void> {
  const { info, inventory } = context;
  info?.enter(set);
  const scopeAmbiguous =
    ambiguousScope ||
    (info?.getParentType() != null &&
      inventory.ambiguousTypeNames.has(info.getParentType()!.name));
  try {
    for (const node of set.selections) {
      info?.enter(node);
      try {
        let childParent = parentId;
        let childAmbiguousScope = scopeAmbiguous;
        if (node.kind === Kind.FIELD) {
          const row = reference(node, parentId, scopeAmbiguous, context);
          inventory.retain(inventory.references, row);
          childParent = row.reference_id;
          childAmbiguousScope =
            scopeAmbiguous || row.reason === "ambiguous-field-declaration";
        } else if (node.kind === Kind.FRAGMENT_SPREAD) {
          spread(node, parentId, context);
        }
        if (++context.progress.examined % 128 === 0) yield;
        if (
          node.kind !== Kind.FRAGMENT_SPREAD &&
          node.selectionSet !== undefined
        )
          yield* collectSelections(
            node.selectionSet,
            context,
            childParent,
            childAmbiguousScope,
          );
      } finally {
        info?.leave(node);
      }
    }
  } finally {
    info?.leave(set);
  }
}

export function* collectGraphqlOperationFacts(
  document: DocumentNode,
  input: GraphqlSourceDocument,
  inventory: GraphqlInventory,
  model: GraphQLSchema | undefined,
): Generator<void> {
  inventory.operations = "partial";
  const fragments = new Map<string, GraphqlDefinition[]>();
  const owners: [ExecutableDefinitionNode, string][] = [];
  for (const definition of document.definitions) {
    if (!isExecutableDefinitionNode(definition)) {
      inventory.diagnostic(
        "non-operation-definition",
        "This operation input contains a definition outside operation/fragment interpretation.",
        "operations",
        graphqlSource(input.artifact, "operations", definition),
      );
      yield;
      continue;
    }
    const source = graphqlSource(input.artifact, "operations", definition);
    const row: GraphqlDefinition = {
      definition_id: prefixedCanonicalId("graphql_definition", source),
      kind:
        definition.kind === Kind.FRAGMENT_DEFINITION
          ? "fragment"
          : definition.operation,
      name: definition.name?.value ?? null,
      type_condition:
        definition.kind === Kind.FRAGMENT_DEFINITION
          ? definition.typeCondition.name.value
          : null,
      source,
    };
    inventory.retain(inventory.definitions, row);
    owners.push([definition, row.definition_id]);
    if (row.kind === "fragment" && row.name !== null)
      appendToMapList(fragments, row.name, row);
    yield;
  }
  const progress = { examined: 0 };
  for (const [definition, definitionId] of owners) {
    const info = model === undefined ? undefined : new TypeInfo(model);
    const context = {
      progress,
      definitionId,
      input,
      inventory,
      info,
      fragments,
    };
    info?.enter(definition);
    try {
      yield* collectSelections(definition.selectionSet, context, null);
    } finally {
      info?.leave(definition);
    }
    yield;
  }
  inventory.operations = "complete";
}
