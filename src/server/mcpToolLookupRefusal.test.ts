import { ProtocolErrorCode } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import { mcpToolLookupRefusal } from "./mcpToolLookupRefusal.js";

it.each([
  { code: ProtocolErrorCode.InvalidRequest, message: "Tool alpha disabled" },
  { code: ProtocolErrorCode.InvalidParams, message: "Tool beta disabled" },
  {
    code: ProtocolErrorCode.InvalidParams,
    message: "Tool alpha not found in input",
  },
])("leaves unrelated protocol errors untouched ($message)", (error) => {
  const advertised = vi.fn(() => ({ tools: [], discoveryAvailable: false }));
  const disabledReason = vi.fn(() => undefined);
  expect(
    mcpToolLookupRefusal("alpha", error, { advertised, disabledReason }),
  ).toBeUndefined();
  expect(advertised).not.toHaveBeenCalled();
  expect(disabledReason).not.toHaveBeenCalled();
});
