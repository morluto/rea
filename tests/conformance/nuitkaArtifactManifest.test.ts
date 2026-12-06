/** Unit tests for the Nuitka verification lane's manifest selector. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { collectFromManifest } from "../../scripts/lib/nuitka-artifact-manifest.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

describe("nuitka artifact manifest selection", () => {
  it("returns an empty list for a valid manifest with no selected artifacts", async () => {
    const root = await createTestTempDirectory("rea-nuitka-manifest-");
    // An older product in the directory must not be selected when the
    // manifest for this run recorded no successful artifact.
    writeFileSync(join(root, "old-onefile.bin"), "old");
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({ records: [{ variant: "onefile", skipped: "failed" }] }),
    );

    expect(collectFromManifest(root)).toEqual([]);
  });

  it("returns the manifest's existing artifact paths", async () => {
    const root = await createTestTempDirectory("rea-nuitka-manifest-");
    const artifact = join(root, "hello.bin");
    writeFileSync(artifact, "binary");
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({ records: [{ artifact: { path: artifact } }] }),
    );

    expect(collectFromManifest(root)).toEqual([artifact]);
  });

  it("keeps directory discovery when the manifest is missing", async () => {
    const root = await createTestTempDirectory("rea-nuitka-manifest-");

    expect(collectFromManifest(root)).toBeUndefined();
  });

  it("falls back to directory discovery when every recorded path has moved", async () => {
    const root = await createTestTempDirectory("rea-nuitka-manifest-");
    // The manifest records where the samples were generated; a copied tree
    // no longer matches those absolute paths.
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        records: [
          { artifact: { path: "/nonexistent/nuitka-verify/hello.bin" } },
        ],
      }),
    );

    expect(collectFromManifest(root)).toBeUndefined();
  });

  it("resolves the Windows harness's relative artifact paths", async () => {
    const root = await createTestTempDirectory("rea-nuitka-manifest-");
    writeFileSync(join(root, "hello.exe"), "binary");
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({ artifacts: [{ kind: "onefile", path: "hello.exe" }] }),
    );

    expect(collectFromManifest(root)).toEqual([join(root, "hello.exe")]);
  });

  it("keeps directory discovery when the manifest parses to a non-object", async () => {
    const root = await createTestTempDirectory("rea-nuitka-manifest-");
    for (const body of ["null", "42", '"text"', "[1,2]"]) {
      writeFileSync(join(root, "manifest.json"), body);

      // Reading fields off a null or scalar manifest would throw past the
      // caller and skip every later sample root.
      expect(collectFromManifest(root)).toBeUndefined();
    }
  });
});
