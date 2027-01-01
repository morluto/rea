import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  embeddedImages,
  splitImagePayload,
} from "../../tests/fixtures/swfImage.js";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { createSwfDecoder } from "./swfMovie.js";

const image = (version: number, tag: Buffer) => {
  const movie = swfMovie([tag]);
  movie[3] = version;
  const decoder = createSwfDecoder(movie.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) throw new Error(decoder.error.message);
  const written = decoder.value.write(movie);
  if (!written.ok) throw new Error(written.error.message);
  const result = decoder.value.finish();
  if (!result.ok) throw new Error(result.error.message);
  if ("lzma" in result.value) throw new Error("Expected a complete movie");
  return result.value.images[0]!;
};

it.each([
  { code: 21, version: 1, minimum: 2 },
  { code: 35, version: 2, minimum: 3 },
  { code: 90, version: 9, minimum: 10 },
] as const)(
  "honors the minimum SWF version of image tag $code",
  ({ code, version, minimum }) => {
    const jpeg = embeddedImages().jpeg;
    const alpha = deflateSync(Buffer.of(0, 51, 102, 153, 204, 255));
    const payload =
      code === 21
        ? Buffer.concat([Buffer.of(1, 0), jpeg])
        : splitImagePayload(code, jpeg, alpha);
    const tag = swfTag(code, payload);

    const early = image(version, tag);
    expect(early.bytes.equals(payload)).toBe(true);
    expect(early.alpha).toBeUndefined();
    expect(early.alphaPng).toBeUndefined();
    expect(early.metadata).toMatchObject({
      character_id: code === 21 ? 1 : 37,
      ...(code === 90 ? { deblock_raw: 128 } : {}),
      conversion: "unsupported",
      image_format: null,
    });
    const supported = image(minimum, tag);
    expect(supported.bytes.equals(jpeg)).toBe(true);
    if (code === 21) expect(supported.alpha).toBeUndefined();
    else expect(supported.alpha?.bytes.equals(alpha)).toBe(true);
    expect(supported.metadata).toMatchObject({
      conversion: "embedded",
      image_format: "jpeg",
    });
  },
);

it.each([
  { code: 21, header: 2 },
  { code: 35, header: 6 },
  { code: 90, header: 8 },
])(
  "still reports a header without image data as malformed for tag $code",
  ({ code, header }) => {
    const bytes = Buffer.alloc(header);
    bytes.writeUInt16LE(1);
    const result = image(1, swfTag(code, bytes));
    expect(result.metadata.conversion).toBe("malformed");
    expect(result.bytes.equals(bytes)).toBe(true);
  },
);
