import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvironment } from "../config/environment.js";
import {
  inspectNativeAnalysisConfiguration,
  parseConfig,
} from "../config/parseConfig.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { readBinaryNinjaConfiguration } from "./BinaryNinjaConfiguration.js";
import { BinaryNinjaProvider } from "./BinaryNinjaProvider.js";

const resourceScope: RetainedResourceScope = {
  run: (operation) => operation(),
  retain: () => {
    throw new Error("Unexpected retained descriptor");
  },
};
const fixture = async () => {
  const root = await createTestTempDirectory("rea-bn-registration-");
  const path = join(root, "mcp.json");
  const registration = JSON.stringify({ url: "http://127.0.0.1:24642/mcp" });
  await writeFile(path, registration);
  return { root, path, registration };
};
describe("Binary Ninja registration ownership", () => {
  it("isolates a refused GUI path at startup while keeping registration validation strict", async () => {
    const environment = {
      REA_BINARY_NINJA_MCP_CONFIG: "relative.json",
      REA_IDA_MCP_CONFIG: join(process.cwd(), "ida.json"),
      REA_MCP_TOOL_FAMILIES: "pcap",
    };
    expect(parseEnvironment(environment).ok).toBe(false);
    const config = parseConfig(environment);
    if (!config.ok) throw config.error;
    expect(config.value).not.toHaveProperty("binaryNinjaMcpConfigPath");
    expect(config.value).toMatchObject({
      idaMcpConfigPath: environment.REA_IDA_MCP_CONFIG,
      mcpToolFamilies: ["pcap"],
    });
    expect(
      inspectNativeAnalysisConfiguration(environment).unavailableProviders,
    ).toEqual(new Set(["binary-ninja"]));
    const provider = new BinaryNinjaProvider(config.value);
    const { availability, capabilities } =
      await provider.inspectReadinessSnapshot();
    expect(availability).toMatchObject({
      status: "unavailable",
      code: "open_options_invalid",
      remediation: expect.stringContaining("REA_BINARY_NINJA_MCP_CONFIG"),
      diagnostics: {
        configured: true,
        registration_path: null,
        live_connection_probed: false,
        configuration_details: {
          settings: [{ setting: "REA_BINARY_NINJA_MCP_CONFIG" }],
        },
      },
    });
    expect(capabilities.length).toBeGreaterThan(0);
    expect(capabilities.every(({ available }) => !available)).toBe(true);
  });

  it("reports an invalid endpoint as a registration error without retaining URL credentials", async () => {
    const { path } = await fixture();
    await writeFile(path, JSON.stringify({ url: "http://user:secret@[" }));
    const result = await readBinaryNinjaConfiguration(path, { resourceScope });
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/url/i) },
    });
    if (!result.ok)
      expect(JSON.stringify(result.error.cause)).not.toContain("secret");
  });

  it.each([
    { "bad name": "secret-header-value" },
    { "": "secret-header-value" },
    { ["__proto__"]: "secret-header-value\ninvalid" },
    { Authorization: "Bearer secret-header-value\r\ninjected: true" },
    { Authorization: "Bearer secret-header-value\u0100" },
  ])(
    "rejects invalid Fetch headers without exposing credentials: %#",
    async (headers) => {
      const { path } = await fixture();
      await writeFile(
        path,
        JSON.stringify({ url: "http://127.0.0.1:24642/mcp", headers }),
      );
      const result = await readBinaryNinjaConfiguration(path, {
        resourceScope,
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "ConfigurationError",
          message: expect.stringContaining("headers"),
          settings: [{ setting: "REA_BINARY_NINJA_MCP_CONFIG" }],
        },
      });
      expect(JSON.stringify(result)).not.toContain("secret-header-value");
      if (!result.ok) expect(result.error.cause).toBeUndefined();
    },
  );

  it("validates the value of a header named __proto__ before Fetch can coerce it", async () => {
    const { path } = await fixture();
    await writeFile(
      path,
      JSON.stringify({
        url: "http://127.0.0.1:24642/mcp",
        headers: { ["__proto__"]: 42 },
      }),
    );
    expect(
      await readBinaryNinjaConfiguration(path, { resourceScope }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "ConfigurationError" },
    });
  });

  it("normalizes Fetch header names and values before returning a registration", async () => {
    const { path } = await fixture();
    await writeFile(
      path,
      JSON.stringify({
        url: "http://127.0.0.1:24642/mcp",
        headers: {
          Authorization: "  Bearer test-token \t",
          "X-Analysis": " ordinary text ",
          ["__proto__"]: " selected ",
        },
      }),
    );
    const result = await readBinaryNinjaConfiguration(path, { resourceScope });
    if (!result.ok) throw result.error;
    expect(result.value.headers).toStrictEqual({
      authorization: "Bearer test-token",
      "x-analysis": "ordinary text",
      ["__proto__"]: "selected",
    });
  });
});
