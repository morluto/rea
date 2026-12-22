import { describe, expect, it, vi } from "vitest";

import type { PackageVerifierCommands } from "../../../scripts/lib/verify-package-commands.mjs";
import {
  extractPackageFiles,
  parseTarListing,
} from "../../../scripts/lib/verify-package-listing.mjs";

const packedBridges = [
  "package/bridge/hopper_bridge.py",
  "package/bridge/cutter/rea_bridge.py",
  "package/bridge/ghidra/ReaGhidraBridge.java",
  "package/bridge/ghidra/ReaGhidraBundleActivator.java",
];

const listing = (lineEnding: string) =>
  ["package/package.json", ...packedBridges, "package/skills/rea/SKILL.md"]
    .map((member) => `${member}${lineEnding}`)
    .join("");

describe("packed tar listing", () => {
  it("keeps exact member identities when Windows tar emits CRLF", () => {
    const packedFiles = parseTarListing(listing("\r\n"));
    for (const path of packedBridges) expect(packedFiles).toContain(path);
    expect(packedFiles.some((member) => member.includes("\r"))).toBe(false);
  });

  it("keeps exact member identities on POSIX listings", () => {
    const packedFiles = parseTarListing(listing("\n"));
    for (const path of packedBridges) expect(packedFiles).toContain(path);
  });

  it("drops the empty member left by the trailing line ending", () => {
    expect(parseTarListing(listing("\r\n"))).toHaveLength(6);
    expect(parseTarListing(listing("\n"))).toHaveLength(6);
    expect(parseTarListing("")).toEqual([]);
  });

  it("preserves member strings beyond the line ending", () => {
    expect(parseTarListing("package/a b/c d.py\r\npackage/e.py\r\n")).toEqual([
      "package/a b/c d.py",
      "package/e.py",
    ]);
  });

  it("keeps a literal CR at the end of a filename in an LF listing", () => {
    expect(parseTarListing("package/a\r\npackage/b\n")).toEqual([
      "package/a\r",
      "package/b",
    ]);
  });
});

describe("full Linux package extraction", () => {
  const extract = (exec: PackageVerifierCommands["exec"]) =>
    extractPackageFiles({
      commands: { exec },
      tarball: "plugin.tgz",
      extractionRoot: "plugin",
      extractPlugin: true,
      platform: "linux",
    });
  const extraction = ["tar", ["-xzvf", "plugin.tgz", "-C", "plugin"]];
  const member = "package/with space.js";

  it("uses the extraction listing without reading the archive again", async () => {
    const exec = vi.fn(async () => ({ stdout: member + "\n", stderr: "" }));
    expect(await extract(exec)).toEqual([member]);
    expect(exec.mock.calls).toEqual([extraction]);
  });

  it("lists without extracting again when verbose output goes to stderr", async () => {
    const exec = vi
      .fn<PackageVerifierCommands["exec"]>()
      .mockResolvedValueOnce({ stdout: "", stderr: "x " + member + "\n" })
      .mockResolvedValueOnce({ stdout: member + "\n", stderr: "" });
    expect(await extract(exec)).toEqual([member]);
    expect(exec.mock.calls).toEqual([
      extraction,
      ["tar", ["-tf", "plugin.tgz"]],
    ]);
  });

  it("propagates extraction failure without falling back to listing", async () => {
    const failure = new Error("truncated archive");
    const exec = vi
      .fn<PackageVerifierCommands["exec"]>()
      .mockRejectedValue(failure);
    await expect(extract(exec)).rejects.toBe(failure);
    expect(exec.mock.calls).toEqual([extraction]);
  });
});
