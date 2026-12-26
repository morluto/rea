import { expectResultValue } from "../../tests/support/expectResultValue.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { describe, expect, it } from "vitest";

import { parseClientConfiguration } from "../application/ClientConfigurationDocument.js";
import { clientRegistrationEnvironmentDetails } from "../application/ClientRegistrationEnvironment.js";
import { explicitSetupRegistrationEnvironment } from "../application/SetupRegistrationEnvironment.js";
import {
  mcpProviderDeadlineAllowanceMs,
  mcpProviderDeadlineControl,
  recommendedMcpToolTimeoutMs,
} from "./mcpStartupPolicy.js";

const inputs = {
  ghidraStartupTimeoutMs: 330_000,
  hopperStartupTimeoutMs: 120_000,
} as const;

it("names the binding headless startup or request setting in deadline recovery", () => {
  const selected = {
    ...inputs,
    analysisProvider: "binary-ninja-headless",
    binaryNinjaStartupTimeoutMs: 120_000,
  };
  expect(mcpProviderDeadlineAllowanceMs(selected)).toBe(120_000);
  expect(mcpProviderDeadlineControl(selected)).toBe(
    "binary-ninja-headless.startup_timeout_ms",
  );
  const longer = { ...selected, providerRequestTimeoutMs: 900_000 };
  expect(mcpProviderDeadlineAllowanceMs(longer)).toBe(900_000);
  expect(mcpProviderDeadlineControl(longer)).toBe(
    "the selected provider's request timeout",
  );
});

describe("MCP tool deadline allowance for a Ghidra decompile limit", () => {
  it.each([
    ["ghidra", 930_000],
    ["auto", 930_000],
    ["hopper", 120_000],
  ] as const)(
    "allows %s cold startup plus the selected decompile limit",
    (analysisProvider, expected) => {
      expect(
        mcpProviderDeadlineAllowanceMs({
          ...inputs,
          analysisProvider,
          ghidraDecompileTimeoutMs: 600_000,
        }),
      ).toBe(expected);
    },
  );

  it("keeps the startup-only allowance when no decompile limit is set", () => {
    const allowance = { ...inputs, analysisProvider: "ghidra" } as const;
    expect(mcpProviderDeadlineAllowanceMs(allowance)).toBe(330_000);
    expect(recommendedMcpToolTimeoutMs(allowance)).toBe(450_000);
  });

  it("derives the registration allowance from REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS", () => {
    const details = clientRegistrationEnvironmentDetails(
      expectResultValue(
        parseClientConfiguration(
          JSON.stringify({
            mcpServers: {
              rea: {
                command: "rea",
                args: ["mcp"],
                env: {
                  REA_ANALYSIS_PROVIDER: "ghidra",
                  REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: "600",
                },
              },
            },
          }),
          "json",
        ),
      ),
      undefined,
      HOST_PLATFORM.platform,
    );
    if (!details.ok) throw details.error;
    expect(details.value.timeoutInputs).toMatchObject({
      analysisProvider: "ghidra",
      ghidraDecompileTimeoutMs: 600_000,
    });
    const timeoutInputs = details.value.timeoutInputs;
    if (timeoutInputs === undefined)
      throw new Error("Expected resolved decompile timeout inputs");
    expect(recommendedMcpToolTimeoutMs(timeoutInputs)).toBe(1_050_000);
  });

  it("forwards selected launch and response limits without copying transport credentials or unrelated settings", () => {
    expect(
      explicitSetupRegistrationEnvironment({
        REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: "600",
        REA_ASAR_MAX_HEADER_BYTES: "33554432",
        REA_MCP_MAX_RESPONSE_BYTES: "20971520",
        REA_TOKEN: "transport-only",
        UNRELATED: "dropped",
      }),
    ).toEqual({
      REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: "600",
      REA_ASAR_MAX_HEADER_BYTES: "33554432",
      REA_MCP_MAX_RESPONSE_BYTES: "20971520",
    });
  });
});
