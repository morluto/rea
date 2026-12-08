import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import { projectPeBinaryFailure } from "./PeBinaryFailure.js";
import {
  closeArtifactResources,
  assertArtifactReadActive,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { PeOverlayPort } from "../../ports/binaryDiagnostics/PeOverlayPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  peOverlayFileLimit,
  type InspectPeOverlayInput,
} from "../../domain/native/peOverlay.js";
import { PE_OVERLAY_PROVIDER } from "../../domain/investigationProviders.js";
import { parsePeOverlay } from "./PeOverlayParser.js";

const OPERATION = "inspect_pe_overlay";

/** Portable overlay reader over one bounded, identity-checked regular file. */
export class PeOverlayProvider implements PeOverlayPort {
  readonly identity = PE_OVERLAY_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      PE_OVERLAY_PROVIDER,
      OPERATION,
    );
  }

  inspect(input: InspectPeOverlayInput, options?: ExecutionOptions) {
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      (bytes, artifact) => {
        assertArtifactReadActive(options?.signal);
        const report = parsePeOverlay(bytes, artifact);
        assertArtifactReadActive(options?.signal);
        return report;
      },
      (cause, input, snapshot) =>
        projectPeBinaryFailure(
          cause,
          input,
          {
            operation: OPERATION,
            providerId: PE_OVERLAY_PROVIDER.id,
            fileCeiling: {
              parameterLimit: peOverlayFileLimit(input.max_file_bytes),
            },
          },
          snapshot,
        ),
    );
  }
}
