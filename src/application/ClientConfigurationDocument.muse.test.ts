import { describe, expect, it } from "vitest";

import {
  clientRegistrationLauncherEntry,
  legacyClientServerPath,
  shadowedClientServers,
  withClientServers,
  parseClientConfiguration,
} from "./ClientConfigurationDocument.js";
import { clientConfigurationForWrite } from "./ClientConfigurationFiles.js";

const parsed = (text: string) => {
  const result = parseClientConfiguration(text, "muse");
  if (!result.ok)
    throw new Error(`expected a document, got ${result.error.kind}`);
  return result.value;
};

/**
 * Muse Code disables MCP for a session when `settings.json` holds both the
 * canonical `mcpServers` table and the legacy `mcp_servers` table, so a
 * registration into either one would be silently ignored.
 */
describe("Muse Code settings", () => {
  it("reads servers from the canonical table", () => {
    const document = parsed(
      '{"schema_version":1,"mcpServers":{"rea":{"type":"stdio","command":"rea"}}}',
    );
    expect(Object.keys(document.servers)).toEqual(["rea"]);
  });

  it("refuses a document that holds both spellings", () => {
    const result = parseClientConfiguration(
      '{"schema_version":1,"mcpServers":{},"mcp_servers":{}}',
      "muse",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("shape");
    expect(result.error.detail).toContain("mcp_servers");
  });

  it("keeps a document on its legacy table instead of adding the canonical one", () => {
    const document = parsed(
      '{"schema_version":1,"mcp_servers":{"rea":{"type":"stdio","command":"rea"}}}',
    );
    expect(Object.keys(document.servers)).toEqual(["rea"]);
    expect(document.serversPath[0]).toBe("mcp_servers");
  });

  it("keeps unrelated settings when the table is present", () => {
    const document = parsed(
      '{"schema_version":1,"theme":"dark","mcpServers":{}}',
    );
    expect(document.document.theme).toBe("dark");
    expect(document.document.schema_version).toBe(1);
  });
});

/**
 * Fresh registrations use the canonical explicit selector.
 */
describe("Muse Code registration launcher entry", () => {
  it("carries the stdio type a fresh row needs", () => {
    expect(clientRegistrationLauncherEntry("muse", ["rea", "mcp"])).toEqual({
      type: "stdio",
      command: "rea",
      args: ["mcp"],
    });
  });
});

/**
 * Muse Code requires `schema_version: 1`. A document that does not carry
 * one yet is written with it, so setup cannot produce a settings file the
 * client refuses to load.
 */
describe("Muse Code write fragment", () => {
  const written = (text: string) => {
    const parsed = parseClientConfiguration(text, "muse");
    if (!parsed.ok)
      throw new Error(`expected a document, got ${parsed.error.kind}`);
    const forWrite = clientConfigurationForWrite(parsed.value, [parsed.value]);
    if (!forWrite.ok) throw forWrite.error;
    return forWrite.value.document;
  };

  it("writes the schema version a fresh document lacks", () => {
    expect(written('{"mcpServers":{}}')).toMatchObject({ schema_version: 1 });
  });

  it("keeps the supported version a caller already declared", () => {
    expect(written('{"schema_version":1,"mcpServers":{}}')).toMatchObject({
      schema_version: 1,
    });
  });

  it.each([2, 3, "1", null])(
    "refuses unsupported schema version %j",
    (version) => {
      const text = JSON.stringify({ schema_version: version, mcpServers: {} });
      expect(parseClientConfiguration(text, "muse").ok).toBe(false);
      expect(parseClientConfiguration(text, "muse", "preserve").ok).toBe(true);
    },
  );
});

/**
 * A removal path establishes ownership from either table, so it reads an
 * ambiguous document instead of refusing it; only a write must choose one.
 */
describe("Muse Code dual-table documents", () => {
  const dual =
    '{"schema_version":1,"mcpServers":{"rea":{"type":"stdio","command":"rea"}},"mcp_servers":{}}';

  it("refuses a write that would have to choose a table", () => {
    const refused = parseClientConfiguration(dual, "muse");
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.kind).toBe("shape");
  });

  it("reads both tables when a removal asks it to", () => {
    const preserved = parseClientConfiguration(dual, "muse", "preserve");
    expect(preserved.ok).toBe(true);
    if (!preserved.ok) return;
    // The owned row is visible, so uninstall can establish ownership and remove it.
    expect(Object.keys(preserved.value.servers)).toEqual(["rea"]);
    expect(preserved.value.document.mcp_servers).toEqual({});
  });
});

