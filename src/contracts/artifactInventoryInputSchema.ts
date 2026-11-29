import { z } from "zod";

import { artifactIntegrityPolicySchema } from "../domain/artifactIntegrityPolicy.js";
import { artifactReaderLimitsInputSchema } from "../domain/artifactReaderLimits.js";

/** Exact caller boundary for deterministic artifact inventory. */
export const artifactInventoryInputSchema = z.strictObject({
  integrity_policy: artifactIntegrityPolicySchema,
  artifact_limits: artifactReaderLimitsInputSchema
    .exactOptional()
    .describe(
      "Per-call Bun, .NET bundle, Node SEA, Godot, Android sparse image and Android vbmeta producer admission, plus optional aggregate expanded plaintext work. Omitted fields retain existing defaults; changes apply on the next call without restart. Independent of summary/paging and MCP response limits.",
    ),
});
