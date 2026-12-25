import { expect, it } from "vitest";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { createSwfDecoder } from "./swfMovie.js";

const decodeDefineButton2 = (button: readonly number[]) => {
  const bytes = swfMovie([swfTag(34, Buffer.from(button))]);
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  return written.ok ? decoder.value.finish() : written;
};

// ButtonId, TrackAsMenu, ActionOffset=4, reserved record flag 0xC0,
// record terminator, then one final action record (size 0, RELEASE, stop()).
const reservedRecordWithActions = [5, 0, 0, 4, 0, 0xc0, 0, 0, 0, 1, 0, 7, 0];

// ButtonId, TrackAsMenu, ActionOffset=10, one valid UP record at 1:1,
// record terminator, then one final action record.
const validRecordWithActions = [
  5, 0, 0, 10, 0, 1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 7, 0,
];

it("rejects a DefineButton2 action list preceded by a reserved record flag", () => {
  expect(decodeDefineButton2(reservedRecordWithActions)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("keeps a DefineButton2 with a valid record list and actions", () => {
  const result = decodeDefineButton2(validRecordWithActions);
  if (!result.ok) throw new Error(result.error.message);
  if (!("scripts" in result.value)) throw new Error("Missing action lists");
  expect(result.value.scripts).toMatchObject([
    {
      metadata: {
        tag_code: 34,
        button: { character_id: 5 },
        reconstruction: { status: "inferred", source: "stop();" },
      },
    },
  ]);
});
