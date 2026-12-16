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
  ghidraEmptyDossierIncomingLimitation,
  ghidraEmptyExternalOutgoingLimitation,
  ghidraEmptyInstructionOutgoingLimitation,
  ghidraEmptyOutgoingReferencesLimitation,
  ghidraEmptyXrefsLimitation,
  ghidraHealthLimitations,
  ghidraFunctionSeedRecovery,
  ghidraNotInListingLimitation,
  ghidraNotInProcedureLimitation,
  limitationsFor,
  type GhidraSessionSource,
} from "./GhidraProviderCapabilities.js";
import { DEFAULT_GHIDRA_CANCEL_GRACE } from "../config/ghidraCancelGrace.js";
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
import { createDeferred } from "../../tests/fixtures/binarySession.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { waitFor } from "../../tests/support/testWait.js";
import { ProviderInspectionScope } from "../ports/ProviderInspectionScope.js";
import { ok as javaProbeOk, err, ok } from "../domain/result.js";
import type { GhidraJavaObservation } from "./GhidraJavaProbe.js";
import type { GhidraSeedReport } from "./GhidraAnalysisSeeds.js";
import type { GhidraDisabledAnalyzerReport } from "./GhidraDisabledAnalyzers.js";
import type { GhidraAnalyzerOptionReport } from "./GhidraAnalyzerOptions.js";
import type { GhidraAnalyzerOption } from "../config/ghidraAnalyzerOptions.js";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
// Fake-backed provider coverage; real Ghidra verification lives in
// `npm run verify:ghidra` and its focused variants.
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import {
  LOOPBACK_TRANSPORT_MUTATION_REASON,
  LOOPBACK_TRANSPORT_EXTENSION_REASON,
  loopbackTransportLimitations,
} from "./GhidraProviderCapabilities.js";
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

const createElfClient = async (ghidra: GhidraProvider) => {
  const target = executableTarget("elf", "x86_64");
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok) throw resolved.error;
  if (resolved.value.profile === null)
    throw new Error("Expected a bound Ghidra profile");
  return ghidra.createClient(target, resolved.value.profile);
};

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
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("Expected a bound profile");
    const client = ghidra.createClient(target, resolved.value.profile);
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
      return {
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: () => Promise.resolve(ok(null)),
        close: () => Promise.resolve(ok(null)),
      };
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
      return {
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: () => Promise.resolve(ok(null)),
        close: () => Promise.resolve(ok(null)),
      };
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

  // Another target is not the resolved selection, so it inspects again.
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
    // Target resolution adds what `.xtensa.info` declares to the header facts.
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
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    if (resolved.value.profile === null)
      throw new Error("Expected a bound Ghidra profile");
    const client = ghidra.createClient(target, resolved.value.profile);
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
        const resolved = await ghidra.resolveAnalysisProfile(
          peTarget(architecture),
        );
        if (!resolved.ok) throw resolved.error;
        if (resolved.value.profile === null)
          throw new Error("Expected a PE analysis profile");
        const parameters = resolved.value.profile.parameters;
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
    // Windows P0 cannot mark blocks volatile, so its snapshots must not replay
    // as volatile-protected pseudocode.
    expect(await semantics("win32")).toBe("read-only-relocation-limitations");
    expect(await semantics("linux")).toBe(
      "volatile-unapplied-relocation-destinations",
    );
    // POSIX loopback runs read-only: the bridge skips volatile marking, so its
    // profile must not share the Unix socket's volatile digest.
    const loopback = await provider(installationHost("linux"), undefined, {
      REA_GHIDRA_BRIDGE_TRANSPORT: "authenticated-loopback-tcp",
    }).resolveAnalysisProfile(peTarget("x86_64"));
    if (!loopback.ok) throw loopback.error;
    expect(loopback.value.profile?.parameters.loader_relocation_semantics).toBe(
      "read-only-relocation-limitations",
    );
    // A caller's existing project is read-only too, so its saved results must
    // not match a profile that predates the relocation limitation.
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
    const nonPe = await ghidra.resolveAnalysisProfile(
      executableTarget("elf", "x86_64"),
    );
    if (!nonPe.ok || nonPe.value.profile === null)
      throw new Error("Expected a non-PE analysis profile");
    expect(nonPe.value.profile.parameters).not.toHaveProperty(
      "native_aot_metadata",
    );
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
    // ARM64 PE is admitted on Windows P0 (bounded; see docs/providers/windows-ghidra-p0.md).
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
            availabilityCode: code,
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
      });
      const client = ghidra.createClient(nativeApplication);
      const health = await client.execute("health", {});
      if (health.ok)
        throw new Error(
          "Failed native admission must not create a ready client",
        );
      expect(projectAnalysisError(health.error)).toMatchObject({
        code: "capability_unavailable",
        details: {
          reason: "Windows native controls are unavailable: missing manifest",
        },
      });
      expect(load).toHaveBeenCalledTimes(3);
    },
  );
});

describe("Ghidra Windows PE fixture admission", () => {
  it.each(["arm", "arm64"] as const)(
    "does not infer a COFF machine from an unobserved %s family",
    (architecture) => {
      const { peMachine, ...unobserved } = peTarget(architecture);
      expect(peMachine).toBeDefined();
      expect(
        provider(installationHost("win32")).inspectTargetSupport(unobserved),
      ).toMatchObject({
        status: "unsupported",
        code: "architecture_unsupported",
        diagnostics: { pe_machine: null },
      });
    },
  );

  it("admits generated PE32 and PE32+ DLLs and applications while preserving native-only Windows admission", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    await promisify(execFile)(process.execPath, [
      join(root, "scripts/create-ghidra-windows-fixture.mjs"),
    ]);
    const ghidra = provider(installationHost("win32"));
    for (const architecture of ["x86", "x86_64", "arm", "arm64"] as const) {
      for (const dll of [false, true]) {
        const suffix = architecture === "x86_64" ? "" : `-${architecture}`;
        const path = join(
          root,
          "build/fixtures",
          `rea-ghidra-windows${suffix}.${dll ? "dll" : "exe"}`,
        );
        const bytes = await readFile(path);
        const metadata = parseExecutableHeader(bytes, "x64");
        const role = dll ? "shared-library" : "application";
        expect(metadata).toMatchObject({
          ok: true,
          value: {
            format: "pe",
            architecture,
            executableRole: role,
            managed: false,
          },
        });
        if (!metadata.ok) throw new Error(metadata.error);
        if (metadata.value.format !== "pe")
          throw new Error("Expected a PE fixture");
        const target: BinaryTarget = {
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          kind: "executable",
          ...metadata.value,
        };
        expect(ghidra.inspectTargetSupport(target).status).toBe("supported");
        if (architecture === "arm") {
          for (const peMachine of [0x01c0, 0x01c2]) {
            const legacy = Buffer.from(bytes);
            legacy.writeUInt16LE(peMachine, legacy.readUInt32LE(0x3c) + 4);
            const parsed = parseExecutableHeader(legacy, "x64");
            if (!parsed.ok) throw new Error(parsed.error);
            if (parsed.value.format !== "pe")
              throw new Error("Expected a PE fixture");
            expect(parsed.value).toMatchObject({ architecture, peMachine });
            expect(
              ghidra.inspectTargetSupport({
                ...target,
                ...parsed.value,
                sha256: createHash("sha256").update(legacy).digest("hex"),
              }),
            ).toMatchObject({
              status: "unsupported",
              code: "architecture_unsupported",
              diagnostics: { pe_machine: peMachine },
            });
          }
        }
        for (const [candidate, code] of [
          [
            { ...target, executableRole: "non-executable" },
            "target_role_unsupported",
          ],
          [{ ...target, managed: true }, "managed_target_unsupported"],
        ] as const) {
          expect(ghidra.inspectTargetSupport(candidate)).toMatchObject({
            status: "unsupported",
            code,
          });
        }
      }
    }
  });
});

describe("Ghidra companion dSYM profile binding", () => {
  it("commits a sibling dSYM digest into the analysis profile so saved snapshots invalidate when it changes", async () => {
    const root = await createTestTempDirectory("rea-ghidra-companion-");
    const targetPath = join(root, "target");
    const dwarf = join(
      `${targetPath}.dSYM`,
      "Contents",
      "Resources",
      "DWARF",
      "target",
    );
    const target: BinaryTarget = {
      path: targetPath,
      sha256: createHash("sha256").update("target bytes").digest("hex"),
      kind: "executable",
      format: "mach-o",
      architecture: "arm64",
      availableArchitectures: ["arm64"],
    };
    const ghidra = provider();
    try {
      const baseline = await ghidra.resolveAnalysisProfile(target);
      if (!baseline.ok) throw baseline.error;
      const baselineProfile = baseline.value.profile;
      if (baselineProfile === null)
        throw new Error("Expected a bound Ghidra profile");
      expect(baselineProfile.parameters).not.toHaveProperty(
        "companion_dsym_sha256",
      );

      await mkdir(
        join(`${targetPath}.dSYM`, "Contents", "Resources", "DWARF"),
        { recursive: true },
      );
      await writeFile(dwarf, "companion v1");
      const first = await ghidra.resolveAnalysisProfile(target);
      if (!first.ok) throw first.error;
      const firstProfile = first.value.profile;
      if (firstProfile === null)
        throw new Error("Expected a bound Ghidra profile");
      expect(firstProfile.parameters.companion_dsym_sha256).toBe(
        createHash("sha256").update("companion v1").digest("hex"),
      );
      expect(firstProfile.digest).not.toBe(baselineProfile.digest);
      expect(
        snapshotMatchesProfile(snapshotBinding(baselineProfile), firstProfile),
      ).toBe(false);

      await writeFile(dwarf, "companion v2");
      const changed = await ghidra.resolveAnalysisProfile(target);
      if (!changed.ok) throw changed.error;
      const changedProfile = changed.value.profile;
      if (changedProfile === null)
        throw new Error("Expected a bound Ghidra profile");
      expect(changedProfile.parameters.companion_dsym_sha256).toBe(
        createHash("sha256").update("companion v2").digest("hex"),
      );
      expect(changedProfile.digest).not.toBe(firstProfile.digest);
    } finally {
      await ghidra.closeOwnedResources();
    }
  });
});

describe("Ghidra startup configuration", () => {
  it("carries supplied startup settings through configuration, the provider, the timer and timeout diagnostics", async () => {
    const target = executableTarget("elf", "x86_64");
    for (const [raw, expected] of [
      [undefined, DEFAULT_GHIDRA_STARTUP_TIMEOUT_MS],
      ["900000", 900_000],
      ["1260000", 1_260_000],
      ["2147483647", 2_147_483_647],
    ] as const) {
      const config = parseConfig({
        GHIDRA_INSTALL_DIR: INSTALL,
        ...(raw === undefined ? {} : { REA_GHIDRA_STARTUP_TIMEOUT_MS: raw }),
      });
      if (!config.ok) throw config.error;
      let timeout: number | undefined;
      const ghidra = new GhidraProvider(
        config.value,
        silentLogger,
        {},
        installationHost(),
        (options) => {
          timeout = options.startupTimeoutMs;
          return {
            start: () =>
              Promise.resolve(
                err(
                  new GhidraSessionError(
                    "timeout",
                    "Startup deadline elapsed",
                    {},
                  ),
                ),
              ),
            callTool: () => Promise.resolve(ok([])),
            close: () => Promise.resolve(ok(null)),
          };
        },
      );
      const profile = await ghidra.resolveAnalysisProfile(target);
      if (!profile.ok) throw profile.error;
      if (profile.value.profile === null)
        throw new Error("Expected a bound profile");
      const client = ghidra.createClient(target, profile.value.profile);
      try {
        const failure = await client.execute("health", {});
        expect(timeout, String(raw)).toBe(expected);
        expect(failure).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisTimeoutError", timeoutMs: expected },
        });
        if (timeout === undefined)
          throw new Error("Provider omitted startup deadline");
        const deadline = new ProviderStartupDeadline(timeout);
        try {
          expect(await deadline.wait(20)).toBe("elapsed");
          expect(deadline.signal.aborted).toBe(false);
        } finally {
          deadline.dispose();
        }
      } finally {
        await client.close();
      }
    }
  });
});

it("reobserves value-flow budgets on the same session while ordinary address lookups stay cached", async () => {
  const root = await createTestTempDirectory("rea-ghidra-flow-budgets-");
  const path = join(root, "fixture.elf");
  await writeFile(path, elf(2, 1, 62));
  const parsed = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL });
  if (!parsed.ok) throw parsed.error;
  const settings = new AnalysisSettings({});
  const received: number[] = [];
  let ordinaryReads = 0;
  let clients = 0;
  const ghidra = new GhidraProvider(
    runtimeAnalysisConfig(parsed.value, settings.read),
    silentLogger,
    {},
    installationHost(),
    (options) => {
      clients += 1;
      return {
        start: async () => {
          const info = sessionInfo();
          return ok({
            ...info,
            profile_digest: options.profileDigest,
            target: { ...info.target, sha256: options.targetSha256 },
          });
        },
        callTool: async (operation, _parameters, controls) => {
          if (operation === "analyze_function") {
            received.push(controls?.valueFlowLimits?.max_operations ?? -1);
            return ok({ value: ghidraFunctionDossier(), limitations: [] });
          }
          if (operation === "address_name") {
            ordinaryReads += 1;
            return ok("fixture_main");
          }
          throw new Error(`Unexpected operation: ${operation}`);
        },
        close: async () => ok(null),
      };
    },
  );
  const session = composeBinarySession(new AnalysisProviderRegistry([ghidra]));
  try {
    const opened = await session.open(path, { providerId: "ghidra" });
    if (!opened.ok) throw opened.error;
    for (const value of [1, 6000, 2]) {
      const updated = settings.update({
        changes: [
          {
            setting: "ghidra.value_flow_max_operations",
            action: "set",
            value,
          },
        ],
      });
      if (!updated.ok) throw updated.error;
      const result = await settings.run(() =>
        session.execute("analyze_function", { procedure: "0x401000" }),
      );
      if (!result.ok) throw result.error;
      expect(result.value.cachePolicy).toBe("live");
    }
    expect(received).toEqual([1, 6000, 2]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await session.execute("address_name", {
        document: "fixture",
        address: "0x401000",
      });
      if (!result.ok) throw result.error;
    }
    expect(ordinaryReads).toBe(1);
    expect(clients).toBe(1);
    expect(
      session
        .exportEvidenceBundle()
        .records.some((record) => record.operation === "analyze_function"),
    ).toBe(true);
  } finally {
    await expect(session.close()).resolves.toMatchObject({ ok: true });
  }
});

describe("Ghidra client projection", () => {
  it("projects export inventory body caveats like a direct procedure read", async () => {
    const body = {
      available: true,
      provenance: "ghidra-function-body-address-set",
      ranges: [{ start: "0x1000", end: "0x1000" }],
      total_bytes: 1,
      span_bytes: 1,
      non_contiguous: false,
      contains_entry: true,
    };
    const emptyBody = {
      ...body,
      ranges: [],
      total_bytes: 0,
      span_bytes: 0,
      contains_entry: false,
    };
    const limitations = [
      "Ghidra Listing reports a terminal call in the fixture.",
    ];
    const callTool = vi.fn<ReturnType<GhidraProviderClientFactory>["callTool"]>(
      async (operation) =>
        operation === "list_procedures"
          ? ok([
              {
                address: "0x1000",
                value: "fixture_main",
                procedure: {
                  external: false,
                  thunk: false,
                  thunk_target: null,
                },
                export_body_metadata: { body, limitations },
              },
              {
                address: "0x2000",
                value: "fixture_second",
                procedure: {
                  external: false,
                  thunk: false,
                  thunk_target: null,
                },
                export_body_metadata: {
                  body: {
                    ...body,
                    ranges: [{ start: "0x2000", end: "0x2000" }],
                    total_bytes: 2,
                  },
                  limitations,
                },
              },
              {
                address: "0x3000",
                value: "fixture_empty_local",
                procedure: {
                  external: false,
                  thunk: false,
                  thunk_target: null,
                },
                export_body_metadata: { body: emptyBody, limitations },
              },
              {
                address: "EXTERNAL:0x4000",
                value: "fixture_external",
                procedure: { external: true, thunk: false, thunk_target: null },
                export_body_metadata: { body: emptyBody, limitations },
              },
            ])
          : ok({
              value: {
                name: "fixture_main",
                entrypoint: "0x1000",
                basicblock_count: 1,
                length: 1,
                signature: null,
                locals: [],
                classification: {
                  external: false,
                  thunk: false,
                  thunk_target: null,
                  provenance: "ghidra-function-manager",
                },
                body,
              },
              limitations,
            }),
    );
    const client = await createElfClient(
      provider(installationHost(), () => ({
        start: async () => ok(sessionInfo()),
        callTool,
        close: async () => ok(null),
      })),
    );
    try {
      const inventory = await client.execute(
        "list_procedures",
        {},
        {
          includeExportBodyMetadata: true,
        },
      );
      const direct = await client.execute("procedure_info", {
        procedure: "0x1000",
      });
      expect(callTool).toHaveBeenCalledWith(
        "list_procedures",
        { document: null, export_body_metadata: true },
        {},
      );
      if (!inventory.ok) throw inventory.error;
      if (!direct.ok) throw direct.error;
      expect(direct.value.limitations).toEqual(
        expect.arrayContaining(limitations),
      );
      expect(inventory.value.result).toMatchObject([
        {
          address: "0x1000",
          export_body_metadata: { body, limitations: direct.value.limitations },
        },
        { address: "0x2000", value: "fixture_second" },
        { address: "0x3000", value: "fixture_empty_local" },
        {
          address: "EXTERNAL:0x4000",
          export_body_metadata: { body: emptyBody },
        },
      ]);
      if (!Array.isArray(inventory.value.result))
        throw new Error("Expected procedure rows");
      expect(inventory.value.result[1]).not.toHaveProperty(
        "export_body_metadata",
      );
      expect(inventory.value.result[2]).not.toHaveProperty(
        "export_body_metadata",
      );
    } finally {
      await client.close();
    }
  });

  it("commits exact provider, isolation, and resource semantics", async () => {
    const toolCalls: Array<{
      readonly operation: string;
      readonly input: unknown;
      readonly options: unknown;
    }> = [];
    let startCount = 0;
    const factoryOptions: unknown[] = [];
    const callTool: ReturnType<GhidraProviderClientFactory>["callTool"] = (
      operation,
      input,
      options,
    ) => {
      toolCalls.push({ operation, input, options });
      return Promise.resolve(
        ok([
          {
            address: "0x1000",
            value: "fixture_main",
            procedure: {
              external: false,
              thunk: false,
              thunk_target: null,
            },
          },
        ]),
      );
    };
    const clientFactory: GhidraProviderClientFactory = (options) => {
      factoryOptions.push(options);
      return {
        start: () => {
          startCount += 1;
          return Promise.resolve(ok(sessionInfo()));
        },
        callTool,
        close: () => Promise.resolve(ok(null)),
      };
    };
    const ghidra = provider(installationHost(), clientFactory);
    const resolved = await ghidra.resolveAnalysisProfile(
      executableTarget("elf", "x86_64"),
    );

    if (!resolved.ok) throw resolved.error;
    if (resolved.value.profile === null)
      throw new Error("Expected a bound Ghidra profile");
    expect(resolved.value.profile).toMatchObject({
      provider: { id: "ghidra", name: "Ghidra", version: "12.2" },
      parameters: {
        import_mode: "ephemeral-source-immutable",
        annotation_policy: "atomic-function-entry-metadata",
        analyzer_preset: "ghidra-default",
      },
    });
    expect(resolved.value.profile.parameters).toMatchObject({
      language_id: "auto-from-header",
      compiler_spec_id: "auto-default",
      producer: ghidraProducerIdentity(),
      loader_relocation_semantics: "volatile-unapplied-relocation-destinations",
    });

    const result = await ghidra
      .createClient(executableTarget("elf", "x86_64"), resolved.value.profile, {
        runId: "11111111-1111-4111-8111-111111111111",
      })
      .execute("list_procedures", {});
    expect(factoryOptions).toEqual([
      expect.objectContaining({
        runId: "11111111-1111-4111-8111-111111111111",
        platform: "linux",
        launcher: expect.objectContaining({
          options: expect.objectContaining({
            javaVmName: "OpenJDK 64-Bit Server VM",
          }),
        }),
      }),
    ]);
    expect(toolCalls).toEqual([
      {
        operation: "list_procedures",
        input: { document: null },
        options: {},
      },
    ]);
    expect(result).toMatchObject({
      ok: true,
      value: {
        provider: {
          id: "ghidra",
          name: "Ghidra",
          version: "12.2",
        },
        analysisProfile: resolved.value.profile,
        result: [{ address: "0x1000", value: "fixture_main" }],
        rawResult: null,
      },
    });
    if (!result.ok) throw result.error;
    expect(result.value.limitations).not.toContainEqual(
      expect.stringContaining("The bridge is verified against"),
    );
    // An x86-64 target keeps the x86-64 record and drops the AArch64 one.
    expect(result.value.limitations).toEqual(
      expect.arrayContaining([
        ...ghidraKnownProviderDefectLimitations("12.2", {
          architecture: "x86_64",
          operation: "list_procedures",
        }),
      ]),
    );
    expect(result.value.limitations.join("\n")).toContain("ghidra-9996");
    expect(result.value.limitations.join("\n")).not.toContain("ghidra-10154");
    expect(result.value.sessionLimitations).toEqual(
      expect.arrayContaining([
        ...ghidraKnownProviderDefectLimitations("12.2", {
          architecture: "x86_64",
          operation: "list_procedures",
        }),
      ]),
    );
    expect(startCount).toBe(1);
  });
});

describe("Ghidra result projection", () => {
  it("rejects malformed inventory output before Evidence creation", async () => {
    const ghidra = provider(installationHost(), () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () => Promise.resolve(ok({ items: "not-an-inventory" })),
      close: () => Promise.resolve(ok(null)),
    }));
    const client = await createElfClient(ghidra);
    await expect(client.execute("list_procedures", {})).resolves.toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  });

  it.each([
    ["invalid_request", "AnalysisInputError"],
    ["not_found", "AnalysisInputError"],
    ["ambiguous", "AnalysisInputError"],
    ["file_offset_ambiguous", "AnalysisInputError"],
    ["procedure_ambiguous", "AnalysisInputError"],
    ["method_unavailable", "AnalysisCapabilityUnavailableError"],
  ] as const)(
    "projects remote %s without losing its typed meaning",
    async (code, tag) => {
      const ghidra = provider(installationHost(), () => ({
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: () =>
          Promise.resolve(
            err(
              new GhidraSessionError(
                "remote",
                "Fixture remote failure",
                { remote_code: code },
                { remoteCode: code },
              ),
            ),
          ),
        close: () => Promise.resolve(ok(null)),
      }));
      const client = await createElfClient(ghidra);
      await expect(
        client.execute("list_procedures", {}),
      ).resolves.toMatchObject({
        ok: false,
        error: { _tag: tag },
      });
    },
  );

  it("preserves the rejected name constraint and function address", async () => {
    const message =
      "Invalid function name at 0x10100: Symbol name contains invalid characters";
    const ghidra = provider(installationHost(), () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () =>
        Promise.resolve(
          err(
            new GhidraSessionError(
              "remote",
              message,
              {},
              { remoteCode: "invalid_function_name" },
            ),
          ),
        ),
      close: () => Promise.resolve(ok(null)),
    }));
    const client = await createElfClient(ghidra);
    await expect(
      client.execute("annotate_native_function", {
        procedure: "0x10100",
        name: "bad name",
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: [{ path: ["name"], reason: "invalid_value", message }],
      },
    });
  });

  it("projects remote decompile cancellation as a provider-neutral interruption", async () => {
    const code = "decompile_cancelled";
    const tag = "AnalysisCancelledError";
    const ghidra = provider(installationHost(), () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () =>
        Promise.resolve(
          err(
            new GhidraSessionError(
              "remote",
              "Fixture decompiler interruption",
              { remote_code: code },
              { remoteCode: code },
            ),
          ),
        ),
      close: () => Promise.resolve(ok(null)),
    }));
    const client = await createElfClient(ghidra);
    const result = await client.execute("procedure_pseudo_code", {
      procedure: "main",
    });
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: tag },
    });
    if (!result.ok)
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cancelled",
        details: { diagnostics: { remote_code: code } },
      });
  });

  it("returns cancellation before profile work", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider().resolveAnalysisProfile(executableTarget("elf", "x86_64"), {
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", operation: "open_binary" },
    });
  });
});

const remoteFailure = (remoteCode: string, message: string, cause?: unknown) =>
  provider(installationHost(), () => ({
    start: () => Promise.resolve(ok(sessionInfo())),
    callTool: () =>
      Promise.resolve(
        err(
          new GhidraSessionError(
            "remote",
            message,
            { remote_code: remoteCode },
            { remoteCode, ...(cause === undefined ? {} : { cause }) },
          ),
        ),
      ),
    close: () => Promise.resolve(ok(null)),
  }));

