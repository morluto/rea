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

  it.each([
    ["linux", "/home/a", {}, "/home/a/.omp/agent"],
    ["win32", "C:\\Users\\a", {}, "C:\\Users\\a\\.omp\\agent"],
    [
      "linux",
      "/home/a",
      { PI_CODING_AGENT_DIR: "/custom/agent" },
      "/custom/agent",
    ],
    [
      "win32",
      "C:\\Users\\a",
      { PI_CODING_AGENT_DIR: "C:\\custom\\agent" },
      "C:\\custom\\agent",
    ],
  ] as const)(
    "resolves the OMP directory on %s %#",
    (platform, home, env, path) => {
      expect(ompAgentDirectory({ home, platform, env })).toEqual(ok(path));
    },
  );

  it.each([
    ["linux", "/home/a", "/home/a/.pi/agent"],
    ["win32", "C:\\Users\\a", "C:\\Users\\a\\.pi\\agent"],
  ] as const)("resolves the Pi directory on %s", (platform, home, path) => {
    expect(piAgentDirectory({ home, platform, env: {} })).toBe(path);
  });

  it.each([
    {
      client: "Zed",
      locate: zedLocation,
      platform: "darwin",
      home: "/Users/a",
      configPath: "/Users/a/.config/zed/settings.json",
      markerPath: "/Users/a/.config/zed",
    },
    {
      client: "Zed in Flatpak",
      locate: zedLocation,
      platform: "linux",
      home: "/home/a",
      env: { FLATPAK_XDG_CONFIG_HOME: "/flatpak/cfg" },
      configPath: "/flatpak/cfg/zed/settings.json",
      markerPath: "/flatpak/cfg/zed",
    },
    {
      client: "Vibe",
      locate: vibeLocation,
      platform: "win32",
      home: "C:\\Users\\a",
      env: { VIBE_HOME: "~/vibe-cfg" },
      configPath: "C:\\Users\\a\\vibe-cfg\\config.toml",
      markerPath: "C:\\Users\\a\\vibe-cfg",
    },
    {
      client: "Vibe",
      locate: vibeLocation,
      platform: "linux",
      home: "/home/a",
      env: { VIBE_HOME: "~/vibe-cfg" },
      configPath: "/home/a/vibe-cfg/config.toml",
      markerPath: "/home/a/vibe-cfg",
    },
    {
      client: "MCPorter",
      locate: mcporterLocation,
      platform: "win32",
      home: "C:\\Users\\a",
      env: { MCPORTER_CONFIG: "~/mcporter/cfg.json" },
      configPath: "C:\\Users\\a\\mcporter\\cfg.json",
      markerPath: "C:\\Users\\a\\mcporter\\cfg.json",
    },
    {
      client: "MCPorter",
      locate: mcporterLocation,
      platform: "linux",
      home: "/home/a",
      env: { MCPORTER_CONFIG: "~/mcporter/cfg.json" },
      configPath: "/home/a/mcporter/cfg.json",
      markerPath: "/home/a/mcporter/cfg.json",
    },
    {
      client: "Junie",
      locate: junieLocation,
      platform: "win32",
      home: "C:\\Users\\a",
      configPath: "C:\\Users\\a\\.junie\\mcp\\mcp.json",
      markerPath: "C:\\Users\\a\\.junie",
    },
    {
      client: "Junie",
      locate: junieLocation,
      platform: "linux",
      home: "/home/a",
      configPath: "/home/a/.junie/mcp/mcp.json",
      markerPath: "/home/a/.junie",
    },
  ] as const)(
    "resolves $client settings on $platform",
    ({ locate, platform, home, configPath, markerPath, ...rest }) => {
      const env = "env" in rest ? rest.env : {};
      expect(locate({ home, platform, env })).toEqual(
        ok({ configPath, markerPath }),
      );
    },
  );
});
