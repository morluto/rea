import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { electronFuseFailure } from "../electron/ElectronFuseFailures.js";
import { basename, dirname } from "node:path";

import {
  unsupportedTarget,
  AnalysisTargetFailureError,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { resolveElectronFuseTarget } from "../electron/ElectronFusePath.js";
import { readElectronFuseImage } from "../electron/ElectronFuseReader.js";

const OPERATION = "capture_electron_scenario" as const;
const NODE_CLI_INSPECT_ARGUMENTS_FUSE_INDEX = 3;

export interface InspectArgumentsPreflightOptions {
  readonly signal?: AbortSignal;
  readonly resources?: ArtifactResourceScope;
  readonly readFuseImage?: typeof readElectronFuseImage;
}

const appBundleDirectoryOf = (executablePath: string): string | null => {
  let current = dirname(executablePath);
  while (true) {
    if (basename(current).endsWith(".app")) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

export const assertNodeCliInspectArgumentsSupported = async (
  executablePath: string,
  options?: InspectArgumentsPreflightOptions,
): Promise<void> => {
  assertArtifactReadActive(options?.signal);
  const reader = options?.readFuseImage ?? readElectronFuseImage;
  try {
    let targetPath = executablePath;
    const bundleDir = appBundleDirectoryOf(executablePath);
    if (bundleDir !== null) {
      try {
        const resolved = await resolveElectronFuseTarget(
          bundleDir,
          options?.signal,
        );
        targetPath = resolved.file.path;
      } catch (cause: unknown) {
        if (isAborted(options?.signal)) throw cause;
        targetPath = executablePath;
      }
    }

    const image = await reader(targetPath, {
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      ...(options?.resources === undefined
        ? {}
        : { resources: options.resources }),
    });
    if (image.slices.length === 0) return;

    const { architecture } = HOST_PLATFORM;
    const hostArchitecture = architecture === "x64" ? "x86_64" : architecture;
    const targetSlice =
      image.slices.find((slice) => slice.architecture === hostArchitecture) ??
      image.slices[0];

    if (targetSlice === undefined) return;

    for (const sentinel of targetSlice.sentinels) {
      if (sentinel.wire_version !== 1) continue;
      const fuse = sentinel.fuses.find(
        (entry) =>
          entry.index === NODE_CLI_INSPECT_ARGUMENTS_FUSE_INDEX ||
          entry.name === "EnableNodeCliInspectArguments",
      );
      if (fuse?.state === "disabled" || fuse?.state === "removed") {
        throw unsupportedTarget(
          OPERATION,
          executablePath,
          "electron",
          "Target binary disables the EnableNodeCliInspectArguments fuse; Node CLI inspector arguments are ignored and active scenario capture cannot attach. Active capture can still run against an Electron development build or a stock Electron runtime with the extracted app.",
          {
            field: "EnableNodeCliInspectArguments",
            related: { operations: ["inspect_electron_page"] },
          },
        );
      }
    }
  } catch (cause: unknown) {
    if (cause instanceof AnalysisTargetFailureError) throw cause;
    if (
      cause instanceof ArtifactReaderFailure &&
      (cause.cleanup !== undefined || cause.reason === "cancelled")
    )
      throw electronFuseFailure(
        cause,
        executablePath,
        OPERATION,
        "executable_path",
      );
    assertArtifactReadActive(options?.signal);
  }
};