describe("Ghidra procedure lookup projection", () => {
  it.each([
    {
      code: "procedure_not_found",
      selector: "Unresolved_Selected_Name",
      message:
        "Unknown Ghidra procedure name or address: Unresolved_Selected_Name",
      remedy: "list_procedures",
      qualification: "presence in the artifact unknown",
    },
    {
      code: "procedure_not_found",
      selector: "0x14b0c",
      message: "No procedure exists at the requested address: 0x14b0c",
      remedy: "list_procedures",
      qualification: "presence in the artifact unknown",
    },
    {
      code: "file_offset_unmapped",
      selector: "file-offset:0xdeadbeef",
      message: "File offset 0xdeadbeef has no loaded source mapping",
      remedy: "inspect_native_load_image",
      qualification: "does not prove",
    },
    {
      code: "procedure_ambiguous",
      selector: "overloaded",
      message:
        "Ghidra procedure name is ambiguous: overloaded; select an exact entry address from [0x1000, 0x2000]",
      remedy: "entry address",
      qualification: "reported candidates",
    },
    {
      code: "file_offset_ambiguous",
      selector: "file-offset:0x100",
      message:
        "File offset 0x100 has multiple loaded mappings: [0x1000, 0x2000]",
      remedy: "analysis address",
      qualification: "does not select one automatically",
    },
  ])(
    "reports $code for $selector without schema repair",
    async ({ code, selector, message, remedy, qualification }) => {
      const client = await createElfClient(remoteFailure(code, message));
      try {
        const result = await client.execute("procedure_pseudo_code", {
          procedure: selector,
        });
        if (result.ok) throw new Error("Expected a missing procedure");
        const projected = projectAnalysisError(result.error);
        expect(projected).toMatchObject({
          code: "invalid_request",
          message,
          details: {
            related_operations: code.startsWith("file_offset_")
              ? ["inspect_native_load_image"]
              : ["list_procedures", "search_procedures"],
            issues: [
              {
                path: ["procedure"],
                observed: { procedure: selector },
              },
            ],
            diagnostics: { remote_code: code },
          },
        });
        expect(projected).not.toHaveProperty("recovery");
        expect(projected.remediation.action).toContain(remedy);
        expect(projected.remediation.action).toContain(qualification);
        expect(projected.remediation.action).not.toContain("(CLI:");
        expect(projected.remediation.action).not.toContain(
          "REA_GHIDRA_PROJECT_PATH",
        );
        expect(projected.remediation.action).not.toContain(
          "REA_GHIDRA_SEED_FILE",
        );
      } finally {
        await client.close();
      }
    },
  );

  it("offers an explicit fresh import when the missing procedure came from a selected project", async () => {
    const root = await createTestTempDirectory("rea-missing-procedure-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const message = "Unknown Ghidra procedure name or address: missing";
    const ghidra = provider(
      installationHost(),
      () => ({
        start: async () =>
          ok({
            ...sessionInfo(),
            read_only: true,
            existing_project: true as const,
            analysis_complete: null,
            capabilities: GHIDRA_SESSION_CAPABILITIES.filter(
              (name) => !GHIDRA_MUTATING_OPERATIONS.has(name),
            ),
          }),
        callTool: async () =>
          err(
            new GhidraSessionError(
              "remote",
              message,
              {},
              {
                remoteCode: "procedure_not_found",
              },
            ),
          ),
        close: async () => ok(null),
      }),
      { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
    );
    try {
      const client = await createElfClient(ghidra);
      try {
        const result = await client.execute("procedure_address", {
          procedure: "missing",
        });
        if (result.ok) throw new Error("Expected a missing procedure");
        const projected = projectAnalysisError(result.error);
        expect(projected).not.toHaveProperty("recovery");
        expect(projected.remediation.action).toContain(
          "REA_GHIDRA_PROJECT_PATH",
        );
        expect(projected.remediation.action).toContain(
          "completeness is unknown",
        );
        expect(projected.remediation.action).toContain(
          "excludes the selected project's annotations and other edits",
        );
      } finally {
        await client.close();
      }
    } finally {
      await ghidra.closeOwnedResources();
    }
  });
});

const MACHO_MAIN_RETRY =
  "Retry the same operation at Ghidra procedure address 0x100000460";
const universalArm64Target: BinaryTarget = {
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "mach-o-universal",
  architecture: "arm64",
  availableArchitectures: ["arm64"],
  universalSlice: { offset: 0, size: 32 },
};
const missingMachoMain = async (options: {
  readonly target: BinaryTarget;
  readonly selector: string;
  readonly remoteCode?: string;
  readonly observedEntry?: string | null;
  readonly lookupFailure?: GhidraSessionError;
  readonly snapshotFailure?: GhidraSessionError;
  readonly session?: GhidraSessionInfo;
  readonly environment?: Readonly<Record<string, string>>;
}) => {
  const remoteCode = options.remoteCode ?? "procedure_not_found";
  const message = `Unknown Ghidra procedure name or address: ${options.selector}`;
  const image = strippedMachoWithMain();
  const snapshot = { reads: 0 };
  const ghidra = provider(
    installationHost(),
    () => ({
      start: async () => ok(options.session ?? sessionInfo()),
      callTool: async (operation) => {
        if (operation === "procedure_address") {
          if (options.lookupFailure !== undefined)
            return err(options.lookupFailure);
          if (options.observedEntry !== null)
            return ok(options.observedEntry ?? "0x100000460");
        }
        return err(
          new GhidraSessionError(
            "remote",
            message,
            { remote_code: remoteCode },
            { remoteCode },
          ),
        );
      },
      readTargetSnapshotRanges: async <T>(
        read: (
          range: (position: number, length: number) => Promise<Uint8Array>,
          size: number,
        ) => Promise<T>,
      ) => {
        // The session also reads the slice's encryption state; only the
        // LC_MAIN advisory read is counted and made to fail.
        if (read === ghidraMachoMainEntryCandidate) {
          snapshot.reads += 1;
          if (options.snapshotFailure !== undefined)
            return err(options.snapshotFailure);
        }
        return ok(
          await read(
            async (position, length) =>
              image.subarray(position, position + length),
            image.byteLength,
          ),
        );
      },
      close: async () => ok(null),
    }),
    options.environment,
  );
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const resolved = await ghidra.resolveAnalysisProfile(options.target);
  if (!resolved.ok) throw resolved.error;
  if (resolved.value.profile === null)
    throw new Error("Expected a bound Ghidra profile");
  const client = ghidra.createClient(options.target, resolved.value.profile);
  try {
    const result = await client.execute("procedure_pseudo_code", {
      procedure: options.selector,
    });
    if (result.ok) throw new Error("Expected a missing procedure");
    return {
      error: result.error,
      projected: projectAnalysisError(result.error),
      snapshot,
    };
  } finally {
    await client.close();
  }
};

const machoAddressLimitations = async (
  image: Buffer,
  project?: {
    readonly session: GhidraSessionInfo;
    readonly environment: Readonly<Record<string, string>>;
  },
  target: BinaryTarget = executableTarget("mach-o", "arm64"),
) => {
  const ghidra = provider(
    installationHost(),
    () => ({
      start: async () => ok(project?.session ?? sessionInfo()),
      callTool: async () => ok("0x100000460"),
      readTargetSnapshotRanges: async <T>(
        read: (
          range: (position: number, length: number) => Promise<Uint8Array>,
          size: number,
        ) => Promise<T>,
      ) =>
        ok(
          await read(
            async (position, length) =>
              image.subarray(position, position + length),
            image.byteLength,
          ),
        ),
      close: async () => ok(null),
    }),
    project?.environment,
  );
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok) throw resolved.error;
  if (resolved.value.profile === null)
    throw new Error("Expected a bound Ghidra profile");
  const client = ghidra.createClient(target, resolved.value.profile);
  try {
    const result = await client.execute("procedure_address", {
      procedure: "0x100000460",
    });
    if (!result.ok) throw result.error;
    return result.value.limitations;
  } finally {
    await client.close();
  }
};

describe("Ghidra results on an encrypted Mach-O slice", () => {
  it("states the ciphertext range on results from an encrypted slice", async () => {
    const limitations = await machoAddressLimitations(encryptedMacho(1));
    expect(
      limitations.filter((line) =>
        line.includes(
          "are ciphertext (cryptid 1), at VM addresses 0x100004000-0x100008000",
        ),
      ),
    ).toHaveLength(1);
  });

  it("leaves a selected project's ciphertext addresses unknown", async () => {
    const root = await createTestTempDirectory("rea-encrypted-project-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const limitations = await machoAddressLimitations(encryptedMacho(1), {
      session: {
        ...sessionInfo(),
        read_only: true,
        existing_project: true as const,
        analysis_complete: null,
        capabilities: GHIDRA_SESSION_CAPABILITIES.filter(
          (name) => !GHIDRA_MUTATING_OPERATIONS.has(name),
        ),
      },
      environment: { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
    });
    const notes = limitations.join("\n");
    expect(notes).toContain("are ciphertext (cryptid 1);");
    expect(notes).not.toContain("0x100004000");
    expect(notes).toContain(
      "whether its program memory still holds this ciphertext, and at which addresses, is unknown",
    );
  });

  it("leaves addresses unknown when Ghidra selects the slice from a universal file", async () => {
    const limitations = await machoAddressLimitations(
      encryptedUniversalMacho(1),
      undefined,
      {
        path: "/tmp/fixture",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "mach-o-universal",
        architecture: "arm64",
        availableArchitectures: ["arm64"],
        universalSlice: {
          offset: ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
          size: 0x8000,
        },
      },
    );
    const notes = limitations.join("\n");
    expect(notes).toContain(
      "Bytes 32768-49152 (input file offsets, end exclusive) of the slice at offset 16384 are ciphertext (cryptid 1);",
    );
    expect(notes).not.toContain("0x100004000");
    expect(notes).toContain(
      "Ghidra loaded the universal container and selected this slice itself; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("adds no encryption limitation for an unencrypted slice", async () => {
    const limitations = await machoAddressLimitations(encryptedMacho(0));
    expect(limitations.join("\n")).not.toMatch(/ciphertext|Encryption status/u);
  });
});

/** A Mach-O session whose encryption reads follow `reads` in order, then succeed. */
const encryptionReadSession = async (
  reads: (() => Promise<GhidraSessionError | undefined>)[],
) => {
  const image = encryptedMacho(1);
  const counts = { reads: 0, readyCalls: 0 };
  const ghidra = provider(installationHost(), () => ({
    start: async () => ok(sessionInfo()),
    callTool: async () => ok("0x100000460"),
    callToolIfReady: async () => {
      counts.readyCalls += 1;
      return ok([]);
    },
    readTargetSnapshotRanges: async <T>(
      read: (
        range: (position: number, length: number) => Promise<Uint8Array>,
        size: number,
      ) => Promise<T>,
    ) => {
      const failure = await reads[counts.reads++]?.();
      if (failure !== undefined) return err(failure);
      return ok(
        await read(
          async (position, length) =>
            image.subarray(position, position + length),
          image.byteLength,
        ),
      );
    },
    close: async () => ok(null),
  }));
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const target = executableTarget("mach-o", "arm64");
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok) throw resolved.error;
  if (resolved.value.profile === null)
    throw new Error("Expected a bound Ghidra profile");
  const client = ghidra.createClient(target, resolved.value.profile);
  onTestFinished(async () => {
    await client.close();
  });
  return { client, counts };
};

const ciphertextNotes = (limitations: readonly string[]) =>
  limitations.filter((line) => line.includes("are ciphertext (cryptid 1)"));

describe("Ghidra encryption reads that do not complete", () => {
  it("reports a cancelled read with the caller's reason and reads again on the next request", async () => {
    const reason = new Error("controlled caller cancellation");
    const { client, counts } = await encryptionReadSession([
      async () =>
        new GhidraSessionError(
          "cancelled",
          "Ghidra target snapshot read or finalization did not complete",
          {},
          { cancellation: { reason } },
        ),
    ]);
    const cancelled = await client.execute("health", {});
    if (cancelled.ok) throw new Error("Expected the cancelled read to fail");
    expect(cancelled.error).toBeInstanceOf(AnalysisCancelledError);
    expect(cancelled.error.cause).toBe(reason);
    const retried = await client.execute("procedure_address", {
      procedure: "0x100000460",
    });
    if (!retried.ok) throw retried.error;
    expect(counts.reads).toBe(2);
    expect(ciphertextNotes(retried.value.limitations)).toHaveLength(1);
  });

  it("keeps the cancellation beside a descriptor whose close failed", async () => {
    const reason = new Error("controlled caller cancellation");
    const cleanup = new ProviderCleanupError(
      "ghidra",
      ["controlled snapshot descriptor"],
      { reason: "controlled close failure" },
    );
    const lease = new AnalysisCleanupLease(async () => {}, [
      "controlled snapshot descriptor",
    ]);
    lease.bindCleanupError(cleanup);
    onTestFinished(() => lease.release());
    const { client, counts } = await encryptionReadSession([
      async () =>
        new GhidraSessionError(
          "cancelled",
          "Ghidra target snapshot read or finalization did not complete",
          {},
          { cancellation: { reason } },
        ).withCleanupFailure(cleanup),
    ]);
    const failed = await client.execute("health", {});
    if (failed.ok) throw new Error("Expected the cancelled read to fail");
    expect(failed.error.cleanupIncomplete).toBe(true);
    expect(failed.error.cleanupResources).toEqual([
      "controlled snapshot descriptor",
    ]);
    const primary = failed.error.cleanupPrimary;
    expect(primary).toBeInstanceOf(AnalysisCancelledError);
    expect(primary?.cause).toBe(reason);
    await lease.release();
    const retried = await client.execute("health", {});
    expect(retried.ok).toBe(true);
    expect(counts.reads).toBe(2);
  });

  it("keeps an unreadable slice's unknown status without reading it again", async () => {
    const { client, counts } = await encryptionReadSession([
      async () =>
        new GhidraSessionError(
          "protocol",
          "Ghidra target snapshot read or finalization did not complete",
        ),
    ]);
    for (let request = 0; request < 2; request += 1) {
      const result = await client.execute("procedure_address", {
        procedure: "0x100000460",
      });
      if (!result.ok) throw result.error;
      expect(result.value.limitations).toContain(
        "Encryption status of the analyzed Mach-O slice is unknown: its bytes could not be read (Ghidra target snapshot read or finalization did not complete). Results may be derived from ciphertext.",
      );
    }
    expect(counts.reads).toBe(1);
  });

  it("shares one read between concurrent first requests", async () => {
    const gate = createDeferred<undefined>();
    const { client, counts } = await encryptionReadSession([
      () => gate.promise,
    ]);
    const first = client.execute("procedure_address", {
      procedure: "0x100000460",
    });
    const second = client.execute("procedure_address", {
      procedure: "0x100000460",
    });
    gate.resolve(undefined);
    const results = await Promise.all([first, second]);
    for (const result of results) {
      if (!result.ok) throw result.error;
      expect(ciphertextNotes(result.value.limitations)).toHaveLength(1);
    }
    expect(counts.reads).toBe(1);
  });

  it("answers no ready-only inventory before the read completes", async () => {
    const gate = createDeferred<undefined>();
    const { client, counts } = await encryptionReadSession([
      () => gate.promise,
    ]);
    const started = client.execute("procedure_address", {
      procedure: "0x100000460",
    });
    await waitFor(() => {
      expect(counts.reads).toBe(1);
    });
    expect(await client.executeIfReady?.("list_procedures", {})).toBe(
      undefined,
    );
    expect(counts.readyCalls).toBe(0);
    gate.resolve(undefined);
    const completed = await started;
    if (!completed.ok) throw completed.error;
    const ready = await client.executeIfReady?.("list_procedures", {});
    if (ready === undefined || !ready.ok)
      throw new Error("Expected a ready-only inventory after the read");
    expect(ciphertextNotes(ready.value.limitations)).toHaveLength(1);
  });
});

describe("Ghidra missing main on a Mach-O with LC_MAIN", () => {
  it.each(["main", "_main", "MAIN", " main "])(
    "names the LC_MAIN entry address for %j on a thin Mach-O",
    async (selector) => {
      const { projected, snapshot } = await missingMachoMain({
        target: executableTarget("mach-o", "arm64"),
        selector,
      });
      expect(projected).toMatchObject({
        code: "invalid_request",
        details: {
          related_operations: ["list_procedures", "search_procedures"],
          related_parameters: ["procedure"],
          diagnostics: { remote_code: "procedure_not_found" },
        },
      });
      expect(projected.remediation.action).toContain("list_procedures");
      expect(projected.remediation.action.startsWith(MACHO_MAIN_RETRY)).toBe(
        true,
      );
      expect(projected.remediation.action).toContain(
        'by setting procedure to "0x100000460"',
      );
      // Recovery names contract fields and operations; each adapter renders its spelling.
      expect(projected.remediation.action).not.toMatch(
        /\bCLI\b|\brea \b|MCP|--/u,
      );
      expect(projected.remediation.action).not.toContain(
        "REA_GHIDRA_SEED_FILE",
      );
      expect(snapshot.reads).toBe(1);
    },
  );

  it.each([null, "0x100000450"])(
    "keeps inventory recovery if the provider reports %s instead of the exact candidate",
    async (observedEntry) => {
      const { projected } = await missingMachoMain({
        target: executableTarget("mach-o", "arm64"),
        selector: "main",
        observedEntry,
      });
      expect(projected.remediation.action).toContain("search_procedures");
      expect(projected.remediation.action).not.toContain("LC_MAIN");
      expect(projected.details).not.toHaveProperty("related_parameters");
    },
  );

  it.each([
    {
      name: "another procedure name",
      target: executableTarget("mach-o", "arm64"),
      selector: "foo",
    },
    {
      name: "an ELF target",
      target: executableTarget("elf", "x86_64"),
      selector: "main",
    },
    {
      name: "a universal Mach-O whose Ghidra slice is not committed",
      target: universalArm64Target,
      selector: "main",
    },
    {
      name: "an ambiguous main",
      target: executableTarget("mach-o", "arm64"),
      selector: "main",
      remoteCode: "procedure_ambiguous",
    },
  ])(
    "leaves the recovery unchanged for $name without reading the snapshot",
    async (options) => {
      const { projected, snapshot } = await missingMachoMain(options);
      expect(projected.remediation.action).not.toContain("LC_MAIN");
      expect(snapshot.reads).toBe(0);
    },
  );

  it("leaves a selected project's recovery unchanged because its image base is not established", async () => {
    const root = await createTestTempDirectory("rea-missing-main-project-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const { projected, snapshot } = await missingMachoMain({
      target: executableTarget("mach-o", "arm64"),
      selector: "main",
      session: {
        ...sessionInfo(),
        read_only: true,
        existing_project: true as const,
        analysis_complete: null,
        capabilities: GHIDRA_SESSION_CAPABILITIES.filter(
          (name) => !GHIDRA_MUTATING_OPERATIONS.has(name),
        ),
      },
      environment: { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
    });
    expect(projected.remediation.action).toContain("REA_GHIDRA_PROJECT_PATH");
    expect(projected.remediation.action).not.toContain("LC_MAIN");
    expect(snapshot.reads).toBe(0);
  });
});

describe("Ghidra advisory entry observation failures", () => {
  it("keeps the original failure and generic recovery when the snapshot read fails", async () => {
    const { projected, snapshot } = await missingMachoMain({
      target: executableTarget("mach-o", "arm64"),
      selector: "main",
      snapshotFailure: new GhidraSessionError(
        "protocol",
        "Ghidra target snapshot read or finalization did not complete",
      ),
    });
    expect(snapshot.reads).toBe(1);
    expect(projected).toMatchObject({
      code: "invalid_request",
      details: { diagnostics: { remote_code: "procedure_not_found" } },
    });
    expect(projected.remediation.action).toContain("search_procedures");
    expect(projected.remediation.action).not.toContain("LC_MAIN");
  });

  it.each(["snapshot", "lookup"] as const)(
    "attaches failed %s cleanup to the original missing-procedure error",
    async (stage) => {
      const cleanup = new ProviderCleanupError(
        "ghidra",
        ["controlled snapshot descriptor"],
        { reason: "controlled close failure" },
      );
      const lease = new AnalysisCleanupLease(async () => {}, [
        "controlled snapshot descriptor",
      ]);
      lease.bindCleanupError(cleanup);
      onTestFinished(() => lease.release());
      const failure = new GhidraSessionError(
        "protocol",
        "Ghidra entry observation finalization did not complete",
      ).withCleanupFailure(cleanup);
      const { error, snapshot } = await missingMachoMain({
        target: executableTarget("mach-o", "arm64"),
        selector: "main",
        ...(stage === "snapshot"
          ? { snapshotFailure: failure }
          : { lookupFailure: failure }),
      });
      expect(snapshot.reads).toBe(1);
      expect(error.cleanupIncomplete).toBe(true);
      expect(error.cleanupResources).toEqual([
        "controlled snapshot descriptor",
      ]);
      const primary = error.cleanupPrimary;
      if (primary === undefined) throw new Error("Expected a cleanup primary");
      const projected = projectAnalysisError(primary);
      expect(projected).toMatchObject({
        code: "invalid_request",
        details: { diagnostics: { remote_code: "procedure_not_found" } },
      });
      expect(projected.remediation.action).toContain("search_procedures");
      expect(projected.remediation.action).not.toContain("LC_MAIN");
      await lease.release();
      expect(error.cleanupIncomplete).toBe(false);
    },
  );
});

describe("Ghidra file-offset outcome projection", () => {
  it.each([
    [
      "address_unmapped",
      "unmapped",
      "Address 0x403030 is outside every Ghidra memory block",
      "select an address",
    ],
    [
      "address_uninitialized",
      "uninitialized",
      "Address 0x403010 is in uninitialized Ghidra memory block .bss",
      "select an address",
    ],
    [
      "file_mapping_absent",
      "absent",
      "Address 0x403010 in initialized Ghidra memory block auxiliary has no authoritative mapping to the admitted target file",
      "select an address",
    ],
    [
      "file_mapping_ambiguous",
      "ambiguous",
      "Address 0x403010 has 2 authoritative mappings to the admitted target file",
      "each candidate offset",
    ],
    [
      "file_offset_unrepresentable",
      "unrepresentable",
      "Address 0x403010 maps to an admitted target-file offset beyond the exact JSON integer range",
      "exact JSON integer range",
    ],
  ] as const)(
    "reports %s as a conforming address without an exact offset",
    async (remoteCode, outcome, message, recovery) => {
      const client = await createElfClient(remoteFailure(remoteCode, message));
      // A non-canonical spelling the bridge accepts survives verbatim.
      onTestFinished(async () => {
        await client.close();
      });
      const result = await client.execute("address_to_file_offset", {
        address: "0X00403010",
      });
      if (result.ok) throw new Error("Expected a file-offset outcome");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        retryable: false,
        details: {
          operation: "address_to_file_offset",
          related_operations: ["inspect_native_load_image"],
          issues: [
            {
              path: ["address"],
              reason: "invalid_value",
              message,
              observed: { address: "0X00403010", file_mapping: outcome },
            },
          ],
          diagnostics: { remote_code: remoteCode },
        },
      });
      expect(projected.message.startsWith(`${message}. `)).toBe(true);
      expect(projected.message).not.toContain("Analysis input is invalid");
      expect(projected).not.toHaveProperty("recovery");
      expect(projected.remediation.action).toContain(
        "inspect_native_load_image",
      );
      expect(projected.remediation.action).toContain(recovery);
      expect(projected.remediation.action).not.toMatch(
        /\(CLI:|schema|tools\/list/u,
      );
    },
  );
});

describe("Ghidra ordinary input refusals", () => {
  it("names the open program, not the schema, for a document the bridge does not hold", async () => {
    const message =
      "Unknown Ghidra Program identity: other; active program: fixture";
    const client = await createElfClient(remoteFailure("not_found", message));
    onTestFinished(async () => {
      await client.close();
    });
    const result = await client.execute("procedure_pseudo_code", {
      procedure: "main",
    });
    if (result.ok) throw new Error("Expected an input refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      message,
      remediation: {
        action:
          "Call list_documents for the open program's name, or omit document to use the current program, then retry.",
      },
      details: { diagnostics: { remote_code: "not_found" } },
    });
    expect(projected).not.toHaveProperty("recovery");
  });

  it.each([
    ["address_to_file_offset", { address: "0x403010" }, "invalid_request"],
    ["search_bytes", { pattern: "00" }, "invalid_request"],
  ] as const)(
    "keeps schema recovery for a request the bridge rejected as malformed (%s)",
    async (operation, parameters, remoteCode) => {
      const message = "Fixture bridge rejected the request";
      const client = await createElfClient(remoteFailure(remoteCode, message));
      onTestFinished(async () => {
        await client.close();
      });
      const result = await client.execute(operation, parameters);
      if (result.ok) throw new Error("Expected an input refusal");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "invalid_request",
        recovery: { kind: "inspect_input_contract", operation },
        details: {
          diagnostics: { remote_code: remoteCode },
          issues: [{ path: [], message }],
        },
      });
    },
  );
});

describe("Ghidra byte-search cursor projection", () => {
  const CURSOR_MISMATCH = "byte_search_cursor_mismatch";
  const MESSAGE =
    "Byte search cursor does not match this search. It is bound to the target, analysis profile (including a selected Ghidra project), pattern, mask, bounds, and document, and does not identify which of those differs.";

  it("reports a cursor binding mismatch without schema repair", async () => {
    const client = await createElfClient(
      remoteFailure(CURSOR_MISMATCH, MESSAGE),
    );
    onTestFinished(async () => {
      await client.close();
    });
    const result = await client.execute("search_bytes", {
      pattern: "00",
      cursor: "other-context",
    });
    if (result.ok) throw new Error("Expected a cursor binding refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      message: MESSAGE,
      remediation: {
        action: expect.stringContaining("without the cursor"),
      },
      details: {
        operation: "search_bytes",
        issues: [
          {
            path: ["cursor"],
            reason: "invalid_value",
            message: MESSAGE,
            observed: {
              differing_component: "unknown",
              bound_to: [
                "target",
                "analysis_profile",
                "pattern",
                "mask",
                "bounds",
                "document",
              ],
            },
          },
        ],
        diagnostics: { remote_code: CURSOR_MISMATCH },
      },
    });
    expect(projected).not.toHaveProperty("recovery");
  });
});

describe("Ghidra instruction search", () => {
  const instructionPage = (maxInstructions: number) => ({
    matches: [],
    searched: {
      scope: "program",
      ranges: [{ start: "0x1000", end: "0x10ff" }],
      skipped: [],
      instructions: 0,
      first: null,
      last: null,
    },
    budget: {
      setting: "ghidra.instruction_search_max_instructions",
      max_instructions: maxInstructions,
    },
    truncated: false,
    complete: true,
    next_cursor: null,
  });

  const capturingClient = async (
    environment: Readonly<Record<string, string>> = {},
  ) => {
    const calls: { operation: string; input: unknown }[] = [];
    const client = await createElfClient(
      provider(
        installationHost(),
        () => ({
          start: () => Promise.resolve(ok(sessionInfo())),
          callTool: (operation: string, input: unknown) => {
            calls.push({ operation, input });
            const budget = (input as { max_instructions: number })
              .max_instructions;
            return Promise.resolve(ok(instructionPage(budget)));
          },
          close: () => Promise.resolve(ok(null)),
        }),
        environment,
      ),
    );
    onTestFinished(async () => {
      await client.close();
    });
    return { client, calls };
  };

  it.each([
    [{}, 1_000_000],
    [{ REA_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS: "25" }, 25],
  ] as const)(
    "sends the effective instruction budget with the request (%o)",
    async (environment, expected) => {
      const { client, calls } = await capturingClient(environment);
      const result = await client.execute("search_instructions", {
        mnemonic: "cpuid",
      });
      if (!result.ok) throw result.error;
      expect(calls).toEqual([
        {
          operation: "search_instructions",
          input: {
            mnemonic: "cpuid",
            mode: "literal",
            case_sensitive: false,
            document: null,
            limit: 100,
            max_instructions: expected,
          },
        },
      ]);
      expect(result.value.result).toMatchObject({
        budget: { max_instructions: expected },
      });
      expect(result.value.limitations.join("\n")).toContain(
        "ghidra.instruction_search_max_instructions",
      );
    },
  );

  it("applies a runtime budget override to the next request", async () => {
    const config = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL });
    if (!config.ok) throw config.error;
    const budgets: unknown[] = [];
    const ghidra = new GhidraProvider(
      runtimeAnalysisConfig(config.value, () => ({
        revision: 1,
        overrides: { "ghidra.instruction_search_max_instructions": 7 },
      })),
      silentLogger,
      {},
      installationHost(),
      () => ({
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: (_operation: string, input: unknown) => {
          const budget = (input as { max_instructions: number })
            .max_instructions;
          budgets.push(budget);
          return Promise.resolve(ok(instructionPage(budget)));
        },
        close: () => Promise.resolve(ok(null)),
      }),
    );
    const client = await createElfClient(ghidra);
    onTestFinished(async () => {
      await client.close();
    });
    const result = await client.execute("search_instructions", {
      scalar: "42",
    });
    if (!result.ok) throw result.error;
    expect(budgets).toEqual([7]);
  });

  it("refuses an empty query before starting the bridge request", async () => {
    const { client, calls } = await capturingClient();
    const result = await client.execute("search_instructions", {
      procedure: "main",
    });
    if (result.ok) throw new Error("Expected an input refusal");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
    });
    expect(calls).toEqual([]);
  });

  it("reports a cursor binding mismatch without schema repair", async () => {
    const message =
      "Instruction search cursor does not match this search. It is bound to the target, analysis profile (including a selected Ghidra project), query, scope, and document, and does not identify which of those differs.";
    const client = await createElfClient(
      remoteFailure("instruction_search_cursor_mismatch", message),
    );
    onTestFinished(async () => {
      await client.close();
    });
    const result = await client.execute("search_instructions", {
      scalar: "0x2a",
      cursor: "other-context",
    });
    if (result.ok) throw new Error("Expected a cursor binding refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      retryable: false,
      message,
      details: {
        operation: "search_instructions",
        issues: [
          {
            path: ["cursor"],
            observed: {
              differing_component: "unknown",
              bound_to: [
                "target",
                "analysis_profile",
                "query",
                "scope",
                "document",
              ],
            },
          },
        ],
      },
    });
    expect(projected).not.toHaveProperty("recovery");
  });

  it.each(["mnemonic", "operand"] as const)(
    "projects an invalid %s regex to that field path",
    async (field) => {
      const message =
        "Invalid regex pattern [: Unclosed character class at index 0";
      const client = await createElfClient(
        remoteFailure(
          "invalid_regex_pattern",
          message,
          new GhidraRemoteError(
            "invalid_regex_pattern",
            message,
            undefined,
            undefined,
            field,
          ),
        ),
      );
      onTestFinished(async () => {
        await client.close();
      });
      const result = await client.execute("search_instructions", {
        [field]: "[",
        mode: "regex",
      });
      if (result.ok) throw new Error("Expected an invalid regex refusal");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "invalid_request",
        retryable: false,
        message,
        details: {
          operation: "search_instructions",
          issues: [{ path: [field], reason: "invalid_format", message }],
        },
      });
    },
  );

  it.each([undefined, "pattern"] as const)(
    "keeps the pattern issue path for search_strings (field: %s)",
    async (field) => {
      const message =
        "Invalid regex pattern [: Unclosed character class at index 0";
      const client = await createElfClient(
        remoteFailure(
          "invalid_regex_pattern",
          message,
          field === undefined
            ? undefined
            : new GhidraRemoteError(
                "invalid_regex_pattern",
                message,
                undefined,
                undefined,
                field,
              ),
        ),
      );
      onTestFinished(async () => {
        await client.close();
      });
      const result = await client.execute("search_strings", {
        pattern: "[",
        mode: "regex",
      });
      if (result.ok) throw new Error("Expected an invalid regex refusal");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "invalid_request",
        message,
        details: {
          operation: "search_strings",
          issues: [{ path: ["pattern"], reason: "invalid_format", message }],
        },
      });
    },
  );
});

describe("Ghidra decompiler failure projection", () => {
  it("reports a procedure decompiler failure without blaming the environment", async () => {
    const code = "decompile_failed";
    const message =
      "Ghidra decompilation failed: Low-level Error: Fixture decompiler failure";
    const client = await createElfClient(remoteFailure(code, message));
    onTestFinished(async () => {
      await client.close();
    });
    const result = await client.execute("procedure_pseudo_code", {
      procedure: "main",
    });
    if (result.ok) throw new Error("Expected a decompiler failure");
    expect(result.error._tag).toBe("ProviderAdapterError");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "execution_failure",
      retryable: false,
      message: `${message}. Only the decompiler failed for this procedure. ${GHIDRA_SESSION_RETAINED}`,
      details: {
        related_operations: ["analyze_function"],
        diagnostics: { remote_code: code },
      },
    });
    expect(projected.message).not.toContain("rea doctor");
    expect(projected.remediation.action).toContain("analyze_function");
    expect(projected.remediation.action).not.toContain("rea function");
    expect(projected.remediation.action).toContain(
      "facet_availability.pseudocode",
    );
    expect(projected.remediation.action).not.toContain("rea doctor");
    // A one-shot invocation has released the session it would reuse.
    const invocation = projectAnalysisError(result.error, "invocation");
    expect(invocation).toMatchObject({
      code: "execution_failure",
      remediation: projected.remediation,
    });
    expect(projected.message).toBe(
      `${invocation.message} ${GHIDRA_SESSION_RETAINED}`,
    );
    expect(invocation.message).not.toContain(GHIDRA_SESSION_RETAINED);
  });
});

it("preserves a bridge request limit when reattributing a Ghidra session failure", async () => {
  const refusal = bridgeRequestOversizeError(
    "procedure_pseudo_code",
    { maximumBytes: 8192, source: "runtime" },
    9000,
    "Ghidra",
  );
  const ghidra = provider(installationHost(), () => ({
    start: () => Promise.resolve(ok(sessionInfo())),
    callTool: () =>
      Promise.resolve(
        err(
          new GhidraSessionError(
            "protocol",
            "Bridge request refused",
            {},
            { cause: refusal },
          ),
        ),
      ),
    close: () => Promise.resolve(ok(null)),
  }));
  const client = await createElfClient(ghidra);
  const result = await client.execute("procedure_pseudo_code", {
    procedure: "main",
  });
  if (result.ok) throw new Error("Expected bridge limit refusal");
  expect(result.error.limit).toEqual(refusal.limit);
});

const decompileDeadline = async (
  seconds: number,
  source: GhidraSessionSource,
  cancelled = false,
) => {
  const environment: Record<string, string> = {
    REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: String(seconds),
  };
  if (source === "owned-checkpoint") {
    const root = await createTestTempDirectory("rea-deadline-checkpoint-");
    environment.REA_GHIDRA_CHECKPOINT_DIR = root;
  }
  if (source === "existing-project") {
    const root = await createTestTempDirectory("rea-deadline-project-");
    await mkdir(join(root, "saved.rep"));
    await writeFile(join(root, "saved.gpr"), "marker");
    environment.REA_GHIDRA_PROJECT_PATH = join(root, "saved.gpr");
  }
  const code = "decompile_timed_out";
  const message = `Ghidra decompilation of 0x401000 exceeded the ${String(seconds)}-second configured decompilation limit`;
  const observed = new GhidraSessionError(
    "remote",
    message,
    { remote_code: code },
    { remoteCode: code },
  );
  const ghidra = provider(
    installationHost(),
    () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () =>
        Promise.resolve(
          err(
            cancelled
              ? observed.withConcurrentCancellation({ reason: "deadline" })
              : observed,
          ),
        ),
      close: () => Promise.resolve(ok(null)),
    }),
    environment,
  );
  const client = await createElfClient(ghidra);
  onTestFinished(async () => {
    await client.close();
  });
  const result = await client.execute("procedure_pseudo_code", {
    procedure: "main",
  });
  if (result.ok) throw new Error("Expected the decompile deadline");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTimeoutError",
    timeoutMs: seconds * 1000,
  });
  const continuing = projectAnalysisError(result.error);
  const invocation = projectAnalysisError(result.error, "invocation");
  if (!cancelled) {
    expect(invocation.remediation.action).toBe(
      "remediationAction" in result.error
        ? result.error.remediationAction
        : undefined,
    );
    expect(continuing.remediation.action).toBe(
      result.error.continuingCallerGuidance?.remediationAction,
    );
  }
  return { message, continuing, invocation };
};

