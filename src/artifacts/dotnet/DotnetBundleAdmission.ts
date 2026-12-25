import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";

export interface DotnetBundleAdmission {
  readonly kind: "dotnet-bundle";
  readonly source: StableRegularFileDescriptor;
  readonly headerOffset: number;
}
