import { expect, it } from "vitest";

import { readClientPolicyBlock } from "../../../src/application/GeminiClientSettings.js";
import type { SetupClient } from "../../../src/application/SupportedClients.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";

const mastracode = (
  configPath = "/home/alice/.mastracode/mcp.json",
): SetupClient => ({
  name: "mastracode",
  registrationProfile: supportedClientRegistrationProfile("mastracode"),
  configPath,
  format: "json",
});

const registration = { url: "node /opt/rea/scripts/rea.mjs mcp" };

it.each(["1", "true", "TRUE", "yes", "on", " On "])(
  "reports Mastra Code's MCP as disabled when MASTRACODE_DISABLE_MCP is %j",
  async (value) => {
    expect(
      await readClientPolicyBlock(
        mastracode(),
        undefined,
        registration,
        undefined,
        { MASTRACODE_DISABLE_MCP: value },
      ),
    ).toMatchObject({
      ok: true,
      value: expect.stringContaining("MASTRACODE_DISABLE_MCP"),
    });
  },
);

it.each(["0", "false", "off", "no", ""])(
  "leaves Mastra Code aligned when MASTRACODE_DISABLE_MCP is %j",
  async (value) => {
    expect(
      await readClientPolicyBlock(
        mastracode(),
        undefined,
        registration,
        undefined,
        { MASTRACODE_DISABLE_MCP: value },
      ),
    ).toEqual({ ok: true, value: undefined });
  },
);

it("leaves Mastra Code aligned when MASTRACODE_DISABLE_MCP is unset", async () => {
  expect(
    await readClientPolicyBlock(
      mastracode(),
      undefined,
      registration,
      undefined,
      {},
    ),
  ).toEqual({ ok: true, value: undefined });
});

it("does not let another client's disable switch affect Mastra Code", async () => {
  expect(
    await readClientPolicyBlock(
      mastracode(),
      undefined,
      registration,
      undefined,
      { CLINE_DISABLE_MCP: "1" },
    ),
  ).toEqual({ ok: true, value: undefined });
});
