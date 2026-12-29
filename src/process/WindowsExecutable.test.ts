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

const local = "C:\\Users\\saim\\AppData\\Local";
const aliases = local + "\\Microsoft\\WindowsApps";
const denied = () => Object.assign(new Error("denied"), { code: "EACCES" });

it.each([
  ["regular file", "C:\\tools", undefined],
  [
    "ordinary link into WindowsApps",
    "C:\\tools",
    "D:\\WindowsApps\\Restricted\\python.exe",
  ],
  ["link out of the alias directory", aliases, "C:\\tools\\real\\python.exe"],
] as const)(
  "stops on access denial for %s",
  async (_kind, directory, target) => {
    const cause = denied();
    lookup.stat
      .mockRejectedValueOnce(cause)
      .mockResolvedValue({ isFile: () => true });
    if (target !== undefined) {
      lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      lookup.readlink.mockResolvedValue(target);
    }
    const result = await findWindowsExecutable(
      "python",
      { LOCALAPPDATA: local, PATH: directory + ";D:\\Python", PATHEXT: ".EXE" },
      options(),
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "inspection",
        path: directory + "\\python.EXE",
        code: "EACCES",
        cause,
      },
    });
    expect(lookup.stat).toHaveBeenCalledOnce();
  },
);

it.each([
  [
    "D:\\LocalAppData",
    "D:\\LocalAppData\\Microsoft\\WindowsApps",
    "D:\\WindowsApps\\PythonSoftwareFoundation.Python.3.13\\python.exe",
  ],
  [local, "C:\\tools", aliases + "\\python.exe"],
])(
  "continues past the Store alias from %s in %s",
  async (root, directory, target) => {
    const candidate = directory + "\\python.EXE";
    lookup.stat.mockImplementation(async (path: string) => {
      if (path === candidate) throw denied();
      return { isFile: () => path === "D:\\Python\\python.EXE" };
    });
    lookup.lstat.mockImplementation(async (path: string) => ({
      isSymbolicLink: () => path === candidate,
    }));
    lookup.readlink.mockImplementation(async (path: string) =>
      path === candidate ? target : undefined,
    );
    expect(
      await findWindowsExecutable(
        "python",
        {
          LOCALAPPDATA: root,
          PATH: directory + ";D:\\Python",
          PATHEXT: ".EXE",
        },
        options(),
      ),
    ).toEqual({ ok: true, value: "D:\\Python\\python.EXE" });
  },
);

it("retains a Microsoft Store alias when it is the only match", async () => {
  const alias =
    "C:\\Users\\saim\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.EXE";
  const target =
    "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell\\pwsh.exe";
  const cause = denied();
  lookup.stat.mockRejectedValue(cause);
  lookup.lstat.mockResolvedValue({ isSymbolicLink: () => true });
  lookup.readlink.mockResolvedValue(target);
  expect(
    await findWindowsExecutable(
      "pwsh",
      {
        PATH: aliases,
        PATHEXT: ".EXE",
      },
      options(),
    ),
  ).toEqual({
    ok: false,
    error: { kind: "store_alias", path: alias, target, cause },
  });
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
        LOCALAPPDATA: local,
        PATH: aliases,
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

it("reports interruption while checking a denied candidate", async () => {
  const controller = new AbortController();
  const cause = denied();
  lookup.stat.mockRejectedValue(cause);
  lookup.lstat.mockImplementation(async () => {
    controller.abort();
    return new Promise(() => undefined);
  });
  expect(
    await findWindowsExecutable(
      "python",
      {
        PATH: aliases,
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
