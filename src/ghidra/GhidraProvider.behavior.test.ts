import { setImmediate } from "node:timers/promises";
import { failedInspectionDescriptor } from "../../tests/fixtures/processInspectionCleanup.js";
import { ghidraFailureOutput } from "./GhidraDiagnostics.js";
import {
  ghidraKnownProviderDefectLimitations,
  unverifiedGhidraBuildLimitation,
} from "./GhidraReleasePolicy.js";
import { ghidraProducerIdentity } from "./GhidraProducerIdentity.js";
import {
  ProcessOwnershipInspectionCancelled,
  ProcessOwnershipIdentityBatchFailure,
} from "../process/ProcessInspectionCancellation.js";
import { bridgeRequestOversizeError } from "../config/bridgeMaxRequestBytes.js";
import { z } from "zod";
import { GHIDRA_LITERAL_CANDIDATES_LIMITATION } from "./GhidraLiteralSearch.js";
import {
  EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
  existingProjectCapabilities,
  ghidraEmptyIncomingReferencesLimitation,
  ghidraEmptyRangeReferencesLimitation,
  ghidraEmptyDossierIncomingLimitation,
  ghidraEmptyExternalOutgoingLimitation,
  ghidraEmptyInstructionOutgoingLimitation,
  ghidraEmptyOutgoingReferencesLimitation,
  ghidraEmptyXrefsLimitation,
  ghidraNotInListingLimitation,
  ghidraNotInProcedureLimitation,
  limitationsFor,
  type GhidraSessionSource,
} from "./GhidraProviderCapabilities.js";
import { AnalysisProviderRegistry } from "../application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../application/binary/BinarySessionComposition.js";
import { analysisProviderCandidate } from "../contracts/toolOutputSchemaPrimitives.js";
import {
  ProcessOutputTokenScanner,
  type ProviderProcessOutputToken,
} from "../process/ProcessOutputTokenScanner.js";
import { runtimeExhaustion } from "../process/RuntimeExhaustion.js";
import { GhidraNativeAotSnapshotOwner } from "./GhidraNativeAotSnapshotOwner.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import {
  AnalysisError,
  primaryAnalysisError,
  resolvedAnalysisError,
  type AnalysisCallerLifetime,
} from "../domain/analysisErrorBase.js";
import { ProviderInspectionScope } from "../ports/ProviderInspectionScope.js";
import { ok as javaProbeOk, err, ok } from "../domain/result.js";
import type { GhidraJavaObservation } from "./GhidraJavaProbe.js";
import type { GhidraSeedReport } from "./GhidraAnalysisSeeds.js";
import type { GhidraDisabledAnalyzerReport } from "./GhidraDisabledAnalyzers.js";
import type { GhidraAnalyzerOptionReport } from "./GhidraAnalyzerOptions.js";
import type { GhidraAnalyzerOption } from "../config/ghidraAnalyzerOptions.js";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { DEFAULT_GHIDRA_STARTUP_TIMEOUT_MS } from "../domain/analysisResourceLimits.js";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  phaseArrival,
  phaseGate,
} from "../../tests/support/lifecycleHarness.js";
import * as nativeLoader from "../windows/WindowsNativeLoader.js";
import {
  fixtureDosLoadImage,
  fixtureDosComLoadImage,
  fixtureDosComLoaderLoadImage,
  compareDosClientFixture,
} from "./GhidraLoadImage.fixture.js";
import { fixtureRawBinaryLoadImage } from "./GhidraRawBinaryLoadImage.fixture.js";
import {
  nativeAotPeDigest,
  nativeAotPeFixture,
  nativeAotPeHeaderIndirectionFixture,
  nativeAotPeOptionalHeaderFixture,
  nativeAotPeVirtualSectionFixture,
} from "../../tests/fixtures/nativeaotPe.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { functionDossierSchema } from "../domain/native/functionDossier.js";
import {
  compactInstruction,
  compactReference,
} from "../domain/native/nativeInstruction.fixture.js";
import {
  ghidraFunctionDossier,
  ghidraFunctionIdentity,
  ghidraReferenceEdge,
} from "../domain/ghidraValues.fixture.js";

import { parseConfig } from "../config/parseConfig.js";
import { runtimeAnalysisConfig } from "../config/runtimeAnalysisSettings.js";
import { AnalysisSettings } from "../application/AnalysisSettings.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { parseExecutableHeader } from "../domain/binaryTarget.js";
import { elf, thinMach } from "../domain/binaryTarget.fixture.js";
import { GhidraProvider } from "./GhidraProvider.js";
import type { GhidraExtensionResult } from "./extensions/GhidraExtensions.js";
import { GhidraClient, type GhidraTargetSnapshot } from "./GhidraClient.js";
import type { GhidraProviderClientFactory } from "./GhidraProviderClient.js";
import type { GhidraClientOptions } from "./GhidraClientTypes.js";
import {
  ghidraMissingProgramGuidance,
  ghidraProjectOwnerGuidance,
  ghidraRejectedSettingGuidance,
  ghidraStartupTimeoutGuidance,
} from "./GhidraSessionErrorProjection.js";
import { GhidraLaunchError, GhidraHeadlessLauncher } from "./GhidraLauncher.js";
import { strippedMachoWithMain } from "./GhidraMachoEntryHint.fixture.js";
import { ghidraMachoMainEntryCandidate } from "./GhidraMachoEntryHint.js";
import {
  ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
  encryptedMacho,
  encryptedUniversalMacho,
} from "../domain/apple/machoEncryption.fixture.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
} from "../domain/analysisErrorCore.js";
import type { GhidraInstallationHost } from "./GhidraInstallation.js";
import {
  GHIDRA_MUTATING_OPERATIONS,
  GHIDRA_SESSION_CAPABILITIES,
  type GhidraSessionInfo,
  ghidraPdbLimitations,
} from "./GhidraSessionValues.js";
import type { Result } from "../domain/result.js";
import { GhidraSessionError } from "./GhidraSessionError.js";
import { GhidraRemoteError } from "./protocol.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import { silentLogger } from "../logger.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import {
  createFunctionCoordinateContext,
  functionCoordinateContextsEqual,
} from "../domain/native/functionCoordinateContext.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import { existingGhidraAnalysisProfile } from "./GhidraAnalysisProfile.js";
import {
  createAnalysisExecution,
  type AnalysisOperation,
} from "../ports/AnalysisProvider.js";
import { AnalysisSnapshotCache } from "../application/binary/AnalysisSnapshotCache.js";
import { createEvidence } from "../domain/evidence.js";
import { createEvidenceBundle } from "../domain/evidenceBundle.js";
import {
  snapshotBinding,
  snapshotMatchesProfile,
} from "../domain/analysisSnapshot.js";
import {
  admittedRawLoad,
  rawLoadAtEntry,
} from "../domain/rawBinary.fixture.js";
import { releaseOwnedCleanup } from "../../tests/support/cleanupRelease.js";

