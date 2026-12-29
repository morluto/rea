import { win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { supportedClients } from "../../../src/application/SupportedClients.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const home = "C:\\Users\\a";
const roaming = win32.join(home, "AppData", "Roaming");

const configPath = (
  name: string,
  env: Parameters<typeof supportedClients>[2],
) =>
  supportedClients(home, "win32", env).find((client) => client.name === name)
    ?.configPath;

describe("Windows AppData client paths", () => {
  it.each([
    ["vscode", win32.join(roaming, "Code", "User", "mcp.json")],
    ["trae", win32.join(roaming, "Trae", "User", "mcp.json")],
    ["devin", win32.join(roaming, "devin", "mcp_config.json")],
    ["windsurf", win32.join(roaming, "devin", "mcp_config.json")],
  ])("treats an empty APPDATA as unset for %s", (name, expected) => {
    expect(configPath(name, {})).toBe(expected);
    expect(configPath(name, { APPDATA: "" })).toBe(expected);
  });

  it("uses the same roaming override for Windsurf and Devin", () => {
    const env = { APPDATA: "D:/Profiles/Roaming" };
    expect(configPath("windsurf", env)).toBe(
      win32.join(env.APPDATA, "devin", "mcp_config.json"),
    );
    expect(configPath("devin", env)).toBe(configPath("windsurf", env));
  });
});
