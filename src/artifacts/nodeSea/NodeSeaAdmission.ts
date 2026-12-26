import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { DecodedNodeSeaBlob } from "./NodeSeaBlob.js";
import type { NodeSeaLocation } from "./NodeSeaLocation.js";
import type { NodeSeaReaderLimits } from "../../domain/artifactReaderLimits.js";

export interface NodeSeaAdmission {
  readonly kind: "node-sea";
  readonly source: StableRegularFileDescriptor;
  readonly location: NodeSeaLocation;
  readonly decoded: DecodedNodeSeaBlob;
  readonly limits?: NodeSeaReaderLimits;
}