const GHIDRA_SESSION_RETAINED = "The Ghidra session remains usable.";
const GHIDRA_ANNOTATIONS_RETAINED =
  "The active analysis session and annotations remain available.";
const GHIDRA_PROJECT_PROFILE_MISMATCH =
  "Selected Ghidra project content no longer matches the profile committed by open_binary; when it changed is not established";
const INSTALL = "/opt/ghidra_12.2_PUBLIC";
afterEach(() => vi.restoreAllMocks());
const installationHost = (
  platform: NodeJS.Platform = "linux",
): GhidraInstallationHost => ({
  platform,
  architecture: "x64",
  readText: () => "application.version=12.2\napplication.java.min=25\n",
  executable: () => true,
  probeJava: () =>
    javaProbeOk<GhidraJavaObservation>({
      osArch: "amd64",
      osName: platform === "win32" ? "Windows 11" : "Linux",
      version: "25.0.1",
      major: 25,
      home: "/usr/lib/jvm/jdk-25",
      bits: 64,
      runtime: "jdk",
      vmName: "OpenJDK 64-Bit Server VM",
    }),
});

const provider = (
  host = installationHost(),
  clientFactory?: GhidraProviderClientFactory,
  environment: Readonly<Record<string, string>> = {},
): GhidraProvider => {
  const config = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL, ...environment });
  if (!config.ok) throw config.error;
  return new GhidraProvider(
    config.value,
    silentLogger,
    {},
    host,
    clientFactory,
  );
};

const boundProfile = async (ghidra: GhidraProvider, target: BinaryTarget) => {
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok) throw resolved.error;
  if (resolved.value.profile === null)
    throw new Error("Expected a bound Ghidra profile");
  return resolved.value.profile;
};

const boundClient = async (ghidra: GhidraProvider, target: BinaryTarget) =>
  ghidra.createClient(target, await boundProfile(ghidra, target));

const createElfClient = (ghidra: GhidraProvider) =>
  boundClient(ghidra, executableTarget("elf", "x86_64"));

const session = (
  overrides: Partial<ReturnType<GhidraProviderClientFactory>> = {},
): ReturnType<GhidraProviderClientFactory> => ({
  start: () => Promise.resolve(ok(sessionInfo())),
  callTool: () => Promise.resolve(ok(null)),
  close: () => Promise.resolve(ok(null)),
  ...overrides,
});

const startAtNativeAotBase = async () => {
  const info = sessionInfo();
  return ok({ ...info, target: { ...info.target, image_base: "0x140000000" } });
};

const nativeAotClient = (
  bytes: Buffer,
  overrides: Parameters<typeof session>[0],
) =>
  boundClient(
    provider(installationHost(), () => session(overrides)),
    { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) },
  );

const heldSnapshotDescriptor = () => {
  const resources = ["controlled snapshot descriptor"];
  const cleanup = new ProviderCleanupError("ghidra", resources, {
    reason: "controlled close failure",
  });
  const lease = new AnalysisCleanupLease(async () => {}, resources);
  lease.bindCleanupError(cleanup);
  onTestFinished(() => lease.release());
  return { cleanup, lease };
};

it("refuses every entry point while its launch settings are invalid", async () => {
  const ghidra = provider(
    {
      ...installationHost(),
      probeJava: () => {
        throw new Error("a refused provider must not inspect the installation");
      },
    },
    () => {
      throw new Error("a refused provider must not launch Ghidra");
    },
    { REA_GHIDRA_PROJECT_PATH: "/projects/packed.gzf" },
  );
  const target = executableTarget("elf", "x86_64");
  const { availability, capabilities } =
    await ghidra.inspectReadinessSnapshot();
  expect(availability).toMatchObject({
    status: "unavailable",
    code: "open_options_invalid",
    remediation: expect.stringContaining("REA_GHIDRA_PROJECT_PATH"),
  });
  expect(capabilities).toEqual(ghidra.capabilities());
  expect(capabilities.some(({ available }) => available)).toBe(false);
  const profile = await ghidra.resolveAnalysisProfile(target);
  const executed = await ghidra
    .createClient(target)
    .execute("procedure_info", { procedure: "main" });
  for (const result of [profile, executed]) {
    if (result.ok) throw new Error("Expected a configuration refusal");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "configuration_invalid",
      details: { settings: [{ setting: "REA_GHIDRA_PROJECT_PATH" }] },
    });
  }
});

