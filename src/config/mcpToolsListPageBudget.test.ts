import { expect, it } from "vitest";
import {
  expectResultError,
  expectResultValue,
} from "../../tests/support/expectResultValue.js";
import { parseMcpToolsListPageBudget } from "./mcpToolsListPageBudget.js";

const setting = "REA_MCP_TOOLS_LIST_PAGE_BYTES";

it.each([
  [undefined, 917_504, "default"],
  ["1048576", 1_048_576, "setting"],
] as const)("resolves tools/list page bytes for %j", (input, bytes, source) => {
  expect(expectResultValue(parseMcpToolsListPageBudget(input))).toEqual({
    setting,
    bytes,
    source,
    defaultBytes: 917_504,
    floorBytes: 1,
    maximumBytes: 1_048_576,
  });
});

it.each(["0", "-1", "1.5", "1048577", " 917504", "abc"])(
  "refuses %s instead of ignoring it",
  (value) => {
    const error = expectResultError(parseMcpToolsListPageBudget(value));
    expect(error.settings).toEqual([
      { setting, constraint: expect.stringContaining(setting) },
    ]);
  },
);
