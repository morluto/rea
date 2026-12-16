import type { ArtifactIntegrityCheck } from "../../domain/artifactOperationError.js";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  truncatedArtifact,
} from "../../resources/index.js";

const FORMAT = "pyinstaller";

export type PyInstallerFailure =
  | {
      readonly reason: "malformed" | "truncated" | "limit";
      readonly message: string;
    }
  | {
      readonly reason: "integrity";
      readonly message: string;
      readonly integrityCheck: ArtifactIntegrityCheck;
    };

export const pyInstallerReaderFailure = (
  error: PyInstallerFailure,
): ArtifactReaderFailure => {
  switch (error.reason) {
    case "integrity":
      return new ArtifactReaderFailure(error.reason, error.message, {
        integrityCheck: error.integrityCheck,
      });
    case "malformed":
      return malformedArtifact(FORMAT, error.message);
    case "truncated":
      return truncatedArtifact(FORMAT, error.message);
    case "limit":
      return new ArtifactReaderFailure(error.reason, error.message);
  }
};

export const pyInstallerFailure = (
  reason: "malformed" | "truncated" | "limit",
  message: string,
): PyInstallerFailure => ({ reason, message });

export const pyInstallerLayoutFailure = (
  message: string,
): PyInstallerFailure => ({
  reason: "integrity",
  message,
  integrityCheck: "layout-consistency",
});
