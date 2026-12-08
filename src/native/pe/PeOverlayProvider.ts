import { projectPeBinaryFailure } from "./PeBinaryFailure.js";
import {
  closeArtifactResources,
  type StableArtifactSnapshot,
  readStableArtifact,
  assertArtifactReadActive,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { PeOverlayPort } from "../../ports/binaryDiagnostics/PeOverlayPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  peOverlayFileLimit,
  type InspectPeOverlayInput,
} from "../../domain/native/peOverlay.js";
import { err, ok } from "../../domain/result.js";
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

  async inspect(input: InspectPeOverlayInput, options?: ExecutionOptions) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      return await this.#resources.run(async () => {
        snapshot = await readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        assertArtifactReadActive(options?.signal);
        const report = parsePeOverlay(snapshot.bytes, {
          path: input.path,
          sha256: snapshot.sha256,
          bytes: snapshot.bytes.length,
        });
        assertArtifactReadActive(options?.signal);
        return ok(report);
      });
    } catch (cause) {
      return err(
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
}
