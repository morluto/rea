import { expect, it } from "vitest";
import { DEFAULT_SWF_READER_LIMITS } from "../../../src/domain/artifactReaderLimits.js";
import { createSwfDecoder } from "../../../src/domain/swfMovie.js";
import { swfMovie, swfTag } from "../../fixtures/swfMovie.js";

const bits = (value: number, width: number) =>
  (value & ((1 << width) - 1)).toString(2).padStart(width, "0");

const pack = (data: string) =>
  Buffer.from(
    Array.from({ length: Math.ceil(data.length / 8) }, (_, index) =>
      Number.parseInt(
        data.substring(index * 8, index * 8 + 8).padEnd(8, "0"),
        2,
      ),
    ),
  );

const decode = (bytes: Buffer) => {
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  if (!written.ok) return written;
  const result = decoder.value.finish();
  if (!result.ok) return result;
  if (!("shapes" in result.value)) throw new Error("Expected synchronous SWF");
  return { ok: true, value: result.value } as const;
};

it("reads the extended fill style count in DefineShape", () => {
  const bounds = pack(
    bits(12, 5) + bits(0, 12) + bits(2000, 12) + bits(0, 12) + bits(2000, 12),
  );
  const payload = Buffer.concat([
    Buffer.of(41, 0),
    bounds,
    Buffer.from([0xff, 1, 0, 0, 0, 255, 0, 0, 0x10]),
    Buffer.of(0),
  ]);
  const result = decode(swfMovie([swfTag(2, payload)]));
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.shapes).toMatchObject([
    { metadata: { tag_code: 2, character_id: 41, conversion: "svg" } },
  ]);
  expect(result.value.shapes[0]!.bytes.toString("utf8")).toContain(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"',
  );
});
