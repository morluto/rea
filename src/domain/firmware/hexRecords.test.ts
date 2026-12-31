import { describe, expect, it } from "vitest";

import {
  HEX_RECORD_MAX_FILE_BYTES,
  createHexRecordDecoder,
  detectHexRecordEncoding,
} from "./hexRecords.js";
import type { HexRecordEncoding } from "./hexRecordSyntax.js";
import {
  INTEL_HEX_I16,
  INTEL_HEX_I32_GAP,
  INTEL_HEX_I8,
  SREC_S19,
  SREC_S37,
  SREC_WIKIPEDIA,
  intelHexInterleavedRuns,
  intelHexRecord,
  srecRecord,
} from "./hexRecords.fixture.js";

const decode = (
  text: string,
  encoding: HexRecordEncoding = "intel-hex",
  chunkBytes = 7,
) => {
  const bytes = Buffer.from(text, "latin1");
  const created = createHexRecordDecoder(encoding, bytes.length);
  if (!created.ok) return created;
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const written = created.value.write(
      bytes.subarray(offset, offset + chunkBytes),
    );
    if (!written.ok) return written;
  }
  return created.value.finish();
};

const image = (
  text: string,
  encoding: HexRecordEncoding = "intel-hex",
  chunkBytes?: number,
) => {
  const decoded = decode(text, encoding, chunkBytes);
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

const regionSummary = (text: string, encoding?: HexRecordEncoding) =>
  image(text, encoding).regions.map((region) => ({
    start: region.start,
    end: region.end,
    hex: Buffer.from(region.bytes).toString("hex"),
  }));

const lineSwap = (text: string, left: number, right: number): string => {
  const rows = text.split("\n");
  [rows[left], rows[right]] = [rows[right] ?? "", rows[left] ?? ""];
  return rows.join("\n");
};

it.each([
  ["intel-hex", ":0100000041BE", ":00000001FF"],
  ["srec", "S104000041BA", "S9030000FC"],
] as const)(
  "recognizes and decodes %s with CR-only records",
  (encoding, first, last) => {
    const text = `${first}\r${last}\r`;
    expect(detectHexRecordEncoding(Buffer.from(text))).toBe(encoding);
    const decoded = image(text, encoding, 1);
    expect(decoded).toMatchObject({
      metadata: { line_count: 2, record_count: 2 },
      terminated: true,
      trailingLine: null,
      regions: [
        {
          start: 0,
          end: 0,
          bytes: Uint8Array.of(0x41),
          firstLine: 1,
          lastLine: 1,
        },
      ],
    });
  },
);

it("coalesces CRLF across chunk boundaries and counts following content", () => {
  const text = ":0100000041BE\r\n:00000001FF\r \t\r\ntrailing";
  for (const chunkBytes of [1, 2, 7, text.length]) {
    const decoded = image(text, "intel-hex", chunkBytes);
    expect(decoded).toMatchObject({
      metadata: { line_count: 4, record_count: 2 },
      terminated: true,
      trailingLine: 4,
    });
  }
});

it("reports a short record closed by CR as malformed, not cut off at EOF", () => {
  expect(decode(":0100000041BE\r:02\r")).toMatchObject({
    ok: false,
    error: { kind: "malformed", message: expect.stringMatching(/^line 2:/u) },
  });
});

describe("Intel HEX decoding", () => {
  it("decodes separate regions, a start linear address and EOF", () => {
    const decoded = image(INTEL_HEX_I32_GAP);
    expect(regionSummary(INTEL_HEX_I32_GAP)).toEqual([
      {
        start: 0x0800_0000,
        end: 0x0800_001f,
        hex: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString(
          "hex",
        ),
      },
      { start: 0x0800_0100, end: 0x0800_0103, hex: "deadbeef" },
    ]);
    expect(decoded.terminated).toBe(true);
    expect(decoded.limitations).toEqual([]);
    expect(decoded.regions[0]).toMatchObject({
      recordCount: 2,
      firstLine: 2,
      lastLine: 3,
    });
    expect(decoded.metadata).toEqual({
      kind: "hex-records",
      encoding: "intel-hex",
      variant: "I32HEX",
      line_count: 6,
      record_count: 6,
      data_record_count: 3,
      data_bytes: 36,
      duplicate_bytes: 0,
      region_count: 2,
      lowest_address: 0x0800_0000,
      highest_address: 0x0800_0103,
      termination: "present",
      start_address: 0x0800_0101,
      start_address_record: "05",
      start_segment_cs: null,
      start_segment_ip: null,
      header_hex: null,
      header_text: null,
      declared_data_record_count: null,
    });
  });

  it("sorts out-of-order records into the same regions", () => {
    expect(regionSummary(lineSwap(INTEL_HEX_I32_GAP, 1, 2))).toEqual(
      regionSummary(INTEL_HEX_I32_GAP),
    );
  });

  it("decodes I8HEX and I16HEX with segment start facts", () => {
    expect(image(INTEL_HEX_I8)).toMatchObject({
      metadata: { variant: "I8HEX", start_address: null },
      regions: [{ start: 0x30, end: 0x32 }],
    });
    expect(image(INTEL_HEX_I16)).toMatchObject({
      metadata: {
        variant: "I16HEX",
        start_segment_cs: 0x1000,
        start_segment_ip: 0,
        start_address: null,
      },
      regions: [{ start: 0x1_0000, end: 0x1_0003 }],
    });
  });

  it("carries linear data over 64 KiB and wraps it at 4 GiB", () => {
    const text = [
      intelHexRecord(4, 0, [0x08, 0x00]),
      intelHexRecord(0, 0xfffe, [1, 2, 3, 4]),
      intelHexRecord(4, 0, [0xff, 0xff]),
      intelHexRecord(0, 0xfffe, [5, 6, 7, 8]),
      intelHexRecord(1, 0),
      "",
    ].join("\n");
    expect(regionSummary(text)).toEqual([
      { start: 0, end: 1, hex: "0708" },
      { start: 0x0800_fffe, end: 0x0801_0001, hex: "01020304" },
      { start: 0xffff_fffe, end: 0xffff_ffff, hex: "0506" },
    ]);
  });

  it("accepts identical overlap as duplicate bytes and rejects conflicts", () => {
    expect(
      image(":0400000001020304F2\n:020002000304F5\n:00000001FF\n"),
    ).toMatchObject({
      metadata: { duplicate_bytes: 2, data_bytes: 4, region_count: 1 },
      regions: [{ start: 0, end: 3, recordCount: 2 }],
    });
    expect(
      decode(":0400000001020304F2\n:02000200039960\n:00000001FF\n"),
    ).toEqual({
      ok: false,
      error: {
        kind: "malformed",
        message: expect.stringMatching(
          /0x00000003\b.*different values.*line 1\b.*0x04\b.*line 2\b.*0x99\b/iu,
        ),
      },
    });
  });
});

describe("Intel HEX malformed records", () => {
  it.each([
    [
      "checksum",
      INTEL_HEX_I32_GAP.replace("BEEFC3", "BEEFC4"),
      /line 4.*00.*checksum.*0xc4.*0xc3/iu,
    ],
    [
      "unknown type",
      INTEL_HEX_I32_GAP.replace(":00000001FF", ":00000006FA\n:00000001FF"),
      /line 6.*unknown.*06/iu,
    ],
    ["odd length", ":0000000\n", /line 1.*odd.*hex digits.*7/iu],
    [
      "odd invalid final digit",
      ":000000G\n",
      /line 1.*invalid.*0x47.*column 8/iu,
    ],
    ["first invalid digit", ":0G0000Z\n", /line 1.*invalid.*0x47.*column 3/iu],
    ["non-hex", ":00000001FG\n", /line 1.*invalid.*0x47.*column 11/iu],
    ["byte count", ":0200000001FD\n", /line 1.*00.*0x02.*2 data bytes.*1/iu],
    [
      "fixed length",
      `${intelHexRecord(4, 0, [8])}\n`,
      /line 1.*04.*2 data bytes.*1/iu,
    ],
    [
      "segment start with a reserved offset",
      `${intelHexRecord(3, 0x1234, [0, 0, 0, 1])}\n`,
      /line 1.*03.*0x0000.*0x1234/iu,
    ],
    [
      "linear start with a reserved offset",
      `${intelHexRecord(5, 0x1234, [0, 0, 0, 1])}\n`,
      /line 1.*05.*0x0000.*0x1234/iu,
    ],
    [
      "extended address with a non-zero address field",
      ":020001040800F1\n",
      /line 1.*04.*0x0000.*0x0001/iu,
    ],
    [
      "segment address with a non-zero address field",
      `${intelHexRecord(2, 0x10, [0x10, 0x00])}\n`,
      /line 1.*02.*0x0000.*0x0010/iu,
    ],
    [
      "segmented offset wrap",
      ":020000020000FC\n:10FFF800000102030405060708090A0B0C0D0E0F81\n:00000001FF\n",
      /line 2.*0xfff8.*16 bytes.*wraps.*0xffff/iu,
    ],
    [
      "conflicting start",
      `${intelHexRecord(5, 0, [0, 0, 0, 1])}\n${intelHexRecord(5, 0, [0, 0, 0, 2])}\n`,
      /line 2.*0x00000002.*conflicts.*0x00000001.*line 1/iu,
    ],
    [
      "I16HEX above 0xfffff",
      `${intelHexRecord(2, 0, [0xff, 0xff])}\n${intelHexRecord(0, 0x20, [1])}\n`,
      /line 2.*I16HEX.*0x00100010.*1 bytes.*20.bit.*0xfffff/iu,
    ],
  ])("fails closed on %s", (_name, text, message) => {
    const decoded = decode(text);
    expect(decoded.ok).toBe(false);
    if (decoded.ok) return;
    expect(decoded.error.kind).toBe("malformed");
    expect(decoded.error.message).toMatch(message);
  });
});

describe("Hex record truncation at end of file", () => {
  it.each([
    {
      label: "Intel HEX record header",
      encoding: "intel-hex" as const,
      text: `${intelHexRecord(0, 0, [0])}\n:02000004`,
      line: 2,
      detail: /record holds 4 bytes.*need 5/iu,
    },
    {
      label: "Intel HEX odd hex digit",
      encoding: "intel-hex" as const,
      text: `${intelHexRecord(0, 0, [0])}\n:0200000`,
      line: 2,
      detail: /odd number of hex digits.*7/iu,
    },
    {
      label: "S-record type character",
      encoding: "srec" as const,
      text: `${srecRecord(1, 0, [0x2a])}\nS`,
      line: 2,
      detail: /no type character/iu,
    },
    {
      label: "S-record byte count",
      encoding: "srec" as const,
      text: `${srecRecord(1, 0, [0x2a])}\nS1`,
      line: 2,
      detail: /line holds 0/iu,
    },
  ])(
    "reports a cut $label as truncated",
    ({ encoding, text, line, detail }) => {
      const decoded = decode(text, encoding, 1);
      expect(decoded).toMatchObject({
        ok: false,
        error: {
          kind: "truncated",
          message: expect.stringMatching(new RegExp(`line ${line}.*`, "iu")),
        },
      });
      if (decoded.ok) return;
      expect(decoded.error.message).toMatch(detail);
    },
  );

  it.each([
    ["intel-hex", intelHexRecord(0, 0, [0]), intelHexRecord(1, 0, [])],
    ["srec", srecRecord(1, 0, [0x2a]), srecRecord(9, 0, [])],
  ] as const)(
    "checks the declared size of a final %s record with an odd digit",
    (encoding, first, last) => {
      expect(
        decode(`${first}\n${last.slice(0, -1)}`, encoding, 1),
      ).toMatchObject({
        ok: false,
        error: { kind: "truncated" },
      });
      expect(decode(`${first}\n${last}0`, encoding, 1)).toMatchObject({
        ok: false,
        error: {
          kind: "malformed",
          message: expect.stringContaining("odd number of hex digits"),
        },
      });
    },
  );

  it("keeps a newline-terminated short record malformed", () => {
    expect(decode(":02000004\n")).toEqual({
      ok: false,
      error: {
        kind: "malformed",
        message: expect.stringMatching(/line 1.*record holds 4 bytes/iu),
      },
    });
  });
});

describe("Intel HEX lines, termination and limits", () => {
  it("keeps regions with unknown termination when EOF is missing", () => {
    const decoded = image(INTEL_HEX_I32_GAP.replace(":00000001FF\n", ""));
    expect(decoded.terminated).toBe(false);
    expect(decoded.regions).toHaveLength(2);
    expect(decoded.metadata.termination).toBe("absent");
    expect(decoded.limitations).toEqual([
      expect.stringMatching(/no termination record.*may be truncated/iu),
    ]);
  });

  it("accepts blank lines, lowercase, CRLF and trailing blanks", () => {
    const text = `\n${INTEL_HEX_I8.toLowerCase().replaceAll("\n", " \t\r\n")}\n\n`;
    expect(image(text)).toMatchObject({
      metadata: { line_count: 5, record_count: 2 },
      regions: [{ start: 0x30, firstLine: 2, lastLine: 2 }],
    });
    expect(image(":00000001FF").terminated).toBe(true);
  });

  it.each([
    ["a leftover tail", "0001FF\n3D4F0D\n:00000001FF\n", 3, 5],
    ["a second image after a blank line", ` \t\r\n${INTEL_HEX_I8}`, 4, 5],
    ["an overlong line", `${"0".repeat(2_000)}\n`, 3, 3],
    ["an unterminated byte", "\u001a", 3, 3],
  ])(
    "keeps the image that the EOF record ends before %s",
    (_name, tail, trailingLine, lineCount) => {
      const plain = image(INTEL_HEX_I8);
      expect(plain).toMatchObject({
        terminated: true,
        trailingLine: null,
        limitations: [],
      });
      for (const chunkBytes of [1, 7, 4_096])
        expect(
          image(`${INTEL_HEX_I8}${tail}`, "intel-hex", chunkBytes),
        ).toEqual({
          ...plain,
          metadata: { ...plain.metadata, line_count: lineCount },
          trailingLine,
          limitations: [
            `The termination record at line 2 ends the Intel HEX image. Content from line ${String(trailingLine)} on was not read as records.`,
          ],
        });
    },
  );

  it("bounds line length at the format maximum", () => {
    const longest = intelHexRecord(
      0,
      0,
      Array.from({ length: 255 }, () => 1),
    );
    expect(longest).toHaveLength(521);
    expect(image(`${longest}\r\n:00000001FF\n`).metadata.data_bytes).toBe(255);
    const decoded = decode(`${longest} \n:00000001FF\n`);
    expect(decoded).toMatchObject({
      ok: false,
      error: {
        kind: "malformed",
        message: expect.stringMatching(/line 1.*521.*Intel HEX/iu),
      },
    });
  });

  it("merges the full physical run allowance into one exact address range", () => {
    const decoded = image(intelHexInterleavedRuns());
    expect(decoded.metadata).toMatchObject({
      data_record_count: 65_536,
      region_count: 1,
      data_bytes: 65_536,
    });
    expect(decoded.regions).toMatchObject([
      { start: 0, end: 0xffff, recordCount: 65_536 },
    ]);
    expect([...decoded.regions[0]!.bytes.subarray(-4)]).toEqual([
      252, 253, 254, 255,
    ]);
  });

  it("refuses a file over the fixed size ceiling before allocation", () => {
    expect(
      createHexRecordDecoder("intel-hex", HEX_RECORD_MAX_FILE_BYTES + 1),
    ).toMatchObject({
      ok: false,
      error: { kind: "limit", boundary: "file-size" },
    });
  });
});

describe("S-record decoding", () => {
  it("decodes S19 with header text, count and start", () => {
    const decoded = image(SREC_S19, "srec");
    expect(decoded.regions.map(({ start, end }) => [start, end])).toEqual([
      [0, 0x1f],
    ]);
    expect(decoded.limitations).toEqual([]);
    expect(decoded.metadata).toMatchObject({
      encoding: "srec",
      variant: "S19",
      header_hex: "484452",
      header_text: "HDR",
      declared_data_record_count: 2,
      start_address: 0,
      start_address_record: "S9",
      termination: "present",
    });
  });

  it("decodes S37 and keeps a NUL-padded header as hex only", () => {
    expect(image(SREC_S37, "srec")).toMatchObject({
      metadata: { variant: "S37", start_address: 0x0800_0101 },
      regions: [{ start: 0x0800_0000, end: 0x0800_0003 }],
    });
    expect(image(SREC_WIKIPEDIA, "srec")).toMatchObject({
      metadata: {
        header_text: null,
        header_hex: "68656c6c6f20202020200000",
        declared_data_record_count: 3,
      },
      regions: [{ start: 0, end: 0x45 }],
    });
  });

  it("reports a termination width mismatch as a limitation", () => {
    const decoded = image(
      SREC_S19.replace("S9030000FC", "S70500000000FA"),
      "srec",
    );
    expect(decoded.terminated).toBe(true);
    expect(decoded.metadata).toMatchObject({
      start_address_record: "S7",
      variant: "S19",
    });
    expect(decoded.limitations).toEqual([
      expect.stringMatching(
        /termination.*S7.*does not match.*address width.*S1/iu,
      ),
    ]);
  });

  it("keeps the image that the S9 record ends before other content", () => {
    const plain = image(SREC_S19, "srec");
    const lines = plain.metadata.line_count;
    expect(image(`${SREC_S19}S104002042A9 junk\n`, "srec")).toEqual({
      ...plain,
      metadata: { ...plain.metadata, line_count: lines + 1 },
      trailingLine: lines + 1,
      limitations: [
        `The termination record at line ${String(lines)} ends the S-record image. Content from line ${String(lines + 1)} on was not read as records.`,
      ],
    });
  });

  it("keeps regions with unknown termination when S9 is missing", () => {
    const decoded = image(SREC_S19.replace("S9030000FC\n", ""), "srec");
    expect(decoded.terminated).toBe(false);
    expect(decoded.limitations).toEqual([
      expect.stringMatching(/no termination record.*may be truncated/iu),
    ]);
  });

  it.each([
    [
      "count mismatch",
      SREC_S19.replace("S5030002FA", "S5030003F9"),
      /line 4.*S5.*3 data records.*2/iu,
    ],
    ["reserved S4", "S4030000FC\n", /line 1.*reserved.*S4/iu],
    [
      "second header",
      `${SREC_S19.split("\n")[0] ?? ""}\n${SREC_S19}`,
      /line 2.*second S0.*line 1/iu,
    ],
    [
      "S9 with data",
      `${srecRecord(9, 0, [1])}\n`,
      /line 1.*S9.*0x04.*2.byte address.*checksum/iu,
    ],
    [
      "S1 crossing 0xffff",
      `${srecRecord(1, 0xffff, [1, 2])}\n`,
      /line 1.*S1.*0x0000ffff.*2 bytes.*crosses 0xffff/iu,
    ],
    [
      "S3 crossing 0xffffffff",
      `${srecRecord(3, 0xffff_ffff, [1, 2])}\n`,
      /crosses 0xffffffff/iu,
    ],
  ])("fails closed on %s", (_name, text, message) => {
    const decoded = decode(text, "srec");
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) expect(decoded.error.message).toMatch(message);
  });

  it("bounds line length at the format maximum", () => {
    const longest = srecRecord(
      1,
      0,
      Array.from({ length: 252 }, () => 1),
    );
    expect(longest).toHaveLength(514);
    expect(image(`${longest}\r\n`, "srec").metadata.data_bytes).toBe(252);
    expect(decode(`${longest} \n`, "srec")).toMatchObject({
      ok: false,
      error: {
        kind: "malformed",
        message: expect.stringMatching(/line 1.*514.*S-record/iu),
      },
    });
  });
});