/**
 * A removal must see the row wherever it is stored, so a preserved dual-table
 * document exposes the legacy rows beside the canonical ones.
 */
it("exposes a legacy-only row to a removal read", () => {
  const preserved = parseClientConfiguration(
    '{"schema_version":1,"mcpServers":{},"mcp_servers":{"rea":{"type":"stdio","command":"rea"}}}',
    "muse",
    "preserve",
  );
  expect(preserved.ok).toBe(true);
  if (!preserved.ok) return;
  expect(Object.keys(preserved.value.legacyServers)).toEqual(["rea"]);
});

/**
 * Unsupported version values cannot be written. A stored string is
 * refused by a write instead of being preserved and reported as success, while a
 * removal still reads the document for its tables.
 */
describe("Muse Code schema version type", () => {
  const stringVersion = '{"schema_version":"1","mcpServers":{}}';

  it("refuses a write over a non-numeric version", () => {
    const refused = parseClientConfiguration(stringVersion, "muse");
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.kind).toBe("shape");
  });

  it("still reads the document for a removal", () => {
    const preserved = parseClientConfiguration(
      stringVersion,
      "muse",
      "preserve",
    );
    expect(preserved.ok).toBe(true);
  });
});

it("removes a legacy row from its own table while preserving both tables", () => {
  const input = {
    schema_version: "1",
    mcpServers: { canonicalPeer: { command: "peer-a" } },
    mcp_servers: { rea: { command: "rea" }, legacyPeer: { command: "peer-b" } },
  };
  const result = parseClientConfiguration(
    JSON.stringify(input),
    "muse",
    "preserve",
  );
  if (!result.ok) throw result.error;
  expect(legacyClientServerPath(result.value, "rea")).toEqual([
    "mcp_servers",
    "rea",
  ]);
  expect(
    withClientServers(
      result.value,
      result.value.servers,
      process.platform,
      "rea",
    ),
  ).toEqual({
    ...input,
    mcp_servers: { legacyPeer: { command: "peer-b" } },
  });
});

it("does not present one legacy-spelled table as two physical tables", () => {
  const result = parseClientConfiguration(
    '{"schema_version":1,"mcp_servers":{"rea":{"command":"rea"}}}',
    "muse",
    "preserve",
  );
  if (!result.ok) throw result.error;
  expect(result.value.serversPath).toEqual(["mcp_servers"]);
  expect(result.value.legacyServers).toEqual({});
  expect(legacyClientServerPath(result.value, "rea")).toBeUndefined();
});

it("retains the legacy path when another OpenCode layer selects V2", () => {
  const legacy = parseClientConfiguration(
    '{"mcp":{"rea":{"type":"local","command":["rea","mcp"]}}}',
    "opencode",
  );
  const native = parseClientConfiguration('{"mcp":{"servers":{}}}', "opencode");
  if (!legacy.ok || !native.ok)
    throw new Error("Expected both OpenCode layers");
  const promoted = clientConfigurationForWrite(legacy.value, [
    legacy.value,
    native.value,
  ]);
  if (!promoted.ok) throw promoted.error;
  expect(legacyClientServerPath(promoted.value, "rea")).toEqual(["mcp", "rea"]);
});

it("exposes shadowed Muse legacy rows to the ownership check", () => {
  const raw =
    '{"schema_version":1,"mcpServers":{},"mcp_servers":{"rea":{"command":"foreign"},"rea":{"command":"rea","args":["mcp"]}}}';
  const result = parseClientConfiguration(raw, "muse", "preserve");
  if (!result.ok) throw result.error;
  expect(shadowedClientServers(raw, result.value, "rea").legacyServers).toEqual(
    [{ command: "foreign" }],
  );
});
