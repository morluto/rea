import { build, buildBinary } from "plist";
import { expect, it } from "vitest";

import type { JsonValue } from "../../../src/domain/jsonValue.js";
import {
  createPlistNumberCollector,
  createPlistNumberProjection,
} from "../../../src/domain/apple/plistNumbers.js";
import { inspectKeyedArchiveBytes } from "../../fixtures/keyedArchiveInspection.js";

it.each(["xml", "binary"] as const)(
  "keeps a negative-zero real distinct from positive zero in a %s keyed archive",
  async (format) => {
    const uid = (value: number) =>
      format === "binary" ? { UID: value } : { CF$UID: value };
    const archive = {
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $top: {
        negative: uid(1),
        positive: uid(2),
        control: uid(3),
      },
      $objects: ["$null", 1.5, 0.25, 1.25],
    };
    let bytes: Buffer;
    if (format === "xml") {
      const xml = build(archive);
      expect(xml).toContain("<real>1.5</real>");
      expect(xml).toContain("<real>0.25</real>");
      bytes = Buffer.from(
        xml
          .replace("<real>1.5</real>", "<real>-0.0</real>")
          .replace("<real>0.25</real>", "<real>0.0</real>"),
      );
    } else {
      bytes = Buffer.from(buildBinary(archive));
      for (const [placeholder, zero] of [
        [1.5, -0],
        [0.25, 0],
      ] as const) {
        const real = Buffer.alloc(9);
        real[0] = 0x23;
        real.writeDoubleBE(placeholder, 1);
        const start = bytes.indexOf(real);
        expect(start).toBeGreaterThanOrEqual(0);
        bytes.writeDoubleBE(zero, start + 1);
      }
    }
    const result = await inspectKeyedArchiveBytes(bytes);
    const [, negative, positive, control] = result.objects;
    expect(negative).toMatchObject({
      kind: "scalar",
      status: "observed",
      value: { $plist_type: "real", value: "-0" },
    });
    expect(positive).toMatchObject({ kind: "scalar", status: "observed" });
    expect(Object.is(positive?.value, 0)).toBe(true);
    expect(control?.value).toBe(1.25);
    expect(JSON.stringify(result.objects.map(({ value }) => value))).toBe(
      '["$null",{"$plist_type":"real","value":"-0"},0,1.25]',
    );
    expect(result.limitations).toContainEqual(
      expect.stringMatching(/1 negative.zero.*sign of zero/iu),
    );
  },
);

it("preserves binary IEEE non-finite scalar identity", async () => {
  const bytes = Buffer.from(
    buildBinary({
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $top: {
        positive: { UID: 1 },
        negative: { UID: 2 },
        nan: { UID: 3 },
      },
      $objects: [
        "$null",
        Infinity,
        -Infinity,
        NaN,
        { $plist_type: "real", value: "nan" },
        1.25,
      ],
    }),
  );
  const result = await inspectKeyedArchiveBytes(bytes);
  expect(
    result.objects.slice(1).map(({ kind, value }) => ({ kind, value })),
  ).toEqual([
    { kind: "scalar", value: { $plist_type: "real", value: "+infinity" } },
    { kind: "scalar", value: { $plist_type: "real", value: "-infinity" } },
    { kind: "scalar", value: { $plist_type: "real", value: "nan" } },
    { kind: "dictionary", value: { $plist_type: "real", value: "nan" } },
    { kind: "scalar", value: 1.25 },
  ]);
});

