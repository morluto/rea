import { win32 } from "node:path";

import { describe, expect, it } from "vitest";

import {
  selectProviderCommand,
  type ProviderCommandIdentity,
} from "../../src/composition/selectProviderCommand.js";

const IDENTITY: ProviderCommandIdentity = {
  providerId: "capa",
  operation: "inspect_capa_matches",
  setting: "REA_CAPA_COMMAND",
  defaultCommand: "capa",
  remediation: "Install capa or set REA_CAPA_COMMAND.",
};

const windowsLookup = (files: readonly string[]) => {
  const existing = new Set(
    files.map((path) => win32.normalize(path).toLowerCase()),
  );
  return {
    cwd: "C:\\work",
    isFile: (path: string): boolean =>
      existing.has(win32.normalize(path).toLowerCase()),
  };
};

describe("selectProviderCommand on Windows", () => {
  it("refuses a path-qualified command that names no file before any staging", () => {
    const select = selectProviderCommand(
      IDENTITY,
      { REA_CAPA_COMMAND: "C:\\tools\\missing\\capa.exe" },
      "win32",
      windowsLookup([]),
    );
    const result = select();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
    expect(result.error.message).toContain(
      "The capa command C:\\tools\\missing\\capa.exe was not found or is not a file.",
    );
    expect(result.error.userMessage).toContain("REA_CAPA_COMMAND");
  });

  it("refuses a relative command path resolved against the working directory", () => {
    const result = selectProviderCommand(
      IDENTITY,
      { REA_CAPA_COMMAND: ".\\bin\\capa.exe" },
      "win32",
      windowsLookup(["C:\\elsewhere\\bin\\capa.exe"]),
    )();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("C:\\work\\bin\\capa.exe");
  });

  it.each([
    ["an existing path", "C:\\tools\\capa.exe", "C:\\tools\\capa.exe"],
    [
      "a path Windows completes with .exe",
      "C:\\tools\\capa",
      "C:\\tools\\capa.exe",
    ],
    [
      "a path Windows completes with .com",
      "C:\\tools\\capa",
      "C:\\tools\\capa.com",
    ],
    ["a relative path", "bin\\capa.exe", "C:\\work\\bin\\capa.exe"],
    [
      "a relative path without extension",
      "bin\\capa",
      "C:\\work\\bin\\capa.exe",
    ],
  ])(
    "accepts %s and returns the file the launcher starts",
    (_name, command, file) => {
      const result = selectProviderCommand(
        IDENTITY,
        { REA_CAPA_COMMAND: command },
        "win32",
        windowsLookup([file]),
      )();
      // CreateProcessW never appends an extension, so the selection must name
      // the file itself; PATHEXT may spell its extension in another case.
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.toLowerCase()).toBe(file.toLowerCase());
    },
  );

  it("refuses an extensionless path that is only a non-executable file", () => {
    const result = selectProviderCommand(
      IDENTITY,
      { REA_CAPA_COMMAND: "C:\\tools\\capa" },
      "win32",
      windowsLookup(["C:\\tools\\capa", "C:\\tools\\capa.bat"]),
    )();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain(
      "The capa command C:\\tools\\capa was not found or is not a file.",
    );
  });

  it("returns the PATH match with its extension for a bare name", () => {
    const result = selectProviderCommand(
      IDENTITY,
      { PATH: "C:\\tools", PATHEXT: ".COM;.EXE" },
      "win32",
      windowsLookup(["C:\\tools\\capa.exe"]),
    )();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.toLowerCase()).toBe("c:\\tools\\capa.exe");
  });
});
