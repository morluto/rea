import { expect, it } from "vitest";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { expectResultError } from "../../tests/support/expectResultValue.js";
import { parseMcpInputBudget } from "./mcpInputBudget.js";

it.each([
  [undefined, 1024],
  ["1", 1],
  ["8192", 8192],
  [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
] as const)("resolves the MCP input allowance for %j", (input, value) => {
  expect(parseMcpInputBudget(input)).toEqual({ ok: true, value });
});

it.each([
  "",
  "0",
  "-1",
  "1.5",
  "Infinity",
  "1e5",
  "0x100",
  " 42",
  "9007199254740992",
])("refuses invalid allowance %s without disabling admission", (value) => {
  const error = expectResultError(parseMcpInputBudget(value));
  expect(error).toBeInstanceOf(ConfigurationError);
  expect(error.settings).toEqual([
    {
      setting: "REA_MCP_MAX_INPUT_ELEMENTS",
      constraint: expect.stringContaining("positive decimal safe integer"),
    },
  ]);
});