it.each(["mixed-inspection", "held-inspection", "ordinary-launch"] as const)(
  "preserves public %s failure through a real client",
  async (kind) => {
    const root = await createTestTempDirectory(
      "rea-ghidra-inspection-projection-",
    );
    const path = join(root, "inert.elf");
    const bytes = elf(2, 1, 62);
    await writeFile(path, bytes);
    const held =
      kind === "held-inspection"
        ? await failedInspectionDescriptor(root)
        : undefined;
    const physical = new Error("physical native identity read failure");
    const reason = { caller: "stop after physical identity failure" };
    const observations = new Map([
      [
        44,
        {
          state: "unavailable" as const,
          reason: "completed sibling observation",
        },
      ],
    ]);
    const batch = new ProcessOwnershipIdentityBatchFailure(
      [
        { pid: 42, requestIndex: 0, cause: physical },
        {
          pid: 43,
          requestIndex: 1,
          cause: new ProcessOwnershipInspectionCancelled(reason),
        },
        ...(held === undefined
          ? []
          : [{ pid: 45, requestIndex: 2, cause: held.failure }]),
      ],
      observations,
    );
    const source = kind === "ordinary-launch" ? physical : batch;
    let attempts = 0;
    const ghidra = provider(
      {
        ...installationHost(),
        readText: () =>
          "application.version=12.2\napplication.release.name=PUBLIC\napplication.java.min=21\n",
      },
      (options) => {
        if (!(options.launcher instanceof GhidraHeadlessLauncher))
          throw new Error("Expected the production headless launcher");
        return new GhidraClient({
          ...options,
          launcher: new GhidraHeadlessLauncher({
            ...options.launcher.options,
            javaLaunch: async () => ({
              command: "/must-not-execute",
              arguments: [],
              environment: {},
            }),
            spawnProcess: async () => {
              attempts++;
              throw source;
            },
          }),
        });
      },
    );
    const target: BinaryTarget = {
      ...executableTarget("elf", "x86_64"),
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const client = await boundClient(ghidra, target);
    try {
      const result = await client.execute("health", {});
      if (result.ok) throw new Error("Expected startup failure");
      expect(attempts).toBe(1);
      expect(result.error.cleanupIncomplete).toBe(held !== undefined);
      const projected = projectAnalysisError(result.error);
      expect(projected.code).toBe(
        held === undefined ? "execution_failure" : "cleanup_incomplete",
      );
      if (kind !== "ordinary-launch") {
        const primary = primaryAnalysisError(result.error);
        expect(primary).toMatchObject({ operation: "health" });
        const [cancelled, ...rest] = primary.secondaryFailures;
        expect(rest).toEqual([]);
        if (cancelled === undefined || !("inspectionFailure" in cancelled))
          throw new Error("Lost normalized mixed cancellation");
        expect(cancelled.cause).toBe(reason);
        expect(cancelled.inspectionFailure).toBe(batch);
        expect(batch.observations).toBe(observations);
        if (!(primary.cause instanceof AnalysisError))
          throw new Error("Missing normalized physical primary");
        expect(primary.cause.cause).toBe(batch);
        held?.allow();
        const closed = await client.close();
        if (!closed.ok) throw closed.error;
        expect(result.error.cleanupIncomplete).toBe(false);
        expect(projectAnalysisError(result.error)).toMatchObject({
          code: "execution_failure",
          details: {
            secondary_failures: [
              expect.objectContaining({ code: "cancelled" }),
            ],
          },
        });
        expect(primaryAnalysisError(result.error).secondaryFailures[0]).toBe(
          cancelled,
        );
      } else {
        expect(result.error.secondaryFailures).toEqual([]);
        expect(result.error.cause).toBeInstanceOf(GhidraSessionError);
        expect(projected.details?.diagnostics).toMatchObject({
          failure_kind: "start",
        });
      }
    } finally {
      held?.allow();
      await client.close();
    }
  },
);

it.each(["readiness", "client"] as const)(
  "keeps completed Java prerequisite failure primary across late cancellation in %s",
  async (consumer) => {
    const controller = new AbortController();
    const reason = { request: "late Java cancellation" };
    let armed = false;
    let nativeCreates = 0;
    const base = installationHost();
    const ghidra = provider(
      {
        ...base,
        probeJava: (command, environment, options) => {
          if (!armed) return base.probeJava(command, environment, options);
          controller.abort(reason);
          return err({
            _tag: "GhidraJavaProbeFailure",
            code: "version_unresolved",
            detail: "completed invalid Java report",
          });
        },
      },
      () => {
        nativeCreates++;
        throw new Error("A failed prerequisite cannot create a native client");
      },
    );
    const client =
      consumer === "client" ? await createElfClient(ghidra) : undefined;
    armed = true;
    try {
      if (client === undefined) {
        const availability = await ghidra.inspectAvailability({
          signal: controller.signal,
        });
        expect(availability).toMatchObject({
          status: "unavailable",
          diagnostics: { java_probe_failure: { code: "version_unresolved" } },
        });
      } else {
        const result = await client.execute(
          "analyze_function",
          {},
          { signal: controller.signal },
        );
        if (result.ok)
          throw new Error("Expected physical prerequisite failure");
        expect(result.error).toMatchObject({
          _tag: "ProviderAdapterError",
          operation: "analyze_function",
          diagnostics: { java_probe_failure: { code: "version_unresolved" } },
        });
        expect(projectAnalysisError(result.error).code).toBe(
          "execution_failure",
        );
      }
      expect(nativeCreates).toBe(0);
    } finally {
      await client?.close();
      await ghidra.closeOwnedResources();
    }
  },
);

it.each([
  { rea_version: "6.8.0", sources_sha256: "0".repeat(64) },
  { rea_version: "6.9.0", sources_sha256: "0".repeat(64) },
])(
  "retains Evidence from an earlier producer $rea_version without replaying its old projection",
  async (producer) => {
    const target = peTarget("x86_64");
    const resolved = await provider().resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("Expected admitted PE profile");
    const current = resolved.value.profile;
    const prior = createAnalysisProfile(current.provider, {
      ...current.parameters,
      producer,
    });
    const operation = "search_procedures";
    const parameters = { pattern: "wmain" };
    const limitations = ["An earlier REA producer projected this result."];
    const cache = new AnalysisSnapshotCache();
    cache.record({
      target,
      profile: prior,
      operation,
      parameters,
      execution: createAnalysisExecution([], prior.provider, {
        subject: target,
        analysisProfile: prior,
        limitations,
      }),
    });
    const evidence = createEvidence(target, prior.provider, {
      operation,
      parameters,
      result: [],
      analysisProfile: prior,
      limitations,
    });
    const exported = cache.export(
      target,
      prior,
      createEvidenceBundle([evidence]),
    );
    if (!exported.ok) throw exported.error;
    const imported = new AnalysisSnapshotCache();
    expect(imported.import(exported.value, undefined, () => ok(0)).ok).toBe(
      true,
    );
    expect(
      imported.lookup(target, current, operation, parameters),
    ).toBeUndefined();
    expect(
      imported.lookup(target, prior, operation, parameters)?.limitations,
    ).toEqual(expect.arrayContaining(limitations));
    expect(exported.value.evidence_bundle.records).toContainEqual(evidence);
  },
);

it("states the fresh-session and pseudocode boundaries", () => {
  const functionNotes = limitationsFor("analyze_function").join("\n");
  expect(functionNotes).toMatch(/auto.analysis.*complete/iu);
  expect(functionNotes).toMatch(
    /original executable bytes (?:are unchanged|are never written|remain unmodified)/iu,
  );
  const pseudocodeNotes = limitationsFor("procedure_pseudo_code").join("\n");
  expect(pseudocodeNotes).toMatch(/not original source/iu);
  expect(pseudocodeNotes).toMatch(/not text.equivalent to Hopper/iu);
});

it("carries the inspected release identity into the production launcher", async () => {
  const launchers: GhidraHeadlessLauncher[] = [];
  const ghidra = provider(
    {
      ...installationHost(),
      readText: () =>
        "application.version=12.2\napplication.release.name=PUBLIC\napplication.java.min=21\n",
    },
    (options) => {
      launchers.push(options.launcher as GhidraHeadlessLauncher);
      return session();
    },
  );
  const client = await createElfClient(ghidra);
  expect(launchers).toHaveLength(0);
  expect((await client.execute("health", {})).ok).toBe(true);
  expect(launchers[0]?.options).toMatchObject({
    configurationDirectoryName: "ghidra_12.2_PUBLIC",
  });
  await client.close();
});

it("launches the installation that resolved the profile without probing Java again", async () => {
  const base = installationHost();
  let probes = 0;
  const launchers: GhidraHeadlessLauncher[] = [];
  const ghidra = provider(
    {
      ...base,
      probeJava: (command, environment, options) => {
        probes++;
        return base.probeJava(command, environment, options);
      },
    },
    (options) => {
      launchers.push(options.launcher as GhidraHeadlessLauncher);
      return session();
    },
  );
  const target = executableTarget("elf", "x86_64");
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok || resolved.value.profile === null)
    throw new Error("Expected a bound Ghidra profile");
  const { profile, createClient } = resolved.value;
  if (createClient === undefined)
    throw new Error("Expected an installation-bound client factory");
  expect(probes).toBe(1);

  const bound = createClient(target, profile);
  expect((await bound.execute("health", {})).ok).toBe(true);
  await bound.close();
  expect(probes).toBe(1);
  expect(launchers).toHaveLength(1);

  const other = createClient(executableTarget("pe", "x86_64"), profile);
  expect((await other.execute("health", {})).ok).toBe(true);
  await other.close();
  expect(probes).toBe(2);
  await ghidra.closeOwnedResources();
});

