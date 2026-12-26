import { importVerifierSource } from "./verifier-source-loader.mjs";

let implementation;

/** @param {(chunk: unknown) => void} [onStderr] */
export async function createOwnedMcpStdioTransport(
  { gracefulInputCloseMs = 2000, ...options },
  onStderr,
) {
  implementation ??= importVerifierSource(
    new URL("../../src/process/OwnedMcpStdioTransport.ts", import.meta.url)
      .href,
    import.meta.url,
  );
  const { OwnedMcpStdioTransport } = await implementation;
  return new OwnedMcpStdioTransport(options, {
    provider: "artifact-verifier",
    label: "Artifact verifier",
    maxFrameBytes: 10 * 1024 * 1024,
    gracefulInputCloseMs,
    maxDiagnosticBytes: 64 * 1024,
    diagnosticRetention: "tail",
    ...(onStderr === undefined ? {} : { onStderr }),
  });
}
