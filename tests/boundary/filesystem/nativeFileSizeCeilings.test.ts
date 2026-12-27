import { truncate } from "node:fs/promises";

import { expect, it } from "vitest";

import { createAppleIpsService } from "../../../src/composition/binaryDiagnostics/appleIps.js";
import { createElfUnwindRangesService } from "../../../src/composition/binaryDiagnostics/elfUnwindRanges.js";
import { createFirmwareArchitectureCandidatesService } from "../../../src/composition/binaryDiagnostics/firmwareArchitectureCandidates.js";
import { createFirmwareMmioService } from "../../../src/composition/binaryDiagnostics/firmwareMmio.js";
import { createFirmwareVectorTableService } from "../../../src/composition/binaryDiagnostics/firmwareVectorTable.js";
import { createKernelBuildConfigService } from "../../../src/composition/binaryDiagnostics/kernelBuildConfig.js";
import { createKernelModuleService } from "../../../src/composition/binaryDiagnostics/kernelModule.js";
import { createNativeInitializersService } from "../../../src/composition/binaryDiagnostics/nativeInitializers.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  MAX_INSPECT_APPLE_IPS_FILE_BYTES,
  MAX_INSPECT_APPLE_IPS_JOIN_BYTES,
} from "../../../src/domain/native/appleIps.js";
import { MAX_INSPECT_ELF_UNWIND_FILE_BYTES } from "../../../src/domain/native/elfUnwindRanges.js";
import { MAX_INSPECT_KERNEL_BUILD_CONFIG_FILE_BYTES } from "../../../src/domain/native/kernelBuildConfig.js";
import { MAX_INSPECT_KERNEL_MODULE_FILE_BYTES } from "../../../src/domain/native/kernelModule.js";
import { MAX_INSPECT_NATIVE_INITIALIZERS_FILE_BYTES } from "../../../src/domain/native/nativeInitializers.js";
import { appleIpsBytes } from "../../fixtures/binaryDiagnostics/appleIps.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

const oversizedArtifact = async (maximum: number) => {
  const path = await createTestTempFile("rea-fixed-file-ceiling-", "input", "");
  await truncate(path, maximum + 1);
  return path;
};

const expectFixedInputCeiling = (
  error: AnalysisError,
  parameter: "max_file_bytes" | "max_join_bytes",
  maximum: number,
) => {
  const projected = projectAnalysisError(error);
  expect(projected).not.toHaveProperty("details.limit");
  expect(projected).toMatchObject({
    code: "resource_constraint",
    details: {
      resource: "file-size",
      reported_limits: {
        [parameter]: 64,
        observed_file_bytes: maximum + 1,
      },
      refusal: { kind: "fixed_ceiling", limit: maximum, unit: "bytes" },
    },
  });
  return projected;
};

it.each([
  [
    "Apple crash report",
    MAX_INSPECT_APPLE_IPS_FILE_BYTES,
    createAppleIpsService,
  ],
  [
    "ELF unwind ranges",
    MAX_INSPECT_ELF_UNWIND_FILE_BYTES,
    createElfUnwindRangesService,
  ],
  [
    "kernel build config",
    MAX_INSPECT_KERNEL_BUILD_CONFIG_FILE_BYTES,
    createKernelBuildConfigService,
  ],
  [
    "kernel module",
    MAX_INSPECT_KERNEL_MODULE_FILE_BYTES,
    createKernelModuleService,
  ],
  [
    "native initializers",
    MAX_INSPECT_NATIVE_INITIALIZERS_FILE_BYTES,
    createNativeInitializersService,
  ],
] as const)(
  "reports a fixed ceiling for an oversized %s",
  async (_name, maximum, create) => {
    const path = await oversizedArtifact(maximum);
    const result = await closedAfterTest(create()).inspect({
      path,
      max_file_bytes: 64,
    });
    if (result.ok)
      throw new Error("Expected file admission to refuse the size");
    expectFixedInputCeiling(result.error, "max_file_bytes", maximum);
  },
);

it("retains the crash report when the join input exceeds its fixed ceiling", async () => {
  const path = await createTestTempFile(
    "rea-fixed-join-ceiling-",
    "report.ips",
    appleIpsBytes(),
  );
  const joinPath = await oversizedArtifact(MAX_INSPECT_APPLE_IPS_JOIN_BYTES);
  const result = await closedAfterTest(createAppleIpsService()).inspect({
    path,
    join_path: joinPath,
    max_join_bytes: 64,
  });
  if (result.ok) throw new Error("Expected join admission to refuse the size");
  const failure = expectFixedInputCeiling(
    result.error,
    "max_join_bytes",
    MAX_INSPECT_APPLE_IPS_JOIN_BYTES,
  );
  expect(failure).toMatchObject({
    details: {
      partial_observation: { artifact: { path } },
      reported_limits: { selected_input: "join_path" },
    },
  });
});

it.each([
  [
    "architecture candidates",
    256 * 1024 * 1024,
    createFirmwareArchitectureCandidatesService,
    {},
  ],
  [
    "MMIO",
    64 * 1024 * 1024,
    createFirmwareMmioService,
    { architecture: "riscv32", base_address: "0x08000000" },
  ],
  [
    "vector table",
    64 * 1024 * 1024,
    createFirmwareVectorTableService,
    { architecture: "armv7-m", base_address: "0x08000000" },
  ],
] as const)(
  "distinguishes the firmware %s file ceiling from a selected budget",
  async (_name, maximum, create, options) => {
    const path = await oversizedArtifact(maximum);
    const result = await closedAfterTest(create()).inspect({
      path,
      max_file_bytes: 64,
      ...options,
    });
    if (result.ok) throw new Error("Expected a file-size refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected.details).not.toHaveProperty("limit");
    expect(projected.details).toMatchObject({
      resource: "file-size",
      reported_limits: {
        boundary: "max_file_bytes",
        maximum: 64,
        required: String(maximum + 1),
      },
      refusal: { kind: "fixed_ceiling", limit: maximum, unit: "bytes" },
    });
  },
);
