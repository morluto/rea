import { createEmptyIl2cppMetadataFixture } from "../../domain/il2cpp/il2cppMetadata.fixture.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { expect, it } from "vitest";
import { Il2cppMetadataService } from "./Il2cppMetadataService.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import type { Il2cppMetadata } from "../../domain/il2cpp/il2cppMetadata.js";
import { err, ok } from "../../domain/result.js";
import { EvidenceFileError } from "../../domain/evidenceErrors.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import type { Il2cppSeedWriterPort } from "../../ports/il2cpp/Il2cppSeedWriterPort.js";
import { IL2CPP_TOOL_CONTRACTS } from "../../contracts/il2cpp/il2cppToolContracts.js";
import { z } from "zod";
import { Ajv2020 } from "ajv/dist/2020.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";

const identity = {
  id: "fixture-il2cpp",
  name: "Source-owned IL2CPP reader seam",
  version: "1",
};
const report = createEmptyIl2cppMetadataFixture();

const path = report.artifact.path;
const binary_path = "/artifacts/GameAssembly.dll";
const complete = { path, detail: "complete" } as const;
const selectedPair = { ...complete, binary_path };

it("requires a binary for native selectors in both input schemas", () => {
  const contract = IL2CPP_TOOL_CONTRACTS.find(
    (tool) => tool.name === "inspect_il2cpp_metadata",
  );
  if (!contract) throw new Error("Missing IL2CPP contract");
  const schema = contract.inputSchema;
  const validate = new Ajv2020({ strict: false }).compile(
    z.toJSONSchema(schema, { io: "input" }),
  );
  const check = (input: object, expected: boolean) => {
    const label = JSON.stringify(input);
    expect(schema.safeParse(input).success, label).toBe(expected);
    expect(validate(input), label).toBe(expected);
  };
  check({ path, generic_instances: false }, true);
  for (const selection of [
    { binary_architecture: "arm64" },
    { generic_instances: true },
    { max_binary_bytes: 1024 },
    { max_structure_bytes: 1024 },
    { max_native_index_bytes: 1024 },
    { max_native_type_text_bytes: 1024 },
    { max_native_candidates: 128 },
    { max_module_array_candidates: 16 },
  ]) {
    check({ path, ...selection }, false);
    check({ path, binary_path, ...selection }, true);
  }
});

const reader = (value: Il2cppMetadata) => ({
  close: async () => {},
  identity,
  inspect: async () => ok(value),
});
const serviceReturning = (value: Il2cppMetadata) =>
  new Il2cppMetadataService(reader(value));
const noRead = new Il2cppMetadataService({
  ...reader(report),
  inspect: async () => {
    throw new Error("Unexpected metadata read");
  },
});

it("rejects invalid paths and extra arguments before invoking the reader", async () => {
  for (const input of [
    { path: "relative/global-metadata.dat", detail: "complete" },
    { path: "/artifacts/\0global-metadata.dat", detail: "complete" },
    { ...complete, decrypt: true },
    { path, detail: "rows" },
  ]) {
    const result = await noRead.inspect(input);
    expect(result).toMatchObject({
      ok: false,
      error: expect.any(AnalysisInputError),
    });
  }
});

it("requires retention before reading default and explicit summaries", async () => {
  for (const input of [{ path }, { path, detail: "summary" }]) {
    expect(await noRead.inspect(input)).toMatchObject({
      ok: false,
      error: expect.any(AnalysisCapabilityUnavailableError),
    });
  }
});

it("returns explicit complete artifact-bound Evidence without retention", async () => {
  const service = serviceReturning(report);
  const result = await service.inspect(complete);
  if (!result.ok) throw result.error;
  expect(result.value.parameters).toEqual({ path: report.artifact.path });
  expect(result.value.normalized_result).toEqual(report);
  expect(result.value.subject).toMatchObject({
    local_path: report.artifact.path,
    identity: { format: "file", sha256: report.artifact.sha256 },
  });

  const limits = { max_file_bytes: 4096, max_output_bytes: 8192 };
  const explicit = await service.inspect({ ...complete, ...limits });
  if (!explicit.ok) throw explicit.error;
  expect(explicit.value.parameters).toEqual({ path, ...limits });
});

it("requires the requested metadata file, binary and architecture", async () => {
  const service = serviceReturning(linkedReport());
  for (const input of [
    { ...selectedPair, path: "/artifacts/other.dat" },
    { ...selectedPair, binary_path: "/artifacts/other.dll" },
    { ...selectedPair, binary_architecture: "arm64" },
  ]) {
    expect(await service.inspect(input), JSON.stringify(input)).toMatchObject({
      ok: false,
      error: expect.any(AnalysisOutputError),
    });
  }
});

