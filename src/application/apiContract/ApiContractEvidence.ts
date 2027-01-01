import { createEvidence } from "../../domain/evidence.js";
import {
  API_CONTRACT_OPERATION as operation,
  API_CONTRACT_PROVIDER,
  type ApiContract,
} from "../../domain/apiContract/apiContract.js";
import type { InspectApiContractInput } from "../../domain/apiContract/apiContractQuery.js";
import type { GraphqlContract } from "../../domain/apiContract/graphqlContract.js";

export const apiContractEvidence = (
  input: InspectApiContractInput,
  report: ApiContract | GraphqlContract,
) => {
  const operationsPath =
    input.format === "graphql-sdl" ||
    input.format === "graphql-introspection-json"
      ? input.operations_path
      : undefined;
  return createEvidence(
    { path: input.path, format: "file", sha256: report.artifact.sha256 },
    API_CONTRACT_PROVIDER,
    {
      operation,
      predicateType: "rea.api-contract-inventory",
      parameters: {
        path: input.path,
        format: input.format,
        max_file_bytes: input.max_file_bytes,
        ...(input.max_fact_bytes === undefined
          ? {}
          : { max_fact_bytes: input.max_fact_bytes }),
        ...(input.format === "openapi-yaml"
          ? { max_alias_expansions: input.max_alias_expansions }
          : {}),
        ...(operationsPath === undefined
          ? {}
          : { operations_path: operationsPath }),
      },
      result: report,
      confidence: "observed",
      limitations: report.limitations,
      locations: [
        { kind: "artifact-path", path: input.path },
        ...(operationsPath === undefined
          ? []
          : [{ kind: "artifact-path" as const, path: operationsPath }]),
      ],
    },
  );
};
