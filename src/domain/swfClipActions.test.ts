import { expect, it } from "vitest";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { formatMetadataDeclaration } from "./artifactFormatMetadata.js";
import { createSwfDecoder } from "./swfMovie.js";

const decode = (
  bytes: Buffer,
  count: number = DEFAULT_SWF_READER_LIMITS.tag_count,
) => {
  const decoder = createSwfDecoder(bytes.length, {
    ...DEFAULT_SWF_READER_LIMITS,
    tag_count: count,
  });
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  if (!written.ok) return written;
  const result = decoder.value.finish();
  if (!result.ok) return result;
  if (!("scripts" in result.value))
    throw new Error("Expected decoded action lists");
  return { ok: true, value: result.value } as const;
};
const flags = (bits: number) => [
  bits & 255,
  (bits >> 8) & 255,
  (bits >> 16) & 255,
  (bits >> 24) & 255,
];
const record = (event: number, body: number[]) => [
  ...flags(event),
  ...flags(body.length),
  ...body,
];
const placement = [0x82, 4, 0, 23, 0];
const clip = (all: number, ...actions: number[]) => [
  0,
  0,
  ...flags(all),
  ...actions,
  0,
  0,
  0,
  0,
];
const handler = clip(3, ...record(3, [7, 0]));
const movie = (bytes: number[]) => swfMovie([swfTag(26, Buffer.from(bytes))]);

it.each([
  { code: 26, minimum: 3, bytes: Buffer.of(2, 9, 0, 23, 0) },
  { code: 70, minimum: 8, bytes: Buffer.of(2, 0, 9, 0, 23, 0) },
  { code: 94, minimum: 19, bytes: Buffer.of(2, 0, 9, 0, 23, 0) },
])(
  "checks the version of placement tag $code without clip actions at SWF $minimum",
  ({ code, minimum, bytes }) => {
    const data = swfMovie([swfTag(code, bytes)]);
    data[3] = minimum - 1;
    expect(decode(data)).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
    data[3] = minimum;
    expect(decode(data)).toMatchObject({ ok: true });
  },
);

it.each([
  { code: 26, minimum: 3 },
  { code: 70, minimum: 8 },
  { code: 94, minimum: 19 },
])(
  "rejects a zero-length placement tag $code at SWF $minimum",
  ({ code, minimum }) => {
    const data = swfMovie([swfTag(code, Buffer.alloc(0))]);
    data[3] = minimum;
    expect(decode(data)).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  },
);

it("keeps a one-byte placement without clip actions valid", () => {
  expect(decode(movie([0]))).toMatchObject({
    ok: true,
    value: { scripts: [] },
  });
});

it.each(["FWS", "CWS"])(
  "extracts separate load and key handlers from a sprite placement in %s",
  (signature) => {
    const mask = 0x20000;
    const data = Buffer.from([
      ...placement,
      ...clip(3 | mask, ...record(3, [7, 0]), ...record(mask, [13, 6, 0])),
    ]);
    const sprite = Buffer.concat([
      Buffer.of(9, 0, 2, 0),
      swfTag(1),
      swfTag(26, data),
      swfTag(1),
      swfTag(0),
    ]);
    const tags = [swfTag(39, sprite)];
    const result = decode(swfMovie(tags, signature));
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.scripts).toHaveLength(2);
    const [load, key] = result.value.scripts;
    expect(load?.metadata).toMatchObject({
      tag_code: 26,
      timeline: { sprite_id: 9, frame: 2 },
      clip: {
        depth: 4,
        character_id: 23,
        event_flags: 3,
        events: ["load", "enterFrame"],
        key_code: null,
      },
      reconstruction: { source: "stop();" },
    });
    expect(key?.metadata).toMatchObject({
      clip: {
        depth: 4,
        character_id: 23,
        event_flags: mask,
        key_code: 13,
        events: ["keyPress"],
      },
      reconstruction: { source: "play();" },
    });
    const normalized = swfMovie(tags);
    for (const [script, bytes] of [
      [load!, [7, 0]],
      [key!, [6, 0]],
    ] as const) {
      expect([...script.bytes]).toEqual(bytes);
      const at = script.metadata.normalized_payload_offset;
      expect([...normalized.subarray(at, at + bytes.length)]).toEqual(bytes);
    }
  },
);

it.each([
  [1, "onClipEvent (load)"],
  [2, "onClipEvent (enterFrame)"],
  [0x100, "onClipEvent (data)"],
  [0x400, "on (press)"],
  [0x20000, 'on (keyPress "<Enter>")'],
  [0x20800, 'on (release, keyPress "<Enter>")'],
  [3, undefined],
  [0x801, undefined],
  [0x200, undefined],
  [0x40000, undefined],
] as const)(
  "maps complete clip event masks to headers %i",
  (bits, expected) => {
    const actions = bits & 0x20000 ? [13, 7, 0] : [7, 0];
    const data = movie([...placement, ...clip(bits, ...record(bits, actions))]);
    const result = decode(data);
    if (!result.ok) throw new Error(result.error.message);
    const metadata = result.value.scripts[0]!.metadata;
    expect(metadata.handler_header).toBe(expected);
    expect(metadata.reconstruction).toEqual({
      status: "inferred",
      source: "stop();",
    });
  },
);

