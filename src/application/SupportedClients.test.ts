import { describe, expect, it } from "vitest";

import { supportedClients } from "./SupportedClients.js";

const clientByName = (
  clients: ReturnType<typeof supportedClients>,
  name: string,
) => clients.find((client) => client.name === name);

describe("supportedClients completed cross-platform rows", () => {
  it("builds POSIX configPath, markerPath, and client-specific paths on linux", () => {
    const clients = supportedClients("/home/a", "linux", {});

    expect(clientByName(clients, "trae")).toMatchObject({
      configPath: "/home/a/.config/Trae/User/mcp.json",
      markerPath: "/home/a/.config/Trae/User",
    });
    expect(clientByName(clients, "devin")).toMatchObject({
      configPath: "/home/a/.config/devin/mcp_config.json",
      markerPath: "/home/a/.config/devin",
    });
    expect(clientByName(clients, "windsurf")?.configPath).toBe(
      "/home/a/.config/devin/mcp_config.json",
    );
    expect(clientByName(clients, "junie")).toMatchObject({
      configPath: "/home/a/.junie/mcp/mcp.json",
      markerPath: "/home/a/.junie",
      junieSettings: {
        userConfigPath: "/home/a/.junie/config.json",
      },
    });
    expect(clientByName(clients, "gemini_cli")).toMatchObject({
      configPath: "/home/a/.gemini/settings.json",
      markerPath: "/home/a/.gemini",
      discoveryPaths: [
        "/home/a/.gemini/settings.json",
        "/home/a/.gemini/trustedFolders.json",
        "/home/a/.gemini/tmp",
      ],
    });
    expect(clientByName(clients, "copilot_cli")).toMatchObject({
      configPath: "/home/a/.copilot/mcp-config.json",
      markerPath: "/home/a/.copilot",
      discoveryPaths: ["/home/a/.copilot", "/home/a/.config/Code/User"],
    });
    expect(clientByName(clients, "commandcode")).toMatchObject({
      configPath: "/home/a/.commandcode/mcp.json",
      markerPath: "/home/a/.commandcode",
    });
    expect(clientByName(clients, "vscode")).toMatchObject({
      configPath: "/home/a/.config/Code/User/mcp.json",
      markerPath: "/home/a/.config/Code/User",
    });
    expect(clientByName(clients, "omp")).toMatchObject({
      configPath: "/home/a/.omp/agent/mcp.json",
      markerPath: "/home/a/.omp/agent",
    });
    expect(clientByName(clients, "pi")).toMatchObject({
      configPath: "/home/a/.pi/agent/mcp.json",
      markerPath: "/home/a/.pi/agent",
    });
    expect(clientByName(clients, "cline_vscode")).toMatchObject({
      configPath:
        "/home/a/.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
      markerPath:
        "/home/a/.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings",
    });
    expect(clientByName(clients, "cline_cursor")).toMatchObject({
      configPath:
        "/home/a/.config/Cursor/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    });
  });

  it("builds POSIX configPath and markerPath on darwin", () => {
    const clients = supportedClients("/Users/a", "darwin", {});

    expect(clientByName(clients, "trae")).toMatchObject({
      configPath: "/Users/a/Library/Application Support/Trae/User/mcp.json",
      markerPath: "/Users/a/Library/Application Support/Trae/User",
    });
    expect(clientByName(clients, "devin")).toMatchObject({
      configPath: "/Users/a/.config/devin/mcp_config.json",
      markerPath: "/Users/a/.config/devin",
    });
    expect(clientByName(clients, "vscode")).toMatchObject({
      configPath: "/Users/a/Library/Application Support/Code/User/mcp.json",
      markerPath: "/Users/a/Library/Application Support/Code/User",
    });
  });
});

it("completes Windows client rows with Windows separators on every host", () => {
  const clients = supportedClients("C:\\Users\\user", "win32", {});
  for (const [name, suffix] of [
    ["copilot_cli", ".copilot\\mcp-config.json"],
    ["commandcode", ".commandcode\\mcp.json"],
    ["omp", ".omp\\agent\\mcp.json"],
  ] as const) {
    expect(clientByName(clients, name)?.configPath).toBe(
      `C:\\Users\\user\\${suffix}`,
    );
  }
});
