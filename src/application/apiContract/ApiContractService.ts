import type { FileSnapshotPartialObservation } from "../../domain/fileSnapshotObservation.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import { jsonValueValidationSteps } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  API_CONTRACT_OPERATION as operation,
  apiContractSchema,
  type ApiContract,
  type ApiContractArtifact,
} from "../../domain/apiContract/apiContract.js";
import {
  inspectApiContractInputSchema,
  type InspectApiContractInput,
} from "../../domain/apiContract/apiContractQuery.js";
import { parseApiContractSteps } from "../../domain/apiContract/parseApiContract.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { parseUtf8Json } from "../Utf8JsonInput.js";
import { apiContractEvidence } from "./ApiContractEvidence.js";
import {
  apiContractFormatFailure,
  apiContractParseMemoryFailure,
  decodeApiContractSnapshot,
  readApiContract,
} from "./ApiContractRead.js";
import { decodeOpenApiYamlSteps } from "./OpenApiYamlDocument.js";
import { completeApiContractSteps } from "./ApiContractTraversal.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";

const JSON_SYNTAX_REMEDIATION =
  "The file was read as openapi-json. If it is OpenAPI YAML, GraphQL SDL or GraphQL introspection JSON, set format to openapi-yaml, graphql-sdl or graphql-introspection-json and retry. Otherwise correct the JSON syntax.";

const decodeJsonDocument = (
  bytes: Buffer,
  path: string,
): Result<unknown, AnalysisError> => {
  const memoryFailure = apiContractParseMemoryFailure(
    bytes.length,
    "Insufficient parser headroom for the admitted JSON representation expansion.",
    "Select a smaller complete document or free parser memory; paging a reply does not reduce JSON parsing work.",
  );
  if (memoryFailure !== undefined) return err(memoryFailure);
  try {
    const parsed = parseUtf8Json(bytes, operation, path);
    return parsed.ok
      ? ok(parsed.value)
      : err(
          apiContractFormatFailure(parsed.error, {
            cause: parsed.cause,
            ...(parsed.userMessage === undefined
              ? {
                  remediationAction: JSON_SYNTAX_REMEDIATION,
                  related: { parameters: ["format"] },
                }
              : {}),
          }),
        );
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};

function* documentSteps(
  document: unknown,
  artifact: ApiContractArtifact,
  format: ApiContract["format"],
  maxFactBytes: number | undefined,
  aliasedCollections?: WeakSet<object>,
) {
  const issue = yield* jsonValueValidationSteps(document, {
    sharedContainers: aliasedCollections,
  });
  if (issue !== undefined) return err(apiContractFormatFailure(issue));
  return yield* parseApiContractSteps(document, artifact, format, maxFactBytes);
}

type OpenApiInput = Extract<
  InspectApiContractInput,
  { format: "openapi-json" | "openapi-yaml" }
>;
type GraphqlInput = Extract<
  InspectApiContractInput,
  { format: "graphql-sdl" | "graphql-introspection-json" }
>;

const importDocument = async (
  input: OpenApiInput,
  bytes: Buffer,
  artifact: ApiContractArtifact,
  signal?: AbortSignal,
): Promise<Result<Evidence, AnalysisError>> => {
  const aliasedCollections =
    input.format === "openapi-yaml" ? new WeakSet<object>() : undefined;
  const document = await decodeApiContractSnapshot(signal, () =>
    input.format === "openapi-yaml"
      ? completeApiContractSteps(
          decodeOpenApiYamlSteps(
            bytes,
            input.path,
            input.max_alias_expansions,
            aliasedCollections,
          ),
          signal,
        )
      : decodeJsonDocument(bytes, input.path),
  );
  if (!document.ok) return document;
  const parsed = await completeApiContractSteps(
    documentSteps(
      document.value,
      artifact,
      input.format,
      input.max_fact_bytes,
      aliasedCollections,
    ),
    signal,
  );
  if (!parsed.ok) {
    const partial = apiContractSchema.safeParse(
      parsed.error.partialObservation,
    );
    if (partial.success)
      parsed.error.partialObservation = apiContractEvidence(
        input,
        partial.data,
      );
    return parsed;
  }
  return completeProviderEvidence(
    apiContractEvidence(input, parsed.value),
    signal,
  );
};

export const inspectApiContractEvidence = async (
  rawInput: unknown,
  resources: ArtifactResourceScope,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const admitted = parseAnalysisInput(
    operation,
    rawInput,
    inspectApiContractInputSchema,
    options.signal,
  );
  if (!admitted.ok) return admitted;
  const input = admitted.value;
  if (input.format === "openapi-json" || input.format === "openapi-yaml") {
    const source = await readApiContract(input, resources, options.signal);
    if (!source.ok) return source;
    const result = await importDocument(
      input,
      source.value.bytes,
      source.value.artifact,
      options.signal,
    );
    if (!result.ok)
      result.error.retainPartialObservation({
        kind: "file-snapshot-hash",
        ...source.value.artifact,
      } satisfies FileSnapshotPartialObservation);
    return result;
  }
  const { importGraphqlContract } = await import("./GraphqlContractImport.js");
  return importGraphqlContract(
    input as GraphqlInput,
    resources,
    options.signal,
  );
};