describe("Ghidra decompile deadline for a finished invocation", () => {
  it.each([
    { seconds: 5, source: "fresh-import" },
    { seconds: 2_147_483, source: "fresh-import" },
    { seconds: 5, source: "existing-project" },
    { seconds: 5, source: "owned-checkpoint" },
  ] as const)(
    "delivers each lifetime's recovery for a $seconds-second deadline ($source)",
    async ({ seconds, source }) => {
      const { message, continuing, invocation } = await decompileDeadline(
        seconds,
        source,
      );
      for (const projected of [continuing, invocation])
        expect(projected).toMatchObject({
          code: "provider_timeout",
          retryable: true,
          recovery: {
            kind: "inspect_timeout_state",
            timeout_ms: seconds * 1000,
          },
          details: {
            diagnostics: { remote_code: "decompile_timed_out" },
            related_operations: ["analyze_function"],
          },
        });
      const invocationAction = invocation.remediation.action;
      expect(invocationAction).toContain(
        "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
      );
      expect(invocationAction).toMatch(/\b(?:unset|remove|clear)\b/iu);
      // At the effective ceiling, the recovery cannot offer a higher value.
      const offersIncrease =
        /\b(?:above|higher|greater|increase|raise)\b/iu.test(invocationAction);
      expect(offersIncrease).toBe(seconds < 2_147_483);
      expect(invocationAction).not.toContain("update_analysis_settings");
      expect(invocationAction.includes("REA_GHIDRA_PROJECT_PATH")).toBe(
        source === "existing-project",
      );
      expect(invocationAction.includes("REA_GHIDRA_CHECKPOINT_DIR")).toBe(
        source === "owned-checkpoint",
      );
      const continuingAction = continuing.remediation.action;
      for (const identifier of [
        "analyze_function",
        "update_analysis_settings",
        "ghidra.decompile_timeout_seconds",
        "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
      ])
        expect(continuingAction).toContain(identifier);
      expect(invocation.message.startsWith(message)).toBe(true);
      expect(continuing.message).toBe(
        `${invocation.message} ${GHIDRA_SESSION_RETAINED}`,
      );
      const enforced = {
        setting: "ghidra.decompile_timeout_seconds",
        effective_value: seconds,
        unit: "seconds",
        minimum: 1,
        maximum: 2_147_483,
        agent_editable: true,
        update_mode: "runtime",
        pending_restart: false,
      };
      expect(invocation.details?.limit).toEqual({
        ...enforced,
        applies_at: "next_invocation",
        scope: "rea-invocation",
        environment: "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
      });
      expect(continuing.details?.limit).toEqual({
        ...enforced,
        applies_at: "next_operation",
        scope: "rea-runtime",
      });
    },
  );

  it.each([false, true])(
    "names what a session closed by cancellation repeats (existing project: %s)",
    async (existingProject) => {
      const { continuing, invocation } = await decompileDeadline(
        5,
        existingProject ? "existing-project" : "fresh-import",
        true,
      );
      // Cancellation closed the session, so no caller is told it remains.
      expect(invocation.message).toBe(continuing.message);
      expect(continuing.message).not.toContain(GHIDRA_SESSION_RETAINED);
      expect(continuing.message.includes("REA_GHIDRA_PROJECT_PATH")).toBe(
        existingProject,
      );
    },
  );
});

describe("Ghidra failures during cancellation cleanup", () => {
  it.each(
    [
      {
        remoteCode: "decompile_failed",
        projectedCode: "execution_failure",
        message: "Ghidra decompilation failed: Injected backend failure",
      },
      {
        remoteCode: "decompile_timed_out",
        projectedCode: "provider_timeout",
        message:
          "Ghidra decompilation of 0x401000 exceeded the 5-second configured decompilation limit (ghidra.decompile_timeout_seconds; launch seed REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS)",
      },
      {
        remoteCode: "regex_stack_exhausted",
        projectedCode: "resource_constraint",
        message:
          "Ghidra's Java regex engine exhausted its stack while matching pattern (a+)+$.",
      },
    ].flatMap((entry) => [
      { ...entry, cancelled: false, cleanupFailed: false },
      { ...entry, cancelled: true, cleanupFailed: false },
      { ...entry, cancelled: true, cleanupFailed: true },
    ]),
  )(
    "reports observed session state for $remoteCode (cancelled: $cancelled, cleanup failed: $cleanupFailed)",
    async ({
      remoteCode,
      projectedCode,
      message,
      cancelled,
      cleanupFailed,
    }) => {
      const cleanup = new ProviderCleanupError("ghidra", ["owned session"], {
        reason: "Fixture cleanup still needs retry",
      });
      const observed = new GhidraSessionError(
        "remote",
        message,
        { remote_code: remoteCode },
        { remoteCode },
      );
      const remote = cancelled
        ? observed.withConcurrentCancellation({ reason: "client deadline" })
        : observed;
      const ghidra = provider(
        installationHost(),
        () => ({
          start: () => Promise.resolve(ok(sessionInfo())),
          callTool: () =>
            Promise.resolve(
              err(cleanupFailed ? remote.withCleanupFailure(cleanup) : remote),
            ),
          close: () => Promise.resolve(ok(null)),
        }),
        { REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: "5" },
      );
      const client = await createElfClient(ghidra);
      const result =
        remoteCode === "regex_stack_exhausted"
          ? await client.execute("search_procedures", { pattern: "(a+)+$" })
          : await client.execute("procedure_pseudo_code", {
              procedure: "main",
            });
      if (result.ok) throw new Error("Expected the observed remote failure");
      const projected = projectAnalysisError(result.error);
      expect(projected.code).toBe(
        cleanupFailed ? "cleanup_incomplete" : projectedCode,
      );
      expect(projected.message).toContain(message);
      // A one-shot invocation never inherits a session it has released,
      // including inside a composed cleanup failure's child diagnostics.
      const invocation = JSON.stringify(
        projectAnalysisError(result.error, "invocation"),
      );
      expect(invocation).toContain(message);
      for (const retained of [
        GHIDRA_SESSION_RETAINED,
        GHIDRA_ANNOTATIONS_RETAINED,
      ])
        expect(invocation).not.toContain(retained);
      if (!cancelled) {
        expect(projected.message).toContain(
          remoteCode === "regex_stack_exhausted"
            ? "remain available"
            : "remains usable",
        );
        expect(projected.remediation.action).not.toContain("remain available");
        return;
      }
      const explanation = JSON.stringify(projected);
      expect(explanation).not.toContain("remains usable");
      expect(explanation).not.toContain("remain available");
      expect(explanation).toContain(
        cleanupFailed
          ? "retry retained cleanup"
          : "REA closed the Ghidra session",
      );
      if (cleanupFailed) {
        expect(explanation).not.toContain(
          "the next request starts a new session",
        );
        expect(result.error).toMatchObject({ cleanupIncomplete: true });
      }
      expect(projected.details).toMatchObject({
        diagnostics: cleanupFailed
          ? {
              primary_error: {
                code: projectedCode,
                details: {
                  diagnostics: { session_closed_by_cancellation: true },
                },
              },
            }
          : { session_closed_by_cancellation: true },
      });
    },
  );
});

describe("Ghidra PE CodeView debug symbol limitations", () => {
  it.each([
    ["absent report", undefined, "load state unknown"],
    ["unknown load", null, "load state unknown"],
    ["not loaded", false, "reports not loaded"],
    ["loaded", true, "reports a loaded PDB"],
  ] as const)(
    "preserves %s in operation and health Evidence without duplicate caveats",
    async (_, loaded, expected) => {
      const ghidra = provider(installationHost(), () => ({
        start: () =>
          Promise.resolve(
            ok({
              ...sessionInfo(),
              ...(loaded === undefined
                ? {}
                : {
                    pdb: {
                      file: "test.pdb",
                      guid: "01234567-89ab-cdef-0123-456789abcdef",
                      age: "1",
                      signature: null,
                      version: "RSDS",
                      loaded,
                    },
                  }),
            }),
          ),
        callTool: () => Promise.resolve(ok([])),
        close: () => Promise.resolve(ok(null)),
      }));
      const target = {
        ...peTarget("x86_64"),
        codeView: {
          pdbPath: "test.pdb",
          pdbFileName: "test.pdb",
          guid: "01234567-89ab-cdef-0123-456789abcdef",
          age: 1,
        },
      };
      const profile = await ghidra.resolveAnalysisProfile(target);
      if (!profile.ok || profile.value.profile === null)
        throw new Error("expected PE profile");
      const client = ghidra.createClient(target, profile.value.profile);
      try {
        const search = await client.execute("search_procedures", {
          pattern: "add_numbers",
        });
        if (!search.ok) throw search.error;
        const health = await client.execute("health", {});
        if (!health.ok) throw health.error;
        for (const observation of [search.value, health.value]) {
          const caveats = observation.limitations.filter((limit) =>
            limit.includes("PDB"),
          );
          expect(caveats).toHaveLength(1);
          expect(caveats[0]).toContain(expected);
          expect(caveats[0]).not.toContain("names are analysis-generated");
          expect(caveats[0]).not.toContain("that were not applied");
        }
      } finally {
        await client.close();
      }
    },
  );
});

describe("Ghidra relationship coverage", () => {
  it("marks the full direct call-reference response complete while keeping static caveats", async () => {
    const diagnostic = "fixture coverage caveat";
    const ghidra = provider(installationHost(), () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: (operation) =>
        Promise.resolve(
          ok(
            operation === "procedure_callees"
              ? {
                  value: ["0x2000"],
                  limitations: [],
                  relationship_coverage: {
                    status: "complete",
                    diagnostics: [diagnostic],
                  },
                }
              : { value: [], limitations: [] },
          ),
        ),
      close: () => Promise.resolve(ok(null)),
    }));
    const client = await createElfClient(ghidra);
    const execution = await client.execute("procedure_callees", {
      procedure: "0x1000",
      document: "fixture",
    });
    if (!execution.ok) throw execution.error;
    expect(execution.value.relationshipCoverage).toEqual({
      status: "complete",
      diagnostics: [diagnostic],
    });
    expect(execution.value.limitations).not.toContain(diagnostic);
    await client.close();
  });
});

describe("Ghidra measured raw load-image projection", () => {
  it.each([
    "verified",
    "mapping-mismatch",
    "changed-snapshot",
    "cancelled",
    "malformed-coordinate",
  ] as const)(
    "streams raw snapshot identity and preserves %s outcomes",
    async (state) => {
      const fixture = fixtureRawBinaryLoadImage();
      if (state === "malformed-coordinate")
        fixture.observation.image_base = "not-an-address";
      if (state === "mapping-mismatch") {
        const mapping = fixture.observation.mappings[0];
        if (mapping === undefined)
          throw new Error("Missing source mapping fixture");
        mapping.overlay = true;
      }
      const controller = new AbortController();
      const signals: (AbortSignal | undefined)[] = [];
      const ghidra = provider(installationHost(), () => ({
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: (operation) => {
          if (operation !== "inspect_native_load_image")
            throw new Error(`unexpected operation ${operation}`);
          return Promise.resolve(
            ok(jsonValueSchema.parse(fixture.observation)),
          );
        },
        readTargetSnapshot: () => {
          throw new Error(
            "raw verification must not capture the complete file",
          );
        },
        hashTargetSnapshot: (signal) => {
          signals.push(signal);
          if (state === "cancelled") {
            controller.abort();
            return Promise.resolve(
              err(
                new GhidraSessionError(
                  "cancelled",
                  "Snapshot hashing cancelled",
                ),
              ),
            );
          }
          return Promise.resolve(
            ok({
              ...fixture.snapshot,
              ...(state === "changed-snapshot"
                ? { sha256: "f".repeat(64) }
                : {}),
            }),
          );
        },
        close: () => Promise.resolve(ok(null)),
      }));
      const resolved = await ghidra.resolveAnalysisProfile(fixture.target);
      if (!resolved.ok) throw resolved.error;
      if (resolved.value.profile === null)
        throw new Error("expected raw profile");
      const client = ghidra.createClient(
        fixture.target,
        resolved.value.profile,
      );
      try {
        const result = await client.execute(
          "inspect_native_load_image",
          {},
          { signal: controller.signal },
        );
        expect(signals).toEqual(
          state === "malformed-coordinate" ? [] : [controller.signal],
        );
        if (state === "verified" || state === "mapping-mismatch") {
          if (!result.ok) throw result.error;
          expect(result.value.result).toMatchObject({
            status: state === "verified" ? "verified" : "mismatch",
            observations: fixture.observation,
          });
          if (state === "mapping-mismatch") {
            expect(result.value.result).toMatchObject({
              checks: expect.arrayContaining([
                expect.objectContaining({
                  name: "mapping.overlay",
                  observed: true,
                  matched: false,
                }),
              ]),
            });
          }
        } else {
          expect(result).toMatchObject({
            ok: false,
            error: {
              _tag:
                state === "cancelled"
                  ? "AnalysisCancelledError"
                  : state === "malformed-coordinate"
                    ? "AnalysisOutputError"
                    : "ProviderAdapterError",
            },
          });
        }
      } finally {
        await client.close();
      }
    },
  );
});

it("compares measured COM import evidence against the loader committed at admission", async () => {
  const { bytes, sha256 } = fixtureDosComLoaderLoadImage();
  const { observation } = fixtureDosComLoadImage(bytes);
  observation.source_files[0]!.name = "fixture.bin";
  const root = await createTestTempDirectory("rea-ghidra-com-selection-");
  const path = join(root, "fixture.com");
  await writeFile(path, bytes);
  const ghidra = provider(installationHost(), () => ({
    start: async () => ok(sessionInfo()),
    callTool: async () => ok(jsonValueSchema.parse(observation)),
    readTargetSnapshot: async () => ok({ kind: "captured", bytes }),
    close: async () => ok(null),
  }));
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const target: BinaryTarget = {
    path,
    sha256,
    kind: "executable",
    format: "dos-com",
    architecture: "x86",
    availableArchitectures: ["x86"],
  };
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok) throw profile.error;
  if (profile.value.profile === null)
    throw new Error("Expected a DOS COM profile");
  expect(profile.value.profile.parameters.loader).toBe("ComLoader");
  const client = ghidra.createClient(target, profile.value.profile);
  try {
    const result = await client.execute("inspect_native_load_image", {});
    if (!result.ok) throw result.error;
    expect(result.value.result).toMatchObject({
      status: "mismatch",
      loader: "BinaryLoader",
      load_address: "1000:0100",
      observations: observation,
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: "loader",
          expected: "ComLoader",
          observed: "BinaryLoader",
          matched: false,
        }),
        expect.objectContaining({
          name: "load_address",
          expected: "0000:0100",
          observed: "1000:0100",
          matched: false,
        }),
      ]),
    });
    expect(result.value.result).not.toHaveProperty("loader_fallback");
  } finally {
    await client.close();
  }
});

describe("Ghidra measured DOS load-image projection", () => {
  it.each([
    "verified",
    "mismatch",
    "changed-snapshot",
    "unsupported",
    "missing-snapshot",
  ] as const)(
    "preserves %s state and producing observations",
    async (state) => {
      const fixture = fixtureDosLoadImage();
      if (state === "mismatch") fixture.observation.entry_points = ["0x10001"];
      if (state === "changed-snapshot") fixture.bytes[0] = 0;
      const factory: GhidraProviderClientFactory = () => ({
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: () =>
          Promise.resolve(ok(jsonValueSchema.parse(fixture.observation))),
        close: () => Promise.resolve(ok(null)),
        ...(state === "missing-snapshot"
          ? {}
          : {
              attestDosTargetSnapshot: async (observations) =>
                compareDosClientFixture(
                  fixture.bytes,
                  fixture.sha256,
                  observations,
                ),
            }),
      });
      const ghidra = provider(installationHost(), factory);
      const target: BinaryTarget = {
        path: "/tmp/source-owned-fixture.exe",
        sha256: fixture.sha256,
        kind: "executable",
        format: state === "unsupported" ? "elf" : "dos-mz",
        architecture: "x86",
        availableArchitectures: ["x86"],
      };
      const profile = await ghidra.resolveAnalysisProfile(target);
      if (!profile.ok || profile.value.profile === null)
        throw new Error("Expected admitted profile");
      const result = await ghidra
        .createClient(target, profile.value.profile)
        .execute("inspect_native_load_image", {});
      if (state === "changed-snapshot" || state === "missing-snapshot") {
        expect(result).toMatchObject({
          ok: false,
          error: {
            _tag: "ProviderAdapterError",
            diagnostics: { reason: expect.stringContaining("snapshot") },
          },
        });
      } else {
        expect(result).toMatchObject({
          ok: true,
          value: {
            result: { status: state, observations: fixture.observation },
            rawResult: null,
            analysisProfile: profile.value.profile,
          },
        });
      }
    },
  );
});

const unavailableNativeAotDatabaseType = (address: string | null) => ({
  status: "unavailable",
  reason:
    "No exact database type or defined typed data exists at the selected identity",
  id: null,
  name: null,
  kind: "unavailable",
  source: "analysis-database",
  source_archive: null,
  address,
  size_bytes: null,
  alignment_bytes: null,
  packing_enabled: null,
  referenced_type: null,
  array_count: null,
  array_stride_bytes: null,
  fields: [],
  members: [],
  total_fields: 0,
  truncated: false,
  limitations: [],
});

it("returns read-only NativeAOT metadata inline and drills down by derived MethodTable address", async () => {
  const bytes = nativeAotPeFixture();
  const readSnapshot = vi.fn(async () =>
    ok({ kind: "captured" as const, bytes }),
  );
  const observations = fixtureDosLoadImage().observation;
  observations.image_base = "0x140000000";
  const factory: GhidraProviderClientFactory = () => ({
    start: () =>
      Promise.resolve(
        ok({
          ...sessionInfo(),
          target: { ...sessionInfo().target, image_base: "0x140000000" },
        }),
      ),
    callTool: (operation) =>
      Promise.resolve(
        ok(
          jsonValueSchema.parse(
            operation === "inspect_native_load_image"
              ? observations
              : unavailableNativeAotDatabaseType("0x140002280"),
          ),
        ),
      ),
    readTargetSnapshot: readSnapshot,
    close: () => Promise.resolve(ok(null)),
  });
  const ghidra = provider(installationHost(), factory);
  const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected admitted PE profile");
  const client = ghidra.createClient(target, profile.value.profile);
  const image = await client.execute("inspect_native_load_image", {});
  expect(image).toMatchObject({
    ok: true,
    value: {
      result: {
        status: "unsupported",
        observations: {
          metadata_recovery: [
            {
              status: "complete",
              analysis_mode: "read-only-derived-overlay",
              method_tables: 3,
              frozen_strings: [{ value: "REA_NATIVEAOT_FROZEN" }],
            },
          ],
        },
      },
      rawResult: null,
    },
  });
  for (const address of [
    "0x140002280",
    "140002280",
    "ram:0x140002280",
    "%72am:0x140002280",
    "0X0140002280",
  ]) {
    const detail = await client.execute("inspect_native_data_type", {
      address,
    });
    expect(detail).toMatchObject({
      ok: true,
      value: {
        rawResult: unavailableNativeAotDatabaseType("0x140002280"),
        result: {
          status: "unavailable",
          source: "analysis-database",
          metadata_recovery: {
            source: "read-only-derived-overlay",
            method_table_address: "0x140002280",
            related_type: { address: "0x140002200", type: null },
          },
        },
      },
    });
  }
  expect(readSnapshot).toHaveBeenCalledOnce();
  await client.close();
});

it.each([
  ["0x140002280", "0x140002280", "0x140002280"],
  ["140002280", "0x140002280", "0x140002280"],
  ["ram:0x140002280", "0x140002280", "0x140002280"],
  ["%72am:0x140002280", "0x140002280", "0x140002280"],
  ["0X0140002280", "0x140002280", "0x140002280"],
  ["0x140002280", "0x140002200", "0x140002200"],
  ["0x140002280", null, null],
  ["0x140002280", "register:0x140002280", null],
  ["0x140002280", "overlay%3Aspace:0x140002280", null],
  ["0x140002280", "0x140002288", null],
  ["register:0x140002280", "register:0x140002280", null],
] as const)(
  "looks up NativeAOT type %s using resolved identity %s",
  async (address, resolvedAddress, expectedTable) => {
    const bytes = nativeAotPeFixture();
    const operations: string[] = [];
    const callerAddresses: unknown[] = [];
    const readSnapshot = vi.fn(async () =>
      ok({ kind: "captured" as const, bytes }),
    );
    const factory: GhidraProviderClientFactory = () => ({
      start: () =>
        Promise.resolve(
          ok({
            ...sessionInfo(),
            target: { ...sessionInfo().target, image_base: "0x140000000" },
          }),
        ),
      callTool: (operation, parameters) => {
        operations.push(operation);
        callerAddresses.push(parameters.address);
        return Promise.resolve(
          ok(
            jsonValueSchema.parse(
              unavailableNativeAotDatabaseType(resolvedAddress),
            ),
          ),
        );
      },
      readTargetSnapshot: readSnapshot,
      close: () => Promise.resolve(ok(null)),
    });
    const ghidra = provider(installationHost(), factory);
    const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected admitted PE profile");
    const client = ghidra.createClient(target, profile.value.profile);
    const detail = await client.execute("inspect_native_data_type", {
      address,
    });
    if (!detail.ok) throw detail.error;
    expect(detail.value.result).toMatchObject({ address: resolvedAddress });
    if (expectedTable === null) {
      expect(detail.value.result).not.toHaveProperty("metadata_recovery");
    } else {
      expect(detail.value.result).toMatchObject({
        metadata_recovery: {
          source: "read-only-derived-overlay",
          method_table_address: expectedTable,
        },
      });
    }
    expect(callerAddresses).toEqual([address]);
    expect(readSnapshot).toHaveBeenCalledTimes(
      resolvedAddress === null ? 0 : 1,
    );
    expect(operations).toEqual(["inspect_native_data_type"]);
    await client.close();
  },
);

it("retains engine-provided NativeAOT metadata without deriving another snapshot", async () => {
  const bytes = nativeAotPeFixture();
  const metadata = {
    format: "dotnet-nativeaot",
    source: "analysis-database",
    status: "partial",
    header_address: "0x140002000",
    format_major: 9,
    format_minor: 1,
    method_table_address: "0x140002280",
    name_origin: "generated",
    original_name: null,
    base_size_bytes: 32,
    related_type: null,
    interfaces: [],
    virtual_slots: [],
    derived_memory: null,
    diagnostics: ["Engine-provided fixture metadata"],
    limitations: ["Fixture has no original managed names"],
  };
  const readSnapshot = vi.fn(async () => {
    throw new Error("Unexpected source snapshot read");
  });
  const factory: GhidraProviderClientFactory = () => ({
    start: async () =>
      ok({
        ...sessionInfo(),
        target: { ...sessionInfo().target, image_base: "0x140000000" },
      }),
    callTool: async () =>
      ok(
        jsonValueSchema.parse({
          ...unavailableNativeAotDatabaseType("0x140002280"),
          status: "available",
          reason: null,
          id: "/NativeAOT/Example_MT",
          name: "Example_MT",
          kind: "struct",
          size_bytes: 32,
          alignment_bytes: 8,
          packing_enabled: false,
          metadata_recovery: metadata,
        }),
      ),
    readTargetSnapshot: readSnapshot,
    close: async () => ok(null),
  });
  const ghidra = provider(installationHost(), factory);
  const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected admitted PE profile");
  const client = ghidra.createClient(target, profile.value.profile);
  const detail = await client.execute("inspect_native_data_type", {
    address: "0x140002280",
  });
  expect(detail).toMatchObject({
    ok: true,
    value: { result: { status: "available", metadata_recovery: metadata } },
  });
  expect(readSnapshot).not.toHaveBeenCalled();
  await client.close();
});

it("shares one session snapshot across callers while isolating cancellation and rejecting a changed base", async () => {
  const bytes = nativeAotPeFixture();
  const baseObservation = fixtureDosLoadImage().observation;
  baseObservation.image_base = "0x140000000";
  let calls = 0;
  let snapshotReads = 0;
  let snapshotSignal: AbortSignal | undefined;
  const snapshotRead = phaseGate<
    void,
    Result<GhidraTargetSnapshot, GhidraSessionError>
  >();
  const factory: GhidraProviderClientFactory = () => ({
    start: () => Promise.resolve(ok(sessionInfo())),
    callTool: (operation) => {
      calls += 1;
      const observation = {
        ...baseObservation,
        source_files: [
          { ...baseObservation.source_files[0]!, name: `caller-${calls}` },
        ],
      };
      return Promise.resolve(
        ok(
          jsonValueSchema.parse(
            operation === "inspect_native_load_image"
              ? observation
              : unavailableNativeAotDatabaseType("0x140002280"),
          ),
        ),
      );
    },
    readTargetSnapshot: (_maximumBytes, signal) => {
      snapshotReads += 1;
      snapshotSignal = signal;
      return snapshotRead.hold();
    },
    close: () => Promise.resolve(ok(null)),
  });
  const ghidra = provider(installationHost(), factory);
  const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected admitted PE profile");
  const client = ghidra.createClient(target, profile.value.profile);
  const firstCaller = new AbortController();
  const secondCaller = new AbortController();
  const first = client.execute(
    "inspect_native_load_image",
    {},
    {
      signal: firstCaller.signal,
    },
  );
  const second = client.execute(
    "inspect_native_load_image",
    {},
    {
      signal: secondCaller.signal,
    },
  );
  await snapshotRead.reached(first, "shared NativeAOT snapshot read");
  expect(snapshotReads).toBe(1);
  expect(snapshotSignal).toBeDefined();
  expect(snapshotSignal).not.toBe(firstCaller.signal);
  expect(snapshotSignal).not.toBe(secondCaller.signal);
  firstCaller.abort();
  await expect(first).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  snapshotRead.release(ok({ kind: "captured", bytes }));
  const secondResult = await second;
  expect(secondResult).toMatchObject({
    ok: true,
    value: {
      rawResult: null,
      result: {
        observations: {
          source_files: [{ name: "caller-2" }],
        },
      },
    },
  });
  expect(snapshotReads).toBe(1);
  expect(calls).toBe(2);

  baseObservation.image_base = "0x150000000";
  const conflictingBase = await client.execute("inspect_native_load_image", {});
  expect(conflictingBase).toMatchObject({
    ok: false,
    error: {
      _tag: "ProviderAdapterError",
      diagnostics: {
        reason: expect.stringContaining("different loaded image base"),
      },
    },
  });
  expect(snapshotReads).toBe(1);
  await client.close();
  // The completed producer needs no stop; active-close joining is covered below.
  expect(snapshotSignal?.aborted).toBe(false);
});

it("retries a failed NativeAOT snapshot read without retaining a failed derivation", async () => {
  const bytes = nativeAotPeFixture();
  const observations = fixtureDosLoadImage().observation;
  observations.image_base = "0x140000000";
  let snapshotReads = 0;
  const factory: GhidraProviderClientFactory = () => ({
    start: () => Promise.resolve(ok(sessionInfo())),
    callTool: () => Promise.resolve(ok(jsonValueSchema.parse(observations))),
    readTargetSnapshot: () => {
      snapshotReads += 1;
      return Promise.resolve(
        snapshotReads === 1
          ? err(
              new GhidraSessionError(
                "process",
                "temporary snapshot read failure",
              ),
            )
          : ok({ kind: "captured", bytes }),
      );
    },
    close: () => Promise.resolve(ok(null)),
  });
  const ghidra = provider(installationHost(), factory);
  const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected admitted PE profile");
  const client = ghidra.createClient(target, profile.value.profile);
  await expect(
    client.execute("inspect_native_load_image", {}),
  ).resolves.toMatchObject({
    ok: false,
    error: { _tag: "ProviderAdapterError" },
  });
  await expect(
    client.execute("inspect_native_load_image", {}),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      result: {
        observations: {
          metadata_recovery: [{ status: "complete" }],
        },
      },
    },
  });
  expect(snapshotReads).toBe(2);
  await client.close();
});

it.each(["captured", "cancelled-with-facts"] as const)(
  "rejects all waiters when the loaded image base changes during derivation (%s)",
  async (outcome) => {
    const bytes = nativeAotPeFixture();
    const observation = fixtureDosLoadImage().observation;
    let calls = 0;
    const snapshotRead = phaseGate<
      void,
      Result<GhidraTargetSnapshot, GhidraSessionError>
    >();
    const factory: GhidraProviderClientFactory = () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () => {
        calls += 1;
        return Promise.resolve(
          ok(
            jsonValueSchema.parse({
              ...observation,
              image_base: calls === 1 ? "0x140000000" : "0x150000000",
            }),
          ),
        );
      },
      readTargetSnapshot: () => snapshotRead.hold(),
      close: () => Promise.resolve(ok(null)),
    });
    const ghidra = provider(installationHost(), factory);
    const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected admitted PE profile");
    const client = ghidra.createClient(target, profile.value.profile);
    const originalBase = client.execute("inspect_native_load_image", {});
    await snapshotRead.reached(
      originalBase,
      "original NativeAOT snapshot read",
    );
    const changedBase = await client.execute("inspect_native_load_image", {});
    expect(changedBase).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        diagnostics: {
          observed_image_base: "0x150000000",
          measured_observation: { image_base: "0x150000000" },
        },
      },
    });
    snapshotRead.release(
      outcome === "captured"
        ? ok({ kind: "captured", bytes })
        : err(
            new GhidraSessionError(
              "cancelled",
              "Controlled identity stop",
              {},
              {
                cancellation: { reason: "identity conflict" },
                partialObservation: {
                  kind: "file-snapshot-hash",
                  path: "/controlled/snapshot",
                  sha256: "a".repeat(64),
                  bytes: 17,
                },
              },
            ),
          ),
    );
    const originalResult = await originalBase;
    expect(originalResult).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        diagnostics: {
          reason: expect.stringContaining("conflicting loaded image bases"),
          measured_observation: { image_base: "0x140000000" },
          conflicting_observation: { image_base: "0x150000000" },
        },
      },
    });
    if (outcome === "cancelled-with-facts") {
      expect(originalResult).toMatchObject({
        ok: false,
        error: {
          partialObservation: { kind: "file-snapshot-hash", bytes: 17 },
        },
      });
    }
    expect(calls).toBe(2);
    await client.close();
  },
);

