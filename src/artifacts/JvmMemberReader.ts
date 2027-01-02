import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  MAX_JVM_CLASS_IDENTITY_BYTES,
  parseJvmClassMetadata,
} from "../domain/java/jvmClassFile.js";
import {
  jvmMemberInputSchema,
  JvmClassNamePage,
  JvmMemberPage,
  JvmReferencePage,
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
    const { table, ...selection } = jvmMemberInputSchema.parse(parameters);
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
    const page =
      table === "references"
        ? new JvmReferencePage({ table, ...selection }, target.jvmClass)
        : table === "interfaces" || table === "class_constants"
          ? new JvmClassNamePage({ table, ...selection }, target.jvmClass)
          : new JvmMemberPage({ table, ...selection }, target.jvmClass);
    if (parseJvmClassMetadata(snapshot.bytes, page) === null)
      throw new ArtifactReaderFailure(
        "unavailable",
        "The admitted JVM class structure could not be read.",
      );
    return page.result();
  }, signal);