it("reports cancellation before and after reading", async () => {
  const signal = AbortSignal.abort();
  const before = await noRead.inspect(complete, { signal });
  if (before.ok) throw new Error("Expected cancellation");
  expect(before.error).toBeInstanceOf(AnalysisCancelledError);
  expect(before.error.cause).toBe(signal.reason);

  const during = new AbortController();
  const service = new Il2cppMetadataService({
    close: async () => {},
    identity,
    inspect: () => {
      during.abort();
      return Promise.resolve(ok(report));
    },
  });
  const after = await service.inspect(complete, { signal: during.signal });
  expect(after.ok).toBe(false);
  if (!after.ok) {
    expect(after.error).toBeInstanceOf(AnalysisCancelledError);
    expect(after.error.cause).toBe(during.signal.reason);
    expect(after.error.partialObservation).toMatchObject({
      operation: "inspect_il2cpp_metadata",
      normalized_result: report,
    });
  }
});

const linkedReport = (): Il2cppMetadata => ({
  ...report,
  binary: {
    artifact: {
      path: binary_path,
      sha256: "b".repeat(64),
      bytes: 4096,
    },
    format: "pe",
    architecture: "amd64",
    image_base: "0x1000",
    code_gen_modules_field: "0x1100",
    code_gen_modules_array: "0x1200",
    code_gen_modules: [],
    types_field: "0x1300",
    types_count: 0,
    generic_methods: null,
  },
});
const seedWriter = (
  write: Il2cppSeedWriterPort["write"],
  close: () => Promise<void> = async () => {},
): Il2cppSeedWriterPort => ({ check: async () => ok(undefined), write, close });
it("preserves source Evidence and requested output choices when publication fails", async () => {
  const failure = new EvidenceFileError("write", "io", {
    path: "/output/seeds.tsv",
  });
  const service = new Il2cppMetadataService(
    reader(linkedReport()),
    seedWriter(async () => err(failure)),
  );
  const result = await service.inspectWithGhidraSeeds(selectedPair, {
    path: "/output/seeds.tsv",
    base: "0x2000",
  });
  if (result.ok) throw new Error("Failed publication accepted");
  expect(result.error).toBe(failure);
  expect(result.error.partialObservation).toMatchObject({
    operation: "inspect_il2cpp_metadata",
    parameters: {
      path: selectedPair.path,
      binary_path: selectedPair.binary_path,
      ghidra_seeds: "/output/seeds.tsv",
      seed_base: "0x2000",
    },
  });
  await service.close();
});
it("retains a published seed receipt if cancellation arrives after the atomic write", async () => {
  const controller = new AbortController(),
    reason = new Error("cancel after publication");
  const receipt = {
    path: "/output/seeds.tsv",
    bytes: 200,
    functions: 0,
    folded: 0,
    no_body: 0,
    unknown: 0,
    generic_instances: null,
  };
  const service = new Il2cppMetadataService(
    reader(linkedReport()),
    seedWriter(async () => {
      controller.abort(reason);
      return ok(receipt);
    }),
  );
  const result = await service.inspectWithGhidraSeeds(
    selectedPair,
    { path: receipt.path },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Cancellation ignored");
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(reason);
  expect(result.error.diagnostics).toMatchObject({
    published_seed_output: receipt,
  });
  await service.close();
});
it("closes both ports and keeps combined cleanup incomplete until both owners resolve", async () => {
  const metadata = new ProviderCleanupError(
      identity.id,
      ["metadata-reader"],
      {},
    ),
    output = new ProviderCleanupError(identity.id, ["seed-output"], {});
  let metadataCloses = 0,
    seedCloses = 0;
  const service = new Il2cppMetadataService(
    {
      identity,
      inspect: async () => ok(report),
      close: async () => {
        metadataCloses++;
        throw metadata;
      },
    },
    seedWriter(
      async () => {
        throw new Error("not used");
      },
      async () => {
        seedCloses++;
        throw output;
      },
    ),
  );
  let combined;
  try {
    await service.close();
  } catch (cause) {
    combined = cause;
  }
  expect(metadataCloses).toBe(1);
  expect(seedCloses).toBe(1);
  expect(combined).toBeInstanceOf(AnalysisError);
  if (!(combined instanceof AnalysisError))
    throw new Error("Missing cleanup failure");
  const failure = combined;
  expect([...failure.cleanupResources].sort()).toEqual([
    "metadata-reader",
    "seed-output",
  ]);
  releaseOwnedCleanup(output);
  expect(failure.cleanupIncomplete).toBe(true);
  releaseOwnedCleanup(metadata);
  expect(failure.cleanupIncomplete).toBe(false);
});
it.each([
  ["static", null, "derived"],
  ["module array", "code_gen_modules_field", "inferred"],
  ["type table", "types_field", "inferred"],
] as const)(
  "classifies native association confidence (%s)",
  async (_, inferred, confidence) => {
    const value = linkedReport();
    if (inferred !== null) value.binary![inferred] = null;
    const result = await serviceReturning(value).inspect(selectedPair);
    if (!result.ok) throw result.error;
    expect(result.value.confidence).toBe(confidence);
  },
);
