import { createCommandCli } from "../../support/cli/commandCli.js";
import pino from "pino";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { registerCoreNativeCommands } from "../../../src/cli/coreNativeCommands.js";
import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { bindDirectAnalysis } from "../../../src/composition/directAnalysis.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import {
  createEvidence,
  parseEvidence,
  withEvidenceCallerInputPath,
} from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { ok } from "../../../src/domain/result.js";
import { CAPABILITIES as ghidraCapabilities } from "../../../src/ghidra/GhidraProviderCapabilities.js";
import { GHIDRA_PROVIDER_IDENTITY } from "../../../src/ghidra/GhidraProviderMetadata.js";
import { hopperCapabilities } from "../../../src/hopper/HopperProviderCapabilities.js";
import { HOPPER_PROVIDER_IDENTITY } from "../../../src/hopper/HopperProviderMetadata.js";
import type {
  AnalysisProviderCandidate,
  CapabilityDescriptor,
  ProviderIdentity,
} from "../../../src/ports/AnalysisProvider.js";
import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import {
  availableFixtureProvider,
  supportedFixtureTarget,
} from "../../fixtures/analysisExecution.js";
import { peWithoutImportTableFixture } from "../../fixtures/binaryDiagnostics/peImports.js";
import { nativeDosLoadImageFixture } from "../../fixtures/nativeLoadImage.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each([
  { mode: "default auto", flags: [] },
  { mode: "explicit auto", flags: ["--provider", "auto"] },
])("only recommends Ghidra for a PE load image ($mode)", async ({ flags }) => {
  const directory = await createTestTempDirectory(
    "rea-load-image-cli-provider-",
  );
  const target = join(directory, "target.exe");
  await writeFile(target, peWithoutImportTableFixture());

  const createClient = vi.fn(() => {
    throw new Error("Pending selection must not start a provider");
  });
  const makeCandidate = (
    identity: ProviderIdentity,
    capabilities: readonly CapabilityDescriptor[],
  ) =>
    ({
      identity: () => identity,
      capabilities: () => capabilities,
      inspectAvailability: availableFixtureProvider,
      inspectTargetSupport: supportedFixtureTarget,
      resolveAnalysisProfile: vi.fn(async () =>
        ok({
          profile: createAnalysisProfile(
            { ...identity, version: "fixture" },
            {},
          ),
        }),
      ),
      createClient,
    }) satisfies AnalysisProviderCandidate;
  // Keep capability declarations real while controlling local readiness and profiles.
  const ghidra = makeCandidate(GHIDRA_PROVIDER_IDENTITY, ghidraCapabilities);
  const hopper = makeCandidate(HOPPER_PROVIDER_IDENTITY, hopperCapabilities());
  const createSession = () =>
    composeBinarySession(new AnalysisProviderRegistry([hopper, ghidra]));
  const { runDirectAnalysis } = bindDirectAnalysis({
    readConfiguration: () => parseConfig({}),
    createBinarySession: createSession,
    createNativeDispatchBinarySession: createSession,
    createArtifactBinarySession: createSession,
    createNativeBinarySession: createSession,
    createManagedBinarySession: createSession,
  });
  const cli = createCommandCli();
  registerCoreNativeCommands(cli, pino({ enabled: false }), runDirectAnalysis);
  let stdout = "";
  await cli.serve(["inspect-native-load-image", target, ...flags, "--json"], {
    env: {},
    stdout: (text) => {
      stdout += text;
    },
    exit: () => undefined,
  });

  expect(JSON.parse(stdout)).toMatchObject({
    code: "capability_unavailable",
    details: {
      operation: "inspect_native_load_image",
      selection_reason: "ambiguous",
      requested_provider_id: "auto",
      candidate_ids: ["ghidra"],
    },
  });
  expect(ghidra.resolveAnalysisProfile).toHaveBeenCalledTimes(1);
  expect(hopper.resolveAnalysisProfile).toHaveBeenCalledTimes(1);
  expect(createClient).not.toHaveBeenCalled();
});

it("preserves the relative request path in a load-image CLI summary and its complete bundle", async () => {
  const directory = await createTestTempDirectory("rea-load-image-cli-path-");
  const destination = join(directory, "complete.json");
  const selectedPath = "./alias/../selected.exe";
  const parent = withEvidenceCallerInputPath(
    createEvidence(
      { path: "/selected.exe", sha256: "a".repeat(64), format: "dos-mz" },
      { id: "ghidra", name: "Ghidra", version: "12.1.4" },
      {
        operation: "inspect_native_load_image",
        parameters: {},
        result: nativeDosLoadImageFixture(),
      },
    ),
    selectedPath,
  );
  const run = vi.fn(async () => ({ ok: true as const, value: parent }));
  const cli = createCommandCli();
  registerCoreNativeCommands(cli, pino({ enabled: false }), run);
  let stdout = "";
  await cli.serve(
    [
      "inspect-native-load-image",
      selectedPath,
      "--detail",
      "summary",
      "--evidence_output",
      destination,
      "--json",
    ],
    {
      env: {},
      stdout: (text) => {
        stdout += text;
      },
      exit: () => undefined,
    },
  );
  const receipt = JSON.parse(stdout);
  const summary = parseEvidence(receipt.summary);
  expect(summary.caller_input_path).toBe(selectedPath);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    selectedPath,
    "inspect_native_load_image",
    {},
    expect.any(Object),
  );
  const bundle = parseEvidenceBundle(
    JSON.parse(await readFile(destination, "utf8")),
  );
  expect(bundle.records).toEqual([parent]);
  expect(summary.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
  });
  const later = await inspectAnalysisView({
    source: { kind: "inline", evidence: parent },
    view: { kind: "summary" },
  });
  if (!later.ok) throw later.error;
  expect(later.value).not.toHaveProperty("caller_input_path");
  expect(later.value.evidence_id).toBe(summary.evidence_id);
});
