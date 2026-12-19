import { describe, expect, it } from "vitest";
import { hostExecutableMarking } from "./hostExecutableMarking.js";

const file = (mode: number) => ({
  mode,
  isFile: () => true,
  isSymbolicLink: () => false,
});
const directory = (mode: number) => ({
  mode,
  isFile: () => false,
  isSymbolicLink: () => false,
});
describe("hostExecutableMarking", () => {
  it("marks Windows launchable files by extension because NTFS has no execute bit", () => {
    for (const path of [
      "C:\\scratch\\SETUP.EXE",
      "run.Cmd",
      "build.bat",
      "legacy.com",
    ])
      expect(hostExecutableMarking(path, file(0o666), "win32")).toBe(true);
    expect(hostExecutableMarking("readonly.exe", file(0o444), "win32")).toBe(
      true,
    );
    expect(
      hostExecutableMarking(
        "C:\\scratch\\tools.exe",
        directory(0o666),
        "win32",
      ),
    ).toBe(false);
  });

  it("does not treat other Windows filenames as executable even with execute bits", () => {
    for (const path of ["library.dll", "README", "archive.exe.bak"])
      expect(hostExecutableMarking(path, file(0o777), "win32")).toBe(false);
  });

  it("keeps POSIX permission bits authoritative regardless of extension", () => {
    expect(hostExecutableMarking("/scratch/tool", file(0o755), "linux")).toBe(
      true,
    );
    expect(
      hostExecutableMarking("/scratch/whoami.exe", file(0o644), "darwin"),
    ).toBe(false);
  });

  it("never marks a POSIX directory or symlink executable from its mode bits", () => {
    const symlink = {
      mode: 0o120777,
      isFile: () => false,
      isSymbolicLink: () => true,
    };
    for (const platform of ["linux", "darwin"] as const) {
      expect(
        hostExecutableMarking("/scratch/app", directory(0o755), platform),
      ).toBe(false);
      expect(
        hostExecutableMarking(
          "/scratch/app",
          { ...directory(0o755), mode: 0o40755n },
          platform,
        ),
      ).toBe(false);
      expect(hostExecutableMarking("/scratch/link", symlink, platform)).toBe(
        false,
      );
    }
  });
});