describe("Ghidra provider", () => {
  it("commits DOS loader and real-mode language while retaining the CPU family", async () => {
    const ghidra = provider();
    const target: BinaryTarget = {
      path: "/tmp/legacy.exe",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "dos-mz",
      architecture: "x86",
      availableArchitectures: ["x86"],
    };
    expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    expect(resolved.ok && resolved.value).toMatchObject({
      profile: {
        parameters: {
          target_format: "dos-mz",
          architecture: "x86",
          loader: "MzLoader",
          language_id: "x86:LE:16:Real Mode",
          compiler_spec_id: "default",
          load_segment: "0x1000",
          address_coordinates: "linear-byte-offset",
        },
      },
    });
  });
  it("admits parsed Hexagon ELF targets through Ghidra profile selection and declines them on Windows", async () => {
    const parsed = parseExecutableHeader(elf(1, 1, 164), "x64");
    if (!parsed.ok) throw new Error("Expected valid Hexagon ELF target");
    const target: BinaryTarget = {
      path: "/tmp/chre_pal.so",
      sha256: "a".repeat(64),
      kind: "executable",
      ...parsed.value,
    };
    const ghidra = provider();
    expect(ghidra.inspectTargetSupport(target)).toMatchObject({
      status: "supported",
    });
    const resolved = await ghidra.resolveAnalysisProfile(target);
    expect(resolved.ok && resolved.value).toMatchObject({
      profile: {
        parameters: {
          target_format: "elf",
          architecture: "hexagon",
          loader: "auto-from-header",
          language_id: "auto-from-header",
          compiler_spec_id: "auto-default",
        },
      },
    });
    const windows = provider(installationHost("win32"));
    expect(windows.inspectTargetSupport(target)).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });
  it("re-observes the exact installation for each fresh task without launching Ghidra", async () => {
    let probeCount = 0;
    const host: GhidraInstallationHost = {
      ...installationHost(),
      probeJava: () => {
        probeCount += 1;
        return javaProbeOk<GhidraJavaObservation>({
          osArch: "amd64",
          osName: "Linux",
          version: "25.0.1",
          major: 25,
          home: "/usr/lib/jvm/jdk-25",
          bits: 64,
          runtime: "jdk",
        });
      },
    };
    const ghidra = provider(host);

    expect(ghidra.capabilities()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "list_procedures",
          effects: expect.objectContaining({
            mutatesArtifact: false,
            mayShowUi: false,
            mayWriteFilesystem: true,
          }),
        }),
        expect.objectContaining({
          operation: "analyze_function",
          limitations: expect.arrayContaining([
            expect.stringContaining(
              "unresolved targetless flows remain unknown",
            ),
          ]),
        }),
      ]),
    );
    expect(await ghidra.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: {
        install_dir: INSTALL,
        provider_version: "12.2",
        java_version: "25.0.1",
      },
    });
    expect(await ghidra.inspectAvailability()).toMatchObject({
      status: "available",
    });
    expect(probeCount).toBe(2);
  });

  it("separates target kind, format, and concrete architecture", () => {
    const ghidra = provider();
    expect(
      ghidra.inspectTargetSupport(executableTarget("elf", "x86_64")),
    ).toMatchObject({
      status: "supported",
    });
    expect(
      ghidra.inspectTargetSupport(executableTarget("pe", "arm64")),
    ).toMatchObject({
      status: "supported",
    });
    expect(
      ghidra.inspectTargetSupport({
        path: "/tmp/fixture.asar",
        sha256: "a".repeat(64),
        kind: "archive",
        format: "asar",
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_kind_unsupported",
    });
    expect(
      ghidra.inspectTargetSupport({
        path: "/tmp/fixture.js",
        sha256: "a".repeat(64),
        kind: "artifact",
        format: "javascript",
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_kind_unsupported",
    });
  });
});

