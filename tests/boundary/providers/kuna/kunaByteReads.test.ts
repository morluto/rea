import { expect, it } from "vitest";

import type { JsonValue } from "../../../../src/domain/jsonValue.js";
import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { fakeKunaCalls, type FakeKunaBehavior } from "./fakeKuna.js";
import { session, unprovenCleanupLauncher } from "./kunaSessionFixture.js";

const DATA = {
  start: 0x4000,
  hex: "00112233445566778899aabbccddeeff" + "0000000000000000",
  memory: 0x28,
  fileOffset: 0x3000,
};
const IMAGE = {
  segments: [DATA, { start: 0x20000, hex: "c3", memory: 1, fileOffset: 0 }],
} satisfies FakeKunaBehavior;

const posix = it.skipIf(process.platform === "win32");

const open = async (behavior: FakeKunaBehavior) => {
  const fixture = await session("rea-kuna-bytes-", behavior);
  const client = fixture.open();
  const read = async (address: string, length = 256) => {
    const answer = await client.execute("read_bytes", { address, length }, {});
    if (!answer.ok) throw answer.error;
    return {
      result: answer.value.result as Record<string, JsonValue>,
      bytes: (answer.value.rawResult as { bytes: Record<string, JsonValue> })
        .bytes,
      limitations: (answer.value.limitations ?? []).join("\n"),
    };
  };
  const reads = async () =>
    (await fakeKunaCalls(fixture.kuna)).filter(
      ({ argv }) => argv[0] === "read",
    );
  return { client, read, reads };
};

posix("returns file bytes with where they came from", async () => {
  const { read } = await open(IMAGE);
  const { result, bytes } = await read("0x4004", 4);
  expect(result).toEqual({
    address: "0x4004",
    requested_bytes: 4,
    returned_bytes: 4,
    bytes_hex: "44556677",
    complete: true,
  });
  expect(bytes).toMatchObject({
    stopped: null,
    file_ranges: [{ start: "0x4004", end: "0x4008", file_offset: 0x3004 }],
    fixups: [],
  });
});

posix("stops before memory the file does not hold", async () => {
  const { read } = await open(IMAGE);
  const crossing = await read("0x4014", 16);
  expect(crossing.result).toMatchObject({
    returned_bytes: 4,
    bytes_hex: "00000000",
    complete: false,
  });
  expect(crossing.bytes).toMatchObject({
    stopped: { address: "0x4018", reason: "zero-fill" },
  });
  const inside = await read("0x4020", 4);
  expect(inside.result).toMatchObject({ returned_bytes: 0, bytes_hex: "" });
  expect(inside.bytes).toMatchObject({
    stopped: { address: "0x4020", reason: "zero-fill" },
    file_ranges: [],
  });
});

posix("tells a segment end and an unmapped start apart", async () => {
  const { read } = await open(IMAGE);
  const last = await read("0x20000", 4);
  expect(last.result).toMatchObject({ bytes_hex: "c3", complete: false });
  expect(last.bytes).toMatchObject({
    stopped: { address: "0x20001", reason: "segment-end" },
  });
  const unmapped = await read("0x900000", 4);
  expect(unmapped.result).toMatchObject({
    returned_bytes: 0,
    complete: false,
  });
  expect(unmapped.bytes).toMatchObject({
    stopped: { address: "0x900000", reason: "unmapped" },
  });
});

posix("keeps loader pointers and file bytes apart", async () => {
  const { read } = await open({
    segments: [{ ...DATA, hex: "0000000000000000" + "2440000000000000" }],
    fixups: [
      {
        address: 0x4000,
        kind: "bind",
        symbol: "_malloc",
        target: null,
        file_bytes: "0100000000000080",
        returned: "placeholder",
      },
      {
        address: 0x4008,
        kind: "rebase",
        symbol: null,
        target: 0x4024,
        file_bytes: "2440000000001000",
        returned: "applied",
      },
    ],
    fixupsUnread: "one chain is cut",
  });
  const { result, bytes, limitations } = await read("0x4006", 6);
  expect(result).toMatchObject({ bytes_hex: "008024400000", complete: true });
  expect(bytes.fixups).toEqual([
    {
      address: "0x4000",
      size: 8,
      kind: "bind",
      symbol: "_malloc",
      target: null,
      file_bytes: "0100000000000080",
      shown: "file",
    },
    {
      address: "0x4008",
      size: 8,
      kind: "rebase",
      symbol: null,
      target: "0x4024",
      file_bytes: "2440000000001000",
      shown: "target",
    },
  ]);
  expect(limitations).toContain("Import slots in this range");
  expect(limitations).toContain("one chain is cut");
});

posix("stops at an import slot whose file bytes are unknown", async () => {
  const { read } = await open({
    segments: [DATA],
    fixups: [
      {
        address: 0x4008,
        kind: "bind",
        symbol: "_malloc",
        target: null,
        file_bytes: null,
        returned: "placeholder",
      },
    ],
  });
  const before = await read("0x4006", 4);
  expect(before.result).toMatchObject({ bytes_hex: "6677", complete: false });
  expect(before.bytes).toMatchObject({
    stopped: { address: "0x4008", reason: "unread-slot" },
    fixups: [],
  });
  const inside = await read("0x400a", 2);
  expect(inside.result).toMatchObject({ returned_bytes: 0, bytes_hex: "" });
  expect(inside.bytes).toMatchObject({
    stopped: { address: "0x400a", reason: "unread-slot" },
    file_ranges: [],
    fixups: [],
  });
});

posix("reports unproven cleanup after an unmapped address", async () => {
  const cleanup = unprovenCleanupLauncher("read");
  const fixture = await session(
    "rea-kuna-bytes-owner-",
    IMAGE,
    {},
    cleanup.launcher,
  );
  const client = fixture.open();
  try {
    expect(
      await client.execute(
        "read_bytes",
        { address: "0x900000", length: 4 },
        {},
      ),
    ).toMatchObject({ ok: false, error: expect.any(ProviderCleanupError) });
  } finally {
    cleanup.release();
  }
});

posix("answers nearby reads from one Kuna run", async () => {
  const { read, reads } = await open(IMAGE);
  await read("0x4000", 4);
  const [later, crossing] = await Promise.all([
    read("0x4008", 8),
    read("0x4010", 64),
  ]);
  expect(later.result).toMatchObject({ bytes_hex: "8899aabbccddeeff" });
  expect(crossing.result).toMatchObject({ returned_bytes: 8 });
  expect(await reads()).toHaveLength(1);
  await read("0x20000", 1);
  expect(await reads()).toHaveLength(2);
});

posix("refuses a listing whose extent contradicts itself", async () => {
  const { client } = await open({ ...IMAGE, readExtentOff: true });
  const answer = await client.execute(
    "read_bytes",
    { address: "0x4000", length: 4 },
    {},
  );
  expect(answer.ok).toBe(false);
  if (!answer.ok)
    expect(answer.error.message).toContain(
      "its extent disagrees with the request",
    );
});
