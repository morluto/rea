import type { Entry } from "@zip.js/zip.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import type { JarManifestMetadata } from "../domain/formatMetadata/jarMetadata.js";
import {
  JDK_DEFAULT_MAX_MANIFEST_BYTES,
  parseJarMultiRelease,
} from "../domain/java/jarManifest.js";
import { decodeLimit, ParseFailureError } from "../domain/parseFailure.js";
import { assertArtifactReadActive } from "./ArtifactFileOperation.js";
import type { ArtifactReaderTraversal } from "./ArtifactReader.js";
import { isZipFileEntry, readBoundedZipMember } from "./boundedZipMember.js";

const observation = (
  status: JarManifestMetadata["status"],
  manifestPath: string | null = null,
  multiRelease: boolean | null = null,
): JarManifestMetadata => ({
  kind: "jar-manifest",
  status,
  multi_release: multiRelease,
  manifest_path: manifestPath,
  limit_bytes: status === "limit" ? JDK_DEFAULT_MAX_MANIFEST_BYTES : null,
});

export interface ZipJarManifest {
  readonly entry: Entry;
  readonly integrity: ArtifactIntegrityPolicyName;
  crcFailed?: boolean;
}

export const observeZipJarManifest = async (
  manifest: ZipJarManifest | null | undefined,
  coverage: ArtifactReaderTraversal,
  signal?: AbortSignal,
): Promise<JarManifestMetadata> => {
  if (manifest === null) return observation("ambiguous");
  if (coverage.status !== "complete")
    return observation("incomplete-directory");
  if (manifest === undefined) return observation("absent", null, false);
  const { entry } = manifest;
  const path = Buffer.from(entry.rawFilename).toString("ascii");
  if (
    manifest.crcFailed ||
    !isZipFileEntry(entry) ||
    entry.symlink ||
    entry.encrypted
  )
    return observation("unreadable", path);
  try {
    const bytes = await readBoundedZipMember(
      entry,
      signal,
      JDK_DEFAULT_MAX_MANIFEST_BYTES,
      () =>
        decodeLimit("jar", "JAR manifest exceeds the JDK size limit", {
          name: "JAR manifest byte limit",
          maximum: JDK_DEFAULT_MAX_MANIFEST_BYTES,
        }),
    );
    const multiRelease = parseJarMultiRelease(bytes);
    return multiRelease === undefined
      ? observation("malformed", path)
      : observation("present", path, multiRelease);
  } catch (failure: unknown) {
    assertArtifactReadActive(signal);
    return observation(
      failure instanceof ParseFailureError && failure.failure.kind === "limit"
        ? "limit"
        : "unreadable",
      path,
    );
  }
};