it("preserves the observed NativeAOT snapshot digest with source-change recovery", async () => {
  const bytes = nativeAotPeFixture();
  const expected = "0".repeat(64);
  const owner = new GhidraNativeAotSnapshotOwner({
    targetSha256: expected,
    targetPath: "/fixtures/admitted.exe",
    readSnapshot: async () => ok({ kind: "captured", bytes }),
    projectFailure: () => {
      throw new Error("Identity mismatch must retain source-change recovery");
    },
  });
  try {
    const result = await owner.derive(
      "0x140000000",
      "inspect_native_load_image",
      undefined,
      {},
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisArtifactChangedError",
      path: "/fixtures/admitted.exe",
      diagnostics: {
        expected_sha256: expected,
        observed_sha256: nativeAotPeDigest(bytes),
      },
      partialObservation: {
        kind: "native-aot-snapshot",
        analysis_artifact_sha256: expected,
        capture: { status: "captured", bytes: bytes.length },
      },
    });
  } finally {
    await owner.close();
  }
});

it("preserves NativeAOT source facts and cleanup when a later caller contradicts identity", async () => {
  const partial = {
    kind: "file-snapshot-hash" as const,
    path: "/controlled/snapshot",
    sha256: "a".repeat(64),
    bytes: 17,
  };
  const cleanup = new ProviderCleanupError("ghidra", [partial.path], {
    reason: "controlled close failure",
  });
  const lease = new AnalysisCleanupLease(async () => {}, [partial.path]);
  lease.bindCleanupError(cleanup);
  onTestFinished(() => lease.release());
  const owner = new GhidraNativeAotSnapshotOwner({
    targetSha256: partial.sha256,
    targetPath: partial.path,
    readSnapshot: async () =>
      err(
        new GhidraSessionError(
          "protocol",
          "Controlled snapshot failure",
          {},
          { partialObservation: partial },
        ).withCleanupFailure(cleanup),
      ),
    projectFailure: () => cleanup,
  });
  await owner.derive("0x140000000", "inspect_native_load_image", undefined, {
    image_base: "0x140000000",
  });
  const conflict = await owner.derive(
    "0x150000000",
    "inspect_native_load_image",
    undefined,
    { image_base: "0x150000000" },
  );
  if (conflict.ok) throw new Error("Expected conflicting snapshot identity");
  expect(conflict.error.partialObservation).toEqual(partial);
  expect(conflict.error.cleanupIncomplete).toBe(true);
  await lease.release();
  expect(conflict.error.cleanupIncomplete).toBe(false);
  await owner.close();
});

const nativeAotWaiterClient = async () => {
  const bytes = nativeAotPeFixture();
  const observations = fixtureDosLoadImage().observation;
  observations.image_base = "0x140000000";
  const started = phaseArrival<AbortSignal>();
  const snapshot =
    createDeferred<Result<GhidraTargetSnapshot, GhidraSessionError>>();
  const close = vi.fn(async () => ok(null));
  const readSnapshot = vi.fn(
    (_maximum: number | undefined, signal: AbortSignal | undefined) => {
      if (signal === undefined) throw new Error("Missing owned read signal");
      started.arrive(signal);
      return snapshot.promise;
    },
  );
  const factory: GhidraProviderClientFactory = () => ({
    start: async () => ok(sessionInfo()),
    callTool: async (operation) =>
      ok(
        jsonValueSchema.parse(
          operation === "inspect_native_load_image"
            ? observations
            : unavailableNativeAotDatabaseType("0x140002280"),
        ),
      ),
    readTargetSnapshot: readSnapshot,
    close,
  });
  const ghidra = provider(installationHost(), factory);
  const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected admitted PE profile");
  const client = ghidra.createClient(target, profile.value.profile);
  onTestFinished(async () => {
    snapshot.resolve(ok({ kind: "captured", bytes }));
    await client.close();
  });
  return { client, bytes, started, snapshot, close, readSnapshot };
};

it("joins the in-flight NativeAOT producer before closing its owning client", async () => {
  const fixture = await nativeAotWaiterClient();
  const pending = fixture.client.execute("inspect_native_load_image", {});
  const signal = await fixture.started.reached(
    pending,
    "NativeAOT snapshot read",
  );
  let closed = false;
  const closing = fixture.client.close().then((result) => {
    closed = true;
    return result;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(signal.aborted).toBe(true);
  expect(closed).toBe(false);
  expect(fixture.close).not.toHaveBeenCalled();
  fixture.snapshot.resolve(ok({ kind: "captured", bytes: fixture.bytes }));
  await expect(pending).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  expect((await closing).ok).toBe(true);
});

it("joins final NativeAOT waiter cancellation and retains exact producer cleanup", async () => {
  const fixture = await nativeAotWaiterClient();
  const caller = new AbortController();
  const reason = { caller: "final snapshot waiter" };
  let settled = false;
  const pending = fixture.client
    .execute("inspect_native_load_image", {}, { signal: caller.signal })
    .then((result) => {
      settled = true;
      return result;
    });
  const signal = await fixture.started.reached(
    pending,
    "NativeAOT snapshot read",
  );
  const cleanup = new ProviderCleanupError(
    "ghidra",
    ["controlled snapshot descriptor"],
    { reason: "controlled close failure" },
  );
  const lease = new AnalysisCleanupLease(async () => {}, [
    "controlled snapshot descriptor",
  ]);
  lease.bindCleanupError(cleanup);
  onTestFinished(() => lease.release());
  caller.abort(reason);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toBe(reason);
  expect(settled).toBe(false);
  fixture.snapshot.resolve(
    err(
      new GhidraSessionError(
        "cancelled",
        "Controlled snapshot cancelled",
        {},
        { cancellation: { reason }, cause: reason },
      ).withCleanupFailure(cleanup),
    ),
  );
  const result = await pending;
  if (result.ok) throw new Error("Expected cancelled snapshot cleanup");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupPrimary?.cause).toBe(reason);
  const refused = await fixture.client.execute("inspect_native_load_image", {});
  expect(refused.ok).toBe(false);
  expect(fixture.readSnapshot).toHaveBeenCalledTimes(1);
  await lease.release();
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(resolvedAnalysisError(result.error).cause).toBe(reason);
});

it.each([null, "caller stopped", new Error("caller stopped")])(
  "preserves final NativeAOT cancellation reason and late capture (%s)",
  async (reason) => {
    const fixture = await nativeAotWaiterClient();
    const caller = new AbortController();
    const pending = fixture.client.execute(
      "inspect_native_load_image",
      {},
      { signal: caller.signal },
    );
    const signal = await fixture.started.reached(
      pending,
      "NativeAOT snapshot read",
    );
    caller.abort(reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
    fixture.snapshot.resolve(ok({ kind: "captured", bytes: fixture.bytes }));
    const cancelled = await pending;
    if (cancelled.ok) throw new Error("Expected final caller cancellation");
    expect(cancelled.error.cause).toBe(reason);
    expect(cancelled.error.partialObservation).toMatchObject({
      kind: "native-aot-snapshot",
      capture: { status: "captured", bytes: fixture.bytes.length },
    });
    const retried = await fixture.client.execute(
      "inspect_native_load_image",
      {},
    );
    expect(retried.ok).toBe(true);
    expect(fixture.readSnapshot).toHaveBeenCalledTimes(2);
    await fixture.client.execute("inspect_native_load_image", {});
    expect(fixture.readSnapshot).toHaveBeenCalledTimes(2);
  },
);

it.each(["caller", "owner"] as const)(
  "preserves NativeAOT physical failure and retained cleanup across %s cancellation",
  async (interruption) => {
    const fixture = await nativeAotWaiterClient();
    const caller = new AbortController();
    const pending = fixture.client.execute(
      "inspect_native_load_image",
      {},
      { signal: caller.signal },
    );
    await fixture.started.reached(pending, "NativeAOT snapshot read");
    const cleanup = new ProviderCleanupError(
      "ghidra",
      ["controlled snapshot descriptor"],
      { reason: "controlled close failure" },
    );
    const lease = new AnalysisCleanupLease(async () => {}, [
      "controlled snapshot descriptor",
    ]);
    lease.bindCleanupError(cleanup);
    onTestFinished(() => lease.release());
    const closing =
      interruption === "owner" ? fixture.client.close() : undefined;
    if (interruption === "caller") caller.abort("late caller");
    await new Promise<void>((resolve) => setImmediate(resolve));
    fixture.snapshot.resolve(
      err(
        new GhidraSessionError(
          "protocol",
          "Controlled independent physical failure",
          { physical_failure: "read rejected" },
          {
            partialObservation: {
              kind: "file-snapshot-hash",
              path: "/controlled/snapshot",
              sha256: "a".repeat(64),
              bytes: 17,
            },
          },
        ).withCleanupFailure(cleanup),
      ),
    );
    const result = await pending;
    if (result.ok) throw new Error("Expected retained physical failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        partial_observation: { bytes: 17 },
        diagnostics: { primary_error: { code: "execution_failure" } },
      },
    });
    if (closing !== undefined) {
      const closed = await closing;
      expect(closed.ok).toBe(false);
    }
    expect(result.error.cleanupPrimary?.diagnostics).toMatchObject({
      measured_observation: { image_base: "0x140000000" },
    });
    await lease.release();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(resolvedAnalysisError(result.error).diagnostics).toMatchObject({
      measured_observation: { image_base: "0x140000000" },
    });
    expect((await fixture.client.close()).ok).toBe(true);
  },
);

it("lets a new NativeAOT caller join a draining attempt before retrying", async () => {
  const fixture = await nativeAotWaiterClient();
  const caller = new AbortController();
  const first = fixture.client.execute(
    "inspect_native_load_image",
    {},
    { signal: caller.signal },
  );
  await fixture.started.reached(first, "NativeAOT snapshot read");
  caller.abort("first caller");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = fixture.client.execute("inspect_native_load_image", {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fixture.readSnapshot).toHaveBeenCalledTimes(1);
  fixture.snapshot.resolve(ok({ kind: "captured", bytes: fixture.bytes }));
  expect((await first).ok).toBe(false);
  expect((await second).ok).toBe(true);
  expect(fixture.readSnapshot).toHaveBeenCalledTimes(2);
});

it("preserves a draining NativeAOT physical failure before later caller cancellation", async () => {
  const fixture = await nativeAotWaiterClient();
  const firstCaller = new AbortController();
  const first = fixture.client.execute(
    "inspect_native_load_image",
    {},
    { signal: firstCaller.signal },
  );
  await fixture.started.reached(first, "NativeAOT snapshot read");
  firstCaller.abort("first caller");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const secondCaller = new AbortController();
  const second = fixture.client.execute(
    "inspect_native_load_image",
    {},
    { signal: secondCaller.signal },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  const cleanup = new ProviderCleanupError(
    "ghidra",
    ["controlled snapshot descriptor"],
    { reason: "controlled close failure" },
  );
  const lease = new AnalysisCleanupLease(async () => {}, [
    "controlled snapshot descriptor",
  ]);
  lease.bindCleanupError(cleanup);
  onTestFinished(() => lease.release());
  // The reader resumes first. Abort after its result settles the shared producer,
  // while the caller is still awaiting consumption of that completed result.
  void fixture.snapshot.promise.then(() =>
    queueMicrotask(() => secondCaller.abort("late second caller")),
  );
  fixture.snapshot.resolve(
    err(
      new GhidraSessionError(
        "protocol",
        "Controlled draining physical failure",
      ).withCleanupFailure(cleanup),
    ),
  );
  const result = await second;
  if (result.ok) throw new Error("Expected draining physical failure");
  expect(secondCaller.signal.aborted).toBe(true);
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "cleanup_incomplete",
    details: { diagnostics: { primary_error: { code: "execution_failure" } } },
  });
  expect(fixture.readSnapshot).toHaveBeenCalledTimes(1);
  expect((await first).ok).toBe(false);
  await lease.release();
});

