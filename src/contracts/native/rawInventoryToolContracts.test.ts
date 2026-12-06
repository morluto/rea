import { expect, it } from "vitest";

import { toolContract } from "../toolContracts.js";

const inventory = toolContract("inspect_raw_inventory");
const read = toolContract("read_file_bytes");

it("explains the difference between a raw file offset and a program memory address", () => {
  for (const contract of [inventory, read]) {
    expect(contract.description).toContain("RAW FILE OFFSET");
    expect(contract.description).toContain("not a program memory address");
  }
  expect(read.description).toContain("read_bytes");
  expect(inventory.description).toContain("read_file_bytes");
});

it("keeps both public inputs closed and bounded", () => {
  expect(inventory.inputSchema.parse({ path: "/file" })).toMatchObject({
    offset: 0,
    max_candidates: 64,
    probe_streams: true,
  });
  expect(
    inventory.inputSchema.safeParse({ path: "/file", extra: 1 }).success,
  ).toBe(false);
  expect(
    inventory.inputSchema.safeParse({ path: "/file", max_candidates: 0 })
      .success,
  ).toBe(false);
  expect(
    inventory.inputSchema.safeParse({ path: "/file", max_candidates: 1025 })
      .success,
  ).toBe(false);
  expect(read.inputSchema.parse({ path: "/file", length: 16 })).toMatchObject({
    offset: 0,
    length: 16,
  });
  expect(
    read.inputSchema.safeParse({ path: "/file", length: 4097 }).success,
  ).toBe(false);
  expect(read.inputSchema.safeParse({ path: "/file", length: 0 }).success).toBe(
    false,
  );
  expect(
    read.inputSchema.safeParse({ path: "/file", length: 16, extra: 1 }).success,
  ).toBe(false);
  expect(
    read.inputSchema.safeParse({
      path: "/file",
      length: 16,
      expected_sha256: "not a digest",
    }).success,
  ).toBe(false);
});

it("requires absolute local paths for both public inputs", () => {
  for (const [contract, input] of [
    [inventory, {}],
    [read, { length: 1 }],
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
  for (const contract of [inventory, read]) {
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
