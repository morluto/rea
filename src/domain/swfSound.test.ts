import { expect, it } from "vitest";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { createSwfDecoder } from "./swfMovie.js";

const decode = (bytes: Buffer) => {
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  if (!written.ok) return written;
  return decoder.value.finish();
};

const sound = (format: number) => {
  const payload = Buffer.from([1, 0, (format << 4) | 0x0f, 1, 0, 0, 0]);
  return swfTag(
    14,
    format === 2 ? Buffer.concat([payload, Buffer.alloc(2)]) : payload,
  );
};

it.each([7, 8, 9, 10, 12, 13, 14, 15])(
  "rejects a reserved DefineSound format %i",
  (format) => {
    expect(decode(swfMovie([sound(format)]))).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  },
);

it.each([0, 1, 2, 3, 4, 5, 6, 11])(
  "keeps a defined DefineSound format %i",
  (format) => {
    expect(decode(swfMovie([sound(format)])).ok).toBe(true);
  },
);
