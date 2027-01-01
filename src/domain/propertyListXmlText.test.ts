import { expect, it } from "vitest";

import {
  decodeXmlPlistText,
  XmlPlistTextDecodeError,
} from "./propertyListXmlText.js";

it.each([
  [
    Buffer.from(
      '<?xml version="1.0" encoding="ISO-8859-1"?><plist><string>caf\xe9</string></plist>',
      "latin1",
    ),
    "unsupported-encoding",
  ],
  [
    Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><plist><string>\xff</string></plist>',
      "latin1",
    ),
    "invalid-bytes",
  ],
  [Buffer.from([0xff, 0xfe, 0, 0, 0x3c, 0, 0, 0]), "unsupported-encoding"],
  [Buffer.from([0, 0, 0xfe, 0xff, 0, 0, 0, 0x3c]), "unsupported-encoding"],
  [
    Buffer.from('<?xml version="1.0" encoding="UTF-16"?><plist/>'),
    "encoding-mismatch",
  ],
  [
    Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><plist/>'),
    "unsupported-encoding",
  ],
  [Buffer.from([0xff, 0xfe, 0x3c]), "invalid-bytes"],
] as const)("tags XML decoding failures as %s", (bytes, reason) => {
  expect(() => decodeXmlPlistText(bytes)).toThrow(
    expect.objectContaining({
      name: "XmlPlistTextDecodeError",
      reason,
      kind: reason === "unsupported-encoding" ? "unsupported" : "malformed",
    } satisfies Partial<XmlPlistTextDecodeError>),
  );
});

it("reads declared ISO-8859-1 only when the caller admits it", () => {
  const latin1 = Buffer.from(
    '<?xml version="1.0" encoding="ISO-8859-1"?><project>caf\xe9 \x80</project>',
    "latin1",
  );
  expect(decodeXmlPlistText(latin1, { singleByte: ["iso-8859-1"] })).toBe(
    '<?xml version="1.0" encoding="ISO-8859-1"?><project>café \u0080</project>',
  );
  expect(() => decodeXmlPlistText(latin1)).toThrow(
    expect.objectContaining({ reason: "unsupported-encoding" }),
  );
  for (const marked of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), latin1]),
    Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(latin1.toString("latin1"), "utf16le"),
    ]),
  ])
    expect(() =>
      decodeXmlPlistText(marked, { singleByte: ["iso-8859-1"] }),
    ).toThrow(expect.objectContaining({ reason: "encoding-mismatch" }));
});

it.each(["UTF-16BE", "UTF-16", "UTF-8", undefined])(
  "requires an explicit matching byte order for unmarked UTF-16LE (%s)",
  (encoding) => {
    const attribute = encoding === undefined ? "" : ` encoding="${encoding}"`;
    const bytes = Buffer.from(
      `<?xml version="1.0"${attribute}?><plist/>`,
      "utf16le",
    );
    expect(() =>
      decodeXmlPlistText(bytes, { allowBomlessUtf16: true }),
    ).toThrow(expect.objectContaining({ reason: "encoding-mismatch" }));
  },
);