it("keeps CFPropertyList's non-finite real spellings in an XML keyed archive", async () => {
  const archive = {
    $archiver: "NSKeyedArchiver",
    $version: 100000,
    $top: {
      up: { CF$UID: 1 },
      down: { CF$UID: 2 },
      missing: { CF$UID: 3 },
      control: { CF$UID: 4 },
    },
    $objects: ["$null", 1.5, 0.25, 1.75, 1.25],
  };
  let xml = build(archive);
  for (const [placeholder, spelling] of [
    ["1.5", "+infinity"],
    ["0.25", "-INFINITY"],
    ["1.75", "nan"],
  ] as const) {
    expect(xml).toContain(`<real>${placeholder}</real>`);
    xml = xml.replace(
      `<real>${placeholder}</real>`,
      `<real>${spelling}</real>`,
    );
  }
  const result = await inspectKeyedArchiveBytes(Buffer.from(xml));
  for (const object of result.objects.slice(1)) {
    expect(object).toMatchObject({ kind: "scalar", status: "observed" });
  }
  expect(JSON.stringify(result.objects.map(({ value }) => value))).toBe(
    '["$null",{"$plist_type":"real","value":"+infinity"},{"$plist_type":"real","value":"-infinity"},{"$plist_type":"real","value":"nan"},1.25]',
  );
  expect(result.limitations).toContainEqual(
    expect.stringMatching(/\b3 non-finite real value.*JSON number/iu),
  );
  expect(result.limitations).not.toContainEqual(
    expect.stringContaining('"value": null'),
  );
});

const scalars = [
  { name: "plain real", element: "<real>1.25</real>", expected: 1.25 },
  {
    name: "mixed real",
    element: "<real>1<![CDATA[.25]]></real>",
    expected: 1.25,
  },
  {
    name: "CDATA real",
    element: "<real><![CDATA[1.25]]></real>",
    expected: 1.25,
  },
  { name: "hexadecimal", element: "<integer>0x2A</integer>", expected: 42 },
  {
    name: "integer between processing instructions",
    element: "<?integer 9007199254740993?><integer>42</integer><?rea ignored?>",
    expected: 42,
  },
  {
    name: "unsafe hexadecimal",
    element: "<integer>0x20000000000001</integer>",
    expected: { $plist_type: "integer", decimal: "9007199254740993" },
  },
  {
    name: "integer beyond finite Number range",
    element: `<integer>1${"0".repeat(400)}</integer>`,
    expected: { $plist_type: "integer", decimal: `1${"0".repeat(400)}` },
  },
  {
    name: "incomplete data quartet",
    element: "<data>AQI</data>",
    expected: { $plist_type: "data", base64: "" },
  },
  {
    name: "data with a non-alphabet character",
    element: "<data>AQ!ID</data>",
    expected: { $plist_type: "data", base64: "AQID" },
  },
  {
    name: "data with a numeric entity spelling",
    element: "<data>&#65;QID</data>",
    expected: { $plist_type: "data", base64: "65QI" },
  },
  {
    name: "data with a predefined entity spelling",
    element: "<data>&amp;AQID</data>",
    expected: { $plist_type: "data", base64: "ampA" },
  },
];

const exactInteger = { $plist_type: "integer", decimal: "9007199254740993" };
const rounded = 9007199254740992;
const integerElement = "<integer>9007199254740993</integer>";

const numberNotes = (
  integers: readonly bigint[],
  reals: readonly number[],
  decoded: JsonValue,
) => {
  const collector = createPlistNumberCollector();
  for (const integer of integers) collector.integer(integer);
  for (const real of reals) collector.real(real);
  const projection = createPlistNumberProjection(collector.result());
  projection.project(decoded);
  return projection.limitations();
};

it.each([
  {
    name: "two integers that round to one number",
    fields: `<key>first</key><integer>9007199254740992</integer><key>second</key>${integerElement}`,
    value: { first: rounded, second: rounded },
    notes: numberNotes(
      [9007199254740992n, 9007199254740993n],
      [],
      [rounded, rounded],
    ),
  },
  {
    name: "an integer and a real that round to one number",
    fields: `<key>first</key>${integerElement}<key>real</key><real>9007199254740992</real>`,
    value: { first: rounded, real: rounded },
    notes: numberNotes([9007199254740993n], [rounded], [rounded, rounded]),
  },
  {
    name: "number markup inside text and comments",
    fields: `<key>first</key>${integerElement}<key>real</key><real>9007199254740996</real><key>text</key><string>&lt;integer&gt;9007199254740992&lt;/integer&gt;</string><!-- ${integerElement}<real>9007199254740992</real> -->`,
    value: {
      first: exactInteger,
      real: 9007199254740996,
      text: "<integer>9007199254740992</integer>",
    },
    notes: numberNotes(
      [9007199254740993n],
      [9007199254740996],
      [rounded, 9007199254740996],
    ),
  },
])("reads $name in an XML keyed archive", async ({ fields, value, notes }) => {
  const result = await inspectKeyedArchiveBytes(
    Buffer.from(
      build({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $objects: ["$null", "__FIELDS__"],
        $top: { root: { CF$UID: 1 } },
      }).replace("<string>__FIELDS__</string>", `<dict>${fields}</dict>`),
    ),
  );
  expect(result.objects[1]?.value).toEqual(value);
  expect(notes).toHaveLength(2);
  expect(result.limitations).toEqual(expect.arrayContaining(notes));
});

