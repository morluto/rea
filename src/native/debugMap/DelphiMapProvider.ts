import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { DELPHI_MAP_PROVIDER } from "../../domain/investigationProviders.js";
import {
  DELPHI_MAP_OPERATION,
  delphiMapFileLimit,
  type InspectDelphiMapInput,
} from "../../domain/native/delphiMap.js";
import { decodeUtf8PreservingBomOrNull } from "../../domain/strictUtf8.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import { artifactFileSizeConstraintFor } from "../../providers/offlineArtifactFailure.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
} from "../../resources/index.js";
import { parseDelphiMap } from "./DelphiMapParser.js";

const invalidMap = (message: string) =>
  new AnalysisInputError(DELPHI_MAP_OPERATION, {}, [
    { path: ["path"], reason: "invalid_format", message },
  ]);

export class DelphiMapProvider {
  readonly identity = DELPHI_MAP_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      this.identity,
      DELPHI_MAP_OPERATION,
    );
  }

  inspect(input: InspectDelphiMapInput, options?: ExecutionOptions) {
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, artifact) => {
        const text = decodeUtf8PreservingBomOrNull(bytes);
        if (text === null || text.includes("\0"))
          throw invalidMap("Select a text MAP encoded as UTF-8.");
        const report = await parseDelphiMap(
          text.replace(/^\uFEFF/u, ""),
          artifact,
          input,
          options?.signal,
        );
        if (report === undefined)
          throw invalidMap(
            "Select a MAP file with a RAD Studio-style segment, public symbol, or line table.",
          );
        return report;
      },
      (cause, selected, snapshot) =>
        projectOfflineArtifactFailure(
          cause,
          {
            providerId: this.identity.id,
            operation: DELPHI_MAP_OPERATION,
            path: selected.path,
            description: "Delphi MAP file",
            fileSize: artifactFileSizeConstraintFor(
              DELPHI_MAP_OPERATION,
              "delphi-map",
              () => delphiMapFileLimit(selected.max_file_bytes),
            ),
          },
          snapshot,
        ),
    );
  }
}
