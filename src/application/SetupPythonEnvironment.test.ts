import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  resolveUvPythonPath,
  validateSetupPythonExecutable,
} from "./SetupPythonEnvironment.js";

describe("SetupPythonEnvironment", () => {
  it("preserves a selected executable without normalizing its path", () => {
    expect(resolveUvPythonPath({ REA_PWNTOOLS_PYTHON: process.execPath })).toBe(
      process.execPath,
    );
  });

  it("refuses unavailable or relative selections instead of silently choosing another", async () => {
    const root = await createTestTempDirectory("rea-setup-python-");
    for (const path of [
      "relative/python",
      join(root, "missing-python"),
      root,
    ]) {
      expect(
        resolveUvPythonPath({ REA_PWNTOOLS_PYTHON: path, PATH: "" }),
      ).toBeUndefined();
    }
    expect(validateSetupPythonExecutable("relative/python")).toEqual({
      ok: false,
      error: { reason: "invalid_path" },
    });
  });

  it("requires an executable regular file on this host", async () => {
    const root = await createTestTempDirectory("rea-setup-python-file-");
    const file = join(root, "python");
    await writeFile(file, "fixture", { mode: 0o600 });
    await mkdir(join(root, "directory"));
    if (process.platform !== "win32") {
      expect(validateSetupPythonExecutable(file)).toEqual({
        ok: false,
        error: { reason: "unavailable" },
      });
      expect(validateSetupPythonExecutable(process.execPath)).toEqual({
        ok: true,
        value: undefined,
      });
    }
    expect(validateSetupPythonExecutable(join(root, "directory"))).toEqual({
      ok: false,
      error: { reason: "unavailable" },
    });
  });

  it("returns undefined when uv is not in PATH or fallbacks", () => {
    expect(
      resolveUvPythonPath({
        PATH: "",
        Path: "",
        USERPROFILE: "C:\\NonExistentDirectory",
        HOME: "/nonexistent",
        APPDATA: "C:\\NonExistentDirectory",
      }),
    ).toBeUndefined();
  });
});
