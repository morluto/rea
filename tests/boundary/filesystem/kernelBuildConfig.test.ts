import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { createKernelBuildConfigService } from "../../../src/composition/binaryDiagnostics/kernelBuildConfig.js";
import {
  bzImageGzipFixture,
  kernelBuildConfigFixture,
  plainIkcfgStringFixture,
} from "../../../src/native/elf/KernelBuildConfig.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("kernel build config stable filesystem boundary", () => {
  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-kernel-config-budget-");
    const path = join(root, "vmlinux");
    const bytes = kernelBuildConfigFixture();
    await writeFile(path, bytes);
    const service = closedAfterTest(createKernelBuildConfigService());
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error).toMatchObject({
      reportedLimits: { max_file_bytes: 64, observed_file_bytes: bytes.length },
      _tag: "AnalysisResourceConstraintError",
      limit: {
        control_kind: "parameter",
        parameter: "max_file_bytes",
        required_value: bytes.length,
        effective_value: 64,
        default_value: 67108864,
      },
    });
    const bootImage = join(root, "bzImage");
    await writeFile(bootImage, bzImageGzipFixture());
    for (const [target, boundary, maximum] of [
      [path, "max_entries", 1],
      [path, "max_config_bytes", 64],
      [bootImage, "max_payload_bytes", 64],
    ] as const) {
      const result = await service.inspect({
        path: target,
        [boundary]: maximum,
      });
      if (result.ok) throw new Error(`Expected ${boundary} failure`);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          resource: "capacity",
          reported_limits: { boundary, maximum, [boundary]: maximum },
          limit: {
            control_kind: "parameter",
            parameter: boundary,
            effective_value: maximum,
            applies_at: "next_call",
          },
        },
        remediation: {
          action: expect.stringContaining(
            `Pass a larger ${boundary} on the next inspect_kernel_build_config call`,
          ),
        },
      });
    }
  });

  it("retains partial framing evidence under the config inflate limit", async () => {
    const root = await createTestTempDirectory("rea-kernel-config-framing-");
    const path = join(root, "vmlinux");
    await writeFile(path, kernelBuildConfigFixture().subarray(0, -1));
    const service = closedAfterTest(createKernelBuildConfigService());
    for (const max_config_bytes of [4096, 64]) {
      const result = await service.inspect({ path, max_config_bytes });
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject({
        banner: { status: "present", version: "6.6.0" },
        config: { status: "incomplete", reason: "config_gzip_truncated" },
        coverage: { status: "partial" },
      });
    }
  });

  it("reports an ordinary IKCFG_ST string as no config with file Evidence", async () => {
    const root = await createTestTempDirectory("rea-kernel-config-plain-");
    const path = join(root, "vmlinux");
    await writeFile(path, plainIkcfgStringFixture());
    const service = closedAfterTest(createKernelBuildConfigService());
    const result = await service.inspect({ path });
    if (!result.ok) throw result.error;
    expect(fileIdentity(result.value.subject).format).toBe("elf");
    expect(result.value.normalized_result).toMatchObject({
      banner: { status: "present", version: "6.6.0" },
      config: { status: "absent", entries: [] },
      coverage: { status: "complete" },
    });
  });
});
