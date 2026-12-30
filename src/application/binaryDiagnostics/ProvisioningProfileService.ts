import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";

import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import {
  inspectProvisioningProfileInputSchema,
  provisioningProfileReportSchema,
  type InspectProvisioningProfileInput,
  type ProvisioningProfileReport,
} from "../../domain/apple/provisioningProfile.js";
import type { Evidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type {
  ProvisioningBundleSelection,
  ProvisioningProfilePort,
} from "../../ports/binaryDiagnostics/ProvisioningProfilePort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import {
  resolveAppBundleResourceRoot,
  resolveAppleBundleExecutable,
} from "../AppBundleExecutable.js";
import { ArtifactProviderService } from "../ArtifactProviderService.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";

const OPERATION = "inspect_provisioning_profile";

export class ProvisioningProfileService extends ArtifactProviderService<ProvisioningProfilePort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    let bundle: ProvisioningBundleSelection | undefined;
    return inspection.executeArtifactInspection<
      InspectProvisioningProfileInput,
      ProvisioningProfileReport
    >(
      {
        operation: OPERATION,
        inputSchema: inspectProvisioningProfileInputSchema,
        outputSchema: provisioningProfileReportSchema,
        provider: {
          identity: this.provider.identity,
          inspect: async (input, executionOptions) => {
            const selected = await selectBundle(input, executionOptions);
            if (!selected.ok) return selected;
            bundle = selected.value;
            return this.provider.inspect(input, bundle, executionOptions);
          },
        },
        invalidOutputMessage:
          "Provisioning profile provider returned malformed output or changed artifact identity.",
        validateReport: (report, input) =>
          report.artifact.path === (bundle?.executable ?? input.path) &&
          report.artifact.bytes <= input.max_file_bytes &&
          (report.selection === "bundle") === (bundle !== undefined),
        buildEvidence: (report, identity, parameters) =>
          observedFileEvidence(
            report,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            bundle === undefined || bundle.profile === null
              ? []
              : [{ kind: "artifact-path", path: bundle.profile }],
          ),
      },
      rawInput,
      options,
    );
  }
}

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

const embeddedProfile = async (path: string): Promise<string | null> => {
  try {
    await lstat(path);
    return path;
  } catch (cause: unknown) {
    if (
      cause instanceof Error &&
      (Reflect.get(cause, "code") === "ENOENT" ||
        Reflect.get(cause, "code") === "ENOTDIR")
    )
      return null;
    return path;
  }
};

const selectBundle = async (
  input: InspectProvisioningProfileInput,
  options?: ExecutionOptions,
): Promise<Result<ProvisioningBundleSelection | undefined, AnalysisError>> => {
  if (!(await isDirectory(input.path))) return ok(undefined);
  if (input.bundle_path !== undefined) {
    const message =
      "bundle_path selects a bundle inside an IPA; the selected path is a directory.";
    return err(
      new AnalysisInputError(
        OPERATION,
        {
          conformsToInputContract: true,
          userMessage: message,
          remediationAction:
            "Omit bundle_path and select the bundle directory itself as path, then retry.",
        },
        [{ path: ["bundle_path"], reason: "invalid_value", message }],
      ),
    );
  }
  const root = await resolveAppBundleResourceRoot(input.path);
  if (!root.ok) return root;
  const { canonicalPath, layout } = root.value;
  const executable = await resolveAppleBundleExecutable(
    canonicalPath,
    options?.signal === undefined ? {} : { signal: options.signal },
  );
  if (!executable.ok) return executable;
  const macosProfile = await embeddedProfile(
    join(
      canonicalPath,
      ...(layout === "contents" ? ["Contents"] : []),
      "embedded.provisionprofile",
    ),
  );
  const macos = layout === "contents" || macosProfile !== null;
  return ok({
    path: canonicalPath,
    platform: macos ? "macos" : "other",
    executable: executable.value.executable,
    profile: macos
      ? macosProfile
      : await embeddedProfile(join(canonicalPath, "embedded.mobileprovision")),
  });
};
