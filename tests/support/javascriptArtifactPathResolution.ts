import { JavaScriptJsonDocuments } from "../../src/application/javascript/JavaScriptJsonDocuments.js";
import {
  resolveArtifactPathByContext,
  type ResolveArtifactPathInput,
} from "../../src/application/javascript/JavaScriptArtifactPathResolution.js";

export const resolveStandaloneArtifactPath = (
  input: Omit<ResolveArtifactPathInput, "jsonDocuments">,
) =>
  resolveArtifactPathByContext({
    ...input,
    jsonDocuments: new JavaScriptJsonDocuments(),
  });
