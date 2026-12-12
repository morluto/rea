import type { ArtifactFormatId } from "../artifactGraph.js";

/**
 * Inventory formats that hold an application's JavaScript: source text or
 * compiled Hermes bytecode. Membership names the component and its runtime
 * family; it does not claim the logic was analyzed.
 */
const JAVASCRIPT_APPLICATION_FORMATS: ReadonlySet<string> = new Set([
  "javascript-bundle",
  "hermes-bytecode",
] satisfies ArtifactFormatId[]);

/** Whether an inventoried format is an application's JavaScript component. */
export const isJavaScriptApplicationFormat = (format: string): boolean =>
  JAVASCRIPT_APPLICATION_FORMATS.has(format);
