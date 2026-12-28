import { expect, it } from "vitest";
import { RecordingIdaMcp } from "../../tests/fixtures/idaMcp.js";
import { IdaOperationRunner } from "./IdaOperationRunner.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";

const target: BinaryTarget = {
  path: "/fixture/target.elf",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
};

it("rejects invalid string addresses before reading and resolves canonical selectors", async () => {
  const producer = new RecordingIdaMcp(target, "attached");
  const runner = new IdaOperationRunner(producer, "native");
  producer.overrideCall = (tool) =>
    tool === "find_regex"
      ? {
          matches: [
            { addr: "0x10", string: "selected" },
            { addr: "0x20", string: "other" },
          ],
          cursor: { done: true },
        }
      : undefined;

  await expect(
    runner.run("list_strings", { address: "invalid" }),
  ).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: [], code: "invalid_format" })],
  });
  expect(producer.calls).toEqual([]);
  expect(await runner.run("list_strings", { address: "0X0010" })).toEqual([
    { address: "0x10", value: "selected" },
  ]);
  expect(await runner.run("list_strings", { address: "0x30" })).toEqual([]);
});

it("rejects file coordinates before any symbol lookup", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.resolve("file-offset:0x10", "procedure_pseudo_code"),
  ).rejects.toMatchObject({
    _tag: "AnalysisInputError",
    operation: "procedure_pseudo_code",
    issues: [
      {
        path: ["procedure"],
        message: expect.stringContaining("source-file coordinates"),
      },
    ],
  });
  expect(producer.calls).toEqual([]);
  expect(await runner.resolve("main")).toEqual({
    address: "0x1000",
    name: "main",
  });
});

it("reads native xref rows as source addresses and retains the raw response", async () => {
  const producer = new RecordingIdaMcp(target, "attached");
  const runner = new IdaOperationRunner(producer, "native");
  const response = [
    {
      xrefs: [
        {
          addr: "0x1004",
          type: "code",
          fn: { addr: "0x1000", name: "main", size: { bytes: 32 } },
        },
      ],
      more: false,
      error: null,
    },
  ];
  producer.overrideCall = (tool) =>
    tool === "xrefs_to" ? response : undefined;
  expect(await runner.xrefs("0x1000")).toEqual(["0x1004"]);
  expect(runner.raw).toEqual([
    {
      tool: "xrefs_to",
      arguments: { addrs: ["0x1000"], limit: 1000 },
      result: response,
    },
  ]);
});

it.each([
  ["functions", "list_funcs", "modern"],
  ["strings", "find_regex", "native"],
] as const)(
  "%s inventory rejects repeated and backward offsets before a third request",
  async (inventory, tool, protocol) => {
    for (const next of [2, 1]) {
      const producer = new RecordingIdaMcp(
        target,
        protocol === "native" ? "attached" : "headless",
      );
      producer.overrideCall = (name) => {
        if (name !== tool || producer.calls.length > 2)
          throw new Error("Unexpected inventory request");
        const nextOffset = producer.calls.length === 1 ? 2 : next;
        return tool === "find_regex"
          ? { matches: [], cursor: { next: nextOffset } }
          : [{ data: [], next_offset: nextOffset }];
      };
      const runner = new IdaOperationRunner(producer, protocol);
      await expect(runner[inventory]()).rejects.toMatchObject({
        _tag: "AnalysisProtocolError",
      });
      expect(producer.calls).toEqual(
        [0, 2].map((offset) => ({
          name: tool,
          args:
            tool === "find_regex"
              ? { pattern: "[\\s\\S]*", offset, limit: 100 }
              : { queries: { offset, count: 100 } },
        })),
      );
    }
  },
);

