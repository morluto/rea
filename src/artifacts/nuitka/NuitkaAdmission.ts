import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { NuitkaLocatedStructure } from "../../domain/nuitka/NuitkaStructureProbe.js";

export interface NuitkaAdmission {
  readonly kind: "nuitka";
  readonly source: StableRegularFileDescriptor;
  readonly structure: NuitkaLocatedStructure;
  readonly slices?: readonly NuitkaLocatedStructure[];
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
