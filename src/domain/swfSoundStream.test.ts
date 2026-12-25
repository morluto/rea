import { describe, expect, it } from "vitest";

import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { createSwfDecoder } from "./swfMovie.js";
import { SwfSoundStream } from "./swfSoundStream.js";

const decode = (bytes: Uint8Array) => {
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  return written.ok ? decoder.value.finish() : written;
};

const streamHeader = (flags: number) =>
  swfTag(45, Buffer.of(flags, 0x30, 1, 0));

describe("SoundStreamHead reserved header bits", () => {
  it.each([0x1f, 0x8f, 0xff])("rejects the header byte %#", (flags) => {
    expect(
      SwfSoundStream.read(45, Buffer.of(flags, 0x30, 1, 0), 0, null),
    ).toBeUndefined();
  });

  it.each([0x1f, 0x8f, 0xff])(
    "skips the stream with the header byte %#",
    (flags) => {
      const parsed = decode(swfMovie([streamHeader(flags)]));
      if (!parsed.ok) throw new Error(parsed.error.message);
      if ("lzma" in parsed.value) throw new Error("Expected FWS or CWS");
      expect(parsed.value.soundStreams).toHaveLength(0);
      expect(parsed.value.streamLimitations).toHaveLength(1);
    },
  );

  it("keeps a stream whose reserved bits are clear", () => {
    const parsed = decode(
      swfMovie([streamHeader(0x0f), swfTag(19, Buffer.of(1, 2)), swfTag(1)]),
    );
    if (!parsed.ok) throw new Error(parsed.error.message);
    if ("lzma" in parsed.value) throw new Error("Expected FWS or CWS");
    expect(parsed.value.soundStreams).toHaveLength(1);
    expect(
      parsed.value.soundStreams[0]?.joined?.bytes.toString("ascii", 0, 4),
    ).toBe("RIFF");
    expect(parsed.value.streamLimitations).toHaveLength(0);
  });
});
