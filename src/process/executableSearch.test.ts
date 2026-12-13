import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  findExecutableOnPath,
  posixPathCandidates,
  windowsPathCandidates,
} from "./executableSearch.js";

describe("posixPathCandidates", () => {
  it("searches PATH in order, resolving empty and relative entries against the working directory", () => {
    expect([
      ...posixPathCandidates("tool", "/usr/bin::bin:/opt/./x/../y/", {
        relativeEntries: "resolve",
        workingDirectory: "/work",
      }),
    ]).toEqual([
      { path: "/usr/bin/tool", relativeEntry: false, entry: "/usr/bin" },
      { path: "/work/tool", relativeEntry: true, entry: "" },
      { path: "/work/bin/tool", relativeEntry: true, entry: "bin" },
      // `..` stays for the filesystem to resolve after a symbolic link.
      {
        path: "/opt/x/../y/tool",
        relativeEntry: false,
        entry: "/opt/./x/../y/",
      },
    ]);
  });

  it("leaves out entries that depend on the working directory when asked", () => {
    expect([
      ...posixPathCandidates("tool", ":bin:/usr/bin", {
        relativeEntries: "skip",
      }),
    ]).toEqual([
      { path: "/usr/bin/tool", relativeEntry: false, entry: "/usr/bin" },
    ]);
    // An empty PATH is one empty entry: the working directory.
    expect([
      ...posixPathCandidates("tool", "", { relativeEntries: "skip" }),
    ]).toEqual([]);
    expect([
      ...posixPathCandidates("tool", "", {
        relativeEntries: "resolve",
        workingDirectory: "/work",
      }),
    ]).toEqual([{ path: "/work/tool", relativeEntry: true, entry: "" }]);
  });

  it("resolves no entry after the one the caller stops at", () => {
    // Resolving `.` without a working directory reads this process's
    // directory, which may have been removed; an earlier match must not
    // depend on it.
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ENOENT: uv_cwd");
    });
    try {
      const [first] = posixPathCandidates("java", "/jdk/bin:.", {
        relativeEntries: "resolve",
      });
      expect(first).toEqual({
        path: "/jdk/bin/java",
        relativeEntry: false,
        entry: "/jdk/bin",
      });
      expect(cwd).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
    }
  });

  it("skips relative entries once the working directory is removed and searches later ones", () => {
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ENOENT: uv_cwd");
    });
    try {
      expect([
        ...posixPathCandidates("java", ".::/jdk/bin", {
          relativeEntries: "resolve",
        }),
      ]).toEqual([
        { path: "/jdk/bin/java", relativeEntry: false, entry: "/jdk/bin" },
      ]);
      // A caller that probes against the process's own directory gets the
      // relative entries as written, marked with why they are unresolved.
      expect([
        ...posixPathCandidates("java", "..:/jdk/bin", {
          relativeEntries: "resolve",
          unreadableWorkingDirectory: "as-written",
        }),
      ]).toEqual([
        {
          path: "../java",
          relativeEntry: true,
          entry: "..",
          unresolved: { cause: expect.any(Error) },
        },
        { path: "/jdk/bin/java", relativeEntry: false, entry: "/jdk/bin" },
      ]);
      const windows = windowsPathCandidates("java", {
        PATH: "bin;C:\\jdk\\bin",
        PATHEXT: ".EXE",
      });
      if (!windows.ok) throw new Error(windows.error.extension);
      expect([...windows.value]).toEqual([
        { path: "C:\\jdk\\bin\\java.EXE", relativeEntry: false },
      ]);
    } finally {
      cwd.mockRestore();
    }
  });

  it("tries every name in an entry before the next entry", () => {
    expect([
      ...posixPathCandidates(["ghidra", "ghidraRun"], "/a:/b", {
        relativeEntries: "skip",
      }),
    ]).toEqual([
      { path: "/a/ghidra", relativeEntry: false, entry: "/a" },
      { path: "/a/ghidraRun", relativeEntry: false, entry: "/a" },
      { path: "/b/ghidra", relativeEntry: false, entry: "/b" },
      { path: "/b/ghidraRun", relativeEntry: false, entry: "/b" },
    ]);
  });

  it("reads a working-directory reader only when a relative entry is reached", () => {
    const workingDirectory = vi.fn(() => "/work");
    const [first] = posixPathCandidates("tool", "/usr/bin:bin", {
      relativeEntries: "resolve",
      workingDirectory,
    });
    expect(first?.path).toBe("/usr/bin/tool");
    expect(workingDirectory).not.toHaveBeenCalled();
    expect(
      [
        ...posixPathCandidates("tool", "/usr/bin:bin", {
          relativeEntries: "resolve",
          workingDirectory,
        }),
      ].map(({ path }) => path),
    ).toEqual(["/usr/bin/tool", "/work/bin/tool"]);
    expect(workingDirectory).toHaveBeenCalledOnce();
  });
});

