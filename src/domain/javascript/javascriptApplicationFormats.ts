import type { ArtifactFormatId } from "../artifactGraph.js";

const JAVASCRIPT_APPLICATION_FORMATS: ReadonlySet<string> = new Set([
  "javascript-bundle",
  "hermes-bytecode",
] satisfies ArtifactFormatId[]);

export const isJavaScriptApplicationFormat = (format: string): boolean =>
  JAVASCRIPT_APPLICATION_FORMATS.has(format);