it("retains drained NativeAOT capture facts with the later caller's exact abort reason", async () => {
  const fixture = await nativeAotWaiterClient();
  const firstCaller = new AbortController();
  const first = fixture.client.execute(
    "inspect_native_load_image",
    {},
    { signal: firstCaller.signal },
  );
  await fixture.started.reached(first, "NativeAOT snapshot read");
  firstCaller.abort("first caller");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const secondCaller = new AbortController();
  const reason = { caller: "later draining waiter" };
  const second = fixture.client.execute(
    "inspect_native_load_image",
    {},
    { signal: secondCaller.signal },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  void fixture.snapshot.promise.then(() =>
    queueMicrotask(() => secondCaller.abort(reason)),
  );
  fixture.snapshot.resolve(ok({ kind: "captured", bytes: fixture.bytes }));
  const result = await second;
  if (result.ok) throw new Error("Expected draining caller cancellation");
  expect(result.error.cause).toBe(reason);
  expect(result.error.partialObservation).toMatchObject({
    kind: "native-aot-snapshot",
    capture: { status: "captured", bytes: fixture.bytes.length },
  });
  expect(fixture.readSnapshot).toHaveBeenCalledTimes(1);
  expect((await first).ok).toBe(false);
});

it("attributes shared NativeAOT producer failure to each requesting operation", async () => {
  const fixture = await nativeAotWaiterClient();
  const image = fixture.client.execute("inspect_native_load_image", {});
  await fixture.started.reached(image, "NativeAOT snapshot read");
  const detail = fixture.client.execute("inspect_native_data_type", {
    address: "0x140002280",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.snapshot.resolve(
    err(new GhidraSessionError("protocol", "Controlled shared failure")),
  );
  await expect(image).resolves.toMatchObject({
    ok: false,
    error: { operation: "inspect_native_load_image" },
  });
  await expect(detail).resolves.toMatchObject({
    ok: false,
    error: { operation: "inspect_native_data_type" },
  });
  expect(fixture.readSnapshot).toHaveBeenCalledTimes(1);
});

describe("Ghidra NativeAOT snapshot budget", () => {
  it("reports snapshot-capacity omissions inline through the load-image result", async () => {
    const observations = fixtureDosLoadImage().observation;
    const target = peTarget("x86_64");
    const factory: GhidraProviderClientFactory = () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () => Promise.resolve(ok(jsonValueSchema.parse(observations))),
      readTargetSnapshot: () =>
        Promise.resolve(
          ok({
            kind: "over-capacity",
            sourceBytesAtLeast: 128 * 1024 * 1024 + 1,
            maximumBytes: 128 * 1024 * 1024,
          }),
        ),
      close: () => Promise.resolve(ok(null)),
    });
    const ghidra = provider(installationHost(), factory);
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected admitted PE profile");
    const client = ghidra.createClient(target, profile.value.profile);
    const image = await client.execute("inspect_native_load_image", {});
    expect(image).toMatchObject({
      ok: true,
      value: {
        result: {
          observations: {
            metadata_recovery: [
              {
                status: "partial",
                truncated: true,
                coverage: { truncation_reason: "source-byte-budget" },
              },
            ],
          },
        },
      },
    });
    await client.close();
  });
});

const sessionInfo = () => ({
  name: "REA Ghidra bridge" as const,
  run_id: "11111111-1111-4111-8111-111111111111",
  profile_digest: "a".repeat(64),
  provider: { id: "ghidra" as const, version: "12.2" },
  read_only: false as const,
  analysis_complete: true,
  analysis_timed_out: false,
  capabilities: [...GHIDRA_SESSION_CAPABILITIES],
  target: {
    name: "fixture",
    language_id: "x86:LE:64:default",
    compiler_spec_id: "gcc",
    image_base: "0x1000",
    default_address_space: "ram",
    sha256: "a".repeat(64),
  },
});

const createElfClientWithResult = (result: JsonValue) =>
  createElfClient(
    provider(installationHost(), () => ({
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () => Promise.resolve(ok(result)),
      close: () => Promise.resolve(ok(null)),
    })),
  );

const referenceObservation = (value: JsonValue) => ({ value, limitations: [] });

describe("Ghidra empty reference diagnostics", () => {
  it("names unresolved references in the limitations of an empty xrefs result", async () => {
    const client = await createElfClientWithResult([]);
    try {
      const execution = await client.execute("xrefs", {
        address: "0x1005409a2",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.result).toEqual([]);
      expect(execution.value.limitations).toContain(ghidraEmptyXrefsLimitation);
    } finally {
      await client.close();
    }
  });

  it("does not add the unresolved-references caveat to a non-empty xrefs result", async () => {
    const client = await createElfClientWithResult(["0x100003670"]);
    try {
      const execution = await client.execute("xrefs", {
        address: "0x1005409a2",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.result).toEqual(["0x100003670"]);
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyXrefsLimitation,
      );
    } finally {
      await client.close();
    }
  });

  it.each(["incoming", "outgoing"] as const)(
    "qualifies the empty %s direction in procedure_references limitations",
    async (direction) => {
      const client = await createElfClientWithResult(
        referenceObservation({
          procedure: ghidraFunctionIdentity(),
          direction,
          references: [],
          reference_kinds_available: true,
          unresolved_calls: [],
        }),
      );
      try {
        const execution = await client.execute("procedure_references", {
          procedure: "0x401000",
          direction,
        });
        if (!execution.ok) throw execution.error;
        expect(execution.value.result).toMatchObject({ references: [] });
        const expected =
          direction === "outgoing"
            ? ghidraEmptyOutgoingReferencesLimitation
            : ghidraEmptyIncomingReferencesLimitation;
        const otherDirection =
          direction === "outgoing"
            ? ghidraEmptyIncomingReferencesLimitation
            : ghidraEmptyOutgoingReferencesLimitation;
        expect(execution.value.limitations).toContain(expected);
        expect(execution.value.limitations).not.toContain(otherDirection);
      } finally {
        await client.close();
      }
    },
  );

  it("does not add the caveat to procedure_references that returned references", async () => {
    const client = await createElfClientWithResult(
      referenceObservation({
        procedure: ghidraFunctionIdentity(),
        direction: "outgoing",
        references: [ghidraReferenceEdge()],
        reference_kinds_available: true,
        unresolved_calls: [],
      }),
    );
    try {
      const execution = await client.execute("procedure_references", {
        procedure: "0x401000",
        direction: "outgoing",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyIncomingReferencesLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });

  it("names the external-specific outgoing caveat for an external procedure_references result", async () => {
    const identity = ghidraFunctionIdentity();
    const client = await createElfClientWithResult(
      referenceObservation({
        procedure: {
          ...identity,
          classification: { ...identity.classification, external: true },
        },
        direction: "outgoing",
        references: [],
        reference_kinds_available: true,
        unresolved_calls: [],
      }),
    );
    try {
      const execution = await client.execute("procedure_references", {
        procedure: "0x401000",
        direction: "outgoing",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyExternalOutgoingLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });
});

describe("Ghidra empty function-reference facets", () => {
  it("names each unresolved direction in the limitations of a dossier without any references", async () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const client = await createElfClientWithResult(
      referenceObservation({
        ...dossier,
        incoming_references: [],
        outgoing_references: [],
      }),
    );
    try {
      const execution = await client.execute("analyze_function", {
        procedure: "0x401000",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyDossierIncomingLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyIncomingReferencesLimitation,
      );
      expect(execution.value.limitations).toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });

  it("qualifies the empty incoming direction when a dossier observed only outgoing references", async () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const client = await createElfClientWithResult(
      referenceObservation({ ...dossier, incoming_references: [] }),
    );
    try {
      const execution = await client.execute("analyze_function", {
        procedure: "0x401000",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyDossierIncomingLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyIncomingReferencesLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });

  it("qualifies the empty outgoing direction when a dossier observed only incoming references", async () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const client = await createElfClientWithResult(
      referenceObservation({
        ...dossier,
        incoming_references: [ghidraReferenceEdge()],
        outgoing_references: [],
      }),
    );
    try {
      const execution = await client.execute("analyze_function", {
        procedure: "0x401000",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyDossierIncomingLimitation,
      );
    } finally {
      await client.close();
    }
  });

  it("qualifies an external function's empty facets without local-disassembly guidance", async () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const client = await createElfClientWithResult(
      referenceObservation({
        ...dossier,
        procedure: {
          ...dossier.procedure,
          classification: {
            ...dossier.procedure.classification,
            external: true,
          },
        },
        incoming_references: [],
        outgoing_references: [],
      }),
    );
    try {
      const execution = await client.execute("analyze_function", {
        procedure: "0x401000",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyIncomingReferencesLimitation,
      );
      expect(execution.value.limitations).toContain(
        ghidraEmptyExternalOutgoingLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyDossierIncomingLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });
});

describe("Ghidra empty annotation reference facets", () => {
  it("names each unresolved direction when annotation readback observes no references", async () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const client = await createElfClientWithResult({
      annotations: {
        address: "0x401000",
        name: "fixture_main",
        comment: null,
        inline_comment: null,
        signature: "undefined fixture_main()",
        signature_source: "default",
        calling_convention: "unknown",
      },
      dossier: { ...dossier, incoming_references: [], outgoing_references: [] },
      effects: {
        scope: "session-analysis-database",
        source_bytes_modified: false,
        persists_after_close: false,
      },
    });
    try {
      const execution = await client.execute("annotate_native_function", {
        procedure: "0x401000",
        name: "fixture_main",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyDossierIncomingLimitation,
      );
      expect(execution.value.limitations).toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });

  it("qualifies the empty direction when annotation readback observed one direction only", async () => {
    const dossier = functionDossierSchema.parse(ghidraFunctionDossier());
    const client = await createElfClientWithResult({
      annotations: {
        address: "0x401000",
        name: "fixture_main",
        comment: null,
        inline_comment: null,
        signature: "undefined fixture_main()",
        signature_source: "default",
        calling_convention: "unknown",
      },
      dossier: {
        ...dossier,
        incoming_references: [ghidraReferenceEdge()],
        outgoing_references: [],
      },
      effects: {
        scope: "session-analysis-database",
        source_bytes_modified: false,
        persists_after_close: false,
      },
    });
    try {
      const execution = await client.execute("annotate_native_function", {
        procedure: "0x401000",
        name: "fixture_main",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.limitations).toContain(
        ghidraEmptyOutgoingReferencesLimitation,
      );
      expect(execution.value.limitations).not.toContain(
        ghidraEmptyIncomingReferencesLimitation,
      );
    } finally {
      await client.close();
    }
  });
});

describe("Ghidra empty instruction reference facets", () => {
  const instruction = (incoming: JsonValue[], outgoing: JsonValue[]) => ({
    ...compactInstruction(outgoing),
    incoming_references: incoming,
  });
  const definedData = (incoming: JsonValue[]) => ({
    ...compactInstruction(),
    status: "data",
    bytes: null,
    length: null,
    mnemonic: null,
    raw_disassembly: null,
    containing_data: {
      address: "0x401000",
      length: 1,
      type_id: "/undefined1",
      provenance: "ghidra-listing",
    },
    incoming_references: incoming,
  });
  const executeInspect = async (
    result: JsonValue,
  ): Promise<readonly string[]> => {
    const client = await createElfClientWithResult(result);
    try {
      const execution = await client.execute("inspect_native_instruction", {
        document: null,
        address: "0x401000",
      });
      if (!execution.ok) throw execution.error;
      return execution.value.limitations;
    } finally {
      await client.close();
    }
  };

  it("names each unresolved facet when neither incoming nor outgoing references were observed", async () => {
    const limitations = await executeInspect(instruction([], []));
    expect(limitations).toContain(ghidraEmptyXrefsLimitation);
    expect(limitations).toContain(ghidraEmptyInstructionOutgoingLimitation);
  });

  it("qualifies the empty incoming list when only outgoing references were observed", async () => {
    const limitations = await executeInspect(
      instruction([], [compactReference()]),
    );
    expect(limitations).toContain(ghidraEmptyXrefsLimitation);
    expect(limitations).not.toContain(ghidraEmptyInstructionOutgoingLimitation);
  });

  it("qualifies the empty outgoing references when only an incoming list was observed", async () => {
    const limitations = await executeInspect(
      instruction([compactReference()], []),
    );
    expect(limitations).toContain(ghidraEmptyInstructionOutgoingLimitation);
    expect(limitations).not.toContain(ghidraEmptyXrefsLimitation);
  });

  it("adds no caveat when both instruction reference facets observed references", async () => {
    const limitations = await executeInspect(
      instruction([compactReference()], [compactReference()]),
    );
    expect(limitations).not.toContain(ghidraEmptyXrefsLimitation);
    expect(limitations).not.toContain(ghidraEmptyInstructionOutgoingLimitation);
  });

  it("keeps only the address caveat when a data address resolves no incoming references", async () => {
    const limitations = await executeInspect(definedData([]));
    expect(limitations).toContain(ghidraEmptyXrefsLimitation);
    expect(limitations).not.toContain(ghidraEmptyInstructionOutgoingLimitation);
  });

  it("adds no caveat for a data address whose incoming references were observed", async () => {
    const limitations = await executeInspect(definedData([compactReference()]));
    expect(limitations).not.toContain(ghidraEmptyXrefsLimitation);
    expect(limitations).not.toContain(ghidraEmptyInstructionOutgoingLimitation);
  });

  it("names the code seed recovery when the address is not in Ghidra's listing", async () => {
    const limitations = await executeInspect({
      ...compactInstruction(),
      status: "not-in-listing",
      bytes: null,
      length: null,
      mnemonic: null,
      raw_disassembly: null,
      incoming_references: [compactReference()],
    });
    expect(
      limitations.filter((item) => item.includes("REA_GHIDRA_SEED_FILE")),
    ).toEqual([ghidraNotInListingLimitation("fresh-import")]);
  });

  it.each([
    ["decoded", instruction([compactReference()], [compactReference()])],
    ["data", definedData([compactReference()])],
  ])("adds no seed recovery to a %s instruction answer", async (_, result) => {
    const limitations = await executeInspect(result);
    expect(
      limitations.some((item) => item.includes("REA_GHIDRA_SEED_FILE")),
    ).toBe(false);
  });
});

describe("Ghidra containing-procedure absence", () => {
  const containing = async (result: JsonValue) => {
    const client = await createElfClientWithResult(result);
    try {
      const execution = await client.execute("resolve_containing_procedure", {
        address: "0x401000",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.result).toEqual(result);
      return execution.value.limitations;
    } finally {
      await client.close();
    }
  };

  it("names the declared-entry recovery when the address is not in a Ghidra function", async () => {
    const limitations = await containing({
      query_address: "0x401000",
      found: false,
      procedure: null,
      reason: "not_in_procedure",
    });
    expect(
      limitations.filter((item) => item.includes("REA_GHIDRA_SEED_FILE")),
    ).toHaveLength(1);
    expect(limitations).toContain(
      ghidraNotInProcedureLimitation("fresh-import"),
    );
  });

  it.each([
    {
      query_address: "0x401000",
      found: false,
      procedure: null,
      reason: "outside_segments",
    },
    {
      query_address: "0x401000",
      found: true,
      procedure: ghidraFunctionIdentity(),
    },
  ])("adds no seed recovery to $reason$found", async (result) => {
    const limitations = await containing(result);
    expect(
      limitations.some((item) => item.includes("REA_GHIDRA_SEED_FILE")),
    ).toBe(false);
  });
});

describe("Ghidra PDB coverage", () => {
  const reference = {
    file: "C:\\build\\fixture.pdb",
    guid: "01234567-89AB-CDEF-0123-456789ABCDEF",
    age: "a",
    signature: null,
    version: "RSDS",
  };
  it.each([
    { name: "missing bridge report", pdb: undefined },
    {
      name: "report without a PDB reference",
      pdb: {
        file: null,
        guid: null,
        age: null,
        signature: null,
        version: null,
        loaded: null,
      },
    },
    { name: "refused load", pdb: { ...reference, loaded: false } },
    { name: "unknown load", pdb: { ...reference, loaded: null } },
    { name: "reported load", pdb: { ...reference, loaded: true } },
  ])(
    "carries $name into a direct PE search and subsequent health",
    async ({ pdb }) => {
      let starts = 0;
      const ghidra = provider(installationHost(), () => ({
        start: () => {
          starts += 1;
          return Promise.resolve(
            ok(pdb === undefined ? sessionInfo() : { ...sessionInfo(), pdb }),
          );
        },
        callTool: () => Promise.resolve(ok([])),
        close: () => Promise.resolve(ok(null)),
      }));
      const target = executableTarget("pe", "x86_64");
      const resolved = await ghidra.resolveAnalysisProfile(target);
      if (!resolved.ok || resolved.value.profile === null)
        throw new Error("Expected a PE profile");
      const client = ghidra.createClient(target, resolved.value.profile);
      try {
        const searched = await client.execute("search_procedures", {
          pattern: "add_numbers",
        });
        if (!searched.ok) throw searched.error;
        expect(starts).toBe(1);
        expect(searched.value.result).toEqual([]);
        const health = await client.execute("health", {});
        if (!health.ok) throw health.error;
        if (pdb === undefined)
          expect(health.value.result).not.toHaveProperty("pdb");
        else expect(health.value.result).toHaveProperty("pdb", pdb);
        const expected = ghidraPdbLimitations(pdb);
        for (const observation of [searched.value, health.value]) {
          expect(
            observation.limitations.filter((item) => item.includes("PDB")),
          ).toEqual(expected);
        }
      } finally {
        await client.close();
      }
    },
  );
});

function executableTarget(
  format: "elf" | "mach-o",
  architecture: Exclude<
    Extract<BinaryTarget, { format: "pe" }>["architecture"],
    "arm"
  >,
): BinaryTarget;
function executableTarget(
  format: "pe",
  architecture: Extract<BinaryTarget, { format: "pe" }>["architecture"],
): BinaryTarget;
function executableTarget(
  format: "mach-o" | "elf" | "pe",
  architecture: Extract<BinaryTarget, { format: "pe" }>["architecture"],
): BinaryTarget {
  return format === "pe"
    ? peTarget(architecture)
    : ({
        path: "/tmp/fixture",
        sha256: "a".repeat(64),
        kind: "executable",
        format,
        architecture,
        availableArchitectures: [architecture],
      } as BinaryTarget);
}

const peTarget = (
  architecture: Extract<BinaryTarget, { format: "pe" }>["architecture"],
): Extract<BinaryTarget, { format: "pe" }> => ({
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "pe",
  peMachine: { x86: 0x014c, x86_64: 0x8664, arm: 0x01c4, arm64: 0xaa64 }[
    architecture
  ],
  architecture,
  availableArchitectures: [architecture],
  executableRole: "application",
  managed: false,
});

describe("Ghidra extension failures", () => {
  it.each([
    "unsupported",
    "failed",
    "wrong artifact",
    "loader failure",
  ] as const)(
    "preserves %s recovery diagnostics and closes without restarting",
    async (scenario) => {
      const directory = await createTestTempDirectory(
        "rea-provider-extension-",
      );
      const jar = join(directory, "addon.jar");
      const bytes = Buffer.from([0x50, 0x4b, 3, 4]);
      await writeFile(jar, bytes);
      const status =
        scenario === "unsupported" || scenario === "wrong artifact"
          ? "unsupported"
          : "failed";
      const reason =
        scenario === "loader failure"
          ? "Extension loading/analysis failed: ClassNotFoundException"
          : "directory-discovery: Unsupported layout at 0x401000";
      const report: GhidraExtensionResult = {
        id: "nativeaot",
        sha256:
          scenario === "wrong artifact"
            ? "0".repeat(64)
            : createHash("sha256").update(bytes).digest("hex"),
        status,
        reason,
        result:
          scenario === "loader failure"
            ? { loader_failure: reason }
            : {
                id: "nativeaot",
                integration_api: 1,
                source_revision: "effeb734fc570c32650f88b159608979dc7b423e",
                source_revision_authority: "build-reported-unattested",
                status,
                reason,
                method_tables: 0,
                diagnostics: ["exact producer diagnostic"],
              },
      };

      const counts = { starts: 0, calls: 0, closes: 0 };
      const ghidra = provider(
        installationHost(),
        () => ({
          start: async () => {
            counts.starts++;
            return ok({ ...sessionInfo(), analysis_extensions: [report] });
          },
          callTool: async () => {
            counts.calls++;
            return ok(null);
          },
          close: async () => {
            counts.closes++;
            return ok(null);
          },
        }),
        { REA_GHIDRA_NATIVEAOT_JAR: jar },
      );
      onTestFinished(async () => {
        await ghidra.closeOwnedResources();
      });
      const client = await createElfClient(ghidra);
      onTestFinished(async () => {
        await client.close();
      });
      const failed = await client.execute("health", {});
      if (failed.ok) throw new Error("Expected extension handshake refusal");
      if (scenario === "unsupported") {
        expect(projectAnalysisError(failed.error)).toMatchObject({
          code: "capability_unavailable",
          retryable: false,
          details: { reason: expect.stringContaining(reason) },
          remediation: {
            action: expect.stringContaining("REA_GHIDRA_NATIVEAOT_JAR"),
          },
        });
      } else {
        expect(failed.error).toMatchObject({
          _tag: "ProviderAdapterError",
          diagnostics: {
            reason:
              scenario === "wrong artifact"
                ? expect.stringContaining("identity mismatch")
                : reason,
            analysis_extensions: [report],
          },
        });
      }
      expect(await client.execute("list_procedures", {})).toEqual(failed);
      expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
    },
  );
});

describe("compatible Ghidra builds", () => {
  it("accepts the build and reports that it is unverified", async () => {
    const ghidra = provider(
      {
        ...installationHost(),
        readText: () =>
          "application.version=12.3\napplication.java.min=25\napplication.java.max=\n",
        probeJava: () =>
          javaProbeOk<GhidraJavaObservation>({
            osArch: "amd64",
            osName: "Linux",
            version: "27",
            major: 27,
            home: "/usr/lib/jvm/java-27-openjdk",
            bits: 64,
            runtime: "jdk",
          }),
      },
      () => ({
        start: () =>
          Promise.resolve(
            ok({
              ...sessionInfo(),
              provider: { id: "ghidra", version: "12.3" },
            }),
          ),
        callTool: () =>
          Promise.resolve(
            ok([
              {
                address: "0x1000",
                value: "fixture_main",
                procedure: {
                  external: false,
                  thunk: false,
                  thunk_target: null,
                },
              },
            ]),
          ),
        close: () => Promise.resolve(ok(null)),
      }),
    );
    const resolved = await ghidra.resolveAnalysisProfile(
      executableTarget("elf", "x86_64"),
    );
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected a compatible Ghidra profile");
    const client = ghidra.createClient(
      executableTarget("elf", "arm64"),
      resolved.value.profile,
    );
    const health = await client.execute("health", {});
    const procedures = await client.execute("list_procedures", {});
    expect(await ghidra.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: { provider_version: "12.3", java_version: "27" },
    });
    expect(health.ok && health.value.provider.version).toBe("12.3");
    const unverified = unverifiedGhidraBuildLimitation("12.3");
    const openDefects = ghidraKnownProviderDefectLimitations("12.3");
    expect(unverified).toBeTypeOf("string");
    expect(openDefects).toHaveLength(1);
    // Health does not depend on flow recovery, so no switch defect applies.
    expect(health.ok && health.value.limitations).toEqual(
      expect.arrayContaining([unverified]),
    );
    expect(health.ok && health.value.limitations?.join("\n")).not.toContain(
      "Known provider defect",
    );
    expect(procedures.ok && procedures.value.limitations).toEqual(
      expect.arrayContaining([unverified, ...openDefects]),
    );
    expect(procedures.ok && procedures.value.provider.version).toBe("12.3");
  });
});

it("projects Ghidra startup failure and its incomplete cleanup together", async () => {
  const cleanup = new ProviderCleanupError("ghidra", ["owned-ghidra-process"], {
    reason: "process cleanup unconfirmed",
  });
  const ghidra = provider(installationHost(), () => ({
    start: async () =>
      err(
        new GhidraSessionError(
          "timeout",
          "Ghidra startup deadline elapsed",
          { failure_kind: "timeout" },
          { timeoutMs: 250, cleanupFailure: cleanup },
        ),
      ),
    callTool: async () => ok(null),
    close: async () => err(cleanup),
  }));
  const target = executableTarget("elf", "x86_64");
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected Ghidra analysis profile");
  const result = await ghidra
    .createClient(target, profile.value.profile)
    .execute("health", {});
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        resources: ["owned-ghidra-process"],
        diagnostics: {
          primary_error: {
            code: "provider_timeout",
            details: {
              timeout_ms: 250,
              diagnostics: { failure_kind: "timeout" },
            },
          },
          cleanup_error: { code: "cleanup_incomplete" },
        },
      },
    });
});

/** Project one Ghidra deadline failure for the selected caller lifetime. */
const ghidraTimedOut = async (
  phase: "start" | "request",
  message: string,
  environment: Readonly<Record<string, string>> = {},
  {
    callerLifetime = "continuing",
    diagnostics = {},
  }: {
    readonly callerLifetime?: AnalysisCallerLifetime;
    readonly diagnostics?: Readonly<Record<string, JsonValue>>;
  } = {},
) => {
  const failure = new GhidraSessionError(
    "timeout",
    message,
    { failure_kind: "timeout", ...diagnostics },
    { timeoutMs: 250 },
  );
  const ghidra = provider(
    installationHost(),
    () => ({
      start: async () => (phase === "start" ? err(failure) : ok(sessionInfo())),
      callTool: async () => err(failure),
      close: async () => ok(null),
    }),
    environment,
  );
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const target = executableTarget("elf", "x86_64");
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected Ghidra analysis profile");
  const result = await ghidra
    .createClient(target, profile.value.profile)
    .execute("list_documents", {});
  if (result.ok) throw new Error("Expected a Ghidra timeout");
  return projectAnalysisError(result.error, callerLifetime);
};

describe("Ghidra deadline guidance", () => {
  it.each([
    {
      recorded: {
        configured_jvm_max_heap: "2G",
        configured_jvm_max_heap_source: "default",
      },
      heap: "Ghidra's JVM ran with -Xmx2G (REA's default; GHIDRA_HEADLESS_MAXMEM, then GHIDRA_MAXMEM, override it).",
    },
    {
      recorded: {
        configured_jvm_max_heap: "8G",
        configured_jvm_max_heap_source: "GHIDRA_HEADLESS_MAXMEM",
      },
      heap: "Ghidra's JVM ran with -Xmx8G (from GHIDRA_HEADLESS_MAXMEM).",
    },
    {
      recorded: {},
      heap: "REA did not record the JVM heap for this Ghidra launch; GHIDRA_HEADLESS_MAXMEM, then GHIDRA_MAXMEM, select it.",
    },
  ])(
    "reports the launch's recorded heap after a startup timeout ($recorded)",
    async ({ recorded, heap }) => {
      const elapsed = "Ghidra startup deadline elapsed";
      for (const lifetime of ["invocation", "continuing"] as const) {
        const projected = await ghidraTimedOut(
          "start",
          elapsed,
          {},
          { callerLifetime: lifetime, diagnostics: recorded },
        );
        expect(projected).toMatchObject({
          code: "provider_timeout",
          details: { diagnostics: recorded },
        });
        // The heap is a control to review, not a diagnosed cause.
        expect(projected.remediation.action).toContain(
          `${heap} The timeout does not show whether heap pressure slowed Ghidra; if the host has free memory, a larger GHIDRA_HEADLESS_MAXMEM in the environment that starts REA is a control to review`,
        );
        expect(projected.message).not.toContain("heap");
      }
    },
  );

  it("names the startup deadline setting and its value when startup times out", async () => {
    const projected = await ghidraTimedOut(
      "start",
      "Ghidra startup deadline elapsed",
    );
    expect(projected).toMatchObject({
      code: "provider_timeout",
      details: { timeout_ms: 250 },
    });
    expect(projected.message).toContain(
      "250 ms startup deadline (REA_GHIDRA_STARTUP_TIMEOUT_MS)",
    );
    expect(projected.remediation.action).toContain(
      "ghidra.startup_timeout_ms and action set above 250",
    );
    expect(projected.remediation.action).toContain(
      "REA_GHIDRA_DISABLED_ANALYZERS",
    );
    expect(projected.remediation.action).toContain("REA_GHIDRA_PROJECT_PATH");
    expect(projected.remediation.action).toContain("Export useful Evidence");
    expect(projected.details).toMatchObject({
      limit: {
        setting: "ghidra.startup_timeout_ms",
        effective_value: 250,
        applies_at: "next_startup",
        update_mode: "runtime",
      },
    });
    expect(projected.remediation.action).not.toContain("rea doctor");
  });

  it("describes an existing-project startup timeout without import or analyzer advice", async () => {
    const root = await createTestTempDirectory("rea-timeout-project-");
    await mkdir(join(root, "large.rep"));
    await writeFile(join(root, "large.gpr"), "marker");
    const projected = await ghidraTimedOut(
      "start",
      "Ghidra startup deadline elapsed",
      { REA_GHIDRA_PROJECT_PATH: join(root, "large.gpr") },
    );
    expect(projected).toMatchObject({
      code: "provider_timeout",
      details: {
        timeout_ms: 250,
        limit: { setting: "ghidra.startup_timeout_ms" },
      },
    });
    expect(projected.message).toContain(
      "copying and opening the selected project within its configured 250 ms startup deadline (REA_GHIDRA_STARTUP_TIMEOUT_MS)",
    );
    expect(projected.message).not.toContain("importing and analyzing");
    expect(projected.remediation.action).toContain(
      "ghidra.startup_timeout_ms and action set above 250",
    );
    expect(projected.remediation.action).not.toContain(
      "REA_GHIDRA_DISABLED_ANALYZERS",
    );
    expect(projected.remediation.action).not.toContain(
      "Reopening repeats import",
    );
    expect(projected.remediation.action).not.toContain("rea doctor");
  });

  it("keeps generic guidance for a bridge request deadline", async () => {
    const projected = await ghidraTimedOut(
      "request",
      "Ghidra bridge request timed out",
    );
    expect(projected.code).toBe("provider_timeout");
    expect(projected.message).not.toContain("REA_GHIDRA_STARTUP_TIMEOUT_MS");
    expect(projected.remediation.action).not.toContain(
      "REA_GHIDRA_STARTUP_TIMEOUT_MS",
    );
  });
});

it.each([
  ["import_identity_unavailable", "did not report a valid imported SHA-256"],
  ["import_identity_mismatch", "differs from the selected target"],
] as const)(
  "reports fresh-import %s without blaming project configuration",
  async (code, message) => {
    const failure = new GhidraSessionError(
      "admission",
      "Identity admission failed",
      {},
      {
        cause: new GhidraAdmissionError(code),
        remoteCode: code,
      },
    );
    const ghidra = provider(installationHost(), () => ({
      start: async () => err(failure),
      callTool: async () => err(failure),
      close: async () => ok(null),
    }));
    onTestFinished(async () => {
      await ghidra.closeOwnedResources();
    });
    const target = executableTarget("elf", "x86_64");
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected profile");
    const result = await ghidra
      .createClient(target, profile.value.profile)
      .execute("list_documents", {});
    if (result.ok) throw new Error("Expected identity admission failure");
    const projected = projectAnalysisError(result.error);
    expect(projected.code).toBe("execution_failure");
    expect(projected.message).toContain(message);
    expect(JSON.stringify(projected.details)).not.toContain(
      "REA_GHIDRA_PROJECT_PATH",
    );
  },
);

it("keeps a refused setting's configuration error through the provider boundary", async () => {
  const refusal = new ConfigurationError("invalid bridge reply ceiling", {
    settings: [
      {
        setting: "REA_BRIDGE_MAX_REPLY_BYTES",
        constraint: "a positive decimal integer",
      },
    ],
  });
  const failure = new GhidraSessionError(
    "admission",
    refusal.message,
    {},
    { cause: refusal, configurationFailure: refusal },
  );
  const ghidra = provider(installationHost(), () => ({
    start: async () => err(failure),
    callTool: async () => err(failure),
    close: async () => ok(null),
  }));
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const target = executableTarget("elf", "x86_64");
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected profile");

  const result = await ghidra
    .createClient(target, profile.value.profile)
    .execute("list_documents", {});

  expect(result.ok ? undefined : result.error).toBe(refusal);
  expect(projectAnalysisError(refusal).code).toBe("configuration_invalid");
});

describe("Ghidra startup deadline for a finished invocation", () => {
  const startupLimit = {
    setting: "ghidra.startup_timeout_ms",
    effective_value: 250,
    agent_editable: true,
    update_mode: "runtime",
    pending_restart: false,
  };
  const invocationLimit = {
    ...startupLimit,
    applies_at: "next_invocation",
    scope: "rea-invocation",
    environment: "REA_GHIDRA_STARTUP_TIMEOUT_MS",
  };

  it.each([false, true])(
    "delivers each lifetime's startup recovery (existing project: %s)",
    async (existingProject) => {
      const environment: Record<string, string> = {};
      if (existingProject) {
        const root = await createTestTempDirectory("rea-timeout-project-");
        await mkdir(join(root, "large.rep"));
        await writeFile(join(root, "large.gpr"), "marker");
        environment.REA_GHIDRA_PROJECT_PATH = join(root, "large.gpr");
      }
      const elapsed = "Ghidra startup deadline elapsed";
      const invocation = await ghidraTimedOut("start", elapsed, environment, {
        callerLifetime: "invocation",
      });
      const continuing = await ghidraTimedOut("start", elapsed, environment);
      const guidance = ghidraStartupTimeoutGuidance(
        250,
        existingProject ? "existing-project" : "fresh-import",
        undefined,
      );
      expect(invocation).toMatchObject({
        code: "provider_timeout",
        remediation: { action: guidance.remediationAction },
        details: { timeout_ms: 250, limit: invocationLimit },
      });
      expect(continuing).toMatchObject({
        code: "provider_timeout",
        remediation: {
          action: guidance.continuingCallerGuidance.remediationAction,
        },
        details: {
          timeout_ms: 250,
          limit: {
            ...startupLimit,
            applies_at: "next_startup",
            scope: "rea-runtime",
          },
        },
      });
      // Existing-project mode runs no auto-analysis to disable.
      expect(
        invocation.remediation.action.includes("REA_GHIDRA_DISABLED_ANALYZERS"),
      ).toBe(!existingProject);
      for (const { remediation } of [invocation, continuing]) {
        if (existingProject) {
          expect(remediation.action).not.toContain("REA_GHIDRA_CHECKPOINT_DIR");
        } else {
          expect(remediation.action).toContain("REA_GHIDRA_CHECKPOINT_DIR");
          expect(remediation.action).toContain(
            "--snapshot reuses cached query results, not the analyzed Ghidra Program",
          );
          expect(remediation.action).toContain(
            "Initial analysis must still complete once",
          );
          expect(remediation.action).toContain(
            "Changing startup mode requires a new REA invocation or an MCP server restart",
          );
        }
      }
    },
  );

  it("projects a composed cleanup failure's child startup timeout for the caller", async () => {
    const cleanup = new ProviderCleanupError(
      "ghidra",
      ["owned-ghidra-process"],
      { reason: "process cleanup unconfirmed" },
    );
    const ghidra = provider(installationHost(), () => ({
      start: async () =>
        err(
          new GhidraSessionError(
            "timeout",
            "Ghidra startup deadline elapsed",
            { failure_kind: "timeout" },
            { timeoutMs: 250, cleanupFailure: cleanup },
          ),
        ),
      callTool: async () => ok(null),
      close: async () => err(cleanup),
    }));
    const result = await (await createElfClient(ghidra)).execute("health", {});
    if (result.ok) throw new Error("Expected the composed startup failure");
    const guidance = ghidraStartupTimeoutGuidance(
      250,
      "fresh-import",
      undefined,
    );
    const child = (lifetime: AnalysisCallerLifetime) =>
      projectAnalysisError(result.error, lifetime).details?.diagnostics;
    expect(projectAnalysisError(result.error, "invocation")).toMatchObject({
      code: "cleanup_incomplete",
      details: { limit: invocationLimit },
    });
    expect(child("invocation")).toMatchObject({
      primary_error: {
        code: "provider_timeout",
        remediation: { action: guidance.remediationAction },
        details: { limit: invocationLimit },
      },
      cleanup_error: { code: "cleanup_incomplete" },
    });
    expect(child("continuing")).toMatchObject({
      primary_error: {
        remediation: {
          action: guidance.continuingCallerGuidance.remediationAction,
        },
        details: { limit: { scope: "rea-runtime" } },
      },
    });
  });
});

it("identifies checkpoint recovery for a timed-out startup", async () => {
  const root = await createTestTempDirectory("rea-startup-checkpoint-");
  for (const lifetime of ["invocation", "continuing"] as const) {
    const projected = await ghidraTimedOut(
      "start",
      "Ghidra startup deadline elapsed",
      { REA_GHIDRA_CHECKPOINT_DIR: root },
      { callerLifetime: lifetime },
    );
    expect(projected).toMatchObject({
      code: "provider_timeout",
      details: { timeout_ms: 250 },
    });
    expect(projected.message).toMatch(/checkpoint restore.*initial analysis/u);
    expect(projected.remediation.action).toContain(
      "Keep REA_GHIDRA_CHECKPOINT_DIR",
    );
    expect(projected.remediation.action).toMatch(
      /first checkpoint must complete once/u,
    );
  }
});

describe("the cancel grace launch control", () => {
  const open = async (environment: Readonly<Record<string, string>>) => {
    const received: unknown[] = [];
    const ghidra = provider(
      installationHost(),
      (options) => {
        received.push(options.cancelGrace);
        return {
          start: async () => ok(sessionInfo()),
          callTool: async () => ok([]),
          close: async () => ok(null),
        };
      },
      environment,
    );
    onTestFinished(async () => {
      await ghidra.closeOwnedResources();
    });
    const target = executableTarget("elf", "x86_64");
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected Ghidra analysis profile");
    const result = await ghidra
      .createClient(target, profile.value.profile)
      .execute("health", {});
    const capabilityNotes = new Set(
      ghidra
        .capabilities()
        .flatMap((capability) => capability.limitations)
        .filter((note) =>
          note.startsWith("Cancelling an active Ghidra read request"),
        ),
    );
    return { received, result, capabilityNotes };
  };
  const cancellationNote = (result: Awaited<ReturnType<typeof open>>) => {
    if (!result.result.ok) throw result.result.error;
    return (
      result.result.value.limitations.find((note) =>
        note.startsWith("Cancelling an active Ghidra read request"),
      ) ?? ""
    );
  };

  it("hands each session the launch value and states it in the session limitation", async () => {
    const selected = await open({ REA_GHIDRA_CANCEL_GRACE_MS: "750" });
    expect(selected.received).toEqual([{ graceMs: 750, source: "setting" }]);
    expect(cancellationNote(selected)).toContain(
      "within 750 ms, as a decompilation does (REA_GHIDRA_CANCEL_GRACE_MS, set at launch)",
    );
    const unset = await open({});
    expect(unset.received).toEqual([{ graceMs: 2_000, source: "default" }]);
    expect(cancellationNote(unset)).toContain(
      "within 2000 ms, as a decompilation does (REA_GHIDRA_CANCEL_GRACE_MS, default)",
    );
    // Capabilities belong to no session, so they name the control and its
    // default rather than claim a value the launch environment may override.
    for (const { capabilityNotes } of [selected, unset])
      expect([...capabilityNotes]).toEqual([
        expect.stringContaining(
          "within the cancel grace, as a decompilation does (REA_GHIDRA_CANCEL_GRACE_MS, default 2000 ms; a session's limitations state the value it applies)",
        ),
      ]);
  });

  it("refuses a Ghidra session on an invalid value instead of using the default", async () => {
    const refused = await open({ REA_GHIDRA_CANCEL_GRACE_MS: "60001" });
    expect(refused.received).toEqual([]);
    if (refused.result.ok) throw new Error("invalid cancel grace was applied");
    expect(projectAnalysisError(refused.result.error)).toMatchObject({
      code: "configuration_invalid",
      details: { settings: [{ setting: "REA_GHIDRA_CANCEL_GRACE_MS" }] },
    });
  });
});

describe("the checkpoint save wait launch control", () => {
  const open = async (environment: Readonly<Record<string, string>>) => {
    const received: unknown[] = [];
    const ghidra = provider(
      installationHost(),
      (options) => {
        received.push(options.checkpointSaveWait);
        return {
          start: async () => ok(sessionInfo()),
          callTool: async () => ok([]),
          close: async () => ok(null),
        };
      },
      environment,
    );
    onTestFinished(async () => {
      await ghidra.closeOwnedResources();
    });
    const target = executableTarget("elf", "x86_64");
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected Ghidra analysis profile");
    const result = await ghidra
      .createClient(target, profile.value.profile)
      .execute("list_documents", {});
    return { received, result };
  };

  it("hands a checkpointed session the launch value and leaves the default implicit", async () => {
    const root = await createTestTempDirectory("rea-save-wait-");
    const selected = await open({
      REA_GHIDRA_CHECKPOINT_DIR: root,
      REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS: "1200",
    });
    expect(selected.received).toEqual([{ waitMs: 1_200, source: "setting" }]);
    const unset = await open({ REA_GHIDRA_CHECKPOINT_DIR: root });
    expect(unset.received).toEqual([{ waitMs: 30_000, source: "default" }]);
  });

  it("refuses a checkpointed session on an invalid value and leaves ephemeral sessions alone", async () => {
    const root = await createTestTempDirectory("rea-save-wait-invalid-");
    const refused = await open({
      REA_GHIDRA_CHECKPOINT_DIR: root,
      REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS: "600001",
    });
    expect(refused.received).toEqual([]);
    if (refused.result.ok) throw new Error("invalid save wait was applied");
    expect(projectAnalysisError(refused.result.error)).toMatchObject({
      code: "configuration_invalid",
      details: {
        settings: [{ setting: "REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS" }],
      },
    });
    // Without a checkpoint nothing applies the wait.
    const ephemeral = await open({
      REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS: "600001",
    });
    expect(ephemeral.received).toEqual([undefined]);
    if (!ephemeral.result.ok)
      expect(projectAnalysisError(ephemeral.result.error).code).not.toBe(
        "configuration_invalid",
      );
  });
});

const startFailure = async (
  stdout: string,
  environment: Readonly<Record<string, string>> = {},
  stderr = "",
  selectProject = true,
) => {
  const root = await createTestTempDirectory("rea-missing-program-");
  await mkdir(join(root, "selected.rep"));
  await writeFile(join(root, "selected.gpr"), "marker");
  const failure = new GhidraSessionError(
    "start",
    "Ghidra exited before the bridge was ready",
    {
      failure_kind: "start",
      exit_code: 1,
      failure_output: ghidraFailureOutput(
        {
          snapshot: {
            stdout: {
              text: stdout,
              bytes: Buffer.byteLength(stdout),
              observedBytes: Buffer.byteLength(stdout),
            },
            stderr: {
              text: stderr,
              bytes: Buffer.byteLength(stderr),
              observedBytes: Buffer.byteLength(stderr),
            },
            exitCode: 1,
            signal: null,
          },
          complete: true,
        },
        undefined,
        false,
      ),
    },
  );
  const ghidra = provider(
    installationHost(),
    () => ({
      start: async () => err(failure),
      callTool: async () => err(failure),
      close: async () => ok(null),
    }),
    {
      ...(selectProject
        ? { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") }
        : {}),
      ...environment,
    },
  );
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const target = executableTarget("elf", "x86_64");
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected Ghidra analysis profile");
  const result = await ghidra
    .createClient(target, profile.value.profile)
    .execute("list_documents", {});
  if (result.ok) throw new Error("Expected a Ghidra start failure");
  return projectAnalysisError(result.error);
};
const abort = (name: string) =>
  `ERROR Abort due to Headless analyzer error: Requested project program file(s) not found: ${name} (HeadlessAnalyzer) java.io.IOException: Requested project program file(s) not found: ${name}`;

const expectMissingProgram = (
  projected: Awaited<ReturnType<typeof startFailure>>,
  programName: string,
  configured: boolean,
) => {
  const guidance = ghidraMissingProgramGuidance(programName, configured);
  expect(projected).toMatchObject({
    code: "configuration_invalid",
    details: {
      settings: [
        {
          setting: "REA_GHIDRA_PROGRAM_NAME",
          constraint: guidance.constraint,
        },
      ],
    },
  });
  expect(projected.remediation.action).toBe(guidance.remediationAction);
  expect(projected.message).toContain(JSON.stringify(programName));
};

describe("Ghidra missing project program", () => {
  it("reports the program name defaulted from the target as REA_GHIDRA_PROGRAM_NAME", async () => {
    expectMissingProgram(
      await startFailure(abort("fixture")),
      "fixture",
      false,
    );
  });

  it("reports an explicitly configured program name that the project lacks", async () => {
    const projected = await startFailure(abort("program_gamma"), {
      REA_GHIDRA_PROGRAM_NAME: "program_gamma",
    });
    expectMissingProgram(projected, "program_gamma", true);
  });

  it("keeps the missing-program diagnosis when later output exceeds the excerpt", async () => {
    expectMissingProgram(
      await startFailure(
        `${abort("fixture")}\n${"later output\n".repeat(7000)}`,
      ),
      "fixture",
      false,
    );
  });

  it("keeps the generic start failure when Ghidra names a different program", async () => {
    const projected = await startFailure(abort("fixture_other"));
    expect(projected.code).toBe("execution_failure");
  });

  it("keeps the generic start failure for unrelated launch output", async () => {
    const projected = await startFailure("ERROR Unable to lock project");
    expect(projected.code).toBe("execution_failure");
  });

  it("reports a denied java_home.save with its path and restricted-host remediation", async () => {
    const path =
      "C:\\Users\\a\\AppData\\Local\\Temp\\rea-provider-1\\config\\ghidra\\ghidra_12.2_PUBLIC\\java_home.save";
    const projected = await startFailure(
      "",
      {},
      `java.io.FileNotFoundException: ${path} (Access is denied)\n`,
    );
    expect(projected.code).toBe("execution_failure");
    expect(projected.message).toContain(path);
    expect(projected.message).toContain("Win32 error 5");
    expect(projected.message).not.toMatch(/antivirus|DACL/iu);
    expect(projected.remediation.action).toMatch(
      /TMP and TEMP.*allowed tree.*no dot-prefixed element.*restart REA/iu,
    );
    expect(projected.remediation.action).toMatch(
      /java_home\.save.*creating that file in advance does not help/iu,
    );
  });

  it("keeps the java_home.save denial when later output exceeds the excerpt", async () => {
    const path = "C:\\temp\\java_home.save";
    const projected = await startFailure(
      "",
      {},
      `java.io.FileNotFoundException: ${path} (Access is denied)\n${"later output\n".repeat(7000)}`,
    );
    expect(projected.message).toContain(path);
    expect(projected.message).toContain("Win32 error 5");
  });

  it("keeps the generic start failure for other denied paths", async () => {
    const projected = await startFailure(
      "",
      {},
      "java.io.FileNotFoundException: C:\\x\\other.txt (Access is denied)\n",
    );
    expect(projected.remediation.action).not.toMatch(
      /TMP and TEMP.*allowed tree/iu,
    );
  });
});

describe("Ghidra pre-script setting refusal", () => {
  const refusal = `ERROR REPORT SCRIPT ERROR:  (HeadlessAnalyzer) java.lang.IllegalArgumentException: REA setting rejected: ${JSON.stringify(
    {
      setting: "REA_GHIDRA_DISABLED_ANALYZERS",
      constraint:
        "names No Such Analyzer, which is not an analyzer in this Ghidra installation",
    },
  )}`;

  it("reports the refused setting as a configuration error", async () => {
    const projected = await startFailure(
      refusal,
      { REA_GHIDRA_DISABLED_ANALYZERS: "No Such Analyzer" },
      "",
      false,
    );
    const guidance = ghidraRejectedSettingGuidance(
      "REA_GHIDRA_DISABLED_ANALYZERS",
      "names No Such Analyzer, which is not an analyzer in this Ghidra installation",
    );
    expect(projected).toMatchObject({
      code: "configuration_invalid",
      retryable: false,
      remediation: { action: guidance.remediationAction },
      details: {
        settings: [
          {
            setting: "REA_GHIDRA_DISABLED_ANALYZERS",
            constraint: guidance.constraint,
          },
        ],
      },
    });
    expect(JSON.stringify(projected.details)).toContain("REA setting rejected");
  });

  it("reports a refused analyzer option against REA_GHIDRA_ANALYZER_OPTIONS", async () => {
    const constraint =
      'names option "No Such Option" of Decompiler Switch Analysis, which Ghidra did not register for this program';
    const projected = await startFailure(
      `ERROR REPORT SCRIPT ERROR:  (HeadlessAnalyzer) java.lang.IllegalArgumentException: REA setting rejected: ${JSON.stringify(
        { setting: "REA_GHIDRA_ANALYZER_OPTIONS", constraint },
      )}`,
      { REA_GHIDRA_ANALYZER_OPTIONS: ANALYZER_OPTIONS_SETTING },
      "",
      false,
    );
    expect(projected).toMatchObject({
      code: "configuration_invalid",
      details: {
        settings: [
          {
            setting: "REA_GHIDRA_ANALYZER_OPTIONS",
            constraint: ghidraRejectedSettingGuidance(
              "REA_GHIDRA_ANALYZER_OPTIONS",
              constraint,
            ).constraint,
          },
        ],
      },
    });
  });

  it("keeps the generic start failure for a setting the session did not pass", async () => {
    const projected = await startFailure(refusal, {}, "", false);
    expect(projected.code).toBe("execution_failure");
  });
});

describe("Ghidra project owned by another user", () => {
  const notOwned = (owner: string) =>
    `ERROR Abort due to error: ghidra.util.NotOwnerException: Project is owned by ${owner} (HeadlessAnalyzer)  `;

  const expectNotOwned = (
    projected: Awaited<ReturnType<typeof startFailure>>,
    owner: string,
  ) => {
    const guidance = ghidraProjectOwnerGuidance(owner);
    expect(projected).toMatchObject({
      code: "configuration_invalid",
      retryable: false,
      details: {
        settings: [
          {
            setting: "REA_GHIDRA_PROJECT_PATH",
            constraint: guidance.constraint,
          },
        ],
      },
    });
    expect(projected.remediation.action).toBe(guidance.remediationAction);
    expect(projected.message).toContain(JSON.stringify(owner));
  };

  it("reports the recorded owner against REA_GHIDRA_PROJECT_PATH", async () => {
    const projected = await startFailure(notOwned("windowsuser"));
    expectNotOwned(projected, "windowsuser");
    // The refused launch's output stays available as evidence.
    expect(JSON.stringify(projected.details)).toContain(
      "NotOwnerException: Project is owned by windowsuser",
    );
  });

  it("keeps the owner diagnosis when later output exceeds the excerpt", async () => {
    expectNotOwned(
      await startFailure(
        `${notOwned("windowsuser")}\n${"later output\n".repeat(7000)}`,
      ),
      "windowsuser",
    );
  });

  it("keeps the generic start failure when no existing project is selected", async () => {
    const projected = await startFailure(
      notOwned("windowsuser"),
      {},
      "",
      false,
    );
    expect(projected.code).toBe("execution_failure");
  });
});

describe("Ghidra changed project", () => {
  const launchFailure = async (cause: unknown, viaLauncher = true) => {
    const root = await createTestTempDirectory("rea-changed-project-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const failure = new GhidraSessionError(
      "start",
      "Ghidra headless launch failed",
      { failure_kind: "start" },
      {
        cause: viaLauncher
          ? new GhidraLaunchError("Ghidra headless launch failed", { cause })
          : cause,
      },
    );
    const ghidra = provider(
      installationHost(),
      () => ({
        start: async () => err(failure),
        callTool: async () => err(failure),
        close: async () => ok(null),
      }),
      { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
    );
    onTestFinished(async () => {
      await ghidra.closeOwnedResources();
    });
    const target = executableTarget("elf", "x86_64");
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected Ghidra analysis profile");
    const result = await ghidra
      .createClient(target, profile.value.profile)
      .execute("list_documents", {});
    if (result.ok) throw new Error("Expected a Ghidra start failure");
    return {
      error: result.error,
      projected: projectAnalysisError(result.error),
    };
  };

  it("projects a source project changed before its verified copy as artifact_changed", async () => {
    const path = "/projects/selected";
    const reason = GHIDRA_PROJECT_PROFILE_MISMATCH;
    const physical = new AnalysisArtifactChangedError(
      "open_binary",
      path,
      reason,
    );
    const { error, projected } = await launchFailure(physical);
    expect(projected).toMatchObject({
      code: "artifact_changed",
      details: {
        operation: "list_documents",
        path,
        reason,
        boundary: "stable-artifact-read",
      },
    });
    expect(projected.remediation.action).toBe(
      projectAnalysisError(
        new AnalysisArtifactChangedError("list_documents", path, reason),
      ).remediation.action,
    );
    expect(error.cause).toBe(physical);
  });

  it.each([true, false])(
    "keeps the integrity check a changed artifact named (via launcher: %s)",
    async (viaLauncher) => {
      const { projected } = await launchFailure(
        new AnalysisArtifactChangedError(
          "open_binary",
          "/projects/selected",
          GHIDRA_PROJECT_PROFILE_MISMATCH,
          { integrityCheck: "container-identity" },
        ),
        viaLauncher,
      );
      expect(projected).toMatchObject({
        code: "artifact_changed",
        details: {
          operation: "list_documents",
          integrity_check: "container-identity",
        },
      });
    },
  );

  it("keeps the generic start failure for other launch failures", async () => {
    const { projected } = await launchFailure(new Error("spawn failed"));
    expect(projected.code).toBe("execution_failure");
  });
});

describe("Ghidra analysis seeds and configured language", () => {
  const seedSession = async (
    report: (sha256: string) => GhidraSeedReport | undefined,
  ) => {
    const directory = await createTestTempDirectory("rea-provider-seeds-");
    const seeds = join(directory, "seeds.tsv");
    await writeFile(seeds, "0x401000\tfunction\tentry\n0x401010\tcode\n");
    const config = parseConfig({
      GHIDRA_INSTALL_DIR: INSTALL,
      REA_GHIDRA_SEED_FILE: seeds,
    });
    if (!config.ok) throw config.error;
    const counts = { starts: 0, calls: 0, closes: 0 };
    const ghidra = new GhidraProvider(
      config.value,
      silentLogger,
      {},
      installationHost(),
      () => ({
        start: () => {
          counts.starts++;
          const seedReport = report(
            createHash("sha256")
              .update("0x401000\tfunction\tentry\n0x401010\tcode\n")
              .digest("hex"),
          );
          return Promise.resolve(
            ok({
              ...sessionInfo(),
              ...(seedReport === undefined
                ? {}
                : { analysis_seeds: seedReport }),
            }),
          );
        },
        callTool: () => {
          counts.calls++;
          return Promise.resolve(ok(null));
        },
        close: () => {
          counts.closes++;
          return Promise.resolve(ok(null));
        },
      }),
    );
    const target = executableTarget("elf", "x86_64");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected seed profile");
    return {
      counts,
      client: ghidra.createClient(target, resolved.value.profile),
    };
  };
  const applied = (sha256: string): GhidraSeedReport => ({
    format: "rea-ghidra-seeds-v1",
    sha256,
    entries: 2,
    function_created: 1,
    function_existing: 0,
    function_failed: 0,
    code_decoded: 0,
    code_failed: 1,
    label_applied: 0,
    label_failed: 0,
    unmapped: 0,
  });

  it("reports the verified seed outcome as a session limitation", async () => {
    const { client } = await seedSession(applied);
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("caller assertions, not Ghidra discoveries"),
        expect.stringContaining(
          "1 functions created, 0 already present, 0 failed; 0 code seeds decoded, 1 failed",
        ),
      ]),
    );
  });

  it.each([
    ["no seed report", () => undefined],
    [
      "a report for other seeds",
      (sha256: string): GhidraSeedReport => ({
        ...applied(sha256),
        sha256: "0".repeat(64),
      }),
    ],
  ])("fails closed on %s before any analysis call", async (_label, report) => {
    const { counts, client } = await seedSession(report);
    const failed = await client.execute("list_procedures", {});
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error._tag).toBe("ProviderAdapterError");
    expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
  });

  it("refuses a profile resolved without the configured seeds or language", async () => {
    const plain = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL });
    if (!plain.ok) throw plain.error;
    const target = executableTarget("elf", "x86_64");
    const resolved = await new GhidraProvider(
      plain.value,
      silentLogger,
      {},
      installationHost(),
    ).resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected profile");
    for (const environment of [
      { REA_GHIDRA_SEED_FILE: "/seeds.tsv" },
      { REA_GHIDRA_LANGUAGE_ID: "x86:LE:32:default" },
    ]) {
      const configured = parseConfig({
        GHIDRA_INSTALL_DIR: INSTALL,
        ...environment,
      });
      if (!configured.ok) throw configured.error;
      let starts = 0;
      const client = new GhidraProvider(
        configured.value,
        silentLogger,
        {},
        installationHost(),
        () => ({
          start: () => {
            starts++;
            return Promise.resolve(ok(sessionInfo()));
          },
          callTool: () => Promise.resolve(ok(null)),
          close: () => Promise.resolve(ok(null)),
        }),
      ).createClient(target, resolved.value.profile);
      const failed = await client.execute("health", {});
      expect(failed.ok).toBe(false);
      expect(starts).toBe(0);
    }
  });
});

const configuredProvider = (
  environment: Record<string, string>,
  clientFactory?: GhidraProviderClientFactory,
) => {
  const config = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL, ...environment });
  if (!config.ok) throw config.error;
  return new GhidraProvider(
    config.value,
    silentLogger,
    {},
    installationHost(),
    clientFactory,
  );
};

const analyzerReport = (
  ...analyzers: readonly (readonly [
    name: string,
    status: GhidraDisabledAnalyzerReport["analyzers"][number]["status"],
  ])[]
): GhidraDisabledAnalyzerReport => ({
  format: "rea-ghidra-disabled-analyzers-v1",
  analyzers: analyzers.map(([name, status]) => ({ name, status })),
});

describe("Ghidra disabled analyzer options", () => {
  it("binds analyzer overrides and raw import settings in one profile", async () => {
    const launchers: GhidraHeadlessLauncher[] = [];
    const ghidra = configuredProvider(
      { REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Switch Analysis" },
      (options) => {
        launchers.push(options.launcher as GhidraHeadlessLauncher);
        return {
          start: () =>
            Promise.resolve(
              ok({
                ...sessionInfo(),
                disabled_analyzers: analyzerReport([
                  "Decompiler Switch Analysis",
                  "disabled",
                ]),
              }),
            ),
          callTool: () => Promise.resolve(ok(null)),
          close: () => Promise.resolve(ok(null)),
        };
      },
    );
    const target: BinaryTarget = {
      path: "/tmp/entry.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "x86",
      availableArchitectures: ["x86"],
      rawLoad: rawLoadAtEntry("0x1000"),
    };
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected a bound raw-binary profile");
    expect(resolved.value.profile.parameters).toMatchObject({
      target_format: "raw-binary",
      entry_point: "0x1000",
      analyzer_preset: "ghidra-default+disabled:Decompiler Switch Analysis",
      analysis_options: { disabled_analyzers: ["Decompiler Switch Analysis"] },
    });
    const client = ghidra.createClient(target, resolved.value.profile);
    onTestFinished(async () => {
      await client.close();
    });
    expect(launchers).toHaveLength(0);
    expect((await client.execute("health", {})).ok).toBe(true);
    expect(launchers).toHaveLength(1);
    expect(launchers[0]?.options).toMatchObject({
      disabledAnalyzers: ["Decompiler Switch Analysis"],
      rawBinary: {
        languageId: "x86:LE:32:default",
        compilerSpecId: "gcc",
        baseAddr: "0x1000",
      },
    });
  });

  it("refuses a profile resolved without or with other analyzer options", async () => {
    const target = executableTarget("elf", "x86_64");
    const plainProvider = configuredProvider({});
    const plain = await plainProvider.resolveAnalysisProfile(target);
    if (!plain.ok || plain.value.profile === null)
      throw new Error("expected profile");
    const configuredProvider2 = configuredProvider({
      REA_GHIDRA_DISABLED_ANALYZERS: "Objective-C Message Analyzer",
    });
    const configured = await configuredProvider2.resolveAnalysisProfile(target);
    if (!configured.ok || configured.value.profile === null)
      throw new Error("expected configured profile");
    for (const [profile, environment] of [
      [
        plain.value.profile,
        { REA_GHIDRA_DISABLED_ANALYZERS: "Objective-C Message Analyzer" },
      ],
      [configured.value.profile, {}],
      [
        configured.value.profile,
        { REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Switch Analysis" },
      ],
    ] as const) {
      let starts = 0;
      const client = configuredProvider(environment, () => ({
        start: () => {
          starts++;
          return Promise.resolve(ok(sessionInfo()));
        },
        callTool: () => Promise.resolve(ok(null)),
        close: () => Promise.resolve(ok(null)),
      })).createClient(target, profile);
      const failed = await client.execute("health", {});
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error._tag).toBe("ProviderAdapterError");
      expect(starts).toBe(0);
    }
  });
});

const REPAIR_FLOW = {
  analyzer: "Non-Returning Functions - Discovered",
  option: "Repair Flow Damage",
  value: false,
} as const;
const SWITCH_TIMEOUT = {
  analyzer: "Decompiler Switch Analysis",
  option: "Analysis Decompiler Timeout (sec)",
  value: 30,
} as const;
// Keys out of order: the profile commits them sorted by analyzer, then option.
const ANALYZER_OPTIONS_SETTING = JSON.stringify({
  [REPAIR_FLOW.analyzer]: { [REPAIR_FLOW.option]: REPAIR_FLOW.value },
  [SWITCH_TIMEOUT.analyzer]: { [SWITCH_TIMEOUT.option]: SWITCH_TIMEOUT.value },
});

const appliedOption = (
  option: GhidraAnalyzerOption,
  type: "BOOLEAN_TYPE" | "INT_TYPE",
): GhidraAnalyzerOptionReport["options"][number] => ({
  ...option,
  status: "applied",
  type,
  effective: String(option.value),
});

const analyzerOptionReport = (
  ...options: GhidraAnalyzerOptionReport["options"]
): GhidraAnalyzerOptionReport => ({
  format: "rea-ghidra-analyzer-options-v1",
  options,
});

describe("Ghidra analyzer option overrides", () => {
  const optionSession = async (
    setting: string | undefined,
    report: GhidraAnalyzerOptionReport | undefined,
  ) => {
    const counts = { starts: 0, calls: 0 };
    const launches: GhidraHeadlessLauncher[] = [];
    const ghidra = configuredProvider(
      setting === undefined ? {} : { REA_GHIDRA_ANALYZER_OPTIONS: setting },
      ({ launcher }) => {
        if (!(launcher instanceof GhidraHeadlessLauncher))
          throw new Error("Expected the Ghidra launcher");
        launches.push(launcher);
        return {
          start: () => {
            counts.starts++;
            return Promise.resolve(
              ok({
                ...sessionInfo(),
                ...(report === undefined ? {} : { analyzer_options: report }),
              }),
            );
          },
          callTool: () => {
            counts.calls++;
            return Promise.resolve(ok(null));
          },
          close: () => Promise.resolve(ok(null)),
        };
      },
    );
    const target = executableTarget("elf", "x86_64");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected a bound Ghidra profile");
    const client = ghidra.createClient(target, resolved.value.profile);
    onTestFinished(async () => {
      await client.close();
    });
    return { counts, launches, profile: resolved.value.profile, client };
  };

  it("commits sorted options in the profile and hands them to the launcher", async () => {
    const { launches, profile, client } = await optionSession(
      ANALYZER_OPTIONS_SETTING,
      analyzerOptionReport(
        appliedOption(SWITCH_TIMEOUT, "INT_TYPE"),
        appliedOption(REPAIR_FLOW, "BOOLEAN_TYPE"),
      ),
    );
    expect(profile.parameters).toMatchObject({
      analyzer_preset: "ghidra-default+analyzer-options",
      analysis_options: { analyzer_options: [SWITCH_TIMEOUT, REPAIR_FLOW] },
    });
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(launches.map(({ options }) => options.analyzerOptions)).toEqual([
      [SWITCH_TIMEOUT, REPAIR_FLOW],
    ]);
    expect(health.value.limitations).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining("REA_GHIDRA_ANALYZER_OPTIONS"),
      ]),
    );
  });

  it("states options whose analyzer Ghidra did not register for the program", async () => {
    const swift = {
      analyzer: "Demangler Swift",
      option: "Use Swift demangler",
      value: true,
    };
    const { client } = await optionSession(
      JSON.stringify({ [swift.analyzer]: { [swift.option]: swift.value } }),
      analyzerOptionReport({ ...swift, status: "not_applicable" }),
    );
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toContain(
      "Ghidra did not register Demangler Swift for this program, so REA_GHIDRA_ANALYZER_OPTIONS set nothing for Demangler Swift.Use Swift demangler; the analysis profile still commits every configured option.",
    );
  });

  it.each([
    ["no option report", undefined],
    [
      "a report with another value",
      analyzerOptionReport(
        appliedOption({ ...SWITCH_TIMEOUT, value: 60 }, "INT_TYPE"),
        appliedOption(REPAIR_FLOW, "BOOLEAN_TYPE"),
      ),
    ],
    [
      "a report missing a committed option",
      analyzerOptionReport(appliedOption(SWITCH_TIMEOUT, "INT_TYPE")),
    ],
    [
      "a reordered report",
      analyzerOptionReport(
        appliedOption(REPAIR_FLOW, "BOOLEAN_TYPE"),
        appliedOption(SWITCH_TIMEOUT, "INT_TYPE"),
      ),
    ],
  ])("fails closed on %s before any analysis call", async (_label, report) => {
    const { counts, client } = await optionSession(
      ANALYZER_OPTIONS_SETTING,
      report,
    );
    const failed = await client.execute("list_procedures", {});
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error._tag).toBe("ProviderAdapterError");
      expect(failed.error.diagnostics?.reason).toEqual(
        expect.stringContaining("REA_GHIDRA_ANALYZER_OPTIONS"),
      );
    }
    expect(counts).toEqual({ starts: 1, calls: 0 });
  });

  it("refuses a profile resolved without or with other analyzer options", async () => {
    const target = executableTarget("elf", "x86_64");
    const plain = await configuredProvider({}).resolveAnalysisProfile(target);
    const configured = await configuredProvider({
      REA_GHIDRA_ANALYZER_OPTIONS: ANALYZER_OPTIONS_SETTING,
    }).resolveAnalysisProfile(target);
    if (
      !plain.ok ||
      plain.value.profile === null ||
      !configured.ok ||
      configured.value.profile === null
    )
      throw new Error("expected profiles");
    expect(configured.value.profile.digest).not.toBe(
      plain.value.profile.digest,
    );
    for (const [profile, environment] of [
      [
        plain.value.profile,
        { REA_GHIDRA_ANALYZER_OPTIONS: ANALYZER_OPTIONS_SETTING },
      ],
      [configured.value.profile, {}],
      [
        configured.value.profile,
        {
          REA_GHIDRA_ANALYZER_OPTIONS: JSON.stringify({
            [REPAIR_FLOW.analyzer]: { [REPAIR_FLOW.option]: true },
          }),
        },
      ],
    ] as const) {
      let starts = 0;
      const client = configuredProvider(environment, () => ({
        start: () => {
          starts++;
          return Promise.resolve(ok(sessionInfo()));
        },
        callTool: () => Promise.resolve(ok(null)),
        close: () => Promise.resolve(ok(null)),
      })).createClient(target, profile);
      const failed = await client.execute("health", {});
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error._tag).toBe("ProviderAdapterError");
      expect(starts).toBe(0);
    }
  });
});

describe("Ghidra raw-binary launch", () => {
  it("hands the committed label policy to the launcher", async () => {
    const launchers: GhidraHeadlessLauncher[] = [];
    const ghidra = configuredProvider({}, (options) => {
      launchers.push(options.launcher as GhidraHeadlessLauncher);
      return {
        start: () => Promise.resolve(ok(sessionInfo())),
        callTool: () => Promise.resolve(ok(null)),
        close: () => Promise.resolve(ok(null)),
      };
    });
    const target: BinaryTarget = {
      path: "/tmp/flash.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture: "arm",
      availableArchitectures: ["arm"],
      rawLoad: admittedRawLoad({
        architecture: "arm",
        architectureVariant: "armv7-m",
        baseAddress: "0x8000000",
        entryPoint: "0x8000000",
        fileBytes: 4,
      }),
    };
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected a bound raw-binary profile");
    expect(resolved.value.profile.parameters.processor_labels).toBe(
      "not-applied",
    );
    const client = ghidra.createClient(target, resolved.value.profile);
    expect((await client.execute("health", {})).ok).toBe(true);
    expect(launchers[0]?.options.rawBinary).toMatchObject({
      applyProcessorLabels: false,
    });
    await client.close();
  });
});

describe("Ghidra disabled analyzer applicability per program", () => {
  const analyzerSession = async (
    setting: string | undefined,
    report: GhidraDisabledAnalyzerReport | undefined,
  ) => {
    const counts = { starts: 0, calls: 0, closes: 0 };
    const launches: GhidraHeadlessLauncher[] = [];
    const ghidra = configuredProvider(
      setting === undefined ? {} : { REA_GHIDRA_DISABLED_ANALYZERS: setting },
      ({ launcher }) => {
        if (!(launcher instanceof GhidraHeadlessLauncher))
          throw new Error("Expected the Ghidra launcher");
        launches.push(launcher);
        return {
          start: () => {
            counts.starts++;
            return Promise.resolve(
              ok({
                ...sessionInfo(),
                ...(report === undefined ? {} : { disabled_analyzers: report }),
              }),
            );
          },
          callTool: () => {
            counts.calls++;
            return Promise.resolve(
              ok([
                {
                  address: "0x1000",
                  value: "fixture_main",
                  procedure: {
                    external: false,
                    thunk: false,
                    thunk_target: null,
                  },
                },
              ]),
            );
          },
          close: () => {
            counts.closes++;
            return Promise.resolve(ok(null));
          },
        };
      },
    );
    const target = executableTarget("elf", "x86_64");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected a bound Ghidra profile");
    return {
      counts,
      launches,
      profile: resolved.value.profile,
      client: ghidra.createClient(target, resolved.value.profile),
    };
  };

  it("adds no limitation when every configured analyzer was disabled", async () => {
    const { client } = await analyzerSession(
      "Decompiler Switch Analysis",
      analyzerReport(["Decompiler Switch Analysis", "disabled"]),
    );
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).not.toEqual(
      expect.arrayContaining([expect.stringContaining("(n/a)")]),
    );
    await client.close();
  });

  it("opens a program for which a configured analyzer is not applicable", async () => {
    const { counts, launches, profile, client } = await analyzerSession(
      "Decompiler Switch Analysis,Objective-C Message Analyzer",
      analyzerReport(
        ["Decompiler Switch Analysis", "disabled"],
        ["Objective-C Message Analyzer", "not_applicable"],
      ),
    );
    const procedures = await client.execute("list_procedures", {});
    expect(counts.calls).toBe(1);
    expect(
      launches.map((launcher) => launcher.options.disabledAnalyzers),
    ).toEqual([["Decompiler Switch Analysis", "Objective-C Message Analyzer"]]);
    if (!procedures.ok) throw procedures.error;
    expect(procedures.value.analysisProfile?.parameters).toMatchObject({
      analyzer_preset:
        "ghidra-default+disabled:Decompiler Switch Analysis,Objective-C Message Analyzer",
      analysis_options: {
        disabled_analyzers: [
          "Decompiler Switch Analysis",
          "Objective-C Message Analyzer",
        ],
      },
    });
    expect(procedures.value.analysisProfile?.digest).toBe(profile.digest);
    expect(procedures.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /ghidra-default\+disabled:Decompiler Switch Analysis,Objective-C Message Analyzer\(n\/a\)/iu,
        ),
      ]),
    );
    await client.close();
  });

  it.each([
    ["no analyzer report", undefined],
    [
      "a report replacing a configured analyzer",
      analyzerReport(
        ["Objective-C Message Analyzer", "not_applicable"],
        ["Decompiler Switch Analysis", "disabled"],
      ),
    ],
    [
      "a report missing a configured analyzer",
      analyzerReport(["Objective-C Message Analyzer", "not_applicable"]),
    ],
    [
      "a reordered report",
      analyzerReport(
        ["Demangler Swift", "disabled"],
        ["Objective-C Message Analyzer", "not_applicable"],
      ),
    ],
  ])("fails closed on %s before any analysis call", async (_label, report) => {
    const { counts, client } = await analyzerSession(
      "Objective-C Message Analyzer,Demangler Swift",
      report,
    );
    const failed = await client.execute("list_procedures", {});
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error._tag).toBe("ProviderAdapterError");
      expect(failed.error.diagnostics?.reason).toEqual(
        expect.stringContaining("REA_GHIDRA_DISABLED_ANALYZERS"),
      );
    }
    expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
  });
});

