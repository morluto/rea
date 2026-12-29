import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  LEGACY_PROTOCOL_REMOVED,
  readIdaConfiguration,
} from "./IdaConfiguration.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";

const resourceScope: RetainedResourceScope = {
  retain: () => undefined,
  run: (operation) => operation(),
};
const read = (path: string) => readIdaConfiguration(path, { resourceScope });

describe("IDA registration and MCP result boundaries", () => {
  it("reports an invalid endpoint as a registration error without retaining URL credentials", async () => {
    const path = join(
      await createTestTempDirectory("rea-ida-config-"),
      "mcp.json",
    );
    await writeFile(
      path,
      JSON.stringify({ url: "http://user:secret@[", protocol: "native" }),
    );
    const result = await readIdaConfiguration(path, { resourceScope });
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/url/i) },
    });
    if (!result.ok)
      expect(JSON.stringify(result.error.cause)).not.toContain("secret");
  });

  it("reuses a direct or upstream mcpServers registration with no installation", async () => {
    const root = await createTestTempDirectory("rea-ida-config-");
    const path = join(root, "mcp.json");
    for (const input of [
      { command: "python", args: ["server.py"], protocol: "native" },
      {
        mcpServers: {
          "ida-pro-mcp": {
            command: "python",
            args: ["server.py"],
            protocol: "native",
          },
          unrelated: { command: "untouched" },
        },
      },
    ]) {
      await writeFile(path, JSON.stringify(input));
      expect(await read(path)).toMatchObject({
        ok: true,
        value: {
          command: "python",
          args: ["server.py"],
          mode: "attached",
          protocol: "native",
        },
      });
    }
  });

  it("validates local transport and lifecycle inputs and retains selected HTTP credentials", async () => {
    const root = await createTestTempDirectory("rea-ida-config-");
    const path = join(root, "mcp.json");
    for (const input of [
      { url: "https://example.com/mcp" },
      { url: "http://token@127.0.0.1/mcp" },
      { url: "http://token@host.docker.internal:13337/mcp" },
      { url: "http://host.docker.internal.example.com/mcp" },
      { url: "ftp://host.docker.internal/mcp" },
      { command: "python", mode: "force_gui" },
      { command: "python", workspaceRoot: "relative" },
      { command: "python", args: "server.py" },
    ]) {
      await writeFile(path, JSON.stringify({ ...input, protocol: "native" }));
      expect((await read(path)).ok).toBe(false);
    }
    await writeFile(
      path,
      JSON.stringify({
        url: "http://127.0.0.1:8745/mcp",
        mode: "headless",
        headers: { Authorization: "Bearer fixture-secret" },
      }),
    );
    expect(await read(path)).toMatchObject({
      ok: true,
      value: { headers: { Authorization: "Bearer fixture-secret" } },
    });
    for (const url of [
      "http://host.docker.internal:13337/mcp",
      "http://HOST.CONTAINERS.INTERNAL:13337/mcp",
    ]) {
      await writeFile(path, JSON.stringify({ url, protocol: "native" }));
      expect(await read(path)).toMatchObject({ ok: true, value: { url } });
    }
  });
});

it.each(["env", "headers"] as const)(
  "preserves explicit IDA %s keys and rejects invalid values at the same keys",
  async (field) => {
    const root = await createTestTempDirectory("rea-ida-config-");
    const path = join(root, "mcp.json");
    const mapping = JSON.parse(
      '{"__proto__":"operator","constructor":"selected","normal":"value"}',
    );
    const transport =
      field === "env"
        ? { command: "python", protocol: "native" }
        : { url: "http://127.0.0.1:8745/mcp", protocol: "native" };
    await writeFile(path, JSON.stringify({ ...transport, [field]: mapping }));
    const result = await read(path);
    if (!result.ok) throw result.error;
    const parsed =
      field === "env" && "env" in result.value
        ? result.value.env
        : "headers" in result.value
          ? result.value.headers
          : undefined;
    expect(parsed).toEqual(mapping);
    expect(Object.hasOwn(parsed ?? {}, "__proto__")).toBe(true);

    for (const value of [42, null, {}]) {
      await writeFile(
        path,
        JSON.stringify({
          ...transport,
          [field]: Object.fromEntries([["__proto__", value]]),
        }),
      );
      expect((await read(path)).ok, JSON.stringify(value)).toBe(false);
    }
  },
);

describe("IDA registration compatibility profiles", () => {
  it.each([
    { url: "http://127.0.0.1:13337/mcp", mode: "attached", protocol: "legacy" },
    {
      mcpServers: {
        "ida-pro-mcp": { command: "python", protocol: "legacy" },
      },
    },
  ])("refuses the removed legacy protocol in %j", async (input) => {
    const root = await createTestTempDirectory("rea-ida-config-");
    const path = join(root, "mcp.json");
    await writeFile(path, JSON.stringify(input));
    const parsed = await read(path);
    if (parsed.ok) throw new Error("Expected the legacy protocol to fail");
    const constraint = `protocol: ${LEGACY_PROTOCOL_REMOVED}`;
    expect(parsed.error.settings).toEqual([
      { setting: "REA_IDA_MCP_CONFIG", constraint },
    ]);
    expect(parsed.error.message).toContain(constraint);
    expect(constraint).toContain('"protocol": "native"');
  });

  it.each([
    [{ command: "python", args: ["server.py"] }, 'set protocol to "native"'],
    [
      { url: "http://127.0.0.1:13337/mcp", mode: "attached" },
      'set protocol to "native"',
    ],
    [
      { command: "python", mode: "headless", protocol: "native" },
      'a headless registration omits protocol or sets "hexrays"',
    ],
    [
      {
        url: "http://127.0.0.1:13337/mcp",
        mode: "headless",
        protocol: "native",
      },
      'a headless registration omits protocol or sets "hexrays"',
    ],
    [
      { command: "uvx", args: ["ida-mcp", "stdio"], protocol: "hexrays" },
      "requires a headless stdio registration",
    ],
    [
      {
        url: "http://127.0.0.1:8737/mcp",
        mode: "headless",
        protocol: "hexrays",
      },
      "requires a headless stdio registration",
    ],
  ] as const)("rejects incompatible registration %j", async (input, reason) => {
    const root = await createTestTempDirectory("rea-ida-config-");
    const path = join(root, "mcp.json");
    await writeFile(path, JSON.stringify(input));
    const parsed = await read(path);
    if (parsed.ok)
      throw new Error("Expected incompatible registration to fail");
    expect(parsed.error.settings).toEqual([
      {
        setting: "REA_IDA_MCP_CONFIG",
        constraint: expect.stringContaining(reason),
      },
    ]);
  });

  it.each([
    {
      command: "python",
      args: ["server.py"],
      protocol: "modern",
      inputProtocol: {},
    },
    {
      command: "uvx",
      args: ["ida-mcp", "stdio"],
      protocol: "hexrays",
      inputProtocol: { protocol: "hexrays" },
    },
  ])(
    "resolves a headless $protocol registration",
    async ({ command, args, protocol, inputProtocol }) => {
      const root = await createTestTempDirectory("rea-ida-config-");
      const path = join(root, "mcp.json");
      await writeFile(
        path,
        JSON.stringify({ command, args, mode: "headless", ...inputProtocol }),
      );
      expect(await read(path)).toMatchObject({
        ok: true,
        value: { command, args, mode: "headless", protocol },
      });
    },
  );
});
