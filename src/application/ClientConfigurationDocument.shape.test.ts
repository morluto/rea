import { expectResultValue } from "../../tests/support/expectResultValue.js";
import { describe, expect, it } from "vitest";

import {
  clientConfigurationSyntaxName,
  effectiveClientServer,
  parseClientConfiguration,
  shadowedClientServers,
} from "./ClientConfigurationDocument.js";

describe("Claude Code private project selection", () => {
  const directory = "/selected/project";
  const user = { command: "user", env: { REA_LOG_LEVEL: "debug" } };
  const local = { command: "project", args: ["mcp"] };

  it("uses only the selected whole local row and preserves malformed user data", () => {
    const result = expectResultValue(
      parseClientConfiguration(
        JSON.stringify({
          mcpServers: null,
          projects: { [directory]: { mcpServers: { rea: local } } },
        }),
        "claude_code",
        "refuse",
        { directory, mode: "effective" },
      ),
    );
    expect(result.serversPath).toEqual(["projects", directory, "mcpServers"]);
    expect(effectiveClientServer(result, "rea")).toEqual(local);
    expect(result.document.mcpServers).toBeNull();
  });

  it("leaves an inactive Windows path alias separate from the exact project", () => {
    const result = expectResultValue(
      parseClientConfiguration(
        JSON.stringify({
          mcpServers: { rea: user },
          projects: { "c:/Selected": { mcpServers: { rea: local } } },
        }),
        "claude_code",
        "refuse",
        { directory: "C:/Selected", mode: "effective" },
      ),
    );
    expect(result.serversPath).toEqual(["mcpServers"]);
    expect(effectiveClientServer(result, "rea")).toEqual(user);
  });
});

describe("parseClientConfiguration shape diagnostics", () => {
  it.each([
    ["null root", "null", "root"],
    ["array root", "[]", "root"],
    ["string root", '"x"', "root"],
    ["null server table", '{"mcpServers":null,"keep":1}', "mcpServers"],
    ["array server table", '{"mcpServers":[],"keep":1}', "mcpServers"],
    ["string server table", '{"mcpServers":"x","keep":1}', "mcpServers"],
  ])("reports a non-object %s", (_label, text, location) => {
    const result = parseClientConfiguration(text, "json");
    expect(result).toMatchObject({ ok: false, error: { kind: "shape" } });
    if (result.ok) throw new Error("Expected shape error");
    expect(result.error.detail).toContain(location);
    expect(result.error.detail).toContain("object");
  });

  it.each([
    ["json", "JSONC"],
    ["vscode", "JSONC"],
    ["opencode", "JSONC"],
    ["kilo", "JSONC"],
    ["zed", "JSONC"],
    ["amp", "JSONC"],
    ["copilot_cli", "JSONC"],
    ["fx", "JSONC"],
    ["claude_code", "JSON"],
    ["pi", "JSON"],
    ["kimi", "JSON"],
    ["lm_studio", "JSON"],
    ["zcode", "JSON"],
    ["toml", "TOML"],
    ["grok", "TOML"],
    ["vibe", "TOML"],
    ["goose", "YAML"],
    ["hermes", "YAML"],
  ] as const)("names %s configuration syntax %s", (format, name) => {
    expect(clientConfigurationSyntaxName(format)).toBe(name);
    const accepts = (text: string): boolean =>
      parseClientConfiguration(text, format).ok;
    if (name === "TOML") expect(accepts("keep = 1\n")).toBe(true);
    if (name === "YAML") expect(accepts("keep: 1\n")).toBe(true);
    if (name === "JSON" || name === "JSONC") {
      expect(accepts('{"keep":1}')).toBe(true);
      expect(accepts('{"keep":1,}')).toBe(name === "JSONC");
      expect(accepts('{"keep":1 /* comment */}')).toBe(name === "JSONC");
    }
  });

  it("reports the syntax failure for unparsable JSON", () => {
    expect(parseClientConfiguration("not-json", "json")).toMatchObject({
      ok: false,
      error: { kind: "syntax", cause: expect.any(SyntaxError) },
    });
  });

  it("reports only duplicates in the effective server object", () => {
    const owned = '{"command":"rea","args":["mcp"]}';
    const activeTable = `{"mcpServers":{"rea":null,"rea":${owned}}}`;
    const active = expectResultValue(
      parseClientConfiguration(activeTable, "json"),
    );
    expect(shadowedClientServers(activeTable, active, "rea")).toEqual({
      servers: [null],
      legacyServers: [],
    });

    const inactiveParent =
      `{"mcpServers":{"rea":{"command":"/usr/bin/false"}},` +
      `"mcpServers":{"rea":${owned}}}`;
    const parsed = expectResultValue(
      parseClientConfiguration(inactiveParent, "json"),
    );
    expect(shadowedClientServers(inactiveParent, parsed, "rea")).toEqual({
      servers: [],
      legacyServers: [],
    });
  });
});