const transportProvider = (
  environment: Record<string, string>,
  host: GhidraInstallationHost,
  seen: unknown[],
): GhidraProvider => {
  const config = parseConfig({ GHIDRA_INSTALL_DIR: INSTALL, ...environment });
  if (!config.ok) throw config.error;
  return new GhidraProvider(config.value, silentLogger, {}, host, (options) => {
    seen.push(options);
    return {
      start: () => Promise.resolve(ok(sessionInfo())),
      callTool: () => Promise.resolve(ok([])),
      close: () => Promise.resolve(ok(null)),
    };
  });
};
const annotation = (ghidra: GhidraProvider) =>
  ghidra
    .capabilities()
    .find(({ operation }) => operation === "annotate_native_function");

it("rejects checkpoints over loopback before profile resolution or session startup", async () => {
  const seen: unknown[] = [];
  const ghidra = transportProvider(
    {
      REA_GHIDRA_CHECKPOINT_DIR: join(process.cwd(), "missing-checkpoint"),
      REA_GHIDRA_BRIDGE_TRANSPORT: "authenticated-loopback-tcp",
    },
    installationHost(),
    seen,
  );
  const target = executableTarget("elf", "x86_64");
  const result = await ghidra.resolveAnalysisProfile(target);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a configuration conflict");
  expect(result.error).toMatchObject({
    _tag: "ConfigurationError",
    settings: expect.arrayContaining([
      expect.objectContaining({ setting: "REA_GHIDRA_CHECKPOINT_DIR" }),
      expect.objectContaining({ setting: "REA_GHIDRA_BRIDGE_TRANSPORT" }),
    ]),
  });
  const client = ghidra.createClient(target);
  const direct = await client.execute("health", {});
  expect(direct.ok).toBe(false);
  if (!direct.ok) expect(direct.error._tag).toBe("ConfigurationError");
  expect(seen).toEqual([]);
  await client.close();
  await ghidra.closeOwnedResources();
});

describe("Ghidra bridge transport selection", () => {
  it("keeps the Unix socket and full authority on POSIX hosts without a selection", async () => {
    const seen: unknown[] = [];
    const ghidra = transportProvider({}, installationHost(), seen);
    const client = await createElfClient(ghidra);
    const listed = await client.execute("list_procedures", {});
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw listed.error;
    expect(seen).toEqual([
      expect.objectContaining({ transport: "unix-socket", platform: "linux" }),
    ]);
    expect(listed.value.limitations).not.toEqual(
      expect.arrayContaining([loopbackTransportLimitations[0]]),
    );
    expect(annotation(ghidra)).toMatchObject({ available: true });
    expect(annotation(ghidra)?.effects.mayAccessNetwork).toBe(false);
    await client.close();
  });

  it("selects loopback on a POSIX host only through REA_GHIDRA_BRIDGE_TRANSPORT", async () => {
    const seen: unknown[] = [];
    const ghidra = transportProvider(
      { REA_GHIDRA_BRIDGE_TRANSPORT: "authenticated-loopback-tcp" },
      installationHost(),
      seen,
    );
    const client = await createElfClient(ghidra);
    const listed = await client.execute("list_procedures", {});
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw listed.error;
    expect(seen).toEqual([
      expect.objectContaining({
        transport: "authenticated-loopback-tcp",
        platform: "linux",
      }),
    ]);
    expect(listed.value.limitations).toEqual(
      expect.arrayContaining([...loopbackTransportLimitations]),
    );
    // Capability descriptors own no session, so they state the generic cancel
    // grace; a live session states the grace it applies (here the default).
    const commonDescriptor = ghidraHealthLimitations(
      "fresh-import",
      "authenticated-loopback-tcp",
    );
    const commonSession = ghidraHealthLimitations(
      "fresh-import",
      "authenticated-loopback-tcp",
      DEFAULT_GHIDRA_CANCEL_GRACE,
    );
    for (const capability of ghidra.capabilities())
      expect(capability.limitations).toEqual(
        expect.arrayContaining([...commonDescriptor]),
      );
    expect(listed.value.limitations).toEqual(
      expect.arrayContaining([...commonSession]),
    );
    const health = await client.execute("health", {});
    expect(health.ok).toBe(true);
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([...commonSession]),
    );
    expect(annotation(ghidra)).toMatchObject({
      available: false,
      reason: LOOPBACK_TRANSPORT_MUTATION_REASON,
    });
    expect(annotation(ghidra)).not.toHaveProperty("availabilityCode");
    expect(annotation(ghidra)?.effects.mayAccessNetwork).toBe(true);
    const withheld = (
      capabilities: ReturnType<GhidraProvider["capabilities"]>,
    ) =>
      capabilities
        .filter(({ available }) => !available)
        .map(({ operation }) => operation)
        .sort();
    expect(withheld(ghidra.capabilities())).toEqual([
      "annotate_native_function",
      "define_native_data_types",
      "set_address_name",
      "set_addresses_names",
    ]);
    expect(
      withheld((await ghidra.inspectReadinessSnapshot()).capabilities),
    ).toEqual(withheld(ghidra.capabilities()));
    expect(
      ghidra
        .capabilities()
        .find(({ operation }) => operation === "procedure_pseudo_code"),
    ).toMatchObject({
      available: true,
      limitations: expect.arrayContaining([...loopbackTransportLimitations]),
      effects: expect.objectContaining({ mayAccessNetwork: true }),
    });
    await client.close();
  });
});