describe("Ghidra Xtensa ELF support", () => {
  it("admits parsed Xtensa targets through profile selection", async () => {
    const parsed = parseExecutableHeader(elf(1, 1, 94), "x64");
    if (!parsed.ok || parsed.value.architecture !== "xtensa")
      throw new Error("Expected valid Xtensa ELF target");
    const target: BinaryTarget = {
      path: "/tmp/esp32s3.elf",
      sha256: "a".repeat(64),
      kind: "executable",
      ...parsed.value,
      xtensa: {
        ...parsed.value.xtensa,
        abi: { status: "declared", abi: "windowed" },
        literals: { status: "declared", literals: "pc-relative" },
      },
    };
    const ghidra = provider();
    expect(ghidra.inspectTargetSupport(target)).toMatchObject({
      status: "supported",
    });
    const resolved = await ghidra.resolveAnalysisProfile(target);
    expect(resolved.ok && resolved.value).toMatchObject({
      profile: {
        parameters: {
          target_format: "elf",
          architecture: "xtensa",
          loader: "auto-from-header",
          language_id: "auto-from-header",
          compiler_spec_id: "auto-default",
        },
      },
    });
  });
});

describe("Ghidra raw-binary profile", () => {
  it("admits raw 6502 on Windows and binds its 16-bit language without mutation authority", async () => {
    const ghidra = provider(installationHost("win32"));
    const target: BinaryTarget = {
      path: "/tmp/6502.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "6502",
      availableArchitectures: ["6502"],
      rawLoad: rawLoadAtEntry("0x008001"),
    };
    expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      architecture: "6502",
      loader: "BinaryLoader",
      language_id: "6502:LE:16:default",
      compiler_spec_id: "default",
      entry_point: "0x8001",
      language_selection: "caller-supplied",
    });
    expect(
      ghidra
        .capabilities()
        .some(({ available, effects }) => available && effects.mutatesArtifact),
    ).toBe(false);
  });
  it("commits BinaryLoader language and caller-supplied entry", async () => {
    const ghidra = provider();
    const target: BinaryTarget = {
      path: "/tmp/ecu.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "arm",
      availableArchitectures: ["arm"],
      rawLoad: rawLoadAtEntry("0x08000000"),
    };
    expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    expect(resolved.ok && resolved.value).toMatchObject({
      profile: {
        parameters: {
          target_format: "raw-binary",
          architecture: "arm",
          loader: "BinaryLoader",
          language_id: "ARM:LE:32:v7",
          compiler_spec_id: "default",
          language_selection: "caller-supplied",
          entry_point: "0x8000000",
        },
      },
    });
    const shifted = await ghidra.resolveAnalysisProfile({
      ...target,
      rawLoad: rawLoadAtEntry("0x8001000"),
    });
    expect(resolved.ok && shifted.ok).toBe(true);
    if (!resolved.ok || !shifted.ok || resolved.value.profile === null)
      throw new Error("expected raw-binary profiles");
    expect(shifted.value.profile?.digest).toEqual(expect.any(String));
    expect(shifted.value.profile?.digest).not.toBe(
      resolved.value.profile.digest,
    );
    const windows = provider(installationHost("win32"));
    expect(windows.inspectTargetSupport(target).status).toBe("unsupported");
  });
  it("binds raw m68k to the big-endian 68000 language outside Windows P0", async () => {
    const target: BinaryTarget = {
      path: "/tmp/m68k.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "m68k",
      availableArchitectures: ["m68k"],
      rawLoad: rawLoadAtEntry("0x00001000"),
    };
    const ghidra = provider();
    expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      target_format: "raw-binary",
      architecture: "m68k",
      loader: "BinaryLoader",
      language_id: "68000:BE:32:default",
      compiler_spec_id: "default",
      language_selection: "caller-supplied",
      entry_point: "0x1000",
    });
    expect(
      provider(installationHost("win32")).inspectTargetSupport(target),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });
});