describe("hex record recognition", () => {
  it.each([
    [INTEL_HEX_I32_GAP, "intel-hex"],
    [":00000001FF", "intel-hex"],
    [SREC_S19, "srec"],
    [SREC_S19.toLowerCase().replace("s0", "S0"), "srec"],
    ["﻿:00000001FF\n", undefined],
    ["\n:00000001FF\n", undefined],
    [":00000001FE\n", undefined],
    ["Some text\n", undefined],
    ["", undefined],
  ] as const)("recognizes %j as %s", (text, expected) => {
    expect(detectHexRecordEncoding(Buffer.from(text))).toBe(expected);
  });
});

it("keeps data offsets, start payloads and the ignored EOF offset distinct", () => {
  const parsed = image(
    [
      intelHexRecord(0, 0x1234, [0xa5]),
      intelHexRecord(3, 0, [0x10, 0, 0x12, 0x34]),
      intelHexRecord(5, 0, [0x12, 0x34, 0x56, 0x78]),
      intelHexRecord(1, 0x1234),
    ].join("\n"),
  );
  expect(parsed.metadata).toMatchObject({
    start_segment_cs: 0x1000,
    start_segment_ip: 0x1234,
    start_address: 0x12345678,
  });
  expect(parsed.terminated).toBe(true);
  expect(parsed.regions).toMatchObject([
    { start: 0x1234, end: 0x1234, bytes: Uint8Array.of(0xa5) },
  ]);
});
