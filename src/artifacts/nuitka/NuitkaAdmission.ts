// Format admission for Nuitka standalone/onefile/module artifacts. It binds
// the classified source to the classifier's unique self-consistent structure
// facts, so the reader never re-derives recognition.
import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { NuitkaLocatedStructure } from "../../domain/nuitka/NuitkaStructureProbe.js";

/** Validated Nuitka facts carried with the descriptor that produced them. */
export interface NuitkaAdmission {
  readonly kind: "nuitka";
  readonly source: StableRegularFileDescriptor;
  /** The unique bounded head interpretation confirmed during recognition. */
  readonly structure: NuitkaLocatedStructure;
  /** Independent structures of a fat container, first slice first; omitted
   * for single-carrier images. */
  readonly slices?: readonly NuitkaLocatedStructure[];
  /** Structure bytes consumed by recognition (`metadata_read_bytes`). */
  readonly metadataBytesUsed: number;
}

export const isNuitkaAdmission = (
  admission: unknown,
): admission is NuitkaAdmission =>
  typeof admission === "object" &&
  admission !== null &&
  "kind" in admission &&
  (admission as { kind?: unknown }).kind === "nuitka" &&
  "structure" in admission &&
  ((admission as { structure?: { layout?: unknown } }).structure?.layout ===
    "kax-kay-stream" ||
    (admission as { structure?: { layout?: unknown } }).structure?.layout ===
      "toc" ||
    (admission as { structure?: { layout?: unknown } }).structure?.layout ===
      "metadata-only");
