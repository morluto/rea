import { createHash } from "node:crypto";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { createWindowsMinidumpService } from "../../../src/composition/binaryDiagnostics/windowsMinidump.js";
import { windowsMinidumpFixture } from "../../../src/native/minidump/WindowsMinidump.fixture.js";
import * as minidumpParser from "../../../src/native/minidump/WindowsMinidumpParser.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("Windows minidump stable filesystem boundary", () => {
  it("inspects a recorded file and binds Evidence to its digest", async () => {
    const root = await createTestTempDirectory("rea-minidump-files-");
    const path = join(root, "crash.dmp");
    await writeFile(path, windowsMinidumpFixture().bytes);
    const service = createWindowsMinidumpService();
    const result = await service.inspect({ path });
    await service.close();
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      artifact: { path },
      format: "windows-minidump",
      coverage: { status: "complete" },
    });
  });

  it("reports non-file selections as input errors", async () => {
    const root = await createTestTempDirectory("rea-minidump-invalid-");
    const path = join(root, "crash.dmp");
    const alias = join(root, "alias.dmp");
    const { bytes } = windowsMinidumpFixture();
    await writeFile(path, bytes);
    await symlink(path, alias);
    const service = createWindowsMinidumpService();
    for (const [candidate, reason] of [
      [root, "invalid_format"],
      [alias, "invalid_format"],
      [join(root, "missing.dmp"), "invalid_value"],
    ] as const) {
      const result = await service.inspect({ path: candidate });
      if (result.ok) throw new Error("Expected acquisition failure");
      expect(result.error).toMatchObject({
        _tag: "AnalysisInputError",
        operation: "inspect_windows_minidump",
        issues: [{ path: ["path"], reason }],
      });
    }
  });

  it("retains the read artifact identity when parsing fails", async () => {
    const root = await createTestTempDirectory("rea-minidump-truncated-");
    const path = join(root, "truncated.dmp");
    const bytes = windowsMinidumpFixture().bytes.subarray(0, 200);
    await writeFile(path, bytes);
    const service = closedAfterTest(createWindowsMinidumpService());
    const result = await service.inspect({ path });
    if (result.ok) throw new Error("Expected a truncated minidump failure");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "truncated", format: "windows-minidump" },
      partialObservation: {
        kind: "file-snapshot-hash",
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
    });
  });

  it("classifies cancellation after the file read and retains the observed identity", async () => {
    const root = await createTestTempDirectory("rea-minidump-parse-cancel-");
    const path = join(root, "crash.dmp");
    const { bytes } = windowsMinidumpFixture();
    await writeFile(path, bytes);
    const service = createWindowsMinidumpService();
    const controller = new AbortController();
    const reason = new Error("cancel at the minidump parser");
    const original = minidumpParser.parseWindowsMinidump;
    const parsing = vi
      .spyOn(minidumpParser, "parseWindowsMinidump")
      .mockImplementationOnce((...args) => {
        controller.abort(reason);
        return original(...args);
      });
    try {
      const result = await service.inspect(
        { path },
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected cancellation");
      expect(parsing).toHaveBeenCalledOnce();
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        partialObservation: {
          kind: "file-snapshot-hash",
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
      });
    } finally {
      parsing.mockRestore();
      await service.close();
    }
  });

  it("returns typed budget and cancellation failures", async () => {
    const root = await createTestTempDirectory("rea-minidump-budget-");
    const path = join(root, "crash.dmp");
    await writeFile(path, windowsMinidumpFixture().bytes);
    const service = createWindowsMinidumpService();
    for (const [input, resource, setting] of [
      [{ path, max_file_bytes: 64 }, "file-size", "max_file_bytes"],
      [{ path, max_entries: 2 }, "capacity", "max_entries"],
      [{ path, max_name_bytes: 2 }, "memory", "max_name_bytes"],
    ] as const) {
      const result = await service.inspect(input);
      if (result.ok) throw new Error("Expected budget failure");
      expect(result.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        resource,
        limit: expect.objectContaining({ parameter: setting }),
      });
    }
    const result = await service.inspect(
      { path },
      { signal: AbortSignal.abort() },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
  });
});
