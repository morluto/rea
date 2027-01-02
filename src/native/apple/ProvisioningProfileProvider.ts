import {
  compareSignedEntitlements,
  unavailableEntitlements,
} from "../../domain/apple/signedEntitlementComparison.js";
import {
  isProvisioningProfileBudget,
  PROVISIONING_PROFILE_FORMAT,
  provisioningProfileBudgetLimit,
  type EntitlementComparison,
  type InspectProvisioningProfileInput,
  type ProvisioningProfileReport,
} from "../../domain/apple/provisioningProfile.js";
import {
  bufferByteSource,
  type ByteSource,
  type PrefixedByteSource,
} from "../../domain/byteSource.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import { PROVISIONING_PROFILE_PROVIDER } from "../../domain/investigationProviders.js";
import {
  decodeLimit,
  type LimitRef,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { err, ok } from "../../domain/result.js";
import { hasZipSignature } from "../../domain/zipPackageFormat.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type {
  ProvisioningBundleSelection,
  ProvisioningProfilePort,
} from "../../ports/binaryDiagnostics/ProvisioningProfilePort.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../../providers/offlineArtifactFailure.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
  readStableArtifact,
  withStableArtifactHandle,
} from "../../resources/index.js";
import { readMachoEntitlements } from "./MachoEntitlements.js";
import { readIpaBundle } from "./ProvisioningProfileIpa.js";
import {
  parseProvisioningProfile,
  type ParsedProvisioningProfile,
} from "./ProvisioningProfileParser.js";

const OPERATION = "inspect_provisioning_profile";
const HEADER_PREFIX_BYTES = 4096;

const LIMITATIONS = {
  trust:
    "Signatures and certificate chains are reported, not verified, and nothing establishes that Apple issued the profile.",
  target: "Names and other decoded text come from the target.",
  noSelection:
    "Entitlements were not compared because a profile file was selected; select the app bundle or IPA to compare them.",
  allowlist:
    "A claim that is not in the allowlist is not proof that the app fails to run: Apple documents only part of the entitlements macOS leaves unrestricted.",
  otherProfiles:
    "The IPA has other bundles with their own profile, listed in other_profiles; select one with bundle_path.",
} as const;

interface ActiveRead {
  readonly path: string;
  readonly budget: "max_file_bytes" | "max_profile_bytes";
}

export class ProvisioningProfileProvider implements ProvisioningProfilePort {
  readonly identity = PROVISIONING_PROFILE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      PROVISIONING_PROFILE_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectProvisioningProfileInput,
    bundle: ProvisioningBundleSelection | undefined,
    options?: ExecutionOptions,
  ) {
    let active: ActiveRead = { path: input.path, budget: "max_file_bytes" };
    let identity:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    const observedAt = new Date();
    const open = <Value>(
      path: string,
      use: (
        source: PrefixedByteSource,
        artifact: ProvisioningProfileReport["artifact"],
      ) => Promise<Value>,
    ): Promise<Value> => {
      active = { path, budget: "max_file_bytes" };
      identity = undefined;
      return withStableArtifactHandle(
        path,
        input.max_file_bytes,
        {
          retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
          signal: options?.signal,
          resourceScope: this.#resources,
          onIdentity: (verified) => {
            identity = verified;
          },
        },
        (handle) =>
          use(handle, { path, sha256: handle.sha256, bytes: handle.size }),
      );
    };
    const inspectBundle = async (
      selected: ProvisioningBundleSelection,
    ): Promise<ProvisioningProfileReport> => {
      let profile: ParsedProvisioningProfile | null = null;
      if (selected.profile !== null) {
        active = { path: selected.profile, budget: "max_profile_bytes" };
        const { bytes } = await readStableArtifact(
          selected.profile,
          input.max_profile_bytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        profile = parseProvisioningProfile(selected.profile, bytes, observedAt);
      }
      return open(selected.executable, async (source, artifact) =>
        report(artifact, "bundle", observedAt, profile, {
          bundle: {
            path: selected.path,
            platform: selected.platform,
            executable: selected.executable,
          },
          entitlement_comparison: await comparison(
            source,
            profile,
            selected.platform,
          ),
        }),
      );
    };
    const inspectFile = (): Promise<ProvisioningProfileReport> =>
      open(input.path, async (source, artifact) => {
        if (!hasZipSignature(source.prefix)) {
          if (source.size > input.max_profile_bytes)
            throw decodeLimit(
              PROVISIONING_PROFILE_FORMAT,
              `The profile exceeds the ${String(input.max_profile_bytes)}-byte max_profile_bytes budget`,
              {
                name: "max_profile_bytes",
                maximum: input.max_profile_bytes,
                required: source.size,
              },
            );
          const bytes = await source.readRange(0, source.size);
          return report(
            artifact,
            "profile",
            observedAt,
            parseProvisioningProfile(input.path, bytes, observedAt),
            { limitations: [LIMITATIONS.noSelection] },
          );
        }
        const ipa = await readIpaBundle(
          OPERATION,
          source,
          input,
          options?.signal,
        );
        const profile =
          ipa.profile === null
            ? null
            : parseProvisioningProfile(
                ipa.profile.path,
                ipa.profile.bytes,
                observedAt,
              );
        return report(artifact, "ipa", observedAt, profile, {
          bundle: {
            path: ipa.path,
            platform: "other",
            executable: ipa.executable.path,
          },
          entitlement_comparison:
            ipa.executable.status === "read"
              ? await comparison(
                  bufferByteSource(ipa.executable.bytes),
                  profile,
                  "other",
                )
              : unavailableEntitlements(ipa.executable.reason),
          other_profiles: [...ipa.otherProfiles],
          limitations:
            ipa.otherProfiles.length === 0 ? [] : [LIMITATIONS.otherProfiles],
        });
      });
    try {
      return ok(
        await this.#resources.run(
          () => (bundle === undefined ? inspectFile() : inspectBundle(bundle)),
          options?.signal,
        ),
      );
    } catch (cause: unknown) {
      return err(failure(cause, input, active, identity));
    }
  }
}

