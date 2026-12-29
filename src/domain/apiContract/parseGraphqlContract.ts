import {
  buildASTSchema,
  buildClientSchema,
  version,
  type GraphQLSchema,
  type IntrospectionQuery,
} from "graphql";
import { AnalysisError } from "../analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../analysisErrorCore.js";
import { err, ok, type Result } from "../result.js";
import type { GraphqlContract } from "./graphqlContract.js";
import {
  API_CONTRACT_OPERATION,
  type ApiContractArtifact,
} from "./apiContract.js";
import { GraphqlInventory } from "./GraphqlInventory.js";
import {
  GraphqlDocumentRefusal,
  graphqlRuntimeConstraint,
  parseGraphqlDocument,
  type GraphqlSourceDocument,
} from "./GraphqlDocuments.js";
import { collectGraphqlSchemaFacts } from "./GraphqlSchemaFacts.js";
import { collectGraphqlOperationFacts } from "./GraphqlOperationFacts.js";
import { collectGraphqlIntrospectionFacts } from "./GraphqlIntrospectionFacts.js";

function* finishWithOperations(
  inventory: GraphqlInventory,
  model: GraphQLSchema | undefined,
  operations?: GraphqlSourceDocument,
): Generator<void, Result<GraphqlContract, AnalysisError>> {
  yield;
  if (operations !== undefined) {
    try {
      const operationDocument = parseGraphqlDocument(operations, "operations");
      yield* collectGraphqlOperationFacts(
        operationDocument,
        operations,
        inventory,
        model,
      );
    } catch (cause) {
      if (!(cause instanceof GraphqlDocumentRefusal)) throw cause;
      inventory.diagnostic(
        "operations-parse-refused",
        "The operation document was refused by the GraphQL syntax/parser allowance checks; inspect this source location and the documented parser allowances.",
        "operations",
        cause.source,
      );
    }
  }
  return ok(inventory.finish());
}

const modelRoots = (constructed: GraphQLSchema) => ({
  query: constructed.getQueryType()?.name ?? null,
  mutation: constructed.getMutationType()?.name ?? null,
  subscription: constructed.getSubscriptionType()?.name ?? null,
});

export function* parseGraphqlContractSteps(
  schema: GraphqlSourceDocument,
  operations?: GraphqlSourceDocument,
  maxFactBytes?: number,
): Generator<void, Result<GraphqlContract, AnalysisError>> {
  const inventory = new GraphqlInventory(
    schema.artifact,
    operations?.artifact ?? null,
    version,
    maxFactBytes,
  );
  try {
    const document = parseGraphqlDocument(schema, "schema");
    yield* collectGraphqlSchemaFacts(document, schema, inventory);
    let model: GraphQLSchema | undefined;
    try {
      const constructed = buildASTSchema(document);
      inventory.schemaModel = "constructed";
      inventory.roots = modelRoots(constructed);
      model = constructed;
    } catch (cause) {
      const constraint = graphqlRuntimeConstraint(
        cause,
        "schema",
        "buildASTSchema",
      );
      if (constraint !== undefined) throw constraint;
      if (!(cause instanceof Error)) throw cause;
      inventory.diagnostic(
        "schema-model-unavailable",
        "The supplied SDL could not construct a schema model. Declaration occurrences remain available; bindings stay unknown. Full schema validation diagnostics are outside this profile.",
        "schema",
      );
    }
    return yield* finishWithOperations(inventory, model, operations);
  } catch (cause) {
    let error: AnalysisError;
    if (cause instanceof GraphqlDocumentRefusal) {
      try {
        inventory.diagnostic(
          "schema-parse-refused",
          "The schema document was refused by GraphQL syntax/parser allowance checks; inspect this source location and the documented allowances.",
          "schema",
          cause.source,
        );
      } catch (diagnosticFailure) {
        if (!(diagnosticFailure instanceof AnalysisResourceConstraintError))
          throw diagnosticFailure;
      }
      error = new AnalysisInputError(API_CONTRACT_OPERATION, { cause }, [
        {
          path: ["path"],
          reason: "invalid_format",
          message:
            "The schema document was refused by the GraphQL syntax/parser allowance checks. Inspect its source location and documented allowances.",
        },
      ]);
    } else if (cause instanceof AnalysisError) error = cause;
    else throw cause;
    error.retainPartialObservation(inventory.finish(true));
    return err(error);
  }
}

export function* parseGraphqlIntrospectionSteps(
  document: unknown,
  artifact: ApiContractArtifact,
  operations?: GraphqlSourceDocument,
  maxFactBytes?: number,
): Generator<void, Result<GraphqlContract, AnalysisError>> {
  const inventory = new GraphqlInventory(
    artifact,
    operations?.artifact ?? null,
    version,
    maxFactBytes,
    operations !== undefined,
    "graphql-introspection-json",
  );
  try {
    const schema = yield* collectGraphqlIntrospectionFacts(
      document,
      artifact,
      inventory,
    );
    if (schema === undefined) {
      const error = new AnalysisInputError(
        API_CONTRACT_OPERATION,
        { cause: undefined },
        [
          {
            path: ["path"],
            reason: "invalid_format",
            message:
              "The selected file is not a GraphQL introspection JSON result with a __schema object at the top level or under data.",
          },
        ],
      );
      error.retainPartialObservation(inventory.finish(true));
      return err(error);
    }
    let model: GraphQLSchema | undefined;
    try {
      const constructed = buildClientSchema({
        __schema: schema,
      } as unknown as IntrospectionQuery);
      inventory.schemaModel = "constructed";
      inventory.roots = modelRoots(constructed);
      model = constructed;
    } catch (cause) {
      const constraint = graphqlRuntimeConstraint(
        cause,
        "schema",
        "buildClientSchema",
      );
      if (constraint !== undefined) throw constraint;
      if (!(cause instanceof Error)) throw cause;
      inventory.diagnostic(
        "schema-model-unavailable",
        "The supplied introspection result could not construct a schema model, so it may be partial or malformed. Declaration occurrences remain available; bindings stay unknown.",
        "schema",
      );
    }
    return yield* finishWithOperations(inventory, model, operations);
  } catch (cause) {
    if (!(cause instanceof AnalysisError)) throw cause;
    cause.retainPartialObservation(inventory.finish(true));
    return err(cause);
  }
}
