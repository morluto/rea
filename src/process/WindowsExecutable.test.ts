import { beforeEach, expect, it, vi } from "vitest";

import { findWindowsExecutable } from "./WindowsExecutable.js";

const lookup = vi.hoisted(() => ({
  stat: vi.fn(),
  lstat: vi.fn(),
  readlink: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  stat: lookup.stat,
  lstat: lookup.lstat,
  readlink: lookup.readlink,
}));
beforeEach(() => {
  lookup.stat.mockReset();
  lookup.lstat.mockReset();
  lookup.readlink.mockReset();
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => false });
});
const options = () => ({
  signal: new AbortController().signal,
  cwd: "C:\\project",
});

it("selects an executable in the earlier PATH entry even when another extension ranks first", async () => {
  lookup.stat.mockImplementation(async (path: string) => ({
    isFile: () => ["C:\\tools\\adb.EXE", "D:\\tools\\adb.COM"].includes(path),
  }));
  expect(
    await findWindowsExecutable(
      "adb",
      { Path: "C:\\tools;D:\\tools", PathExt: ".CMD;.COM;.EXE" },
      options(),
    ),
  ).toEqual({ ok: true, value: "C:\\tools\\adb.EXE" });
});

it.each([{}, { PATH: "" }, { PATH: ';"";;' }])(
  "returns a missing result without probing implicit CWD for %j",
  async (environment) => {
    expect(await findWindowsExecutable("adb", environment, options())).toEqual({
      ok: false,
      error: { kind: "missing" },
    });
    expect(lookup.stat).not.toHaveBeenCalled();
  },
);

it("retains the failed candidate and cause rather than selecting a later executable", async () => {
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat
    .mockRejectedValueOnce(cause)
    .mockResolvedValue({ isFile: () => true });
  expect(
    await findWindowsExecutable(
      "adb",
      { PATH: "C:\\tools;D:\\tools", PATHEXT: ".EXE" },
      options(),
    ),
  ).toEqual({
    ok: false,
    error: {
      kind: "inspection",
      path: "C:\\tools\\adb.EXE",
      code: "EACCES",
      cause,
    },
  });
});

