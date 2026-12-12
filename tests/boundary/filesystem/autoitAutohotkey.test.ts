import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAutoitAutohotkeyService } from "../../../src/composition/binaryDiagnostics/autoitAutohotkey.js";
import { MAX_INSPECT_PE_FILE_BYTES } from "../../../src/domain/native/peResources.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectFileSelectionErrors } from "../../support/expectFileSelectionErrors.js";

describe("AutoIt and AutoHotkey stable filesystem boundary", () => {
  it("reports non-file and malformed selections as caller input errors", async () => {
    const root = await createTestTempDirectory("rea-autoit-ahk-files-");
    const path = join(root, "tool.exe");
    const alias = join(root, "alias");
    const malformed = join(root, "malformed");
    const foreign = join(root, "foreign");
    await writeFile(path, peResourceFixture().bytes);
    await writeFile(malformed, Buffer.from("MZ"));
    await writeFile(foreign, Buffer.from("not an executable"));
    await symlink(path, alias);
    const service = createAutoitAutohotkeyService();
    try {
      await expectFileSelectionErrors(service, "inspect_autoit_autohotkey", {
        root,
        alias,
        path,
      });
      const malformedResult = await service.inspect({ path: malformed });
      if (malformedResult.ok) throw new Error("Expected a malformed target");
      expect(malformedResult.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_autoit_autohotkey",
        path: malformed,
      });
      const foreignResult = await service.inspect({ path: foreign });
      if (foreignResult.ok) throw new Error("Expected an unsupported file");
      expect(foreignResult.error).toBeInstanceOf(AnalysisTargetFailureError);
    } finally {
      await service.close();
    }
  });

  it("omits script text whose JSON escaping would exceed one Evidence string", async () => {
    // 90 MiB of NUL fits a 128 MiB max_file_bytes, but each NUL becomes a
    // six-unit JSON escape, past Node's single-string ceiling.
    const root = await createTestTempDirectory("rea-autoit-ahk-escape-");
    const path = join(root, "nul.exe");
    const payload = Buffer.alloc(90 * 1024 * 1024);
    await writeFile(
      path,
      peResourceFixture(
        false,
        [
          {
            type: 10,
            name: ">AUTOHOTKEY SCRIPT<",
            language: 1033,
            payload,
          },
        ],
        payload.length + 65536,
      ).bytes,
    );
    const service = createAutoitAutohotkeyService();
    try {
      const result = await service.inspect({
        path,
        max_file_bytes: 128 * 1024 * 1024,
      });
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.normalized_result).toMatchObject({
        verdict: { compiler: "autohotkey" },
        autohotkey_scripts: [
          {
            bytes: payload.length,
            encoding: "utf-8",
            text: null,
            text_omitted: "exceeds-evidence-size",
          },
        ],
      });
    } finally {
      await service.close();
    }
  });

  it("returns typed resource and cancellation failures", async () => {
    const root = await createTestTempDirectory("rea-autoit-ahk-budget-");
    const path = join(root, "tool.exe");
    await writeFile(path, peResourceFixture().bytes);
    const service = createAutoitAutohotkeyService();
    try {
      const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
      if (tooSmall.ok) throw new Error("Expected resource budget failure");
      expect(tooSmall.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        limit: {
          parameter: "max_file_bytes",
          maximum: MAX_INSPECT_PE_FILE_BYTES,
        },
      });
      const cancelled = await service.inspect(
        { path },
        { signal: AbortSignal.abort() },
      );
      if (cancelled.ok) throw new Error("Expected cancellation");
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    } finally {
      await service.close();
    }
  });
});