describe("Ghidra raw 8051 support", () => {
  it("binds raw 8051 to the 16-bit MCS-51 language outside Windows P0", async () => {
    const target: BinaryTarget = {
      path: "/tmp/8051.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "8051",
      availableArchitectures: ["8051"],
      rawLoad: rawLoadAtEntry("0x0"),
    };
    const ghidra = provider();
    expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      target_format: "raw-binary",
      architecture: "8051",
      loader: "BinaryLoader",
      language_id: "8051:BE:16:default",
      compiler_spec_id: "default",
      language_selection: "caller-supplied",
      entry_point: "0x0",
    });
    expect(
      provider(installationHost("win32")).inspectTargetSupport(target),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });
});

describe("Ghidra raw mcs96 support", () => {
  it("binds raw mcs96 to the 16-bit MCS96 language outside Windows P0", async () => {
    const target: BinaryTarget = {
      path: "/tmp/mcs96.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "mcs96",
      availableArchitectures: ["mcs96"],
      rawLoad: rawLoadAtEntry("0x2080"),
    };
    const ghidra = provider();
    expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      target_format: "raw-binary",
      architecture: "mcs96",
      loader: "BinaryLoader",
      language_id: "MCS96:LE:16:default",
      compiler_spec_id: "default",
      language_selection: "caller-supplied",
      entry_point: "0x2080",
    });
    expect(
      provider(installationHost("win32")).inspectTargetSupport(target),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });
});