it("reads bytes with get_bytes inside a surveyed segment", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return { segments: [{ start: "0x100000000", end: "0x100001000" }] };
    if (tool === "get_bytes")
      return [{ addr: "0x10000080d", data: "0x36 0x11 0x6 0xff" }];
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x10000080d", length: 4 }),
  ).resolves.toEqual({
    address: "0x10000080d",
    requested_bytes: 4,
    returned_bytes: 4,
    bytes_hex: "361106ff",
    complete: true,
  });
  expect(producer.calls.map((call) => call.name)).toEqual([
    "survey_binary",
    "get_bytes",
  ]);
  expect(producer.calls[1]?.args).toEqual({
    regions: [{ addr: "0x10000080d", size: 4 }],
  });
});

it("truncates read_bytes at the end of the containing segment", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return { segments: [{ start: "0x1000", end: "0x1010" }] };
    if (tool === "get_bytes") return [{ addr: "0x100e", data: "0xaa 0xbb" }];
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x100e", length: 4 }),
  ).resolves.toEqual({
    address: "0x100e",
    requested_bytes: 4,
    returned_bytes: 2,
    bytes_hex: "aabb",
    complete: false,
  });
  expect(producer.calls[1]?.args).toEqual({
    regions: [{ addr: "0x100e", size: 2 }],
  });
});

it("rejects a get_bytes reply with more bytes than requested", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return { segments: [{ start: "0x1000", end: "0x1010" }] };
    if (tool === "get_bytes")
      return [{ addr: "0x100e", data: "0xaa 0xbb 0xcc" }];
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x100e", length: 2 }),
  ).rejects.toThrowError(/returned 3 bytes/u);
});

it("reads across adjacent segments as one loaded range", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return {
        segments: [
          { start: "0x1000", end: "0x1010" },
          { start: "0x1010", end: "0x1020" },
        ],
      };
    if (tool === "get_bytes")
      return [{ addr: "0x100e", data: "0xaa 0xbb 0xcc 0xdd" }];
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x100e", length: 4 }),
  ).resolves.toEqual({
    address: "0x100e",
    requested_bytes: 4,
    returned_bytes: 4,
    bytes_hex: "aabbccdd",
    complete: true,
  });
  // Adjacent segments are one contiguous loaded range: a single
  // get_bytes call with the combined size.
  expect(producer.calls.map((call) => call.name)).toEqual([
    "survey_binary",
    "get_bytes",
  ]);
  expect(producer.calls[1]?.args).toEqual({
    regions: [{ addr: "0x100e", size: 4 }],
  });
});

it("reads no bytes for an address outside every segment", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return { segments: [{ start: "0x1000", end: "0x1010" }] };
    if (tool === "get_bytes") throw new Error("get_bytes must not be called");
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x2000", length: 4 }),
  ).resolves.toEqual({
    address: "0x2000",
    requested_bytes: 4,
    returned_bytes: 0,
    bytes_hex: "",
    complete: false,
  });
  expect(producer.calls.map((call) => call.name)).toEqual(["survey_binary"]);
});

it("rejects a get_bytes reply for a different address", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return { segments: [{ start: "0x100000000", end: "0x100001000" }] };
    if (tool === "get_bytes")
      return [{ addr: "0x10000080e", data: "0x36 0x11" }];
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x10000080d", length: 2 }),
  ).rejects.toThrowError(/instead of requested/u);
});

it("rejects multiple get_bytes region replies", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (tool) => {
    if (tool === "survey_binary")
      return { segments: [{ start: "0x100000000", end: "0x100001000" }] };
    if (tool === "get_bytes")
      return [
        { addr: "0x10000080d", data: "0x36" },
        { addr: "0x10000080e", data: "0x11" },
      ];
    return undefined;
  };
  const runner = new IdaOperationRunner(producer, "modern");

  await expect(
    runner.run("read_bytes", { address: "0x10000080d", length: 2 }),
  ).rejects.toThrowError(/region replies/u);
});

it("refuses read_bytes when survey_binary is not advertised", async () => {
  const producer = new RecordingIdaMcp(target, "headless");
  const runner = new IdaOperationRunner(producer, "modern", undefined, {
    surveyAvailable: false,
  });

  await expect(
    runner.run("read_bytes", { address: "0x1000", length: 4 }),
  ).rejects.toThrowError(/survey_binary/u);
  expect(producer.calls).toEqual([]);
});
