import { describe, expect, it } from "vitest";

import { downloadInstallFiles } from "./appDownloadInstall.js";
import { parseDesktopEntry } from "./desktopEntry.js";

describe("downloadInstallFiles", () => {
  it("writes a tarball desktop entry whose Name keeps a leading space", () => {
    const files = downloadInstallFiles({
      kind: "tarball",
      desktop_entry: "org.example.Notes",
      url: "https://downloads.example.com/notes-2.0-linux-amd64.tar.xz",
      sha256: "c".repeat(64),
      architecture: "amd64",
      program: "notes-2.0/bin/notes",
      name: " Example Notes",
    });
    const entry = files.find((file) => file.path.endsWith(".desktop"))?.content;
    expect(entry).toBeDefined();

    const parsed = parseDesktopEntry(entry ?? "");
    expect(parsed.ok && parsed.value.name).toBe(" Example Notes");
  });
});