it("skips a Microsoft Store alias and selects a later executable", async () => {
  const alias = "D:\\LocalAppData\\Microsoft\\WindowsApps\\python.EXE";
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat.mockImplementation(async (path: string) => {
    if (path === alias) throw cause;
    return { isFile: () => path === "D:\\Python\\python.EXE" };
  });
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  lookup.readlink.mockResolvedValue(
    "D:\\WindowsApps\\PythonSoftwareFoundation.Python.3.13\\python.exe",
  );
  expect(
    await findWindowsExecutable(
      "python",
      {
        LOCALAPPDATA: "D:\\LocalAppData",
        PATH: "D:\\LocalAppData\\Microsoft\\WindowsApps;D:\\Python",
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({ ok: true, value: "D:\\Python\\python.EXE" });
  expect(lookup.lstat).toHaveBeenCalledWith(alias);
  expect(lookup.readlink).toHaveBeenCalledWith(alias);
});

it("retains a Microsoft Store alias when it is the only match", async () => {
  const alias =
    "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.EXE";
  const target =
    "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell\\pwsh.exe";
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat.mockRejectedValue(cause);
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  lookup.readlink.mockResolvedValue(target);
  expect(
    await findWindowsExecutable(
      "pwsh",
      {
        PATH: "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps",
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({
    ok: false,
    error: { kind: "store_alias", path: alias, target, cause },
  });
});

it("retains an access denial for an ordinary link into WindowsApps", async () => {
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat
    .mockRejectedValueOnce(cause)
    .mockResolvedValue({ isFile: () => true });
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  lookup.readlink.mockResolvedValue("D:\\WindowsApps\\Restricted\\python.exe");
  expect(
    await findWindowsExecutable(
      "python",
      {
        LOCALAPPDATA: "C:\\Users\\saim\\AppData\\Local",
        PATH: "C:\\tools;D:\\Python",
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({
    ok: false,
    error: {
      kind: "inspection",
      path: "C:\\tools\\python.EXE",
      code: "EACCES",
      cause,
    },
  });
  expect(lookup.stat).toHaveBeenCalledOnce();
});

it("skips a link to a Microsoft Store alias and selects a later executable", async () => {
  const alias =
    "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat.mockImplementation(async (path: string) => {
    if (path === "C:\\tools\\python.EXE") throw cause;
    return { isFile: () => path === "D:\\Python\\python.EXE" };
  });
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  lookup.readlink.mockResolvedValue(alias);
  expect(
    await findWindowsExecutable(
      "python",
      {
        LOCALAPPDATA: "C:\\Users\\saim\\AppData\\Local",
        PATH: "C:\\tools;D:\\Python",
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({ ok: true, value: "D:\\Python\\python.EXE" });
});

it("retains a permission denial without checking for a Store alias", async () => {
  const alias =
    "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps\\python.EXE";
  const cause = Object.assign(new Error("denied"), { code: "EPERM" });
  lookup.stat.mockRejectedValue(cause);
  expect(
    await findWindowsExecutable(
      "python",
      {
        LOCALAPPDATA: "C:\\Users\\saim\\AppData\\Local",
        PATH: "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps",
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({
    ok: false,
    error: { kind: "inspection", path: alias, code: "EPERM", cause },
  });
  expect(lookup.lstat).not.toHaveBeenCalled();
  expect(lookup.readlink).not.toHaveBeenCalled();
});

it("retains an access denial when an alias-directory link leaves WindowsApps", async () => {
  const alias =
    "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps\\adb.EXE";
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat
    .mockRejectedValueOnce(cause)
    .mockResolvedValue({ isFile: () => true });
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  lookup.readlink.mockResolvedValue("C:\\tools\\real\\adb.exe");
  expect(
    await findWindowsExecutable(
      "adb",
      {
        LOCALAPPDATA: "C:\\Users\\saim\\AppData\\Local",
        PATH: "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps;D:\\tools",
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({
    ok: false,
    error: {
      kind: "inspection",
      path: alias,
      code: "EACCES",
      cause,
    },
  });
});

it("reports interruption while checking a denied candidate", async () => {
  const controller = new AbortController();
  const cause = Object.assign(new Error("denied"), { code: "EACCES" });
  lookup.stat.mockRejectedValue(cause);
  lookup.lstat.mockImplementation(async () => {
    controller.abort();
    return new Promise(() => undefined);
  });
  expect(
    await findWindowsExecutable(
      "python",
      {
        PATH: "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps",
        PATHEXT: ".EXE",
      },
      { signal: controller.signal, cwd: "C:\\project" },
    ),
  ).toEqual({ ok: false, error: { kind: "interrupted" } });
});

it.each([true, false])(
  "uses only the qualified location when the executable is present there: %s",
  async (present) => {
    const qualified = "C:\\project\\.venv\\Scripts\\python.EXE";
    lookup.stat.mockImplementation(async (path: string) => ({
      isFile: () =>
        (present && path === qualified) || path === "C:\\tools\\python.COM",
    }));
    expect(
      await findWindowsExecutable(
        ".venv\\Scripts\\python",
        { PATH: "C:\\tools", PATHEXT: ".COM;.EXE" },
        options(),
      ),
    ).toEqual(
      present
        ? { ok: true, value: qualified }
        : { ok: false, error: { kind: "missing" } },
    );
  },
);

it("allows batch launchers without selecting unsupported PATHEXT interpreters", async () => {
  lookup.stat.mockResolvedValue({ isFile: () => true });
  expect(
    await findWindowsExecutable(
      "codex",
      { PATH: "C:\\tools", PATHEXT: ".PS1;.JS;.CMD;.EXE" },
      { ...options(), allowBatch: true },
    ),
  ).toEqual({ ok: true, value: "C:\\tools\\codex.CMD" });
  expect(lookup.stat).toHaveBeenCalledExactlyOnceWith("C:\\tools\\codex.CMD");
});

it("does not admit an explicitly named script without its interpreter", async () => {
  lookup.stat.mockResolvedValue({ isFile: () => true });
  expect(
    await findWindowsExecutable(
      "codex.ps1",
      { PATH: "C:\\tools", PATHEXT: ".PS1;.CMD" },
      { ...options(), allowBatch: true },
    ),
  ).toEqual({ ok: false, error: { kind: "missing" } });
  expect(lookup.stat).not.toHaveBeenCalled();
});

it("skips non-runnable PATHEXT scripts when allowBatch is true", async () => {
  lookup.stat.mockImplementation(async (path: string) => ({
    isFile: () => ["C:\\scripts\\tool.JS", "D:\\bin\\tool.CMD"].includes(path),
  }));
  expect(
    await findWindowsExecutable(
      "tool",
      {
        PATH: "C:\\scripts;D:\\bin",
        PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.MSC",
      },
      { ...options(), allowBatch: true },
    ),
  ).toEqual({ ok: true, value: "D:\\bin\\tool.CMD" });
  expect(lookup.stat.mock.calls.map(([candidate]) => candidate)).not.toContain(
    "C:\\scripts\\tool.JS",
  );
});
