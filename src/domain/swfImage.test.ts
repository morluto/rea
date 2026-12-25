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
    const payload =
      code === 21
        ? Buffer.concat([Buffer.of(1, 0), jpeg])
        : splitImagePayload(code, jpeg);
    const tag = swfTag(code, payload);

    expect(image(version, tag).metadata).toMatchObject({
      conversion: "unsupported",
      image_format: null,
    });
    expect(image(minimum, tag).metadata).toMatchObject({
      conversion: "embedded",
      image_format: "jpeg",
    });
  },
);
