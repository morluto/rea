import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { ManagedImageLocation } from "./ManagedImageLocation.js";

/** The managed directories located in this unchanged, borrowed descriptor. */
export interface DotnetAssemblyAdmission {
  readonly kind: "dotnet-assembly";
  readonly source: StableRegularFileDescriptor;
  readonly location: ManagedImageLocation;
}
