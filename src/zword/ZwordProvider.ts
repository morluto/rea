import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { DoctorProviderInspection } from "../ports/DoctorProviderInspection.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { isAbsolute } from "node:path";
import { accessSync, constants } from "node:fs";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type {
  AnalysisProviderCandidate,
  ProviderAvailability,
  ProviderTargetSupport,
  CapabilityDescriptor,
  AnalysisProfileResolutionOptions,
} from "../ports/AnalysisProvider.js";
import {
  createAnalysisProfile,
  type AnalysisProfileCommitment,
} from "../domain/analysisProfile.js";
import { ok, err } from "../domain/result.js";
import { ZWORD, ZWORD_OPERATIONS } from "./ZwordProviderMetadata.js";
import {
  ZwordClient,
  runZword,
  zwordDialect,
  executableIdentity,
} from "./ZwordClient.js";

export class ZwordProvider implements AnalysisProviderCandidate {
  readonly #resources = new ArtifactResourceScope();
  hasPendingOwnedResources() {
    return this.#resources.hasPending;
  }
  async closeOwnedResources() {
    if (!this.#resources.hasPending) return ok(null);
    try {
      await this.#resources.retryCleanup();
      return ok(null);
    } catch (cause) {
      return err(
        new ProviderCleanupError(
          "zword",
          this.#resources.cleanupResources,
          { reason: "Zword version probe cleanup failed." },
          { cause },
        ),
      );
    }
  }
  constructor(private readonly command: string) {}
  identity() {
    return ZWORD;
  }
  inspectAvailability(): ProviderAvailability {
    const diagnostics = { command: this.command };
    if (!isAbsolute(this.command))
      return {
        status: "unavailable",
        code: "not_configured",
        reason: "Zword needs an absolute executable path.",
        remediation: "Set REA_ZWORD_COMMAND to the absolute path of zword.",
        diagnostics,
      };
    try {
      accessSync(this.command, constants.X_OK);
    } catch {
      return {
        status: "unavailable",
        code: "executable_missing",
        reason: "Cannot execute Zword.",
        remediation: "Check REA_ZWORD_COMMAND and file permissions.",
        diagnostics,
      };
    }
    return { status: "available", code: null, reason: null, diagnostics };
  }
  capabilities(): readonly CapabilityDescriptor[] {
    const a = this.inspectAvailability();
    return ZWORD_OPERATIONS.map((operation) => ({
      provider: ZWORD,
      operation,
      ...(a.status === "available"
        ? { available: true as const, reason: null }
        : {
            available: false as const,
            reason: a.reason,
            availabilityCode: a.code,
            remediation: a.remediation,
          }),
      effects: {
        mutatesArtifact: false,
        launchesProcess: true,
        mayShowUi: false,
        mayAccessNetwork: false,
        mayWriteFilesystem: true,
        changesPermissions: false,
        requiresRoot: false,
      },
      limitations: [
        "Zword infers function boundaries and pseudocode from native bytes.",
      ],
    }));
  }
  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport {
    const diagnostics = { format: target.format };
    if (target.kind !== "executable")
      return {
        status: "unsupported",
        code: "target_kind_unsupported",
        reason: "Zword requires a native executable.",
        diagnostics,
      };
    if (!["mach-o", "elf", "pe"].includes(target.format))
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason: "Select a thin Mach-O, ELF or PE image.",
        diagnostics,
      };
    if (
      target.format === "pe" &&
      (target.managed || target.executableRole === "non-executable")
    )
      return {
        status: "unsupported",
        code: target.managed
          ? "managed_target_unsupported"
          : "target_role_unsupported",
        reason: "Zword requires a native executable PE image.",
        diagnostics,
      };
    if (target.architecture !== "arm64" && target.architecture !== "x86_64")
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason: "Select an x86-64 or ARM64 image.",
        diagnostics,
      };
    return { status: "supported", code: null, reason: null, diagnostics };
  }
  async inspectDoctor(
    options: AnalysisProfileResolutionOptions,
  ): Promise<DoctorProviderInspection> {
    const base = {
      id: ZWORD.id,
      configured: this.command.length > 0,
      providerVersion: null,
      registrationEnvironment: {},
    };
    if (!this.command) return { ...base, available: false, checks: [] };
    const availability = this.inspectAvailability();
    if (availability.status !== "available")
      return {
        ...base,
        available: false,
        checks: [
          {
            name: "command",
            ok: false,
            classification: "missing_dependency",
            detail: availability.reason,
            code: availability.code,
            remediation: availability.remediation,
          },
        ],
      };
    try {
      await this.#version(options);
      return {
        ...base,
        available: true,
        providerVersion: "0.2.4",
        registrationEnvironment: { REA_ZWORD_COMMAND: this.command },
        checks: [
          {
            name: "version",
            ok: true,
            classification: "healthy",
            detail: "Zword 0.2.4",
            code: null,
            remediation: null,
          },
        ],
      };
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      const failure = projectAnalysisError(
        classifyProviderFailure(
          cause,
          zwordDialect("resolve_analysis_profile", options.signal),
        ),
      );
      return {
        ...base,
        available: false,
        checks: [
          {
            name: "version",
            ok: false,
            classification: "runtime_failure",
            detail: failure.message,
            code: failure.code,
            remediation: failure.remediation.action,
            details: { probe_failure: failure },
          },
        ],
      };
    }
  }
  async #version(options?: AnalysisProfileResolutionOptions) {
    const executable = await executableIdentity(this.command);
    return runZword(
      this.command,
      ["--version"],
      (text) => {
        const build = text.trim();
        if (!/^zword (0\.2\.4)(?: |$)/u.test(build))
          throw new Error("Expected zword 0.2.4");
        return { build, executable };
      },
      {
        executable,
        scope: options?.resourceScope ?? this.#resources.forCloseOwners(),
        operation: "resolve_analysis_profile",
        signal: options?.signal,
      },
    );
  }
  async resolveAnalysisProfile(
    _target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ) {
    try {
      const verified = await this.#version(options);
      return ok({
        profile: createAnalysisProfile(
          { ...ZWORD, version: "0.2.4" },
          { command: this.command, ...verified },
        ),
      });
    } catch (cause) {
      return err(
        classifyProviderFailure(
          cause,
          zwordDialect("resolve_analysis_profile", options?.signal),
        ),
      );
    }
  }
  createClient(target: BinaryTarget, profile?: AnalysisProfileCommitment) {
    if (
      !profile ||
      profile.provider.id !== ZWORD.id ||
      profile.parameters.command !== this.command
    )
      throw new Error("Zword requires its resolved profile.");
    return new ZwordClient(this.command, target, profile);
  }
}
