import { z } from "zod";

export const artifactIntegrityPolicySchema = z
  .enum(["fail", "record-and-continue"])
  .default("fail");

export type ArtifactIntegrityPolicyName = z.infer<
  typeof artifactIntegrityPolicySchema
>;