it("keeps decoded values when the binary object table claims an extra entry", async () => {
  const bytes = Buffer.from(
    buildBinary({
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $objects: ["$null", { real: rounded }],
      $top: { root: { UID: 1 } },
    }),
  );
  const objectCount = bytes.length - 24;
  bytes.writeBigUInt64BE(bytes.readBigUInt64BE(objectCount) + 1n, objectCount);
  const result = await inspectKeyedArchiveBytes(bytes);
  expect(result.objects[1]?.value).toEqual({ real: rounded });
});

it("preserves XML scalar variants", async () => {
  const result = await inspectKeyedArchiveBytes(
    Buffer.from(
      build({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $objects: ["$null", "__SCALARS__"],
        $top: { root: { CF$UID: 1 } },
      }).replace(
        "<string>__SCALARS__</string>",
        scalars.map(({ element }) => element).join(""),
      ),
    ),
    { root: "root", offset: 1 },
  );
  expect(result.objects).toEqual(
    scalars.map(({ expected }, index) => ({
      id: index + 1,
      kind: "scalar",
      class_id: null,
      class_name: null,
      status: "observed",
      value: expected,
    })),
  );
  expect(result.references).toMatchObject([
    { source: null, path: ["root"], target: 1, status: "resolved" },
  ]);
  expect(
    result.limitations.some((note) =>
      /non-finite|completely observed/u.test(note),
    ),
  ).toBe(false);
});

it.each([
  ["<data>AQ\u0085ID</data>", "non-ascii"],
  ["<data>A<!-- ignored -->QID</data>", "markup"],
  ['<data note=">"/>', "empty-element"],
] as const)(
  "refuses %j without publishing its bytes",
  async (element, reason) => {
    await expect(
      inspectKeyedArchiveBytes(
        Buffer.from(
          build({
            $archiver: "NSKeyedArchiver",
            $version: 100000,
            $objects: ["$null", "__VALUE__"],
            $top: { root: { CF$UID: 1 } },
          }).replace("<string>__VALUE__</string>", element),
        ),
      ),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining(reason),
    });
  },
);

it("preserves dates with years beyond four digits", async () => {
  const xml = build({
    $archiver: "NSKeyedArchiver",
    $version: 100000,
    $objects: ["$null", "__FAR__", new Date("2020-01-01T00:00:00Z")],
    $top: { far: { CF$UID: 1 }, near: { CF$UID: 2 } },
  }).replace("<string>__FAR__</string>", "<date>11507-08-17T05:20:00Z</date>");
  const result = await inspectKeyedArchiveBytes(Buffer.from(xml));
  expect(
    result.objects.map(({ id, kind, value }) => ({ id, kind, value })),
  ).toEqual([
    { id: 0, kind: "nil", value: "$null" },
    {
      id: 1,
      kind: "scalar",
      value: { $plist_type: "date", iso8601: "+011507-08-17T05:20:00.000Z" },
    },
    {
      id: 2,
      kind: "scalar",
      value: { $plist_type: "date", iso8601: "2020-01-01T00:00:00.000Z" },
    },
  ]);
  expect(result.limitations).not.toContainEqual(
    expect.stringContaining("date value(s)"),
  );
});

