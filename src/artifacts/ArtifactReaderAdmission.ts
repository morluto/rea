import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import type { AsarAdmission } from "./AsarArtifactReader.js";
import type { GodotPckAdmission } from "./GodotPckLocation.js";
import type { NodeSeaAdmission } from "./nodeSea/NodeSeaAdmission.js";
import type { PyInstallerAdmission } from "./pyinstaller/PyInstallerAdmission.js";
import type { BunStandaloneAdmission } from "./bun/BunStandaloneAdmission.js";
import type { DenoStandaloneAdmission } from "./deno/DenoStandaloneAdmission.js";
import type { DotnetAssemblyAdmission } from "./dotnet/DotnetAssemblyAdmission.js";
import type { DotnetBundleAdmission } from "./dotnet/DotnetBundleAdmission.js";
import type { SquirrelSetupAdmission } from "./SquirrelSetupArtifactReader.js";
import type { EspFlashAdmission } from "./EspFlashImageArtifactReader.js";

/** Parsed format facts carried with the exact source that established them. */
export type ArtifactFormatAdmission =
  | AsarAdmission
  | GodotPckAdmission
  | NodeSeaAdmission
  | PyInstallerAdmission
  | DotnetBundleAdmission
  | DotnetAssemblyAdmission
  | SquirrelSetupAdmission
  | BunStandaloneAdmission
  | DenoStandaloneAdmission
  | EspFlashAdmission;

export type ArtifactReaderAdmission =
  | StableRegularFileDescriptor
  | ArtifactFormatAdmission;

/** Separate the descriptor from optional format facts without reopening the source. */
export const splitArtifactReaderAdmission = <
  Format extends ArtifactFormatAdmission,
>(
  admitted: StableRegularFileDescriptor | Format | undefined,
): {
  readonly source: StableRegularFileDescriptor | undefined;
  readonly format: Format | undefined;
} =>
  admitted !== undefined && "kind" in admitted
    ? { source: admitted.source, format: admitted }
    : { source: admitted, format: undefined };
