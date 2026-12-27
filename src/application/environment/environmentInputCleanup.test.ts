import { expect, it, vi } from "vitest";

import { writeEnvironmentServeFiles } from "../../../tests/fixtures/environmentServe.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { ArtifactFileCleanupFailure } from "../../resources/ArtifactFileOperation.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";
import { readEnvironmentExportInputs } from "./environmentExport.js";

it.each([false, true])(
  "retries a failed input close and retains persistent cleanup authority: %s",
  async (persistent) => {
    const root = await createTestTempDirectory("rea-environment-input-close-");
    const files = await writeEnvironmentServeFiles(root);
    const original = OwnedFileHandle.prototype.close;
    let owner: OwnedFileHandle | undefined;
    const first = (handle: OwnedFileHandle) => (owner ??= handle);
    let attempts = 0;
    const failure = Object.assign(new Error("controlled input close failure"), {
      code: "EIO",
    });
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(function (this: OwnedFileHandle) {
        if (this === first(this)) {
          attempts += 1;
          if (persistent || attempts === 1) return Promise.reject(failure);
        }
        return original.call(this);
      });
    try {
      const result = await readEnvironmentExportInputs(
        files.manifestPath,
        files.capturePath,
      );
      if (!persistent) {
        expect(result.ok).toBe(true);
      } else {
        if (result.ok) throw new Error("Expected cleanup refusal");
        expect(result.error).toMatchObject({
          _tag: "AnalysisOutputError",
          operation: "environment-export",
          cleanupIncomplete: true,
          diagnostics: {
            input_path: files.manifestPath,
            input_role: "manifest",
          },
        });
        const cause = result.error.cause;
        if (!(cause instanceof ArtifactFileCleanupFailure))
          throw new Error("Missing exact cleanup owner");
        expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
        close.mockRestore();
        await cause.cleanupLease.release();
        expect(result.error.cleanupIncomplete).toBe(false);
      }
      expect(attempts).toBe(2);
      expect(owner?.handle.fd).toBe(-1);
    } finally {
      close.mockRestore();
      if (owner !== undefined) await original.call(owner);
    }
  },
);
