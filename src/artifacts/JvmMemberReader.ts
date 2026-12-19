import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  MAX_JVM_CLASS_IDENTITY_BYTES,
  parseJvmClassMetadata,
} from "../domain/java/jvmClassFile.js";
import {
  jvmMemberInputSchema,
  JvmMemberPage,
} from "../domain/java/jvmMembers.js";
import {
  ArtifactReaderFailure,
  type ArtifactResourceScope,
  assertArtifactReadActive,
  assertArtifactSelectedSource,
  readStableArtifact,
  targetDigestChangedFailure,
} from "../resources/index.js";

export const readJvmMemberPage = (
  target: Extract<BinaryTarget, { format: "jvm-class" }>,
  parameters: unknown,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
) =>
  resources.run(async () => {
    const selection = jvmMemberInputSchema.parse(parameters);
    assertArtifactReadActive(signal);
    await assertArtifactSelectedSource(
      target.path,
      target.artifactSelectedPath,
    );
    const snapshot = await readStableArtifact(
      target.path,
      MAX_JVM_CLASS_IDENTITY_BYTES,
      signal,
      undefined,
      resources,
    );
    await assertArtifactSelectedSource(
      target.path,
      target.artifactSelectedPath,
    );
    assertArtifactReadActive(signal);
    if (snapshot.sha256 !== target.sha256)
      throw targetDigestChangedFailure(
        "JVM class",
        target.sha256,
        snapshot.sha256,
      );
    const page = new JvmMemberPage(selection, target.jvmClass);
    if (parseJvmClassMetadata(snapshot.bytes, page) === null)
      throw new ArtifactReaderFailure(
        "unavailable",
        "The admitted JVM class structure could not be read.",
      );
    return page.result();
  });
