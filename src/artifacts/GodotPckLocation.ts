import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import type { ByteSource } from "../domain/byteSource.js";
import {
  hasGodotPckHeader,
  readGodotPckTrailerFacts,
  type GodotPckTrailerFacts,
} from "../domain/godotPckFormat.js";
import { readExactArtifactSource } from "./ArtifactFileRange.js";
import { assertArtifactReadActive } from "../resources/index.js";

export interface GodotPckLocation {
  readonly start: number;
  readonly end: number;
  readonly embedded: boolean;
}

/** Located pack facts borrowed with the descriptor that produced them. */
export interface GodotPckAdmission {
  readonly kind: "godot-pck";
  readonly source: StableRegularFileDescriptor;
  readonly location: GodotPckLocation;
}

type DeclaredGodotPckTrailer = Extract<
  GodotPckTrailerFacts,
  { readonly state: "declared" }
>;

/** A malformed declaration remains distinct from an examined missing marker. */
export type EmbeddedGodotPckObservation =
  | { readonly state: "absent" }
  | {
      readonly state: "invalid-extent" | "header-mismatch";
      readonly declaration: DeclaredGodotPckTrailer;
    }
  | {
      readonly state: "located";
      readonly declaration: DeclaredGodotPckTrailer;
      readonly start: number;
      readonly header: Buffer;
    };

/**
 * Observe an admitted source of at least 12 bytes. Caller-owned exact reads retain
 * admission, cancellation, budgets and range evidence; read failures propagate.
 */
export const observeEmbeddedGodotPck = async (
  size: number,
  headerBytes: 4 | 20,
  read: (offset: number, bytes: number, end: number) => Promise<Buffer>,
): Promise<EmbeddedGodotPckObservation> => {
  const trailer = await read(size - 12, 12, size);
  const declaration = readGodotPckTrailerFacts(trailer, size);
  if (declaration.state === "absent") return declaration;
  const { start, end, packBytes } = declaration;
  if (start === null || packBytes < BigInt(headerBytes))
    return { state: "invalid-extent", declaration };
  const header = await read(start, headerBytes, end);
  if (!hasGodotPckHeader(header))
    return { state: "header-mismatch", declaration };
  return { state: "located", declaration, start, header };
};

/** Recognize a standalone header or the exact engine trailer; never scan payloads. */
export const locateGodotPck = async (
  source: ByteSource,
  signal?: AbortSignal,
): Promise<GodotPckLocation | undefined> => {
  assertArtifactReadActive(signal);
  const { size } = source;
  if (!Number.isSafeInteger(size) || size < 4) return undefined;
  const read = (offset: number, length: number, end: number) =>
    readExactArtifactSource("godot-pck", source, offset, length, end, signal);
  const magic = await read(0, 4, size);
  if (hasGodotPckHeader(magic)) return { start: 0, end: size, embedded: false };
  if (size < 12) return undefined;
  const observation = await observeEmbeddedGodotPck(size, 4, read);
  if (observation.state !== "located") return undefined;
  return {
    start: observation.start,
    end: observation.declaration.end,
    embedded: true,
  };
};