describe("windowsPathCandidates", () => {
  const paths = (
    ...input: Parameters<typeof windowsPathCandidates>
  ): readonly string[] => {
    const search = windowsPathCandidates(...input);
    if (!search.ok) throw new Error(search.error.extension);
    return [...search.value].map(({ path }) => path);
  };

  it("searches quoted, relative and case-insensitive PATH entries with image PATHEXT extensions", () => {
    expect(
      paths(
        "rizin",
        {
          Path: '"C:\\Program Files\\a;b";.\\bin;;"";bad"quote',
          PathExt: ".CMD;.EXE;.COM",
        },
        { cwd: "D:\\work" },
      ),
    ).toEqual([
      "C:\\Program Files\\a;b\\rizin.EXE",
      "C:\\Program Files\\a;b\\rizin.COM",
      "D:\\work\\bin\\rizin.EXE",
      "D:\\work\\bin\\rizin.COM",
    ]);
  });

  it("opens a quote only at the start of an entry, so a stray quote cannot hide later entries", () => {
    expect(
      paths(
        ["ghidra.bat"],
        { PATH: 'bad"quote;C:\\ghidra;"C:\\a;b"' },
        { allowBatch: true, cwd: "C:\\" },
      ),
    ).toEqual(["C:\\ghidra\\ghidra.bat", "C:\\a;b\\ghidra.bat"]);
  });

  it("includes batch launchers only when the caller can start them through cmd.exe", () => {
    const environment = { PATH: "C:\\tools", PATHEXT: ".BAT;.EXE" };
    expect(paths("apktool", environment, { cwd: "C:\\" })).toEqual([
      "C:\\tools\\apktool.EXE",
    ]);
    expect(
      paths("apktool", environment, { cwd: "C:\\", allowBatch: true }),
    ).toEqual(["C:\\tools\\apktool.BAT", "C:\\tools\\apktool.EXE"]);
    expect(paths("npm.cmd", environment, { cwd: "C:\\" })).toEqual([]);
  });

  it("excludes non-image, non-batch PATHEXT extensions even when allowBatch is true", () => {
    const environment = {
      PATH: "C:\\tools",
      PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.MSC;.PY",
    };
    expect(
      paths("apktool", environment, { cwd: "C:\\", allowBatch: true }),
    ).toEqual([
      "C:\\tools\\apktool.COM",
      "C:\\tools\\apktool.EXE",
      "C:\\tools\\apktool.BAT",
      "C:\\tools\\apktool.CMD",
    ]);
    expect(
      paths("script.vbs", environment, { cwd: "C:\\", allowBatch: true }),
    ).toEqual([]);
    expect(
      paths("apktool.", environment, { cwd: "C:\\", allowBatch: true }),
    ).toEqual([]);
  });

  it("appends PATHEXT when a command's dot is part of its name, as Windows does", () => {
    const environment = { PATH: "C:\\Python", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(paths("python3.12", environment, { cwd: "C:\\" })).toEqual([
      "C:\\Python\\python3.12.COM",
      "C:\\Python\\python3.12.EXE",
    ]);
    expect(paths("python3.12.exe", environment, { cwd: "C:\\" })).toEqual([
      "C:\\Python\\python3.12.exe",
    ]);
    // An image extension stays explicit even when PATHEXT omits it.
    expect(
      paths("tool.com", { PATH: "C:\\bin", PATHEXT: ".EXE" }, { cwd: "C:\\" }),
    ).toEqual(["C:\\bin\\tool.com"]);
    // Appending PATHEXT validates it, as for a command without a dot.
    expect(
      windowsPathCandidates("pip3.12", {
        PATH: "C:\\bin",
        PATHEXT: ".EXE;C:\\bad",
      }),
    ).toEqual({
      ok: false,
      error: { kind: "invalid_extension", extension: "C:\\bad" },
    });
  });

  it("uses the selected working drive for a root-relative command", () => {
    expect(
      paths("\\bin\\tool", { PATHEXT: ".EXE" }, { cwd: "Z:\\work" }),
    ).toEqual(["Z:\\bin\\tool.EXE"]);
    // A UNC working directory roots it at the share, as Win32 does.
    expect(
      paths(
        "\\bin\\tool",
        { PATHEXT: ".EXE" },
        { cwd: "\\\\server\\share\\work" },
      ),
    ).toEqual(["\\\\server\\share\\bin\\tool.EXE"]);
  });

  it("marks a PATH entry without a drive as relative to the working drive", () => {
    const search = windowsPathCandidates(
      "tool.exe",
      { PATH: "\\bin;D:\\tools" },
      { cwd: "Z:\\work" },
    );
    if (!search.ok) throw new Error(search.error.extension);
    expect([...search.value]).toEqual([
      { path: "Z:\\bin\\tool.exe", relativeEntry: true },
      { path: "D:\\tools\\tool.exe", relativeEntry: false },
    ]);
  });

  it("tries every launcher name in an entry before the next entry", () => {
    expect(
      paths(
        ["ghidra.bat", "ghidra.exe"],
        { PATH: "C:\\a;C:\\b" },
        { allowBatch: true, cwd: "C:\\" },
      ),
    ).toEqual([
      "C:\\a\\ghidra.bat",
      "C:\\a\\ghidra.exe",
      "C:\\b\\ghidra.bat",
      "C:\\b\\ghidra.exe",
    ]);
  });

  it("fails a search that would append an invalid PATHEXT entry, but not one with a named extension", () => {
    const environment = { PATH: "C:\\jdk\\bin", PATHEXT: ".EXE;C:\\bad" };
    expect(windowsPathCandidates("java", environment)).toEqual({
      ok: false,
      error: { kind: "invalid_extension", extension: "C:\\bad" },
    });
    expect(paths("java.exe", environment, { cwd: "C:\\" })).toEqual([
      "C:\\jdk\\bin\\java.exe",
    ]);
  });
});

describe("findExecutableOnPath", () => {
  it("returns the first executable file on PATH and skips directories and relative entries", async () => {
    const root = await createTestTempDirectory("rea-find-executable-");
    const windows = process.platform === "win32";
    const name = windows ? "tool.exe" : "tool";
    const shadow = join(root, "shadow");
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(join(shadow, name), { recursive: true });
    await mkdir(first);
    await mkdir(second);
    for (const directory of [first, second]) {
      await writeFile(join(directory, name), "");
      await chmod(join(directory, name), 0o755);
    }
    const delimiter = windows ? ";" : ":";
    const environment = {
      PATH: ["relative", shadow, first, second].join(delimiter),
      // Windows spells the candidate with the listed extension.
      PATHEXT: ".exe",
    };

    expect(findExecutableOnPath("tool", environment, process.platform)).toBe(
      join(first, name),
    );
    expect(
      findExecutableOnPath("missing", environment, process.platform),
    ).toBeUndefined();
  });

  it("finds nothing when Windows PATHEXT is invalid", () => {
    expect(
      findExecutableOnPath(
        "tool",
        { PATH: "C:\\tools", PATHEXT: "EXE" },
        "win32",
      ),
    ).toBeUndefined();
  });
});
