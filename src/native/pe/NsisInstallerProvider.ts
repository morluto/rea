import { projectPeBinaryFailure } from "./PeBinaryFailure.js";
import {
  projectArtifactCloseFailure,
  type StableArtifactSnapshot,
  readStableArtifact,
  assertArtifactReadActive,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { NsisInstallerPort } from "../../ports/binaryDiagnostics/NsisInstallerPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { InspectNsisInstallerInput } from "../../domain/native/nsisInstaller.js";
import { peOverlayFileLimit } from "../../domain/native/peOverlay.js";
import { err, ok } from "../../domain/result.js";
import { NSIS_INSTALLER_PROVIDER } from "../../domain/investigationProviders.js";
import { parseNsisInstaller } from "./NsisInstallerParser.js";

const OPERATION = "inspect_nsis_installer";

/** Portable NSIS first-header reader over one bounded, identity-checked regular file. */
export class NsisInstallerProvider implements NsisInstallerPort {
  readonly identity = NSIS_INSTALLER_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  async close(): Promise<void> {
    try {
      await this.#resources.close();
    } catch (cause: unknown) {
      throw projectArtifactCloseFailure(
        cause,
        NSIS_INSTALLER_PROVIDER.id,
        OPERATION,
      );
    }
  }

  async inspect(input: InspectNsisInstallerInput, options?: ExecutionOptions) {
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
        const report = parseNsisInstaller(snapshot.bytes, {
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
            providerId: NSIS_INSTALLER_PROVIDER.id,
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
