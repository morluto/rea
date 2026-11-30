import { expect, it } from "vitest";

import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import {
  NO_OPEN_TARGET_RECOVERY,
  NoBinaryOpenError,
} from "../domain/configurationErrors.js";
import { parseMcpToolError } from "../../tests/fixtures/mcpToolError.js";
import { SCOPED_NO_TARGET_RECOVERY } from "./recoveryInstructions.js";
import { ToolResultDelivery } from "./ToolResultDelivery.js";

const inputError = (operation: string) =>
  new AnalysisInputError(
    operation,
    { userMessage: `The arguments for ${operation} do not match.` },
    [{ path: ["path"], reason: "unknown_argument" }],
  );

const deliver = (delivery: ToolResultDelivery, operation: string) =>
  parseMcpToolError(delivery.toErrorToolResult(inputError(operation), true))
    .error;

it("names open_binary when an active-target tool fails before a target is open", () => {
  const closed = new ToolResultDelivery(
    64 * 1024,
    () => ({}),
    undefined,
    undefined,
    () => true,
  );
  const error = deliver(closed, "search_strings");
  expect(error.code).toBe("invalid_request");
  expect(error.remediation.action).toBe(NO_OPEN_TARGET_RECOVERY);
  expect(error.message.startsWith(NO_OPEN_TARGET_RECOVERY)).toBe(true);
  expect(error.details?.issues).toEqual([
    expect.objectContaining({ path: ["path"], reason: "unknown_argument" }),
  ]);

  const standalone = deliver(closed, "inspect_go_binary");
  expect(standalone.remediation.action).toContain("declared input schema");
  expect(standalone.remediation.action).not.toContain("open_binary");
});

it("keeps schema remediation after a target is open and on a fixed server", () => {
  const open = new ToolResultDelivery(
    64 * 1024,
    () => ({}),
    undefined,
    undefined,
    () => false,
  );
  const fixed = new ToolResultDelivery(64 * 1024);
  for (const delivery of [open, fixed]) {
    const error = deliver(delivery, "search_strings");
    expect(error.remediation.action).toContain("declared input schema");
    expect(error.remediation.action).not.toContain("open_binary");
  }
});

it("uses the scoped recovery when this connection does not advertise open_binary", () => {
  const delivery = new ToolResultDelivery(
    64 * 1024,
    () => ({}),
    SCOPED_NO_TARGET_RECOVERY,
    undefined,
    () => true,
  );
  const error = deliver(delivery, "search_strings");
  expect(error.remediation.action).toBe(SCOPED_NO_TARGET_RECOVERY);
  expect(error.message.startsWith(SCOPED_NO_TARGET_RECOVERY)).toBe(true);
});

it("leaves the existing no-target failure unchanged", () => {
  const delivery = new ToolResultDelivery(
    64 * 1024,
    () => ({}),
    undefined,
    undefined,
    () => true,
  );
  const error = parseMcpToolError(
    delivery.toErrorToolResult(new NoBinaryOpenError(), false),
  ).error;
  expect(error.code).toBe("target_unavailable");
  expect(error.message).toBe(NO_OPEN_TARGET_RECOVERY);
  expect(error.remediation.action).toBe(NO_OPEN_TARGET_RECOVERY);
});
