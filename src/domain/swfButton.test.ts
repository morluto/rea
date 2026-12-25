import { describe, expect, it } from "vitest";
import {
  swfBinaryData,
  swfMovie,
  swfTag,
} from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { createSwfDecoder } from "./swfMovie.js";

const decodeButton2 = (button: readonly number[]) => {
  const bytes = swfMovie([swfTag(34, Buffer.from(button))]);
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  return written.ok ? decoder.value.finish() : written;
};

const decode = (button: readonly number[]) => {
  const bytes = swfMovie([
    swfTag(7, Buffer.from(button)),
    swfTag(12, Buffer.from([7, 0])),
    swfBinaryData(9, Buffer.from("kept")),
  ]);
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  return written.ok ? decoder.value.finish() : written;
};

describe("DefineButton records and release actions", () => {
  it.each([
    ["no records", [1, 0, 0]],
    ["one record", [5, 0, 1, 2, 0, 1, 0, 0, 0]],
  ])("keeps the other scripts and binary data with %s", (_, button) => {
    const result = decode(button);
    if (!result.ok) throw new Error(result.error.message);
    if (!("scripts" in result.value)) throw new Error("Missing action lists");
    expect(result.value.scripts.map(({ metadata }) => metadata)).toMatchObject([
      {
        tag_code: 12,
        button: null,
        reconstruction: { status: "inferred", source: "stop();" },
      },
    ]);
    expect(
      result.value.binaryData.map(({ bytes }) => Buffer.from(bytes).toString()),
    ).toEqual(["kept"]);
  });

  it.each([0, 14])(
    "skips a filter list and blend mode %i before the actions",
    (mode) => {
      const result = decode([
        5,
        0,
        0x31,
        2,
        0,
        1,
        0,
        0,
        1,
        1,
        ...Array<number>(9).fill(0),
        mode,
        0,
        7,
        0,
      ]);
      if (!result.ok) throw new Error(result.error.message);
      if (!("scripts" in result.value)) throw new Error("Missing action lists");
      expect(
        result.value.scripts
          .filter(({ metadata }) => metadata.tag_code === 7)
          .map(({ metadata }) => metadata),
      ).toMatchObject([
        {
          tag_code: 7,
          handler_header: "on (release)",
          button: { character_id: 5, conditions: null, key_code: null },
          reconstruction: { status: "inferred", source: "stop();" },
        },
      ]);
      expect(
        result.value.binaryData.map(({ bytes }) =>
          Buffer.from(bytes).toString(),
        ),
      ).toEqual(["kept"]);
    },
  );

  it.each([
    ["a missing record list", [1, 0]],
    ["a reserved blend mode", [5, 0, 0x21, 2, 0, 1, 0, 0, 15, 0, 7, 0]],
    ["the last reserved blend mode", [5, 0, 0x21, 2, 0, 1, 0, 0, 255, 0, 7, 0]],
    ["a missing blend mode", [5, 0, 0x21, 2, 0, 1, 0, 0]],
    [
      "a truncated filter with a blend flag",
      [5, 0, 0x31, 2, 0, 1, 0, 0, 1, 1, 0],
    ],
    ["a reserved record flag", [5, 0, 0x41, 2, 0, 1, 0, 0, 0]],
    ["a zero character ID", [0, 0, 0]],
    ["an unterminated record", [5, 0, 1, 2, 0, 1, 0, 0]],
    ["a record cut after its flags", [5, 0, 1]],
  ])("still rejects %s", (_, button) => {
    expect(decode(button)).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  });
});

describe("DefineButton2 records without actions", () => {
  const header = [5, 0, 0, 0, 0];
  const record = [1, 2, 0, 1, 0, 0, 0];

  it("requires a terminator even after a complete record", () => {
    expect(decodeButton2([...header, ...record])).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  });

  it("accepts terminated empty and nonempty record lists", () => {
    expect(decodeButton2([...header, 0])).toMatchObject({ ok: true });
    expect(decodeButton2([...header, ...record, 0])).toMatchObject({
      ok: true,
    });
  });
});