describe("Ghidra bridge transport admission", () => {
  it("withholds a configured NativeAOT extension under loopback and keeps the session", async () => {
    const directory = await createTestTempDirectory("rea-loopback-extension-");
    const jar = join(directory, "addon.jar");
    await writeFile(jar, Buffer.from([0x50, 0x4b, 3, 4]));
    const target = executableTarget("elf", "x86_64");
    const seen: unknown[] = [];
    const ghidra = transportProvider(
      {
        REA_GHIDRA_NATIVEAOT_JAR: jar,
        REA_GHIDRA_BRIDGE_TRANSPORT: "authenticated-loopback-tcp",
      },
      installationHost(),
      seen,
    );
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("Expected a bound Ghidra profile");
    // The loopback transport cannot serve extensions, so none is committed:
    // the Java bridge would otherwise reject the profile before it opened the
    // listener and fail the whole session.
    expect(
      resolved.value.profile.parameters.analysis_extensions,
    ).toBeUndefined();
    const client = ghidra.createClient(target, resolved.value.profile);
    const listed = await client.execute("list_procedures", {});
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw listed.error;
    // The session opens over loopback instead of aborting at the bridge.
    expect(seen).toEqual([
      expect.objectContaining({
        transport: "authenticated-loopback-tcp",
        platform: "linux",
      }),
    ]);
    // The withheld extension is named rather than silently dropped.
    expect(listed.value.limitations).toEqual(
      expect.arrayContaining([LOOPBACK_TRANSPORT_EXTENSION_REASON]),
    );
    await client.close();
  });

  it("refuses an explicit Unix socket on Windows before any readiness check", async () => {
    const seen: unknown[] = [];
    const target = peTarget("x86_64");
    const resolved = await transportProvider(
      {},
      installationHost("win32"),
      seen,
    ).resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected an admitted PE profile");
    const refused = transportProvider(
      { REA_GHIDRA_BRIDGE_TRANSPORT: "unix-socket" },
      installationHost("win32"),
      seen,
    );
    // Windows capabilities keep the P0 wording; the setting changes nothing there.
    expect(annotation(refused)).toMatchObject({
      available: false,
      reason: "Windows Ghidra P0 does not admit database mutation.",
      availabilityCode: "unsupported_host",
    });
    const failed = await refused
      .createClient(target, resolved.value.profile)
      .execute("health", {});
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error).toMatchObject({
      _tag: "ProviderAdapterError",
      diagnostics: {
        reason: expect.stringContaining(
          "unset REA_GHIDRA_BRIDGE_TRANSPORT or select authenticated-loopback-tcp",
        ),
      },
    });
    expect(seen).toHaveLength(0);
  });
});

type Handshake = Partial<GhidraSessionInfo>;
const uncommittedSeeds: Handshake = {
  analysis_seeds: {
    format: "rea-ghidra-seeds-v1",
    sha256: "b".repeat(64),
    entries: 1,
    function_created: 1,
    function_existing: 0,
    function_failed: 0,
    code_decoded: 0,
    code_failed: 0,
    label_applied: 0,
    label_failed: 0,
    unmapped: 0,
  },
};
const uncommittedReports: readonly (readonly [
  label: string,
  report: Handshake,
  reason: string,
])[] = [
  [
    "analysis seeds",
    uncommittedSeeds,
    "reported analysis seeds that the profile did not commit",
  ],
  [
    "disabled analyzers",
    {
      disabled_analyzers: analyzerReport([
        "Objective-C Message Analyzer",
        "not_applicable",
      ]),
    },
    "reported REA_GHIDRA_DISABLED_ANALYZERS outcomes that the profile did not commit",
  ],
  [
    "analyzer options",
    {
      analyzer_options: analyzerOptionReport(
        appliedOption(REPAIR_FLOW, "BOOLEAN_TYPE"),
      ),
    },
    "reported REA_GHIDRA_ANALYZER_OPTIONS outcomes that the profile did not commit",
  ],
  [
    "extension results",
    {
      analysis_extensions: [
        {
          id: "uncommitted-extension",
          sha256: "c".repeat(64),
          status: "complete",
          reason: null,
          result: {},
        },
      ],
    },
    "extension result inventory differs from its committed profile",
  ],
  [
    "MIPS soft-float storage",
    {
      mips_soft_float_storage: {
        policy: "o32-soft-float-prototype-v1",
        functions: 1,
        definitions: 0,
      },
    },
    "reported MIPS soft-float storage that the profile did not commit",
  ],
  [
    "a RISC-V calling convention",
    {
      riscv_calling_convention: {
        policy: "ilp32-prototype-v1",
        functions: 1,
        definitions: 0,
      },
    },
    "reported a RISC-V calling-convention policy that the profile did not commit",
  ],
];
const firstOperations: readonly (readonly [
  AnalysisOperation,
  Readonly<Record<string, JsonValue>>,
])[] = [
  ["health", {}],
  ["list_documents", {}],
  ["list_procedures", {}],
  ["list_strings", {}],
  ["inspect_native_load_image", {}],
  ["procedure_assembly", { procedure: "fixture_main" }],
  ["set_address_name", { address: "0x1000", name: "renamed" }],
];
const plainSession = async (
  handshakes: readonly Handshake[],
  overrides: {
    readonly close?: ReturnType<GhidraProviderClientFactory>["close"];
  } = {},
) => {
  const counts = { starts: 0, calls: 0, readyCalls: 0, closes: 0 };
  const ghidra = provider(installationHost(), () => ({
    start: async () => {
      const handshake =
        handshakes[Math.min(counts.starts, handshakes.length - 1)];
      counts.starts++;
      return ok({ ...sessionInfo(), ...handshake });
    },
    callTool: async () => {
      counts.calls++;
      return ok([]);
    },
    callToolIfReady: async () => {
      counts.readyCalls++;
      return ok([]);
    },
    close: async () => {
      counts.closes++;
      return overrides.close === undefined ? ok(null) : overrides.close();
    },
  }));
  const client = await createElfClient(ghidra);
  return { counts, client, ghidra };
};

describe("Ghidra handshake reports the profile did not commit", () => {
  describe.each(uncommittedReports)("%s", (_label, report, reason) => {
    it.each(firstOperations)(
      "fails closed before %s runs",
      async (operation, parameters) => {
        const { counts, client } = await plainSession([report]);
        const failed = await client.execute(operation, parameters);
        expect(failed.ok).toBe(false);
        if (failed.ok) return;
        expect(failed.error._tag).toBe("ProviderAdapterError");
        expect(failed.error.diagnostics?.reason).toEqual(
          expect.stringContaining(reason),
        );
        expect(counts).toEqual({
          starts: 1,
          calls: 0,
          readyCalls: 0,
          closes: 1,
        });
      },
    );
  });

  it("keeps a rejected session closed without another launch or query", async () => {
    const { counts, client } = await plainSession([uncommittedSeeds, {}]);
    const first = await client.execute("list_procedures", {});
    expect(first.ok).toBe(false);
    const again = await client.execute("list_documents", {});
    const health = await client.execute("health", {});
    const ready = await client.executeIfReady?.("list_documents", {});
    for (const result of [again, health, ready]) {
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "ProviderAdapterError" },
      });
    }
    expect(counts).toEqual({ starts: 1, calls: 0, readyCalls: 0, closes: 1 });
  });
});

describe("Ghidra handshake checks across restart and cleanup", () => {
  it("checks the handshake of the client a reopen creates", async () => {
    const { counts, client, ghidra } = await plainSession([
      uncommittedSeeds,
      {},
    ]);
    expect((await client.execute("list_procedures", {})).ok).toBe(false);
    expect((await client.close()).ok).toBe(true);
    const reopened = await createElfClient(ghidra);
    const answered = await reopened.execute("list_procedures", {});
    expect(answered.ok).toBe(true);
    expect(counts).toMatchObject({ starts: 2, calls: 1 });
  });

  it("checks the handshake of a provider restarted within the session", async () => {
    const { counts, client } = await plainSession([{}, uncommittedSeeds]);
    expect((await client.execute("list_procedures", {})).ok).toBe(true);
    const restarted = await client.execute("list_procedures", {});
    expect(restarted).toMatchObject({
      ok: false,
      error: { _tag: "ProviderAdapterError" },
    });
    expect(counts).toEqual({ starts: 2, calls: 1, readyCalls: 0, closes: 1 });
  });

  it("rejects every caller waiting on one shared startup", async () => {
    const startup = createDeferred<GhidraSessionInfo>();
    const counts = { calls: 0, closes: 0 };
    const client = await createElfClient(
      provider(installationHost(), () => ({
        start: async () => ok(await startup.promise),
        callTool: async () => {
          counts.calls++;
          return ok([]);
        },
        close: async () => {
          counts.closes++;
          return ok(null);
        },
      })),
    );
    const callers = [
      client.execute("list_procedures", {}),
      client.execute("list_documents", {}),
      client.execute("health", {}),
    ];
    startup.resolve({ ...sessionInfo(), ...uncommittedSeeds });
    const results = await Promise.all(callers);
    // Every waiter receives the handshake rejection.
    for (const result of results)
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "ProviderAdapterError",
          diagnostics: {
            reason:
              "The Ghidra session reported analysis seeds that the profile did not commit.",
          },
        },
      });
    expect(counts.calls).toBe(0);
    expect(counts.closes).toBe(1);
  });

  it("shares one failed rejection cleanup across waiting callers", async () => {
    const startup = createDeferred<GhidraSessionInfo>();
    const closeAttempt = createDeferred<Result<null, AnalysisError>>();
    const cleanup = new ProviderCleanupError("ghidra", ["owned session"], {
      reason: "fixture cleanup is not yet confirmed",
    });
    const lease = new AnalysisCleanupLease(async () => {}, ["owned session"]);
    lease.bindCleanupError(cleanup);
    onTestFinished(() => lease.release());
    const counts = { calls: 0, closes: 0 };
    const client = await createElfClient(
      provider(installationHost(), () => ({
        start: async () => ok(await startup.promise),
        callTool: async () => {
          counts.calls++;
          return ok([]);
        },
        close: async () => {
          counts.closes++;
          if (counts.closes > 1) {
            await lease.release();
            return ok(null);
          }
          return closeAttempt.promise;
        },
      })),
    );
    const operations = ["list_procedures", "list_documents", "health"] as const;
    const callers = operations.map(async (operation) => ({
      operation,
      result: await client.execute(operation, {}),
    }));
    startup.resolve({ ...sessionInfo(), ...uncommittedSeeds });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(counts).toEqual({ calls: 0, closes: 1 });
    closeAttempt.resolve(err(cleanup));
    const results = await Promise.all(callers);
    for (const { operation, result } of results) {
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toMatchObject({
        _tag: "ProviderAdapterError",
        operation,
      });
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toEqual(["owned session"]);
      expect(result.error.cleanupPrimary).toMatchObject({
        _tag: "ProviderAdapterError",
        operation,
        diagnostics: {
          reason:
            "The Ghidra session reported analysis seeds that the profile did not commit.",
        },
      });
      const cause = result.error.cause;
      if (!(cause instanceof AggregateError))
        throw new Error("Expected cleanup dependency aggregate");
      expect(cause.errors[0]).toBe(result.error.cleanupPrimary);
      expect(cause.errors[1]).toBe(cleanup);
    }
    expect(counts).toEqual({ calls: 0, closes: 1 });
    expect((await client.close()).ok).toBe(true);
    expect(counts.closes).toBe(2);
    for (const { result } of results) {
      if (result.ok) continue;
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(result.error.cleanupResources).toEqual([]);
      expect(resolvedAnalysisError(result.error)).toBe(
        result.error.cleanupPrimary,
      );
    }
  });

  it("reports rejection cleanup that failed and retries it on close", async () => {
    const cleanup = new ProviderCleanupError("ghidra", ["owned session"], {
      reason: "fixture cleanup is not yet confirmed",
    });
    let closes = 0;
    const { counts, client } = await plainSession([uncommittedSeeds], {
      close: async () => (++closes === 1 ? err(cleanup) : ok(null)),
    });
    const failed = await client.execute("list_procedures", {});
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error.cleanupIncomplete).toBe(true);
    expect(counts).toEqual({ starts: 1, calls: 0, readyCalls: 0, closes: 1 });
    expect((await client.close()).ok).toBe(true);
    expect(counts.closes).toBe(2);
  });

  it("answers a conforming session once per query without starting for refused input", async () => {
    const { counts, client } = await plainSession([{}]);
    expect((await client.execute("list_procedures", { document: 1 })).ok).toBe(
      false,
    );
    expect(counts).toEqual({ starts: 0, calls: 0, readyCalls: 0, closes: 0 });
    expect((await client.execute("list_procedures", {})).ok).toBe(true);
    expect((await client.execute("list_strings", {})).ok).toBe(true);
    expect(counts).toEqual({ starts: 2, calls: 2, readyCalls: 0, closes: 0 });
  });

  it("passes the caller's cancellation to the checked start", async () => {
    const reason = { request: "cancelled during startup" };
    const controller = new AbortController();
    const counts = { calls: 0 };
    const client = await createElfClient(
      provider(installationHost(), () => ({
        start: async (signal) => {
          controller.abort(reason);
          return signal?.aborted === true
            ? err(
                new GhidraSessionError(
                  "cancelled",
                  "startup cancelled",
                  {},
                  {
                    cause: signal.reason,
                  },
                ),
              )
            : ok(sessionInfo());
        },
        callTool: async () => {
          counts.calls++;
          return ok([]);
        },
        close: async () => ok(null),
      })),
    );
    const cancelled = await client.execute(
      "list_procedures",
      {},
      { signal: controller.signal },
    );
    expect(cancelled).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect(counts.calls).toBe(0);
  });
});

describe("Ghidra queries after the owned provider is lost", () => {
  const lostProviderSession = async (
    state: "exited" | "unreachable" | "idle",
    failureKind: "process" | "protocol" | "remote" = "process",
    answeredBeforeLoss = true,
  ) => {
    let calls = 0;
    const ghidra = provider(installationHost(), () => ({
      start: async () => ok(sessionInfo()),
      callTool: async () => {
        calls += 1;
        if (answeredBeforeLoss && calls === 1) return ok(null);
        return err(
          new GhidraSessionError(
            failureKind,
            "Ghidra bridge socket closed",
            { failure_kind: failureKind },
            failureKind === "remote" ? { remoteCode: "internal" } : {},
          ),
        );
      },
      close: async () => ok(null),
      operationHealthSnapshot: () =>
        state === "idle"
          ? undefined
          : {
              state,
              stage: null,
              retryAction: "restart_provider",
              exitCode: state === "exited" ? 137 : null,
              requests: [],
            },
    }));
    const target = executableTarget("elf", "x86_64");
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected Ghidra analysis profile");
    const client = ghidra.createClient(target, profile.value.profile);
    if (answeredBeforeLoss) await client.execute("list_documents", {});
    return client;
  };

  it("tells the caller to reopen the target when Ghidra exited", async () => {
    const client = await lostProviderSession("exited");
    const result = await client.execute("list_documents", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "execution_failure",
      retryable: false,
      details: { provider_id: "ghidra", operation: "list_documents" },
    });
    expect(projected.message).toContain("exited with code 137");
    expect(projected.message).toContain("Call open_binary");
    expect(projected.remediation.action).toContain("Call open_binary");
    expect(projected.remediation.action).not.toContain("rea doctor");
  });

  it("tells the caller to reopen the target when the bridge became unreachable", async () => {
    const client = await lostProviderSession("unreachable", "protocol");
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected.message).toContain("became unreachable");
    expect(projected.remediation.action).toContain("Call open_binary");
  });

  it("keeps installation guidance when Ghidra dies before it ever answered", async () => {
    const client = await lostProviderSession("exited", "process", false);
    const result = await client.execute("list_documents", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected.message).not.toContain("Call open_binary");
    expect(projected.remediation.action).toContain("rea doctor");
  });

  it("tells the caller to reopen after a completed health check", async () => {
    const client = await lostProviderSession("exited", "process", false);
    expect((await client.execute("health", {})).ok).toBe(true);
    const result = await client.execute("list_documents", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected.message).toContain("Call open_binary");
    expect(projected.remediation.action).not.toContain("rea doctor");
  });

  it("tells the caller to reopen when a session committing startup inputs dies during its first query", async () => {
    const ghidra = configuredProvider(
      { REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Switch Analysis" },
      () => ({
        start: async () =>
          ok({
            ...sessionInfo(),
            disabled_analyzers: analyzerReport([
              "Decompiler Switch Analysis",
              "disabled",
            ]),
          }),
        callTool: async () =>
          err(
            new GhidraSessionError("process", "Ghidra bridge socket closed", {
              failure_kind: "process",
            }),
          ),
        close: async () => ok(null),
        operationHealthSnapshot: () => ({
          state: "exited",
          stage: null,
          retryAction: "restart_provider",
          exitCode: 137,
          requests: [],
        }),
      }),
    );
    const client = await createElfClient(ghidra);
    const result = await client.execute("list_documents", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const projected = projectAnalysisError(result.error);
    expect(projected.message).toContain("Call open_binary");
    expect(projected.remediation.action).not.toContain("rea doctor");
  });

  it("keeps the generic failure when the provider is not known to be lost", async () => {
    const client = await lostProviderSession("idle");
    const result = await client.execute("list_documents", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error).remediation.action).toContain(
      "rea doctor",
    );
  });

  it("does not reinterpret a bridge-reported failure as a lost provider", async () => {
    const client = await lostProviderSession("exited", "remote");
    const result = await client.execute("list_documents", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error).message).not.toContain(
      "Call open_binary",
    );
  });
});

const output = (text: string) => ({
  text,
  bytes: Buffer.byteLength(text),
  retained_bytes: Buffer.byteLength(text),
});
/** The memory area the supervisor's JVM runtime parses from a marker. */
const runtimeExhaustionFacts = (
  stream: "stdout" | "stderr",
  marker: ProviderProcessOutputToken,
) => {
  const { area } = runtimeExhaustion("jvm", stream, marker);
  return area === undefined ? {} : { area };
};
const failureOutput = (stdout = "", stderr = "") => ({
  stdout: output(stdout),
  stderr: output(stderr),
  complete: true,
  observed_oome: (["stdout", "stderr"] as const).flatMap((stream) => {
    const bytes = Buffer.from(stream === "stdout" ? stdout : stderr);
    const scanner = new ProcessOutputTokenScanner("java.lang.OutOfMemoryError");
    scanner.scan(bytes, 0);
    scanner.finish();
    const observed = scanner.latestWithin(0, bytes.length);
    return observed === undefined
      ? []
      : [
          {
            stream,
            offset: observed.offset,
            line: observed.line,
            truncated: observed.truncated,
            ...runtimeExhaustionFacts(stream, observed),
          },
        ];
  }),
});
const projectFailure = async (
  kind: "cancelled" | "process" | "protocol" | "remote" | "start" | "timeout",
  diagnostics: Readonly<Record<string, JsonValue>>,
) => {
  const ghidra = provider(installationHost(), () => ({
    start: async () => ok(sessionInfo()),
    callTool: async () =>
      err(
        new GhidraSessionError(
          kind,
          "Ghidra request failed",
          { failure_kind: kind, ...diagnostics },
          kind === "remote" ? { remoteCode: "internal" } : {},
        ),
      ),
    close: async () => ok(null),
  }));
  const target = executableTarget("elf", "x86_64");
  const profile = await ghidra.resolveAnalysisProfile(target);
  if (!profile.ok || profile.value.profile === null)
    throw new Error("Expected Ghidra analysis profile");
  const result = await ghidra
    .createClient(target, profile.value.profile)
    .execute("list_documents", {});
  if (result.ok) throw new Error("Expected a Ghidra failure");
  return projectAnalysisError(result.error);
};

const issueOutput = [
  "INFO  ANALYZING all memory and code: /hugo (HeadlessAnalyzer)",
  "ERROR Abort due to Headless analyzer error: Java heap space (HeadlessAnalyzer) java.lang.OutOfMemoryError:",
  "\tat ghidra.app.plugin.core.analysis.GolangSymbolAnalyzer$PropagateRttiBackgroundCommand.applyTo",
].join("\n");

describe("Ghidra exit-signal evidence", () => {
  it("preserves observed SIGKILL without guessing its cause or installation recovery", async () => {
    const projected = await projectFailure("process", {
      exit_code: null,
      exit_signal: "SIGKILL",
      failure_output: failureOutput(),
    });
    expect(projected.code).toBe("execution_failure");
    expect(projected.message).toContain("SIGKILL");
    expect(projected.message).toContain("does not establish its cause");
    expect(projected.remediation.action).toContain(
      "host or container termination records",
    );
    expect(projected.remediation.action).not.toContain("rea doctor");
    expect(projected.remediation.action).not.toContain(
      "GHIDRA_HEADLESS_MAXMEM",
    );
  });

  it("keeps operation-scoped JVM memory evidence stronger than an exit signal", async () => {
    const projected = await projectFailure("process", {
      exit_signal: "SIGKILL",
      failure_output: failureOutput(
        "",
        "java.lang.OutOfMemoryError: Java heap space",
      ),
    });
    expect(projected.code).toBe("resource_constraint");
    expect(projected.message).toContain("Java heap space");
    expect(projected.remediation.action).toContain("GHIDRA_HEADLESS_MAXMEM");
  });
});

describe("Ghidra OOME error projection", () => {
  it("recognizes the headless analyzer's real detail-before-class output", async () => {
    const projected = await projectFailure("process", {
      stdout: output(issueOutput),
      stderr: output(""),
      failure_output: failureOutput(issueOutput),
      configured_jvm_max_heap: "4G",
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "memory",
        reported_limits: { configured_jvm_max_heap: "4G" },
      },
    });
    expect(projected.message).toContain("Java heap space");
    expect(projected.remediation.action).toContain("GHIDRA_HEADLESS_MAXMEM");
    expect(projected.remediation.action).toContain(
      "REA_GHIDRA_DISABLED_ANALYZERS",
    );
  });

  it("retains an unknown heap for GC overhead when the launch did not report one", async () => {
    const projected = await projectFailure("timeout", {
      stdout: output(""),
      stderr: output(""),
      failure_output: failureOutput(
        "",
        'Exception in thread "main" java.lang.OutOfMemoryError: GC overhead limit exceeded',
      ),
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "memory",
        reported_limits: { configured_jvm_max_heap: null },
      },
    });
    expect(projected.remediation.action).toContain("GHIDRA_HEADLESS_MAXMEM");
  });

  it.each([
    ["Metaspace", "java.lang.OutOfMemoryError: Metaspace"],
    [
      "array VM limit",
      "java.lang.OutOfMemoryError: Requested array size exceeds VM limit",
    ],
  ])("does not recommend a larger Java heap for %s", async (_name, text) => {
    const projected = await projectFailure("process", {
      stdout: output(""),
      stderr: output(""),
      failure_output: failureOutput("", text),
      configured_jvm_max_heap: "4G",
    });
    expect(projected.code).toBe("resource_constraint");
    expect(projected.message).toContain(text);
    expect(projected.remediation.action).not.toContain(
      "GHIDRA_HEADLESS_MAXMEM",
    );
  });

  it("reports native-thread exhaustion as capacity without inventing a limit", async () => {
    const projected = await projectFailure("process", {
      stdout: output(""),
      stderr: output(""),
      failure_output: failureOutput(
        "",
        "java.lang.OutOfMemoryError: unable to create native thread: possibly out of memory or process/resource limits reached",
      ),
      configured_jvm_max_heap: "4G",
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: { resource: "capacity", reported_limits: null },
    });
    expect(projected.remediation.action).not.toContain(
      "GHIDRA_HEADLESS_MAXMEM",
    );
  });

  it("keeps a bare OOME class at unknown subtype without heap advice", async () => {
    const projected = await projectFailure("process", {
      failure_output: failureOutput("", "java.lang.OutOfMemoryError"),
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: { resource: "memory", reported_limits: null },
    });
    expect(projected.remediation.action).not.toContain(
      "GHIDRA_HEADLESS_MAXMEM",
    );
  });

  it("does not reclassify a later failure from OOME retained after an earlier success", async () => {
    let calls = 0;
    const ghidra = provider(installationHost(), () => ({
      start: async () => ok(sessionInfo()),
      callTool: async () => {
        calls += 1;
        if (calls === 1) return ok(["fixture"]);
        return err(
          new GhidraSessionError(
            "protocol",
            "Ghidra returned an invalid later response",
            {
              stdout: output(issueOutput),
              stderr: output(""),
              // The OOME remains visible in full process history above, but
              // the current operation produced no such error.
              failure_output: failureOutput(),
            },
          ),
        );
      },
      close: async () => ok(null),
    }));
    const target = executableTarget("elf", "x86_64");
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected Ghidra analysis profile");
    const client = ghidra.createClient(target, profile.value.profile);
    const earlier = await client.execute("list_documents", {});
    expect(earlier.ok).toBe(true);
    const later = await client.execute("list_procedures", {});
    expect(later.ok).toBe(false);
    if (later.ok) return;
    const projected = projectAnalysisError(later.error);
    expect(projected.code).toBe("execution_failure");
    expect(projected.details?.diagnostics).toMatchObject({
      stdout: { text: issueOutput },
    });
  });

  it("keeps cancellation primary even when the current operation reports an OOME", async () => {
    const projected = await projectFailure("cancelled", {
      stdout: output(""),
      stderr: output(""),
      failure_output: failureOutput(issueOutput),
      configured_jvm_max_heap: "4G",
    });
    expect(projected.code).toBe("cancelled");
  });

  it("does not reinterpret a bridge-reported OOME as a local process failure", async () => {
    const projected = await projectFailure("remote", {
      stdout: output(""),
      stderr: output(""),
      failure_output: failureOutput(issueOutput),
      configured_jvm_max_heap: "4G",
    });
    expect(projected.code).not.toBe("resource_constraint");
  });
});

describe("Ghidra OOME beyond the retention budget", () => {
  it("projects an observed OOME line that the retained text omits", async () => {
    const projected = await projectFailure("process", {
      stdout: output(""),
      stderr: output(""),
      failure_output: {
        ...failureOutput("", ""),
        complete: false,
        observed_oome: [
          {
            stream: "stderr",
            offset: 9_000_000,
            line: "ERROR Abort due to Headless analyzer error: Java heap space (HeadlessAnalyzer) java.lang.OutOfMemoryError: Java heap space",
            area: "heap",
          },
        ],
      },
      configured_jvm_max_heap: "4G",
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "memory",
        reported_limits: { configured_jvm_max_heap: "4G" },
      },
    });
    expect(projected.message).toContain("Java heap space");
  });

  it("keeps the original failure when incomplete output shows no OOME", async () => {
    const projected = await projectFailure("process", {
      stdout: output(""),
      stderr: output(""),
      failure_output: { ...failureOutput("", ""), complete: false },
      configured_jvm_max_heap: "4G",
    });
    expect(projected.code).toBe("execution_failure");
  });
});

describe("Ghidra SIGKILL projection", () => {
  const killed = {
    stdout: output("WARN Decompiling 14005c790, pcode error"),
    stderr: output(""),
    failure_output: failureOutput("WARN Decompiling 14005c790, pcode error"),
    configured_jvm_max_heap: "2G",
    exit_code: null,
    exit_signal: "SIGKILL",
  };
  const cgroup = (oomKillAfter: number, memoryMax: number | "max" | null) => ({
    path: "/",
    oom_kill_before: 0,
    oom_kill_after: oomKillAfter,
    memory_max: memoryMax,
  });

  it.each(["process", "protocol"] as const)(
    "reports a %s failure after a cgroup OOM kill as a memory constraint",
    async (kind) => {
      const projected = await projectFailure(kind, {
        ...killed,
        stop_requested: false,
        memory_cgroup: cgroup(1, 3_221_225_472),
      });
      expect(projected).toMatchObject({
        code: "resource_constraint",
        details: {
          resource: "memory",
          reported_limits: {
            cgroup_memory_max: 3_221_225_472,
            configured_jvm_max_heap: "2G",
          },
        },
      });
      expect(projected.message).toContain("oom_kill");
      expect(projected.message).toContain("child groups");
      expect(projected.message).not.toContain("process tree");
      expect(projected.remediation.action).toContain("decompiler");
      expect(projected.remediation.action).not.toContain("rea doctor");
      expect(projected.remediation.action).not.toMatch(
        /increas\w* GHIDRA_HEADLESS_MAXMEM/u,
      );
    },
  );

  it.each([
    ["an unlimited group", "max"],
    ["an unread limit", null],
  ] as const)("reports %s as observed", async (_name, memoryMax) => {
    const projected = await projectFailure("process", {
      ...killed,
      stop_requested: false,
      memory_cgroup: cgroup(2, memoryMax),
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: { reported_limits: { cgroup_memory_max: memoryMax } },
    });
  });

  it.each([
    { state: "unreported", stop: {} },
    { state: "requested", stop: { stop_requested: true } },
  ] as const)(
    "does not attribute a SIGKILL when the stop request is $state",
    async ({ stop }) => {
      const diagnostics = {
        ...killed,
        ...stop,
        memory_cgroup: cgroup(1, 3_221_225_472),
      };
      const projected = await projectFailure("process", diagnostics);
      expect(projected.code).toBe("execution_failure");
      expect(projected.message).toContain("SIGKILL");
      expect(projected.message).toContain("does not establish its cause");
      expect(projected.message).not.toContain("before REA stopped it");
      expect(projected.message).not.toContain("oom_kill");
      expect(projected.details?.diagnostics).toMatchObject(diagnostics);
    },
  );

  it("keeps start-failure SIGKILL cause unknown despite a cgroup OOM delta", async () => {
    const diagnostics = {
      ...killed,
      stop_requested: false,
      memory_cgroup: cgroup(1, 3_221_225_472),
    };
    const projected = await projectFailure("start", diagnostics);
    expect(projected.code).toBe("execution_failure");
    expect(projected.message).toContain("SIGKILL");
    expect(projected.message).toContain("does not establish its cause");
    expect(projected.details?.diagnostics).toMatchObject(diagnostics);
    expect(projected.remediation.action).toContain(
      "host or container termination records",
    );
  });

  it.each([
    ["without cgroup evidence", {}],
    [
      "when the cgroup recorded no new OOM kill",
      { memory_cgroup: cgroup(0, 3_221_225_472) },
    ],
  ])("names the signal instead of doctor advice %s", async (_name, extra) => {
    const projected = await projectFailure("process", {
      ...killed,
      stop_requested: false,
      ...extra,
    });
    expect(projected.code).toBe("execution_failure");
    expect(projected.message).toContain("SIGKILL");
    expect(projected.message).toContain("does not establish its cause");
    expect(projected.message).not.toContain("rea doctor");
    expect(projected.remediation.action).toContain(
      "host or container termination records",
    );
    expect(projected.remediation.action).not.toContain(
      "GHIDRA_HEADLESS_MAXMEM",
    );
    expect(projected.details?.diagnostics).toMatchObject({
      ...killed,
      ...extra,
    });
  });

  it("keeps an observed OOME primary over the kill", async () => {
    const projected = await projectFailure("process", {
      ...killed,
      stop_requested: false,
      failure_output: failureOutput(issueOutput),
      memory_cgroup: cgroup(1, 3_221_225_472),
    });
    expect(projected.message).toContain("Java heap space");
  });

  it.each(["timeout", "cancelled", "remote"] as const)(
    "does not reinterpret a %s failure that ended in SIGKILL",
    async (kind) => {
      const projected = await projectFailure(kind, {
        ...killed,
        stop_requested: false,
        memory_cgroup: cgroup(1, 3_221_225_472),
      });
      expect(projected.code).not.toBe("resource_constraint");
      expect(projected.message).not.toContain("SIGKILL");
    },
  );
});

