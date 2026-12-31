import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { createDirectAnalysis } from "../../../src/composition/directAnalysis.js";
import { projectCliAnalysisResult } from "../../../src/cli/projectCliAnalysisResult.js";
import { systemDoctorHost } from "../../../src/application/Doctor.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";

vi.mock("../../../src/platform/HostPlatform.js", () => ({
  HOST_PLATFORM: Object.freeze({ platform: "win32", architecture: "x64" }),
}));

const access = vi.hoisted(() =>
  vi.fn<typeof import("node:fs/promises").access>(),
);
const bundle = vi.hoisted(() => "/c/project/sample.app");
const probed = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    access,
    realpath: async (...args: Parameters<typeof fs.realpath>) =>
      args[0] === win32.resolve(bundle) ? args[0] : fs.realpath(...args),
    stat: async (...args: Parameters<typeof fs.stat>) => {
      const path = String(args[0]);
      if (path !== win32.resolve(bundle)) return fs.stat(...args);
      probed(path);
      throw Object.assign(new Error("missing bundle"), { code: "ENOENT" });
    },
  };
});

const missingTarget = async (input: string, code = "ENOENT") => {
  access
    .mockReset()
    .mockRejectedValue(Object.assign(new Error(code), { code }));
  const result = await parseBinaryTarget(input, { cwd: "D:\\work" });
  if (result.ok) throw new Error("Expected a failed target lookup");
  expect(access).toHaveBeenCalledTimes(1);
  return projectAnalysisError(result.error);
};

it.each([
  [
    "/c/tools/sample file.bin",
    "D:\\c\\tools\\sample file.bin",
    "C:/tools/sample file.bin",
    "ENOENT",
  ],
  ["/mnt/e/app.bin", "D:\\mnt\\e\\app.bin", "E:/app.bin", "ENOTDIR"],
  ["/cygdrive/F/one.dat", "D:\\cygdrive\\F\\one.dat", "F:/one.dat", "ENOENT"],
])(
  "offers the Windows drive spelling of %s without opening a second path",
  async (input, attempted, suggestion, code) => {
    const error = await missingTarget(input, code);
    expect(access.mock.calls[0]?.[0]).toBe(attempted);
    expect(error).toMatchObject({
      code: "target_unavailable",
      details: { path: attempted, reason: expect.stringContaining(code) },
      remediation: { action: expect.stringContaining(suggestion) },
    });
  },
);

it.each([
  ["/c/file.txt", "EACCES"],
  ["/c/file.txt", "EBUSY"],
  ["//c/share/file.txt", "ENOENT"],
  ["/c/dir\\file.txt", "ENOENT"],
  ["C:/file.txt", "ENOENT"],
  ["/config/file.txt", "ENOENT"],
  ["/ſ/file.txt", "ENOENT"],
  ["/mnt/K/file.txt", "ENOENT"],
])("keeps the regular advice for %s and %s", async (input, code) => {
  const error = await missingTarget(input, code);
  const control = await missingTarget("D:/ordinary/sample.bin", code);
  expect(error.code).toBe(control.code);
  expect(error.remediation).toEqual(control.remediation);
});

it.each([
  { input: "F:/missing.bin", attempted: "F:\\missing.bin" },
  {
    input: "//server/share/missing.bin",
    attempted: "\\\\server\\share\\missing.bin",
  },
  {
    input: "F:missing.bin",
    attempted: "F:\\work\\missing.bin",
    directory: "F:\\work",
  },
])(
  "doctor checks $input using only the required working directory",
  async ({ input, attempted, directory }) => {
    const host = systemDoctorHost();
    access
      .mockReset()
      .mockRejectedValue(
        Object.assign(new Error("missing"), { code: "ENOENT" }),
      );
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      if (directory === undefined)
        throw Object.assign(new Error("working directory removed"), {
          code: "ENOENT",
        });
      return directory;
    });
    try {
      const result = await host.inspectTarget(input);
      expect(result).toMatchObject({
        name: "target",
        ok: false,
        classification: "config_drift",
        detail: input,
        details: { reason: expect.stringContaining("missing") },
      });
      expect(access.mock.calls.map(([path]) => path)).toEqual([attempted]);
    } finally {
      cwd.mockRestore();
      await host.close?.();
    }
  },
);
it("keeps a later read failure distinct when the selected path did resolve", async () => {
  probed.mockClear();
  access.mockReset().mockResolvedValue(undefined);
  const result = await parseBinaryTarget(bundle);
  if (result.ok) throw new Error("Expected a failed stat");
  expect(probed).toHaveBeenCalledExactlyOnceWith(win32.resolve(bundle));
  expect(projectAnalysisError(result.error).remediation.action).not.toContain(
    "C:/project",
  );
});

it("shows the drive correction on the CLI bundle preflight", async () => {
  probed.mockClear();
  const result = await createDirectAnalysis({}).runProviderAnalysis(
    bundle,
    "inspect_keyed_archive",
    { path: "Resources/Archive.plist" },
  );
  expect(probed).toHaveBeenCalledExactlyOnceWith(win32.resolve(bundle));
  expect(projectCliAnalysisResult(result)).toMatchObject({
    code: "target_unavailable",
    details: { path: win32.resolve(bundle) },
    remediation: { action: expect.stringContaining("C:/project/sample.app") },
  });
});
