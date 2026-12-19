import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { ManagedImageLocation } from "./ManagedImageLocation.js";

export interface DotnetAssemblyAdmission {
  readonly kind: "dotnet-assembly";
  readonly source: StableRegularFileDescriptor;
  readonly location: ManagedImageLocation;
}
