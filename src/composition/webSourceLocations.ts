import { WebSourceLocationService } from "../application/WebSourceLocationService.js";
import { LocalWebSourceLocationArtifacts } from "../browser/assets/WebSourceLocationArtifacts.js";
import { SourceMapDecoder } from "../javascript/sourceMaps/SourceMapDecoder.js";

export const createWebSourceLocationService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  reuseCodec = false,
): WebSourceLocationService =>
  new WebSourceLocationService(
    new LocalWebSourceLocationArtifacts(),
    new SourceMapDecoder({ environment }, reuseCodec),
  );
