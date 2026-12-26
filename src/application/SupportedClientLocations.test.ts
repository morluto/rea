import { describe, expect, it } from "vitest";

import { ok } from "../domain/result.js";
import {
  geminiSettings,
  junieLocation,
  mcporterLocation,
  ompAgentDirectory,
  openCodeConfigurationPaths,
  openCodeSystemConfigPaths,
  piAgentDirectory,
  vibeLocation,
  zedLocation,
} from "./SupportedClientLocations.js";

describe("SupportedClientLocations cross-platform path resolution", () => {
  it("resolves geminiSettings paths with the target platform rules", () => {
    expect(
      geminiSettings({ home: "C:\\Users\\a", platform: "win32", env: {} }),
    ).toMatchObject({
      systemPath: "C:\\ProgramData\\gemini-cli\\settings.json",
      defaultsPath: "C:\\ProgramData\\gemini-cli\\system-defaults.json",
      trustedFoldersPath: "C:\\Users\\a\\.gemini\\trustedFolders.json",
      platform: "win32",
    });

    expect(
      geminiSettings({ home: "/home/a", platform: "linux", env: {} }),
    ).toMatchObject({
      systemPath: "/etc/gemini-cli/settings.json",
      defaultsPath: "/etc/gemini-cli/system-defaults.json",
      trustedFoldersPath: "/home/a/.gemini/trustedFolders.json",
      platform: "linux",
    });

    expect(
      geminiSettings({ home: "/Users/a", platform: "darwin", env: {} }),
    ).toMatchObject({
      systemPath: "/Library/Application Support/GeminiCli/settings.json",
      defaultsPath:
        "/Library/Application Support/GeminiCli/system-defaults.json",
      trustedFoldersPath: "/Users/a/.gemini/trustedFolders.json",
      platform: "darwin",
    });
  });

  it("resolves OpenCode system and user paths with the target platform rules", () => {
    expect(
      openCodeSystemConfigPaths({
        home: "C:\\Users\\a",
        platform: "win32",
        env: {},
      }),
    ).toEqual([
      "C:\\ProgramData\\opencode\\opencode.json",
      "C:\\ProgramData\\opencode\\opencode.jsonc",
    ]);

    expect(
      openCodeConfigurationPaths({
        home: "C:\\Users\\a",
        platform: "win32",
        env: {},
      }),
    ).toEqual([
      "C:\\Users\\a\\.config\\opencode\\config.json",
      "C:\\Users\\a\\.config\\opencode\\opencode.json",
      "C:\\Users\\a\\.config\\opencode\\opencode.jsonc",
    ]);

    expect(
      openCodeSystemConfigPaths({
        home: "/home/a",
        platform: "linux",
        env: {},
      }),
    ).toEqual(["/etc/opencode/opencode.json", "/etc/opencode/opencode.jsonc"]);

    expect(
      openCodeConfigurationPaths({
        home: "/home/a",
        platform: "linux",
        env: {},
      }),
    ).toEqual([
      "/home/a/.config/opencode/config.json",
      "/home/a/.config/opencode/opencode.json",
      "/home/a/.config/opencode/opencode.jsonc",
    ]);
  });

  it("resolves OMP, Pi, Zed, Vibe, MCPorter, and Junie paths for the selected platform", () => {
    expect(
      ompAgentDirectory({ home: "/home/a", platform: "linux", env: {} }),
    ).toEqual(ok("/home/a/.omp/agent"));
    expect(
      ompAgentDirectory({ home: "C:\\Users\\a", platform: "win32", env: {} }),
    ).toEqual(ok("C:\\Users\\a\\.omp\\agent"));
    expect(
      ompAgentDirectory({
        home: "/home/a",
        platform: "linux",
        env: { PI_CODING_AGENT_DIR: "/custom/agent" },
      }),
    ).toEqual(ok("/custom/agent"));
    expect(
      ompAgentDirectory({
        home: "C:\\Users\\a",
        platform: "win32",
        env: { PI_CODING_AGENT_DIR: "C:\\custom\\agent" },
      }),
    ).toEqual(ok("C:\\custom\\agent"));

    expect(
      piAgentDirectory({ home: "/home/a", platform: "linux", env: {} }),
    ).toBe("/home/a/.pi/agent");
    expect(
      piAgentDirectory({ home: "C:\\Users\\a", platform: "win32", env: {} }),
    ).toBe("C:\\Users\\a\\.pi\\agent");

    expect(
      zedLocation({ home: "/Users/a", platform: "darwin", env: {} }),
    ).toEqual(
      ok({
        configPath: "/Users/a/.config/zed/settings.json",
        markerPath: "/Users/a/.config/zed",
      }),
    );
    expect(
      zedLocation({
        home: "/home/a",
        platform: "linux",
        env: { FLATPAK_XDG_CONFIG_HOME: "/flatpak/cfg" },
      }),
    ).toEqual(
      ok({
        configPath: "/flatpak/cfg/zed/settings.json",
        markerPath: "/flatpak/cfg/zed",
      }),
    );

    expect(
      vibeLocation({
        home: "C:\\Users\\a",
        platform: "win32",
        env: { VIBE_HOME: "~/vibe-cfg" },
      }),
    ).toEqual(
      ok({
        configPath: "C:\\Users\\a\\vibe-cfg\\config.toml",
        markerPath: "C:\\Users\\a\\vibe-cfg",
      }),
    );
    expect(
      vibeLocation({
        home: "/home/a",
        platform: "linux",
        env: { VIBE_HOME: "~/vibe-cfg" },
      }),
    ).toEqual(
      ok({
        configPath: "/home/a/vibe-cfg/config.toml",
        markerPath: "/home/a/vibe-cfg",
      }),
    );

    expect(
      mcporterLocation({
        home: "C:\\Users\\a",
        platform: "win32",
        env: { MCPORTER_CONFIG: "~/mcporter/cfg.json" },
      }),
    ).toEqual(
      ok({
        configPath: "C:\\Users\\a\\mcporter\\cfg.json",
        markerPath: "C:\\Users\\a\\mcporter\\cfg.json",
      }),
    );
    expect(
      mcporterLocation({
        home: "/home/a",
        platform: "linux",
        env: { MCPORTER_CONFIG: "~/mcporter/cfg.json" },
      }),
    ).toEqual(
      ok({
        configPath: "/home/a/mcporter/cfg.json",
        markerPath: "/home/a/mcporter/cfg.json",
      }),
    );

    expect(
      junieLocation({ home: "C:\\Users\\a", platform: "win32", env: {} }),
    ).toEqual(
      ok({
        configPath: "C:\\Users\\a\\.junie\\mcp\\mcp.json",
        markerPath: "C:\\Users\\a\\.junie",
      }),
    );
    expect(
      junieLocation({ home: "/home/a", platform: "linux", env: {} }),
    ).toEqual(
      ok({
        configPath: "/home/a/.junie/mcp/mcp.json",
        markerPath: "/home/a/.junie",
      }),
    );
  });
});
