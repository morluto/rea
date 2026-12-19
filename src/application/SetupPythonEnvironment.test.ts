import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS } from "./SetupTypes.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";

const execution = vi.hoisted(() => ({ run: vi.fn(), find: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: execution.run,
}));
vi.mock("../process/executableSearch.js", async (original) => ({
  ...(await original<typeof import("../process/executableSearch.js")>()),
  findExecutableOnPath: execution.find,
}));
beforeEach(() => {
  execution.run.mockReset();
  execution.find.mockReset();
});
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  resolveUvPythonPath,
  validateSetupPythonExecutable,
} from "./SetupPythonEnvironment.js";

describe("SetupPythonEnvironment", () => {
  it("preserves a selected executable without normalizing its path", () => {
    expect(
      resolveUvPythonPath({ REA_PWNTOOLS_PYTHON: process.execPath }),
    ).toEqual({ ok: true, value: process.execPath });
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
      ).toEqual({ ok: false, error: { kind: "unavailable" } });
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
    ).toEqual({ ok: false, error: { kind: "unavailable" } });
  });
});

it("uses the default deadline and permits a slower successful lookup when raised", () => {
  execution.find.mockReturnValue(process.execPath);
  execution.run.mockImplementation((_path, _args, options) => {
    if (options.timeout < 6_000)
      throw Object.assign(new Error("lookup deadline"), { code: "ETIMEDOUT" });
    return process.execPath + "\n";
  });
  expect(resolveUvPythonPath({}, process.platform)).toEqual({
    ok: false,
    error: {
      kind: "timeout",
      timeoutMs: DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS,
    },
  });
  expect(resolveUvPythonPath({}, process.platform, 8_000)).toEqual({
    ok: true,
    value: process.execPath,
  });
  expect(execution.run).toHaveBeenLastCalledWith(
    process.execPath,
    ["python", "find"],
    expect.objectContaining({ timeout: 8_000, killSignal: "SIGKILL" }),
  );
});

it.each([0, -1, 1.5, MAX_NODE_TIMER_DELAY_MS + 1])(
  "refuses invalid discovery deadline %s before starting discovery",
  (timeoutMs) => {
    expect(resolveUvPythonPath({}, process.platform, timeoutMs)).toEqual({
      ok: false,
      error: { kind: "invalid_timeout" },
    });
    expect(execution.find).not.toHaveBeenCalled();
    expect(execution.run).not.toHaveBeenCalled();
  },
);

it("keeps command failure distinct from a deadline", () => {
  execution.find.mockReturnValue(process.execPath);
  execution.run.mockImplementation(() => {
    throw new Error("uv failed");
  });
  expect(resolveUvPythonPath({})).toEqual({
    ok: false,
    error: { kind: "unavailable" },
  });
});

it("bypasses discovery for an explicit interpreter", () => {
  expect(
    resolveUvPythonPath({ REA_PWNTOOLS_PYTHON: process.execPath }),
  ).toEqual({
    ok: true,
    value: process.execPath,
  });
  expect(execution.find).not.toHaveBeenCalled();
  expect(execution.run).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
  "terminates discovery when its process ignores SIGTERM",
  async () => {
    const { execFileSync } =
      await vi.importActual<typeof import("node:child_process")>(
        "node:child_process",
      );
    execution.find.mockReturnValue(process.execPath);
    let output = "";
    let terminationSignal: string | null | undefined;
    execution.run.mockImplementation((_path, _args, options) => {
      try {
        return execFileSync(
          process.execPath,
          [
            "-e",
            "process.on('SIGTERM',()=>{});process.stdout.write('ready\\n');setTimeout(()=>{process.stdout.write('late\\n');process.exit(0)},2000)",
          ],
          options,
        );
      } catch (cause: unknown) {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "signal" in cause &&
          (typeof cause.signal === "string" || cause.signal === null)
        )
          terminationSignal = cause.signal;
        if (typeof cause === "object" && cause !== null && "stdout" in cause) {
          if (typeof cause.stdout === "string") output = cause.stdout;
          else if (Buffer.isBuffer(cause.stdout))
            output = cause.stdout.toString();
        }
        throw cause;
      }
    });
    expect(resolveUvPythonPath({}, process.platform, 750)).toEqual({
      ok: false,
      error: { kind: "timeout", timeoutMs: 750 },
    });
    expect(output).toContain("ready");
    expect(terminationSignal).toBe("SIGKILL");
  },
);
