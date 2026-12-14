import { createHash } from "node:crypto";
import type { JavaScriptArtifactFile } from "../../src/domain/javascript/javascriptArtifactFiles.js";

/** Build one included JavaScript artifact from its exact source text. */
export const javaScriptWorkerSource = (
  path: string,
  value: string,
): JavaScriptArtifactFile => ({
  path,
  sha256: createHash("sha256").update(value).digest("hex"),
  container_sha256: "1".repeat(64),
  bytes: Buffer.byteLength(value),
  inventory_artifact_id: "fixture-source",
  kind: "javascript",
  unpacked: false,
  text: { included: true, value },
});

/** Build the fixed inventory row used by artifact ordering and revocation tests. */
export const inventorySource = (path: string): JavaScriptArtifactFile => ({
  path,
  container_sha256: "a".repeat(64),
  sha256: "b".repeat(64),
  bytes: 20,
  inventory_artifact_id: path,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value: "export const x = 1;" },
});

/** Build a cache test input with caller-selected artifact and content identities. */
export const cacheSourceFile = (
  path: string,
  text: string,
  sha256: string,
): JavaScriptArtifactFile => ({
  path,
  container_sha256: "a".repeat(64),
  sha256,
  bytes: Buffer.byteLength(text),
  inventory_artifact_id: `art_${sha256}`,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value: text },
});
