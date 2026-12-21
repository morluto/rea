import { describe, expect, it } from "vitest";

import {
  artifactNameForClassification,
  namedArtifactFormat,
} from "./artifactNameSelection.js";

describe("artifactNameSelection", () => {
  it("recognizes named root artifact formats case-insensitively", () => {
    expect(namedArtifactFormat("app.asar")).toBe("asar");
    expect(namedArtifactFormat("Info.PLIST")).toBe("plist");
    expect(namedArtifactFormat("bundle.js.map")).toBe("source-map");
    expect(namedArtifactFormat("index.js")).toBe("javascript");
    expect(namedArtifactFormat("module.MJS")).toBe("javascript");
    expect(namedArtifactFormat("worker.cjs")).toBe("javascript");
  });

  it("returns undefined for unrecognized extensions", () => {
    expect(namedArtifactFormat("archive.bin")).toBeUndefined();
    expect(namedArtifactFormat("notes.txt")).toBeUndefined();
    expect(namedArtifactFormat("")).toBeUndefined();
  });

  it("prefers recognized selectedPath names for classification", () => {
    expect(artifactNameForClassification("app.asar", "blob.bin")).toBe(
      "app.asar",
    );
    expect(artifactNameForClassification("sample.apk", "blob.bin")).toBe(
      "sample.apk",
    );
    expect(artifactNameForClassification("Bundle.APP", "blob.bin")).toBe(
      "Bundle.APP",
    );
    expect(artifactNameForClassification("installer.pkg", "blob.bin")).toBe(
      "installer.pkg",
    );
    expect(artifactNameForClassification("disk.DMG", "blob.bin")).toBe(
      "disk.DMG",
    );
    expect(artifactNameForClassification("firmware.MBN", "blob.bin")).toBe(
      "firmware.MBN",
    );
  });

  it("uses the selected .nes name when the whole file matches a cut signature", () => {
    const prefix = Buffer.from("NES");
    expect(
      artifactNameForClassification("alias.NES", "payload", {
        prefix,
        fileSize: prefix.length,
      }),
    ).toBe("alias.NES");
    expect(
      artifactNameForClassification("alias.NES", "payload.apk", {
        prefix,
        fileSize: 16,
      }),
    ).toBe("payload.apk");
    expect(
      artifactNameForClassification("alias.NES", "payload.apk", {
        prefix: Buffer.from("PK"),
        fileSize: 2,
      }),
    ).toBe("payload.apk");
  });

  it("falls back to canonicalPath when selectedPath has no recognized format suffix", () => {
    expect(artifactNameForClassification("alias.tmp", "payload.asar")).toBe(
      "payload.asar",
    );
    expect(artifactNameForClassification("download", "app.ipa")).toBe(
      "app.ipa",
    );
  });
});