const DECODED_FORMATS = [PROVISIONING_PROFILE_FORMAT, "plist", "xml"];

const isDecodeLimit = (cause: unknown): cause is ParseFailureError<"limit"> =>
  DECODED_FORMATS.some((format) => isParseLimit(cause, format));

const decodeRecovery = ({ name, maximum, required }: LimitRef) => {
  if (!isProvisioningProfileBudget(name))
    return fixedAllowanceOptions(
      `The ${name.replaceAll("-", " ")} allowance`,
      "parser",
      { limit: maximum },
    );
  const limit = provisioningProfileBudgetLimit(name, maximum, required);
  if (required !== undefined && required > limit.maximum)
    return fixedAllowanceOptions(
      `${name} maximum`,
      name === "max_entries" ? "count" : "input",
      { limit: limit.maximum, unit: limit.unit },
    );
  return { retryable: false as const, limit };
};

const comparison = async (
  executable: ByteSource,
  profile: ParsedProvisioningProfile | null,
  platform: "macos" | "other",
): Promise<EntitlementComparison> => {
  try {
    return compareSignedEntitlements(
      await readMachoEntitlements(executable),
      profile?.allowlist ?? null,
      platform,
      profile !== null,
    );
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return unavailableEntitlements(cause.message);
  }
};

const report = (
  artifact: ProvisioningProfileReport["artifact"],
  selection: ProvisioningProfileReport["selection"],
  observedAt: Date,
  profile: ParsedProvisioningProfile | null,
  {
    limitations = [],
    ...facts
  }: Partial<
    Pick<
      ProvisioningProfileReport,
      "bundle" | "entitlement_comparison" | "other_profiles" | "limitations"
    >
  >,
): ProvisioningProfileReport => ({
  artifact,
  selection,
  observed_at: observedAt.toISOString(),
  bundle: null,
  profile: profile?.facts ?? null,
  entitlement_comparison: null,
  other_profiles: [],
  ...facts,
  limitations: [
    ...(profile === null ? [] : [LIMITATIONS.trust, LIMITATIONS.target]),
    ...(facts.entitlement_comparison?.claims.some(
      ({ result }) => result === "not-in-allowlist",
    ) === true && facts.bundle?.platform === "macos"
      ? [LIMITATIONS.allowlist]
      : []),
    ...limitations,
    ...(profile?.limitations ?? []),
  ],
});

const failure = (
  cause: unknown,
  input: InspectProvisioningProfileInput,
  active: ActiveRead,
  identity: { readonly sha256: string; readonly bytes: number } | undefined,
) =>
  projectOfflineArtifactFailure(
    cause,
    {
      providerId: PROVISIONING_PROFILE_PROVIDER.id,
      operation: OPERATION,
      path: active.path,
      description: "provisioning profile",
      recognise: (failed) => {
        if (!isDecodeLimit(failed)) return undefined;
        const { limit } = failed.failure;
        return parseLimitConstraint(
          OPERATION,
          limit.name === "max_entries" ? "capacity" : "memory",
          failed,
          { path: active.path, ...decodeRecovery(limit) },
        );
      },
      fileSize: artifactFileSizeConstraintFor(
        OPERATION,
        PROVISIONING_PROFILE_FORMAT,
        () =>
          provisioningProfileBudgetLimit(active.budget, input[active.budget]),
      ),
    },
    identity,
  );
