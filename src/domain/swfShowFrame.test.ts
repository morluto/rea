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

it("rejects a ShowFrame tag with a payload", () => {
  const result = decode(swfMovie([swfTag(1, Buffer.of(0))]));
  expect(result).toMatchObject({ ok: false, error: { kind: "malformed" } });
});