it("reuses readiness only inside its active task and provider lifetime", async () => {
  let probes = 0;
  let version = "25.0.1";
  const base = installationHost();
  const ghidra = provider({
    ...base,
    probeJava: async (command, environment, options) => {
      probes++;
      const observed = await base.probeJava(command, environment, options);
      return observed.ok
        ? javaProbeOk({ ...observed.value, version })
        : observed;
    },
  });
  const scope = new ProviderInspectionScope();
  try {
    expect((await ghidra.inspectAvailability({ scope })).status).toBe(
      "available",
    );
    expect(
      (
        await ghidra.resolveAnalysisProfile(executableTarget("elf", "x86_64"), {
          scope,
        })
      ).ok,
    ).toBe(true);
    expect(probes).toBe(1);
    version = "25.0.2";
    expect(await ghidra.closeOwnedResources()).toMatchObject({ ok: true });
    expect(
      (await ghidra.inspectAvailability({ scope })).diagnostics.java_version,
    ).toBe(version);
    expect(probes).toBe(2);
    scope.close();
    version = "25.0.3";
    expect(
      (await ghidra.inspectAvailability({ scope })).diagnostics.java_version,
    ).toBe(version);
    expect(probes).toBe(3);
  } finally {
    scope.close();
    await ghidra.closeOwnedResources();
  }
});

it.each(["retry", "physical", "cleanup", "close"] as const)(
  "handles %s during an abandoned installation inspection",
  async (outcome) => {
    const javaInspection = phaseGate();
    const inspectionAbort = phaseArrival();
    const base = installationHost();
    let probes = 0;
    let denyCleanup = outcome === "cleanup";
    const physical = new AnalysisArtifactChangedError(
      "ghidra:installation",
      "/selected/java",
      "Java changed during inspection",
    );
    const ghidra = provider({
      ...base,
      probeJava: async (command, environment, options) => {
        probes++;
        if (probes === 1) {
          options.signal?.addEventListener(
            "abort",
            () => inspectionAbort.arrive(),
            {
              once: true,
            },
          );
          await javaInspection.hold();
          if (outcome === "physical") return err(physical);
          if (outcome === "cleanup") {
            options.resourceOwner?.retain(
              {
                close: async () => {
                  if (denyCleanup) throw new Error("close refused");
                },
              },
              "controlled Java descriptor",
            );
            return err(
              new AnalysisCancelledError("ghidra:installation", {
                cause: options.signal?.reason,
                cleanup: {
                  reason: "close refused",
                  resources: ["controlled Java descriptor"],
                },
              }),
            );
          }
        }
        return base.probeJava(command, environment, options);
      },
    });
    const controller = new AbortController();
    const first = ghidra.inspectAvailability({ signal: controller.signal });
    void first.catch(() => undefined);
    let second: ReturnType<typeof ghidra.inspectAvailability> | undefined;
    let closing: ReturnType<typeof ghidra.closeOwnedResources> | undefined;
    try {
      await javaInspection.reached(first, "Java inspection");
      controller.abort("first inspection");
      await inspectionAbort.reached(first, "inspection abort");
      second = ghidra.inspectAvailability();
      void second.catch(() => undefined);
      await Promise.resolve();
      expect(probes).toBe(1);
      if (outcome === "close") closing = ghidra.closeOwnedResources();
      javaInspection.release();
      if (outcome === "retry") {
        await expect(first).rejects.toMatchObject({
          _tag: "AnalysisCancelledError",
        });
        expect((await second).status).toBe("available");
        expect(probes).toBe(2);
      } else if (outcome === "physical") {
        await expect(second).rejects.toMatchObject({
          _tag: "AnalysisArtifactChangedError",
          path: "/selected/java",
        });
        expect(probes).toBe(1);
      } else if (outcome === "cleanup") {
        await expect(second).rejects.toMatchObject({
          _tag: "AnalysisCancelledError",
          cleanupIncomplete: true,
          cleanupResources: ["controlled Java descriptor"],
        });
        expect(probes).toBe(1);
      } else {
        await expect(second).rejects.toMatchObject({
          _tag: "AnalysisCancelledError",
        });
        expect((await closing)?.ok).toBe(true);
        expect(probes).toBe(1);
      }
    } finally {
      controller.abort();
      javaInspection.release();
      await Promise.allSettled([first, second, closing]);
      denyCleanup = false;
      expect((await ghidra.closeOwnedResources()).ok).toBe(true);
    }
  },
);

it("refuses a changed installation before creating a target-bound native client", async () => {
  let release = "12.2",
    nativeCreates = 0;
  const ghidra = provider(
    {
      ...installationHost(),
      readText: () =>
        `application.version=${release}\napplication.java.min=21\n`,
    },
    () => {
      nativeCreates++;
      throw new Error("Changed installation must not create a native client");
    },
  );
  const target = executableTarget("elf", "x86_64");
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok || resolved.value.profile === null)
    throw new Error("Expected initial profile");
  const client = ghidra.createClient(target, resolved.value.profile);
  release = "12.3";
  try {
    const result = await client.execute("analyze_function", {});
    if (result.ok) throw new Error("Changed installation was admitted");
    expect(result.error).toMatchObject({
      operation: "analyze_function",
      diagnostics: {
        selected_provider_version: "12.2",
        current_installation: { provider_version: "12.3" },
      },
    });
    // The actionable reason reaches the caller, not only details.
    const projected = projectAnalysisError(result.error);
    expect(projected.message).toContain(
      "installation version differs from the selected analysis profile",
    );
    expect(projected.remediation.action).toContain("Reopen the target");
    expect(projected.remediation.action).toContain("close_binary");
    expect(projected.remediation.action).not.toContain("doctor");
    expect(client.reuseReadiness?.()).toBe("blocked");
    expect(nativeCreates).toBe(0);
  } finally {
    await client.close();
    await ghidra.closeOwnedResources();
  }
});

it("rejects an absent profile before probing Java and attributes it to the requested operation", async () => {
  let probes = 0;
  const base = installationHost();
  const ghidra = provider({
    ...base,
    probeJava: (...args) => {
      probes++;
      return base.probeJava(...args);
    },
  });
  const client = ghidra.createClient(executableTarget("elf", "x86_64"));
  try {
    const result = await client.execute("analyze_function", {});
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "ProviderAdapterError", operation: "analyze_function" },
    });
    expect(probes).toBe(0);
  } finally {
    await client.close();
    await ghidra.closeOwnedResources();
  }
});

it.each([
  {
    layout: "crossed header interval",
    fixture: () => nativeAotPeHeaderIndirectionFixture(0x3fc),
    basis: "no-rtr-header",
  },
  {
    layout: "short optional header",
    fixture: () => nativeAotPeOptionalHeaderFixture(56),
    basis: "unsupported-layout",
  },
  {
    layout: "overlapping virtual sections",
    fixture: () => nativeAotPeVirtualSectionFixture(0x2000, 0x400),
    basis: "unsupported-layout",
  },
  {
    layout: "section overlapping headers",
    fixture: () => nativeAotPeVirtualSectionFixture(0x200, 0x80),
    basis: "unsupported-layout",
  },
])(
  "retains NativeAOT unsupported-layout facts for a $layout through the provider",
  async ({ fixture, basis }) => {
    const bytes = fixture();
    const observations = fixtureDosLoadImage().observation;
    observations.image_base = "0x140000000";
    const readSnapshot = vi.fn(async () =>
      ok({ kind: "captured" as const, bytes }),
    );
    const factory: GhidraProviderClientFactory = () => ({
      start: () =>
        Promise.resolve(
          ok({
            ...sessionInfo(),
            target: { ...sessionInfo().target, image_base: "0x140000000" },
          }),
        ),
      callTool: (operation) =>
        Promise.resolve(
          ok(
            jsonValueSchema.parse(
              operation === "inspect_native_load_image"
                ? observations
                : unavailableNativeAotDatabaseType("0x140002280"),
            ),
          ),
        ),
      readTargetSnapshot: readSnapshot,
      close: () => Promise.resolve(ok(null)),
    });
    const ghidra = provider(installationHost(), factory);
    const target = { ...peTarget("x86_64"), sha256: nativeAotPeDigest(bytes) };
    const profile = await ghidra.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected admitted PE profile");
    const client = ghidra.createClient(target, profile.value.profile);
    try {
      const result = await client.execute("inspect_native_load_image", {});
      expect(result).toMatchObject({
        ok: true,
        value: {
          result: {
            observations: {
              metadata_recovery: [
                {
                  status: "not_applicable",
                  header_address: null,
                  method_tables: 0,
                  analysis_artifact_sha256: target.sha256,
                  coverage: { basis },
                },
              ],
            },
          },
        },
      });
      const detail = await client.execute("inspect_native_data_type", {
        address: "0x140002280",
      });
      if (!detail.ok) throw detail.error;
      expect(detail.value.result).not.toHaveProperty("metadata_recovery");
      expect(readSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  },
);

it.each([
  {
    unrelated: "INFO unrelated capacity: unable to create native thread",
    reported: "Java heap space",
    heapAdvice: true,
  },
  {
    unrelated: "INFO unrelated configuration: Java heap space",
    reported: "Metaspace",
    heapAdvice: false,
  },
])(
  "binds Ghidra OOME detail to the reporting line instead of unrelated output ($reported)",
  async ({ unrelated, reported, heapAdvice }) => {
    const projected = await projectFailure("process", {
      failure_output: failureOutput(
        `${unrelated}\njava.lang.OutOfMemoryError: ${reported}\n`,
      ),
      configured_jvm_max_heap: "4G",
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: { resource: "memory" },
    });
    expect(projected.message).toContain(reported);
    expect(
      projected.remediation.action.includes("GHIDRA_HEADLESS_MAXMEM"),
    ).toBe(heapAdvice);
  },
);

it("does not infer a complete OOME token from a budget-cut text prefix", async () => {
  const projected = await projectFailure("process", {
    failure_output: {
      stdout: output("java.lang.OutOfMemoryError"),
      stderr: output(""),
      complete: false,
      observed_oome: [],
    },
  });
  expect(projected.code).toBe("execution_failure");
  expect(projected.message).toContain("a memory cause cannot be ruled out");
});

it.each([false, true])(
  "preserves valid OOME facts among malformed observations without inventing a constraint (confirmed=%s)",
  async (confirmed) => {
    const malformed: JsonValue[] = [
      null,
      {},
      { stream: "stderr", offset: 0, line: "" },
      { stream: "unknown", offset: 0, line: "java.lang.OutOfMemoryError" },
    ];
    const projected = await projectFailure("process", {
      failure_output: {
        complete: false,
        observed_oome: [
          ...malformed,
          ...(confirmed
            ? [
                {
                  stream: "stderr",
                  offset: 0,
                  line: "java.lang.OutOfMemoryError: Metaspace",
                  area: "metaspace",
                },
              ]
            : []),
        ],
      },
    });
    expect(projected.code).toBe(
      confirmed ? "resource_constraint" : "execution_failure",
    );
    expect(projected.message).toContain(
      confirmed ? "Metaspace" : "a memory cause cannot be ruled out",
    );
  },
);

it("commits native coordinates independently of analyzer choices and preserves raw base identity", async () => {
  const resolve = async (ghidra: GhidraProvider, target: BinaryTarget) => {
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    if (resolved.value.profile === null)
      throw new Error("expected native profile");
    return resolved.value.profile;
  };
  const defaultProvider = provider();
  const configured = configuredProvider({
    REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Switch Analysis",
  });
  const target = executableTarget("elf", "x86_64");
  const baseline = await resolve(defaultProvider, target);
  const changedOptions = await resolve(configured, target);
  expect(baseline.parameters.function_coordinate_context).toEqual(
    createFunctionCoordinateContext({
      loader: "auto-from-header",
      language_id: "auto-from-header",
      compiler_spec_id: "auto-default",
      load_segment: null,
      address_coordinates: null,
      entry_point: null,
    }),
  );
  expect(baseline.digest).not.toBe(changedOptions.digest);
  expect(functionCoordinateContextsEqual(baseline, changedOptions)).toBe(true);
  const raw = fixtureRawBinaryLoadImage().target;
  const rawProfile = await resolve(defaultProvider, raw);
  const shifted = await resolve(defaultProvider, {
    ...raw,
    rawLoad: rawLoadAtEntry("0x8001000"),
  });
  expect(rawProfile.parameters.function_coordinate_context).toMatchObject({
    kind: "native-function-coordinate-context-v1",
    selected_image: null,
    mapping_sha256: expect.any(String),
  });
  expect(functionCoordinateContextsEqual(rawProfile, shifted)).toBe(false);
});

it("session-observation failure clears only its resolved cleanup dependency after close retry", async () => {
  const retained = new ProviderCleanupError("ghidra", ["owned-session"], {
    reason: "fixture first close refused",
  });
  let closes = 0;
  let calls = 0;
  const ghidra = configuredProvider(
    { REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Switch Analysis" },
    () => ({
      start: async () => ok(sessionInfo()),
      callTool: async () => {
        calls++;
        return ok(null);
      },
      close: async () => {
        closes++;
        if (closes === 1) return err(retained);
        releaseOwnedCleanup(retained);
        return ok(null);
      },
    }),
  );
  const client = await createElfClient(ghidra);
  const failed = await client.execute("list_procedures", {});
  if (failed.ok) throw new Error("Missing analyzer observation accepted");
  expect(projectAnalysisError(failed.error)).toMatchObject({
    code: "cleanup_incomplete",
  });
  expect(calls).toBe(0);
  expect(await client.close()).toEqual({ ok: true, value: null });
  expect(closes).toBe(2);
  expect(failed.error.cleanupIncomplete).toBe(false);
  expect(projectAnalysisError(failed.error)).toMatchObject({
    code: "execution_failure",
  });
  await ghidra.closeOwnedResources();
});

it("reports every Windows existing-project capability unavailable before open", async () => {
  const ghidra = provider(installationHost("win32"), undefined, {
    REA_GHIDRA_PROJECT_PATH: join(process.cwd(), "selected.gpr"),
  });
  try {
    const capabilities = ghidra.capabilities();
    expect(capabilities.length).toBeGreaterThan(0);
    expect(
      capabilities.every(
        (capability) =>
          !capability.available &&
          capability.availabilityCode === "unsupported_host",
      ),
    ).toBe(true);
    const readiness = await ghidra.inspectReadinessSnapshot();
    expect(readiness.availability).toMatchObject({
      status: "unavailable",
      code: "unsupported_host",
      reason: EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
    });
    expect(readiness.capabilities.map(({ operation }) => operation)).toEqual(
      capabilities.map(({ operation }) => operation),
    );
    expect(
      readiness.capabilities.every(
        (capability) =>
          !capability.available &&
          capability.availabilityCode === "unsupported_host",
      ),
    ).toBe(true);
  } finally {
    await ghidra.closeOwnedResources();
  }
});

it("declares the loopback network effect for a POSIX existing-project session", async () => {
  const loopback = provider(installationHost(), undefined, {
    REA_GHIDRA_PROJECT_PATH: join(process.cwd(), "selected.gpr"),
    REA_GHIDRA_BRIDGE_TRANSPORT: "authenticated-loopback-tcp",
  });
  const unix = provider(installationHost(), undefined, {
    REA_GHIDRA_PROJECT_PATH: join(process.cwd(), "selected.gpr"),
  });
  try {
    expect(
      loopback.capabilities().every((c) => c.effects.mayAccessNetwork),
    ).toBe(true);
    expect(
      (await loopback.inspectReadinessSnapshot()).capabilities.every(
        (c) => c.effects.mayAccessNetwork,
      ),
    ).toBe(true);
    expect(unix.capabilities().some((c) => c.effects.mayAccessNetwork)).toBe(
      false,
    );
  } finally {
    await loopback.closeOwnedResources();
    await unix.closeOwnedResources();
  }
});

it("reports an unsupported existing-project target as an invalid REA_GHIDRA_PROJECT_PATH setting", async () => {
  const ghidra = provider(installationHost(), undefined, {
    REA_GHIDRA_PROJECT_PATH: join(process.cwd(), "selected.gpr"),
  });
  try {
    const resolved = await ghidra.resolveAnalysisProfile({
      ...executableTarget("elf", "x86_64"),
      format: "dos-com",
    } as unknown as BinaryTarget);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toMatchObject({
      _tag: "ConfigurationError",
      settings: [{ setting: "REA_GHIDRA_PROJECT_PATH" }],
    });
  } finally {
    await ghidra.closeOwnedResources();
  }
});

it("keeps saved project reports as shared historical Evidence without applying fresh overrides", async () => {
  const root = await createTestTempDirectory("rea-history-project-");
  await mkdir(join(root, "history.rep"));
  await writeFile(join(root, "history.gpr"), "marker");
  const prior = {
    analysis_seeds: {
      format: "rea-ghidra-seeds-v1" as const,
      sha256: "b".repeat(64),
      entries: 0,
      function_created: 0,
      function_existing: 0,
      function_failed: 0,
      code_decoded: 0,
      code_failed: 0,
      label_applied: 0,
      label_failed: 0,
      unmapped: 0,
    },
    disabled_analyzers: {
      format: "rea-ghidra-disabled-analyzers-v1" as const,
      analyzers: [
        { name: "Decompiler Parameter ID", status: "disabled" as const },
      ],
    },
    riscv_calling_convention: {
      policy: "ilp32-prototype-v1" as const,
      functions: 11,
      definitions: 8,
    },
  };
  const close = vi.fn(async () => ok(null));
  let options: GhidraHeadlessLauncher["options"] | undefined;
  const ghidra = provider(
    installationHost(),
    ({ launcher }) => {
      if (!(launcher instanceof GhidraHeadlessLauncher))
        throw new Error("Expected the saved-project launcher");
      options = launcher.options;
      return {
        start: async () =>
          ok({
            ...sessionInfo(),
            target: {
              ...sessionInfo().target,
              language_id: "RISCV:LE:32:default",
            },
            read_only: true,
            existing_project: true as const,
            analysis_complete: null,
            ...prior,
            capabilities: GHIDRA_SESSION_CAPABILITIES.filter(
              (name) => !GHIDRA_MUTATING_OPERATIONS.has(name),
            ),
          }),
        callTool: async () => ok([]),
        close,
      };
    },
    { REA_GHIDRA_PROJECT_PATH: join(root, "history.gpr") },
  );
  onTestFinished(async () => {
    await ghidra.closeOwnedResources();
  });
  const target: BinaryTarget = {
    path: "/tmp/fixture",
    sha256: "a".repeat(64),
    kind: "executable",
    format: "elf",
    architecture: "riscv",
    availableArchitectures: ["riscv"],
    riscv: { elfClass: 32, byteOrder: "little", type: 2, flags: 1 },
  };
  const resolved = await ghidra.resolveAnalysisProfile(target);
  if (!resolved.ok || resolved.value.profile === null)
    throw new Error("expected existing profile");
  const client = ghidra.createClient(target, resolved.value.profile);
  onTestFinished(async () => {
    await client.close();
  });
  const first = await client.execute("list_procedures", {});
  if (!first.ok) throw first.error;
  expect(close).not.toHaveBeenCalled();
  expect(options).toMatchObject({
    existingProject: { projectName: "history" },
  });
  for (const freshOverride of [
    "analysisSeeds",
    "disabledAnalyzers",
    "riscvCallingConvention",
  ])
    expect(options).not.toHaveProperty(freshOverride);

  expect(first.value.sourceEvidence).toHaveLength(1);
  const history = first.value.sourceEvidence?.[0];
  if (history === undefined) throw new Error("Expected historical Evidence");
  expect(history).toMatchObject({
    operation: "health",
    confidence: "observed",
    normalized_result: { origin: "caller-project", ...prior },
  });
  const search = await client.execute("search_procedures", {
    pattern: "fixture",
  });
  if (!search.ok) throw search.error;
  expect(
    search.value.sourceEvidence?.map((record) => record.evidence_id),
  ).toEqual([history.evidence_id]);
});

it("filters string candidates and preserves their raw Evidence", async () => {
  const operation = "search_strings";
  const rows = [
    { address: "0x1000", value: "ſource" },
    { address: "0x1001", value: "SOURCE" },
    { address: "0x1002", value: "İource" },
    { address: "0x1003", value: "unrelated" },
  ].map((row) => ({
    ...row,
    string: {
      encoding: "UTF-8",
      termination: "present_or_not_required",
      byte_length: Buffer.byteLength(row.value, "utf8") + 1,
    },
  }));
  const ghidra = provider(installationHost(), () => ({
    start: () => Promise.resolve(ok(sessionInfo())),
    callTool: () => Promise.resolve(ok(jsonValueSchema.parse(rows))),
    close: () => Promise.resolve(ok(null)),
  }));
  const client = await createElfClient(ghidra);
  try {
    const result = await client.execute(operation, { pattern: "source" });
    if (!result.ok) throw result.error;
    expect(result.value.result).toEqual(rows.slice(0, 2));
    expect(result.value.rawResult).toEqual(rows);
    expect(result.value.limitations).toContain(
      GHIDRA_LITERAL_CANDIDATES_LIMITATION,
    );
    const regex = await client.execute(operation, {
      pattern: "source",
      mode: "regex",
    });
    if (!regex.ok) throw regex.error;
    expect(regex.value.result).toEqual(rows);
    expect(regex.value.limitations).not.toContain(
      GHIDRA_LITERAL_CANDIDATES_LIMITATION,
    );
    const sensitive = await client.execute(operation, {
      pattern: "source",
      case_sensitive: true,
    });
    if (!sensitive.ok) throw sensitive.error;
    expect(sensitive.value.result).toEqual(rows);
    expect(sensitive.value.limitations).not.toContain(
      GHIDRA_LITERAL_CANDIDATES_LIMITATION,
    );
  } finally {
    await client.close();
  }
});

describe("Windows Ghidra readiness repair", () => {
  it("carries the native readiness repair into candidate capabilities and explicit selection", async () => {
    vi.spyOn(nativeLoader, "systemWindowsNativeAuthority").mockReturnValue({
      available: false,
      failureStage: "artifact",
      reason: "Windows native controls are unavailable: missing manifest",
    });
    const ghidra = provider(installationHost("win32"));
    const owner = await ghidra.inspectAvailability();
    if (owner.status !== "unavailable")
      throw new Error(
        "Windows P0 must stay unavailable without native controls",
      );
    const registry = new AnalysisProviderRegistry([ghidra]);
    const session = composeBinarySession(registry);
    onTestFinished(async () => {
      const closed = await session.close();
      if (!closed.ok) throw closed.error;
    });

    // Readiness-gated groups keep the native repair; the static mutation
    // refusal keeps its separate guidance for a WSL2/Linux session.
    const status = z
      .object({
        analysis_provider_candidates: z.array(analysisProviderCandidate),
      })
      .parse(await session.status({ detail: "complete" }));
    const groups = status.analysis_provider_candidates
      .flatMap(({ capabilities }) => capabilities)
      .flatMap(({ groups }) => groups);
    expect(
      groups.find(({ operations }) => operations.includes("list_procedures")),
    ).toMatchObject({ available: false, remediation: owner.remediation });
    const mutation = groups.find(({ operations }) =>
      operations.includes("annotate_native_function"),
    );
    expect(mutation).toMatchObject({
      available: false,
      remediation: expect.stringContaining("Windows Ghidra P0 is read-only."),
    });
    expect(mutation).not.toMatchObject({ remediation: owner.remediation });

    // An explicit selection returns the same owner repair as its recovery.
    const selected = await registry.select(peTarget("x86_64"), "ghidra");
    if (selected.ok) throw new Error("An unready provider must be refused");
    const projected = projectAnalysisError(selected.error);
    expect(projected.remediation.action).toBe(owner.remediation);
    expect(projected.details).toMatchObject({
      selection_reason: "provider_unavailable",
      rejections: [
        {
          provider_id: "ghidra",
          origin: "availability",
          remediation: owner.remediation,
        },
      ],
    });
  });

  it("gives every operation of a Windows existing-project session the same repair", () => {
    const capabilities = existingProjectCapabilities("win32");
    expect(capabilities.length).toBeGreaterThan(0);
    for (const capability of capabilities)
      expect(capability).toMatchObject({
        available: false,
        reason: expect.stringMatching(
          /existing Ghidra project.*cannot be opened.*Windows/iu,
        ),
        remediation: expect.stringMatching(
          /unset REA_GHIDRA_PROJECT_PATH.*ephemeral project.*Linux or macOS.*restart REA/iu,
        ),
      });
  });
});

const namingReplyCases: readonly {
  readonly label: string;
  readonly operation: "set_address_name" | "set_addresses_names";
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly reply: {
    readonly results: Record<string, boolean>;
    readonly failures: Record<string, JsonValue>;
    readonly conflicts: JsonValue[];
  };
  readonly accepted: boolean;
  readonly expected?: JsonValue;
}[] = [
  {
    label: "an unrelated single address",
    operation: "set_address_name",
    parameters: { address: "0x1000", name: "renamed" },
    reply: { results: { "0x9000": true }, failures: {}, conflicts: [] },
    accepted: false,
  },
  {
    label: "an unrelated batch address",
    operation: "set_addresses_names",
    parameters: { names: { "0x1000": "renamed" } },
    reply: { results: { "0x9000": true }, failures: {}, conflicts: [] },
    accepted: false,
  },
  {
    label: "distinct source spellings of the same address",
    operation: "set_addresses_names",
    parameters: { names: { "0x1000": "first", "ram:0x1000": "second" } },
    reply: {
      results: { "0x1000": false, "ram:0x1000": false },
      failures: {
        "0x1000": {
          address: "0x1000",
          reason: "conflicting_alias_names",
          conflict: null,
        },
        "ram:0x1000": {
          address: "0x1000",
          reason: "conflicting_alias_names",
          conflict: null,
        },
      },
      conflicts: [],
    },
    accepted: true,
    expected: { "0x1000": false, "ram:0x1000": false },
  },
  {
    label: "a matching reported rename failure",
    operation: "set_address_name",
    parameters: { address: "0X001000", name: "renamed" },
    reply: {
      results: { "0X001000": false },
      failures: {
        "0X001000": {
          address: "0x1000",
          reason: "readback_mismatch",
          conflict: null,
        },
      },
      conflicts: [],
    },
    accepted: true,
    expected: false,
  },
];

it.each(namingReplyCases)(
  "binds naming reply identity for $label through the public provider client",
  async ({ operation, parameters, reply, accepted, expected }) => {
    const ghidra = provider(installationHost(), () => ({
      start: async () => ok(sessionInfo()),
      callTool: async () => ok(reply),
      close: async () => ok(null),
    }));
    const client = await createElfClient(ghidra);
    try {
      const result = await client.execute(operation, parameters);
      if (!accepted) {
        expect(result).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisOutputError",
            diagnostics: { bridge_result: reply, mutation_outcome: "unknown" },
          },
        });
        return;
      }
      if (!result.ok) throw result.error;
      expect(result.value.result).toEqual(expected);
      expect(result.value.rawResult).toMatchObject({
        failures: reply.failures,
      });
    } finally {
      await client.close();
      await ghidra.closeOwnedResources();
    }
  },
);

it.each([
  [
    "ghidra.decompile_timeout_seconds",
    "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
    null,
  ],
  [
    "ghidra.decompile_max_payload_mib",
    "REA_GHIDRA_DECOMPILE_MAX_PAYLOAD_MIB",
    null,
  ],
  [
    "ghidra.value_flow_max_operations",
    "REA_GHIDRA_VALUE_FLOW_MAX_OPERATIONS",
    100,
  ],
  [
    "ghidra.value_flow_max_inputs_per_operation",
    "REA_GHIDRA_VALUE_FLOW_MAX_INPUTS_PER_OPERATION",
    100,
  ],
  ["ghidra.value_flow_max_edges", "REA_GHIDRA_VALUE_FLOW_MAX_EDGES", 100],
] as const)(
  "admits unrelated Ghidra work with invalid %s, and rejects only its owning operation",
  async (setting, environmentName, override) => {
    const environment = {
      GHIDRA_INSTALL_DIR: INSTALL,
      [environmentName]: "invalid",
    };
    const parsed = parseConfig(environment);
    if (!parsed.ok) throw parsed.error;
    const settings = new AnalysisSettings(environment);
    let created = 0;
    const called: string[] = [];
    const ghidra = new GhidraProvider(
      runtimeAnalysisConfig(parsed.value, settings.read),
      silentLogger,
      {},
      installationHost(),
      (options) => {
        created += 1;
        return {
          start: async () => {
            const info = sessionInfo();
            return ok({
              ...info,
              profile_digest: options.profileDigest,
              target: { ...info.target, sha256: options.targetSha256 },
            });
          },
          callTool: async (operation) => {
            called.push(operation);
            return operation === "address_name"
              ? ok("fixture")
              : err(new GhidraSessionError("protocol", "fixture reached"));
          },
          close: async () => ok(null),
        };
      },
    );
    const target = executableTarget("elf", "x86_64");
    const resolved = await ghidra.resolveAnalysisProfile(target);
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("Expected bound Ghidra profile");
    const client = ghidra.createClient(target, resolved.value.profile);
    const analyze = () =>
      settings.run(() =>
        client.execute("analyze_function", { procedure: "0x1000" }),
      );
    try {
      expect(
        await settings.run(() => client.execute("health", {})),
      ).toMatchObject({ ok: true });
      expect(created).toBe(1);
      expect(
        await settings.run(() =>
          client.execute("address_name", { address: "0x1000" }),
        ),
      ).toMatchObject({ ok: true });
      const refused = await analyze();
      expect(refused).toMatchObject({
        ok: false,
        error: {
          _tag: "ConfigurationError",
          settings: [expect.objectContaining({ setting: environmentName })],
        },
      });
      expect(called).toEqual(["address_name"]);
      expect(
        settings.update({
          changes: [{ setting, action: "set", value: override }],
        }).ok,
      ).toBe(true);
      const accepted = await analyze();
      expect(accepted).not.toMatchObject({
        ok: false,
        error: { _tag: "ConfigurationError" },
      });
      expect(called).toEqual(["address_name", "analyze_function"]);
      expect(
        settings.update({ changes: [{ setting, action: "reset" }] }).ok,
      ).toBe(true);
      expect(await analyze()).toMatchObject({
        ok: false,
        error: { _tag: "ConfigurationError" },
      });
      expect(called).toEqual(["address_name", "analyze_function"]);
    } finally {
      await client.close();
      await ghidra.closeOwnedResources();
    }
  },
);