it("respects SWF 5 short event masks and a move with no character ID", () => {
  const data = movie([
    0x81, 1, 0, 0, 0, 0x80, 1, 0x80, 1, 2, 0, 0, 0, 7, 0, 0, 0,
  ]);
  data[3] = 5;
  expect(decode(data)).toMatchObject({
    ok: true,
    value: {
      scripts: [
        {
          metadata: {
            clip: { depth: 1, character_id: null, events: ["keyUp", "data"] },
          },
        },
      ],
    },
  });
});

it("rejects later event bits in SWF 5 short records", () => {
  const data = movie([...placement, 0, 0, 0, 2, 0, 2, 2, 0, 0, 0, 7, 0, 0, 0]);
  data[3] = 5;
  expect(decode(data).ok).toBe(false);
});

it.each([
  [6, 0x40000, false],
  [7, 0x40000, true],
] as const)("checks event availability for SWF %i", (version, event, valid) => {
  const data = movie([...placement, ...clip(event, ...record(event, [7, 0]))]);
  data[3] = version;
  expect(decode(data).ok).toBe(valid);
});

it("skips a matrix, alpha color transform, ratio, instance name and clipping depth", () => {
  const data = movie([
    0xfe,
    1,
    0,
    5,
    0,
    0,
    0xc4,
    0,
    1,
    0,
    120,
    0,
    2,
    0,
    ...handler,
  ]);
  expect(decode(data)).toMatchObject({
    ok: true,
    value: {
      scripts: [
        {
          metadata: {
            clip: { character_id: 5 },
            reconstruction: { source: "stop();" },
          },
        },
      ],
    },
  });
});

it("compares event declarations independently of identical action bytes", () => {
  const result = decode(
    swfMovie(
      [1, 2].map((event) =>
        swfTag(
          26,
          Buffer.from([...placement, ...clip(event, ...record(event, [7, 0]))]),
        ),
      ),
    ),
  );
  if (!result.ok) throw new Error(result.error.message);
  const [a, b] = result.value.scripts.map((script) =>
    formatMetadataDeclaration(script.metadata),
  );
  expect(a).toBeDefined();
  expect(a).not.toEqual(b);
});

it("counts each handler against the shared action list allowance", () => {
  const data = movie([
    ...placement,
    ...clip(7, ...record(1, [0]), ...record(2, [0]), ...record(4, [0])),
  ]);
  expect(decode(data, 2)).toMatchObject({
    ok: false,
    error: { readerLimit: { parameter: "artifact_limits.swf.tag_count" } },
  });
});

it.each([
  [0x82, 0, 0, 23, 0, ...handler],
  [0x82, 4, 0, 0, 0, ...handler],
  [...placement, 1, 0, ...handler.slice(2)],
  [...placement, ...clip(1, ...record(2, [7, 0]))],
  [...placement, ...clip(1, ...record(1, []))],
  [...placement, ...clip(0x20000, ...record(0x20000, [13]))],
  [...placement, ...clip(0x80000, ...record(0x80000, [7, 0]))],
  [...placement, ...clip(1, ...flags(1), ...flags(100), 7, 0)],
  [...placement, ...handler.slice(0, -1)],
  [...placement, ...handler, 0],
  [0x86, 4, 0, 23, 0, 255],
  [0xa2, 4, 0, 23, 0, 65, 66],
  [0x81, 0],
])("rejects an invalid placement or clip record %#", (...bytes) => {
  expect(decode(movie(bytes))).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("leaves placements without the clip-actions flag alone", () => {
  expect(decode(movie([2, 4, 0, 23, 0]))).toMatchObject({
    ok: true,
    value: { scripts: [] },
  });
});

it("reads a final handler when its SWF 6 terminator is only the lower zero half", () => {
  const data = movie([
    ...placement,
    ...clip(3, ...record(3, [7, 0])).slice(0, -2),
  ]);
  data[3] = 15;
  expect(decode(data)).toMatchObject({
    ok: true,
    value: {
      scripts: [
        {
          metadata: {
            clip: {
              depth: 4,
              character_id: 23,
              event_flags: 3,
              events: ["load", "enterFrame"],
            },
            reconstruction: { source: "stop();" },
          },
        },
      ],
    },
  });
});

it.each([5, 6, 13])(
  "treats a terminated event table without records as empty in SWF %i",
  (version) => {
    const width = version === 5 ? 2 : 4;
    const empty = Buffer.concat([
      Buffer.from(placement),
      Buffer.alloc(2 + 2 * width),
    ]);
    const data = swfMovie([swfTag(26, empty), swfTag(12, Buffer.of(7, 0))]);
    data[3] = version;
    expect(decode(data)).toMatchObject({
      ok: true,
      value: {
        scripts: [
          { metadata: { tag_code: 12, reconstruction: { source: "stop();" } } },
        ],
      },
    });
    for (const invalid of [
      empty.subarray(0, -1),
      Buffer.concat([empty, Buffer.of(0)]),
    ]) {
      const input = swfMovie([swfTag(26, invalid)]);
      input[3] = version;
      expect(decode(input)).toMatchObject({
        ok: false,
        error: { kind: "malformed" },
      });
    }
  },
);
