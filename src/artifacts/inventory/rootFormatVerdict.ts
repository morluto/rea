import { recognizeArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import type { RawInventoryIdentity } from "../../domain/native/rawInventory.js";
import { createArtifactClassificationProbe } from "../ArtifactClassificationProbe.js";
import { classifyArtifactHeader } from "./ArtifactGraphConstruction.js";

export const createRootFormatClassifier = (fileSize: number) => {
  const probe = createArtifactClassificationProbe(undefined, "root", fileSize);
  return {
    write: (bytes: Uint8Array): void => probe.write(bytes),
    finish: (): RawInventoryIdentity => {
      if (fileSize === 0) return { verdict: "unrecognised" };
      const evidence = probe.finish(fileSize);
      const { format } = classifyArtifactHeader(evidence, fileSize);
      if (format !== "file" && format !== "unknown")
        return { verdict: "recognised", format };
      const claim = recognizeArtifactFormat({
        ...evidence,
        fileSize,
        espFlashLayout: false,
      });
      if (claim?.state === "refused")
        return {
          verdict: "refused",
          format: claim.format,
          reason: claim.reason,
        };
      return format === "unknown"
        ? {
            verdict: "refused",
            format: null,
            reason:
              "An executable or class header is present, but its structure could not be read.",
          }
        : { verdict: "unrecognised" };
    },
  };
};
