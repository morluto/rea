import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import { version } from "graphql";
import type { ArtifactResourceScope } from "../../resources/index.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { fileSnapshotPartialObservationSchema } from "../../domain/fileSnapshotObservation.js";
import type { ApiContractArtifact } from "../../domain/apiContract/apiContract.js";
import type { InspectApiContractInput } from "../../domain/apiContract/apiContractQuery.js";
import { graphqlContractSchema } from "../../domain/apiContract/graphqlContract.js";
import { GraphqlInventory } from "../../domain/apiContract/GraphqlInventory.js";
import {
  parseGraphqlContractSteps,
  parseGraphqlIntrospectionSteps,
} from "../../domain/apiContract/parseGraphqlContract.js";
import { parseUtf8Json } from "../Utf8JsonInput.js";
import { API_CONTRACT_OPERATION } from "../../domain/apiContract/apiContract.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  artifactFailureObservation,
  completeProviderEvidence,
  retainProjectedArtifactObservation,
} from "../ProviderOperationExecution.js";
import { completeApiContractSteps } from "./ApiContractTraversal.js";
import { apiContractEvidence } from "./ApiContractEvidence.js";
import {
  apiContractFormatFailure,
  apiContractParseMemoryFailure,
  decodeApiContractSnapshot,
  readApiContract,
} from "./ApiContractRead.js";

type GraphqlInput = Extract<
  InspectApiContractInput,
  { format: "graphql-sdl" | "graphql-introspection-json" }
>;
const decode = (
  bytes: Buffer,
  parameter: string,
): Result<string, AnalysisError> => {
  const memoryFailure = apiContractParseMemoryFailure(
    bytes.length,
    "Insufficient parser headroom for GraphQL text and AST expansion.",
    "Select a smaller complete document or free parser memory; reply paging does not reduce parsing work.",
  );
  if (memoryFailure !== undefined) return err(memoryFailure);
  try {
    return ok(decodeStrictUtf8(bytes, "preserve"));
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    return err(
      apiContractFormatFailure(
        "The selected GraphQL document is not valid UTF-8.",
        { cause },
        parameter,
      ),
    );
  }
};

const decodeIntrospection = (
  bytes: Buffer,
  path: string,
): Result<unknown, AnalysisError> => {
  const memoryFailure = apiContractParseMemoryFailure(
    bytes.length,
    "Insufficient parser headroom for the admitted JSON representation expansion.",
    "Select a smaller complete document or free parser memory; paging a reply does not reduce JSON parsing work.",
  );
  if (memoryFailure !== undefined) return err(memoryFailure);
  const parsed = parseUtf8Json(bytes, API_CONTRACT_OPERATION, path);
  return parsed.ok
    ? ok(parsed.value)
    : err(
        apiContractFormatFailure(
          parsed.userMessage ??
            "The selected GraphQL introspection document is not valid JSON. Check syntax in the selected file, or set format to graphql-sdl for SDL text.",
          { cause: parsed.cause },
        ),
      );
};

const retainFailure = (
  failure: AnalysisError,
  input: GraphqlInput,
  artifact: ApiContractArtifact,
  operationArtifact: ApiContractArtifact | null,
) => {
  const prior = artifactFailureObservation(failure);
  const parsed = graphqlContractSchema.safeParse(prior);
  const snapshot = fileSnapshotPartialObservationSchema.safeParse(prior);
  const secondary =
    snapshot.success &&
    snapshot.data.kind === "file-snapshot-hash" &&
    snapshot.data.sha256 !== null &&
    snapshot.data.path !== null &&
    snapshot.data.path === input.operations_path
      ? {
          path: snapshot.data.path,
          sha256: snapshot.data.sha256,
          bytes: snapshot.data.bytes,
        }
      : operationArtifact;
  const report = parsed.success
    ? parsed.data
    : new GraphqlInventory(
        artifact,
        secondary,
        version,
        input.max_fact_bytes,
        input.operations_path !== undefined,
        input.format,
      ).finish(true);
  const projected = apiContractEvidence(input, report);
  retainProjectedArtifactObservation(failure, prior, projected);
  return err(failure);
};

export const importGraphqlContract = async (
  input: GraphqlInput,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
) => {
  const loaded = await readApiContract(input, resources, signal);
  if (!loaded.ok) return loaded;
  const { artifact, bytes: schemaBytes } = loaded.value;
  const introspection = input.format === "graphql-introspection-json";
  const schemaDocument = introspection
    ? await decodeApiContractSnapshot(signal, () =>
        decodeIntrospection(schemaBytes, input.path),
      )
    : await decodeApiContractSnapshot(signal, () =>
        decode(schemaBytes, "path"),
      );
  if (!schemaDocument.ok)
    return retainFailure(schemaDocument.error, input, artifact, null);
  let operations: { artifact: ApiContractArtifact; text: string } | undefined;
  if (input.operations_path !== undefined) {
    const second = await readApiContract(
      {
        path: input.operations_path,
        max_file_bytes: input.max_file_bytes,
        parameter: "operations_path",
      },
      resources,
      signal,
    );
    if (!second.ok) return retainFailure(second.error, input, artifact, null);
    const { artifact: secondArtifact, bytes: operationsBytes } = second.value;
    const text = await decodeApiContractSnapshot(signal, () =>
      decode(operationsBytes, "operations_path"),
    );
    if (!text.ok)
      return retainFailure(text.error, input, artifact, secondArtifact);
    operations = { artifact: secondArtifact, text: text.value };
  }
  const parsed = await completeApiContractSteps(
    introspection
      ? parseGraphqlIntrospectionSteps(
          schemaDocument.value,
          artifact,
          operations,
          input.max_fact_bytes,
        )
      : parseGraphqlContractSteps(
          { artifact, text: schemaDocument.value as string },
          operations,
          input.max_fact_bytes,
        ),
    signal,
  );
  if (!parsed.ok)
    return retainFailure(
      parsed.error,
      input,
      artifact,
      operations?.artifact ?? null,
    );
  return completeProviderEvidence(
    apiContractEvidence(input, parsed.value),
    signal,
  );
};