it("preserves segmented XML root and field identities with and without root selection", async () => {
  const mixed = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<plist><dict>
<key>$archiver</key><string>NSKeyedArchiver</string>
<key>$version</key><integer>100000</integer>
<key>$objects</key><array><string>$null</string><dict>
<key>user<![CDATA[ID]]></key><integer>42</integer>
</dict></array>
<key>$top</key><dict><key>ma<![CDATA[in]]></key><dict>
<key>CF$UID</key><integer>1</integer>
</dict></dict></dict></plist>`);
  const plain = Buffer.from(
    mixed
      .toString("utf8")
      .replace("user<![CDATA[ID]]>", "userID")
      .replace("ma<![CDATA[in]]>", "main"),
  );
  const binary = Buffer.from(
    buildBinary({
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $objects: ["$null", { userID: 42 }],
      $top: { main: { UID: 1 } },
    }),
  );
  for (const bytes of [mixed, plain, binary])
    for (const selection of [{}, { root: "main" }]) {
      const result = await inspectKeyedArchiveBytes(bytes, selection);
      expect(Object.keys(result.roots)).toEqual(["main"]);
      expect(result.objects[1]).toMatchObject({
        id: 1,
        kind: "dictionary",
        status: "observed",
        value: { userID: 42 },
      });
      expect(result.references).toMatchObject([
        { source: null, path: ["main"], target: 1, status: "resolved" },
      ]);
      expect(result.truncated).toBe(false);
    }
});

it("keeps malformed XML scalars as explicit unknowns beside valid ones", async () => {
  const invalid = [
    ["integer", " 42 "],
    ["integer", "42abc"],
    ["integer", "\u202f42"],
    ["integer", "4.2"],
    ["integer", "1e3"],
    ["integer", "&#52;2"],
    ["integer", "4<!-- </integer> -->2"],
    ["integer", "<![CDATA[42]]>"],
    ["real", " 1.5 "],
    ["real", "1.5abc"],
    ["real", "1,5"],
    ["real", "\u202f1.5"],
    ["real", "\u205f1.5"],
    ["real", "0x1p3"],
    ["real", '1<real note=">">2</real>.5'],
    ["date", "2026-10-17T12:00:00+02:00"],
    ["date", "2026-10-17T12:00:00.5Z"],
    ["date", "2026-10-17T12:00:00"],
    ["true", "x"],
    ["false", " "],
  ] as const;
  const valid =
    "<integer>+ 42</integer><date>2026-10-17T12:00:00Z</date><true/><false></false>";
  const result = await inspectKeyedArchiveBytes(
    Buffer.from(
      build({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $objects: ["$null", "__SCALARS__"],
        $top: { root: { CF$UID: 1 } },
      }).replace(
        "<string>__SCALARS__</string>",
        () =>
          invalid
            .map(([tag, literal]) => `<${tag}>${literal}</${tag}>`)
            .join("") + valid,
      ),
    ),
  );
  expect(result.objects.slice(1).map(({ value }) => value)).toEqual([
    ...invalid.map(([element, literal]) => ({
      $plist_type: "unknown",
      element,
      literal,
      reason: literal.includes("<") ? "unsupported-markup" : "invalid-literal",
    })),
    42,
    { $plist_type: "date", iso8601: "2026-10-17T12:00:00.000Z" },
    true,
    false,
  ]);
  expect(new Set(result.objects.slice(1).map(({ kind }) => kind))).toEqual(
    new Set(["scalar"]),
  );
  expect(result.limitations).toContainEqual(
    expect.stringContaining(`${String(invalid.length)} XML scalar value(s)`),
  );
});

it.each([build, buildBinary])(
  "tells serialized scalars from dictionaries that look like them",
  async (encode) => {
    const wrappers = [
      { $plist_type: "data", base64: "3q2+7w==" },
      { $plist_type: "date", iso8601: "2001-01-01T00:00:00.000Z" },
    ];
    const result = await inspectKeyedArchiveBytes(
      Buffer.from(
        encode({
          $archiver: "NSKeyedArchiver",
          $version: 100000,
          $top: { root: encode === build ? { CF$UID: 1 } : { UID: 1 } },
          $objects: [
            "$null",
            Buffer.from("deadbeef", "hex"),
            new Date("2001-01-01T00:00:00.000Z"),
            ...wrappers,
          ],
        }),
      ),
    );
    expect(
      result.objects.slice(1).map(({ kind, value }) => ({ kind, value })),
    ).toEqual(
      ["scalar", "dictionary"].flatMap((kind) =>
        wrappers.map((value) => ({ kind, value })),
      ),
    );
  },
);