describe("Ghidra Mach-O slice support", () => {
  it("declines parsed thin arm64_32 Mach-O targets, naming every admitted family", () => {
    const parsed = parseExecutableHeader(
      thinMach(0xcefaedfe, 0x0200000c),
      "arm64",
    );
    if (!parsed.ok) throw new Error("Expected valid arm64_32 Mach-O target");
    const support = provider().inspectTargetSupport({
      path: "/tmp/watch.o",
      sha256: "a".repeat(64),
      kind: "executable",
      ...parsed.value,
    });
    if (support.status !== "unsupported") throw new Error("Expected a refusal");
    expect(support.code).toBe("architecture_unsupported");
    expect(support.reason.match(/\w+/gu)).toEqual(
      expect.arrayContaining([
        "arm64_32",
        "x86",
        "x86_64",
        "arm",
        "arm64",
        "mips",
        "riscv",
        "powerpc",
        "hexagon",
        "xtensa",
        "6502",
        "m68k",
        "8051",
        "mcs96",
      ]),
    );
  });
  it("admits universal targets with an admitted slice and refuses unenforceable ones", () => {
    const ghidra = provider();
    const universal: BinaryTarget = {
      path: "/tmp/fixture",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "mach-o-universal",
      architecture: "arm64",
      availableArchitectures: ["x86_64", "arm64"],
      universalSlice: { offset: 0, size: 32 },
    };

    expect(ghidra.inspectTargetSupport(universal)).toMatchObject({
      status: "supported",
    });
    expect(
      ghidra.inspectTargetSupport(executableTarget("mach-o", "arm64")),
    ).toMatchObject({ status: "supported" });
    for (const unenforceable of [
      { ...universal, availableArchitectures: ["x86_64"] as const },
      {
        path: universal.path,
        sha256: universal.sha256,
        kind: "executable",
        format: "mach-o",
        architecture: "arm64",
        availableArchitectures: ["x86_64", "arm64"],
      } satisfies BinaryTarget,
    ])
      expect(ghidra.inspectTargetSupport(unenforceable)).toMatchObject({
        status: "unsupported",
        code: "architecture_unsupported",
        reason: expect.stringContaining("universal Mach-O"),
        diagnostics: {
          architecture: "arm64",
          available_architectures: unenforceable.availableArchitectures,
        },
      });
  });
  it("opens a selected project's universal Program under its container digest", async () => {
    const root = await createTestTempDirectory("rea-universal-project-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const options: GhidraClientOptions[] = [];
    const ghidra = provider(
      installationHost(),
      (clientOptions) => {
        options.push(clientOptions);
        return {
          start: async () => ok(sessionInfo()),
          callTool: async () => ok(null),
          close: async () => ok(null),
        };
      },
      { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
    );
    onTestFinished(async () => {
      await ghidra.closeOwnedResources();
    });
    const target: BinaryTarget = {
      path: "/tmp/fixture",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "mach-o-universal",
      architecture: "arm64",
      availableArchitectures: ["x86_64", "arm64"],
      universalSlice: { offset: 0, size: 32 },
    };
    const client = await boundClient(ghidra, target);
    await client.execute("list_procedures", {});
    await client.close();
    expect(options).toMatchObject([
      {
        existingProject: true,
        universalSlice: { offset: 0, size: 32 },
        universalContainerImport: true,
      },
    ]);
  });
});

describe("Ghidra platform support", () => {
  it.each([
    { architecture: "arm", languageId: "ARM:LE:32:v7" },
    { architecture: "arm64", languageId: "AARCH64:LE:64:v8A" },
  ] as const)(
    "records explicit Windows $architecture processor selection without claiming loader selection",
    async ({ architecture, languageId }) => {
      const directory = await createTestTempDirectory(
        "rea-arm-profile-language-",
      );
      const languages = join(
        directory,
        "Ghidra/Processors/fixture/data/languages",
      );
      await mkdir(languages, { recursive: true });
      await writeFile(
        join(languages, "fixture.ldefs"),
        `<language_definitions><language processor="${architecture === "arm" ? "ARM" : "AARCH64"}" endian="little" size="${architecture === "arm" ? 32 : 64}" variant="fixture" id="${languageId}"><compiler name="Visual Studio" spec="fixture.cspec" id="windows"/></language></language_definitions>`,
      );
      const config = parseConfig({
        GHIDRA_INSTALL_DIR: directory,
        REA_GHIDRA_LANGUAGE_ID: languageId,
        REA_GHIDRA_COMPILER_SPEC_ID: "windows",
      });
      if (!config.ok) throw config.error;
      const ghidra = new GhidraProvider(
        config.value,
        silentLogger,
        {},
        installationHost("win32"),
      );
      const resolved = await ghidra.resolveAnalysisProfile(
        peTarget(architecture),
      );
      if (!resolved.ok) throw resolved.error;
      expect(resolved.value.profile?.parameters).toMatchObject({
        windows_arm_pe_import: "explicit-language",
        windows_arm_pe_machine: peTarget(architecture).peMachine,
        language_id: languageId,
        compiler_spec_id: "windows",
      });
    },
  );

  it("versions the Windows ARM PE import without changing other profile lanes", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const ghidra = provider(installationHost(platform));
      for (const architecture of ["x86", "x86_64", "arm", "arm64"] as const) {
        const resolved = await boundProfile(ghidra, peTarget(architecture));
        const parameters = resolved.parameters;
        if (
          platform === "win32" &&
          (architecture === "arm" || architecture === "arm64")
        )
          expect(parameters).toHaveProperty(
            "windows_arm_pe_import",
            "loader-selected-language",
          );
        else expect(parameters).not.toHaveProperty("windows_arm_pe_import");
        if (
          platform === "win32" &&
          (architecture === "arm" || architecture === "arm64")
        )
          expect(parameters.windows_arm_pe_machine).toBe(
            peTarget(architecture).peMachine,
          );
        else expect(parameters).not.toHaveProperty("windows_arm_pe_machine");
      }
    }
  });

  it("versions loader relocation semantics by database-mutation authority", async () => {
    const semantics = async (platform: NodeJS.Platform) => {
      const resolved = await provider(
        installationHost(platform),
      ).resolveAnalysisProfile(peTarget("x86_64"));
      if (!resolved.ok) throw resolved.error;
      return resolved.value.profile?.parameters.loader_relocation_semantics;
    };
    expect(await semantics("win32")).toBe("read-only-relocation-limitations");
    expect(await semantics("linux")).toBe(
      "volatile-unapplied-relocation-destinations",
    );
    expect(
      existingGhidraAnalysisProfile(
        peTarget("x86_64"),
        { id: "ghidra", name: "Ghidra", version: "12.2" },
        { project_name: "fixture" },
      ).parameters.loader_relocation_semantics,
    ).toBe("read-only-relocation-limitations");
  });

  it.each([
    "annotate_native_function",
    "set_address_name",
    "set_addresses_names",
    "define_native_data_types",
  ])("keeps Windows %s unavailable with actionable recovery", (operation) => {
    const ghidra = provider(installationHost("win32"));
    const capability = ghidra
      .capabilities()
      .find((entry) => entry.operation === operation);
    if (capability === undefined || capability.available)
      throw new Error("Expected unavailable Windows mutation capability");
    expect(capability).toMatchObject({
      available: false,
      reason: "Windows Ghidra P0 does not admit database mutation.",
      availabilityCode: "unsupported_host",
      remediation: expect.stringContaining(
        "No configuration flag enables database edits",
      ),
    });
    expect(capability?.remediation).toContain("WSL2/Linux");
  });
});

describe("Ghidra PE analysis profile identity", () => {
  it("commits the PE role and managed classification to profile identity", async () => {
    const ghidra = provider(installationHost("win32"));
    const application = peTarget("x86_64");
    const library = {
      ...application,
      executableRole: "shared-library",
    } as const;
    const digests = new Set<string>();
    for (const target of [
      application,
      library,
      { ...library, managed: true },
    ]) {
      const resolved = await ghidra.resolveAnalysisProfile(target);
      if (!resolved.ok) throw resolved.error;
      const profile = resolved.value.profile;
      if (profile === null) throw new Error("Expected a PE analysis profile");
      expect(profile.parameters).toMatchObject({
        executable_role: target.executableRole,
        managed: target.managed,
        native_aot_metadata: {
          source_bytes: 128 * 1024 * 1024,
          base_work_units: 64 * 1024 * 1024,
          work_units_per_source_byte: 8,
          working_memory_bytes: 64 * 1024 * 1024,
          report_bytes: 4 * 1024 * 1024,
        },
      });
      digests.add(profile.digest);
    }
    expect(digests.size).toBe(3);
    const nonPe = await boundProfile(ghidra, executableTarget("elf", "x86_64"));
    expect(nonPe.parameters).not.toHaveProperty("native_aot_metadata");
  });
});

