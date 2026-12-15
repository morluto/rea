import { expectFileSelectionErrors } from "../../support/expectFileSelectionErrors.js";
import { symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPeOverlayService } from "../../../src/composition/binaryDiagnostics/peOverlay.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  MAX_INSPECT_PE_OVERLAY_FILE_BYTES,
  PE_OVERLAY_FILE_BYTES,
} from "../../../src/domain/native/peOverlay.js";
import { peOverlayImage } from "../../../src/native/pe/PeOverlay.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  expectFileSnapshotFinalization,
  fileSnapshotFinalizationModes,
} from "../../support/expectFileSnapshotFinalization.js";

describe("PE overlay stable filesystem boundary", () => {
  it("refuses a file without an MZ signature as unrecognized", async () => {
    const root = await createTestTempDirectory("rea-pe-overlay-foreign-");
    const path = join(root, "foreign.exe");
    await writeFile(path, Buffer.from("not a pe"));
    const result = await createPeOverlayService().inspect({ path });
    if (result.ok) throw new Error("Expected an unrecognized target");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_pe_overlay",
      path,
      failure: { kind: "unrecognized" },
    });
  });

  it("reports non-file selections as caller input errors", async () => {
    const root = await createTestTempDirectory("rea-pe-overlay-files-");
    const path = join(root, "app.exe");
    const alias = join(root, "alias.exe");
    await writeFile(path, peOverlayImage());
    await symlink(path, alias);
    const service = createPeOverlayService();
    await expectFileSelectionErrors(
      service,
      "inspect_pe_overlay",
      { root, alias, path },
      ".exe",
    );
  });

  it("returns typed resource and cancellation failures", async () => {
    const root = await createTestTempDirectory("rea-pe-overlay-budget-");
    const path = join(root, "app.exe");
    const bytes = peOverlayImage();
    await writeFile(path, bytes);
    const service = createPeOverlayService();
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      operation: "inspect_pe_overlay",
      resource: "file-size",
      limit: {
        control_kind: "parameter",
        parameter: "max_file_bytes",
        effective_value: 64,
        required_value: bytes.length,
        unit: "bytes",
        minimum: PE_OVERLAY_FILE_BYTES.minimum,
        maximum: MAX_INSPECT_PE_OVERLAY_FILE_BYTES,
        default_value: PE_OVERLAY_FILE_BYTES.default_value,
        applies_at: "next_call",
      },
    });
    expect(projectAnalysisError(tooSmall.error)).toMatchObject({
      code: "resource_constraint",
      remediation: {
        action: expect.stringContaining(
          `at least ${String(bytes.length)} bytes`,
        ),
      },
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          effective_value: 64,
          required_value: bytes.length,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_pe_overlay",
          control: "max_file_bytes",
          effective_value: 64,
          required_value: bytes.length,
          unit: "bytes",
          range: {
            minimum: PE_OVERLAY_FILE_BYTES.minimum,
            maximum: MAX_INSPECT_PE_OVERLAY_FILE_BYTES,
          },
          default_value: PE_OVERLAY_FILE_BYTES.default_value,
        },
      },
    });
    const cancelled = await service.inspect(
      { path },
      { signal: AbortSignal.abort() },
    );
    if (cancelled.ok) throw new Error("Expected cancellation");
    expect(cancelled.error._tag).toBe("AnalysisCancelledError");
  });

  // Avoid reserving the file on filesystems without sparse truncation.
  it.skipIf(process.platform === "win32")(
    "reports when a file exceeds the max_file_bytes ceiling",
    async () => {
      const root = await createTestTempDirectory("rea-pe-overlay-ceiling-");
      const oversized = join(root, "oversized.exe");
      const oneGiB = 1024 * 1024 * 1024;
      await writeFile(oversized, Buffer.alloc(0));
      await truncate(oversized, oneGiB);
      const service = createPeOverlayService();
      const result = await service.inspect({ path: oversized });
      if (result.ok) throw new Error("Expected ceiling refusal");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "resource_constraint",
        remediation: {
          action: expect.stringContaining(
            `requires ${String(oneGiB)} bytes, above the max_file_bytes maximum`,
          ),
        },
        details: {
          limit: {
            control_kind: "parameter",
            parameter: "max_file_bytes",
            effective_value: PE_OVERLAY_FILE_BYTES.default_value,
            required_value: oneGiB,
            maximum: MAX_INSPECT_PE_OVERLAY_FILE_BYTES,
          },
          refusal: {
            kind: "adjustable_budget",
            operation: "inspect_pe_overlay",
            control: "max_file_bytes",
            required_value: oneGiB,
          },
        },
      });
      expect(projected.remediation.action).not.toContain(
        "Pass a larger max_file_bytes",
      );
    },
  );

  it.each(fileSnapshotFinalizationModes)(
    "retains completed PE acquisition through %s",
    async (mode) => {
      const root = await createTestTempDirectory("rea-pe-overlay-finalize-");
      const path = join(root, "app.exe");
      const bytes = peOverlayImage();
      await writeFile(path, bytes);
      await expectFileSnapshotFinalization(
        mode,
        createPeOverlayService,
        { path, bytes },
        {
          present: false,
          image_end: bytes.length,
          file_size: bytes.length,
        },
      );
    },
  );
});
