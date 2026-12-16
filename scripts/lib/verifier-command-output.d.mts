import type { VerifierCommandOutput } from "./verifier-command-owner.mjs";

export function saveVerifierCommandOutput(
  operation: () => Promise<VerifierCommandOutput>,
  paths: { readonly stdout: string; readonly stderr: string },
): Promise<VerifierCommandOutput>;