describe("Ghidra Windows DOS admission", () => {
  it("admits DOS MZ through the POSIX real-mode import but not explicit COM (#7121)", async () => {
    const windows = provider(installationHost("win32"));
    const target: BinaryTarget = {
      path: "C:\\fixtures\\legacy.exe",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "dos-mz",
      architecture: "x86",
      availableArchitectures: ["x86"],
    };
    expect(windows.inspectTargetSupport(target)).toMatchObject({
      status: "supported",
      diagnostics: { host_platform: "win32", target_format: "dos-mz" },
    });
    expect(
      windows.inspectTargetSupport({ ...target, format: "dos-com" }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
    const resolved = await windows.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value).toMatchObject({
      profile: {
        parameters: {
          loader: "MzLoader",
          language_id: "x86:LE:16:Real Mode",
          load_segment: "0x1000",
        },
      },
    });
  });
});

describe("Ghidra Windows platform support", () => {
  it("keeps Windows P0 unavailable until native isolation authority exists", async () => {
    const reason = "Authored native artifact unavailable diagnostic";
    const native = vi
      .spyOn(nativeLoader, "systemWindowsNativeAuthority")
      .mockReturnValue({
        available: false,
        failureStage: "artifact",
        reason,
      });
    onTestFinished(() => native.mockRestore());
    const ghidra = provider(installationHost("win32"));
    const nativeApplication = peTarget("x86_64");
    for (const architecture of ["x86", "x86_64"] as const)
      expect(ghidra.inspectTargetSupport(peTarget(architecture))).toMatchObject(
        {
          status: "supported",
          diagnostics: {
            host_platform: "win32",
            architecture,
            executable_role: "application",
            managed: false,
          },
        },
      );
    expect(await ghidra.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "runtime_missing",
      reason,
      remediation: expect.any(String),
      diagnostics: {
        windows_native_failure: { stage: "artifact" },
        windows_security: {
          job_object_process_ownership: expect.objectContaining({
            available: false,
            proof: "not-proven",
          }),
          private_runtime_dacl: expect.objectContaining({
            available: false,
            proof: "not-proven",
          }),
          reparse_safe_path_admission: expect.objectContaining({
            available: false,
            proof: "not-proven",
          }),
        },
      },
    });
    expect(ghidra.capabilities()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "list_procedures",
          available: false,
          availabilityCode: "runtime_missing",
          limitations: expect.arrayContaining([
            expect.stringContaining(
              "matching packaged Windows x64 native addon",
            ),
            expect.stringContaining(
              "private DACLs, and Job Object ownership automatically",
            ),
          ]),
        }),
      ]),
    );
    expect(
      ghidra.inspectTargetSupport({
        ...nativeApplication,
        executableRole: "non-executable",
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_role_unsupported",
    });
    expect(
      ghidra.inspectTargetSupport({ ...nativeApplication, managed: true }),
    ).toMatchObject({
      status: "unsupported",
      code: "managed_target_unsupported",
    });
    expect(
      ghidra.inspectTargetSupport(executableTarget("elf", "x86_64")),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining("#elf-targets-on-windows"),
    });
    expect(
      ghidra.inspectTargetSupport(executableTarget("pe", "arm64")).status,
    ).toBe("supported");
    expect(
      ghidra.inspectTargetSupport(executableTarget("pe", "arm")).status,
    ).toBe("supported");
  });
});

describe("Windows Ghidra native failure diagnostics", () => {
  it.each([
    ["artifact", "runtime_missing"],
    ["self-test", "runtime_unavailable"],
    ["inspection", "runtime_unavailable"],
  ] as const)(
    "keeps Windows P0 unavailable after a %s failure",
    async (failureStage, code) => {
      const load = vi
        .spyOn(nativeLoader, "systemWindowsNativeAuthority")
        .mockReturnValue({
          available: false,
          failureStage,
          reason: "Windows native controls are unavailable: missing manifest",
        });
      const ghidra = provider(installationHost("win32"));
      const nativeApplication = peTarget("x86_64");

      for (const architecture of ["x86", "x86_64"] as const)
        expect(
          ghidra.inspectTargetSupport(peTarget(architecture)),
        ).toMatchObject({
          status: "supported",
          diagnostics: {
            host_platform: "win32",
            architecture,
            executable_role: "application",
            managed: false,
          },
        });
      expect(await ghidra.inspectAvailability()).toMatchObject({
        status: "unavailable",
        code,
        reason: expect.stringContaining(
          "Windows native controls are unavailable",
        ),
        remediation: expect.any(String),
        diagnostics: {
          windows_native_failure: { stage: failureStage },
          windows_security: {
            job_object_process_ownership: expect.objectContaining({
              available: false,
              proof: "not-proven",
            }),
            private_runtime_dacl: expect.objectContaining({
              available: false,
              proof: "not-proven",
            }),
            reparse_safe_path_admission: expect.objectContaining({
              available: false,
              proof: "not-proven",
            }),
          },
        },
      });
      expect(load).toHaveBeenCalledTimes(1);
      expect(ghidra.capabilities()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: "list_procedures",
            available: false,
            availabil
