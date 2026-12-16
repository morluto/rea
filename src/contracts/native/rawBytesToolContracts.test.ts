import { expect, it } from "vitest";

import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "./binaryDiagnosticsToolContracts.js";

const contractNamed = (name: "inspect_raw_bytes" | "search_raw_bytes") => {
  const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
    (candidate) => candidate.name === name,
  );
  if (contract === undefined) throw new Error("Expected raw-byte contract");
  return contract;
};
const inspect = contractNamed("inspect_raw_bytes");
const search = contractNamed("search_raw_bytes");

it("explains the difference between a raw file offset and a program memory address", () => {
  for (const contract of [inspect, search]) {
    expect(contract.description).toContain("RAW FILE OFFSET");
    expect(contract.description).toContain("not a program memory address");
  }
  expect(inspect.description).toContain("read_bytes");
  expect(search.description).toContain("search_bytes");
});

it("keeps public inputs closed with caller-selected work budgets", () => {
  expect(
    inspect.inputSchema.parse({ path: "/file", length: 16 }),
  ).toMatchObject({ offset: 0, length: 16 });
  expect(
    inspect.inputSchema.safeParse({ path: "/file", length: 16, extra: 1 })
      .success,
  ).toBe(false);
  expect(
    inspect.inputSchema.safeParse({ path: "/file", length: 4097 }).success,
  ).toBe(true);
  expect(
    inspect.inputSchema.safeParse({
      path: "/file",
      length: 16,
      max_work_bytes: 0,
    }).success,
  ).toBe(false);
  expect(inspect.description).toContain("max_work_bytes");
  expect(search.description).toContain("max_work_bytes");
  expect(
    search.inputSchema.parse({ path: "/file", pattern: "50 45" }),
  ).toMatchObject({ start_offset: 0, max_matches: 100, context_lines: 0 });
  expect(
    search.inputSchema.safeParse({ path: "/file", pattern: "??" }).success,
  ).toBe(false);
});

it("requires absolute local paths for both public inputs", () => {
  for (const [contract, input] of [
    [inspect, { length: 1 }],
    [search, { pattern: "50" }],
  ] as const) {
    expect(
      contract.inputSchema.safeParse({ ...input, path: "relative.bin" })
        .success,
    ).toBe(false);
    expect(
      contract.inputSchema.safeParse({ ...input, path: "/file" }).success,
    ).toBe(true);
  }
});

it("declares both tools read-only evidence producers that return target content", () => {
  for (const contract of [inspect, search]) {
    expect(contract.effects).toMatchObject({
      mutatesTarget: false,
      writesFilesystem: false,
      launchesProcess: false,
      executesForeignCode: false,
      idempotent: true,
    });
    expect(contract.returnsTargetContent).toBe(true);
  }
});
