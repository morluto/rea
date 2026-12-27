import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import {
  appleApplicationProjectionInputSchema,
  projectAppleInventory,
  withAppleRelationships,
  type AppleApplicationProjectionResult,
} from "../../domain/apple/appleApplication.js";
import { appleDeclarationRequests } from "../../domain/apple/appleRelationships.js";
import {
  APPLE_DECLARATION_BUDGET,
  type AppleDeclarations,
} from "../../domain/apple/appleDeclarations.js";
import { APPLE_APPLICATION_PROVIDER } from "../../domain/investigationProviders.js";
import { err, ok, type Result } from "../../domain/result.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import type { EvidenceLookup } from "../EvidenceInputResolver.js";
import {
  applicationProjectionEvidence,
  resolveApplicationProjection,
  type InventoryProjectionEvidenceResult,
} from "../InventoryProjectionEvidence.js";

const OPERATION = "project_apple_application_graph";

export const projectAppleApplicationEvidence = async (
  rawInput: unknown,
  lookup: EvidenceLookup | undefined,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly resources: ArtifactResourceScope;
  },
): Promise<Result<InventoryProjectionEvidenceResult, AnalysisError>> => {
  const resolved = resolveApplicationProjection(
    OPERATION,
    appleApplicationProjectionInputSchema,
    rawInput,
    lookup,
    options.signal,
  );
  if (!resolved.ok) return resolved;
  const { source, input } = resolved.value;
  const {
    artifact_path: path,
    max_declaration_bytes: maximumBytes,
    include_bundle_placement: includePlacement,
  } = input;
  const projected = projectAppleInventory(source, includePlacement);
  if (!projected.ok) return projected;
  let result = projected.value;
  if (path !== undefined) {
    const declarations = await readDeclarations(result, path, {
      ...options,
      maximumBytes: maximumBytes ?? APPLE_DECLARATION_BUDGET.default_value,
    });
    if (!declarations.ok) return declarations;
    result = withAppleRelationships(result, source, declarations.value);
  }
  return ok(
    applicationProjectionEvidence(
      {
        operation: OPERATION,
        predicateType: "rea.apple-application-graph",
        provider: APPLE_APPLICATION_PROVIDER,
      },
      source,
      result,
      {
        ...(path === undefined ? {} : { artifact_path: path }),
        ...(maximumBytes === undefined
          ? {}
          : { max_declaration_bytes: maximumBytes }),
        ...(includePlacement === undefined
          ? {}
          : { include_bundle_placement: includePlacement }),
      },
    ),
  );
};

const readDeclarations = async (
  graph: AppleApplicationProjectionResult,
  path: string,
  {
    signal,
    resources,
    maximumBytes,
  }: {
    readonly maximumBytes: number;
    readonly signal?: AbortSignal | undefined;
    readonly resources: ArtifactResourceScope;
  },
): Promise<Result<AppleDeclarations, AnalysisError>> => {
  const { root_format: format } = graph;
  if (format === "dmg")
    return err(
      new AnalysisInputError(OPERATION, {}, [
        {
          path: ["artifact_path"],
          reason: "invalid_value",
          message:
            "Relationships cannot be read from a disk image. Inspect the .app directory inside the mounted image, then pass that inventory and the .app path.",
        },
      ]),
    );
  const [{ readAppleDeclarations }, { readSelectedArtifactMembers }] =
    await Promise.all([
      import("../../native/apple/AppleDeclarationReader.js"),
      import("../../artifacts/ArtifactMemberSelection.js"),
    ]);
  try {
    return ok(
      await resources.run(
        () =>
          readAppleDeclarations(
            appleDeclarationRequests(graph),
            maximumBytes,
            (selections) =>
              readSelectedArtifactMembers(
                OPERATION,
                resources,
                { path, format },
                selections,
                signal,
              ),
          ),
        signal,
      ),
    );
  } catch (cause: unknown) {
    return err(
      projectOfflineArtifactFailure(cause, {
        providerId: APPLE_APPLICATION_PROVIDER.id,
        operation: OPERATION,
        path,
        description: "Apple application",
      }),
    );
  }
};
