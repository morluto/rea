import { describe, expect, it } from "vitest";

import {
  androidBinaryXml,
  type AxmlDocumentSpec,
  type AxmlRecordSpec,
  AxmlValueType,
} from "./androidBinaryXml.fixture.js";
import {
  isAndroidBinaryXml,
  parseAndroidBinaryXml,
} from "./androidBinaryXml.js";

const ANDROID = "http://schemas.android.com/apk/res/android";
const DECLARATION = '<?xml version="1.0" encoding="utf-8"?>\n';
const BUDGET = 1024 * 1024;

const decode = (spec: AxmlDocumentSpec, budget = BUDGET) =>
  parseAndroidBinaryXml(androidBinaryXml(spec), budget);

const decoded = (spec: AxmlDocumentSpec, budget = BUDGET) => {
  const result = decode(spec, budget);
  if (!result.ok) throw new Error(result.error.message);
  return {
    facts: result.value.facts,
    xml: Buffer.from(result.value.xml).toString("utf8"),
  };
};

const failure = (spec: AxmlDocumentSpec, budget = BUDGET) => {
  const result = decode(spec, budget);
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
};

/** One root element with the given attributes and content records. */
const element = (
  name: number,
  options: {
    readonly attributes?: Extract<
      AxmlRecordSpec,
      { kind: "startElement" }
    >["attributes"];
    readonly content?: readonly AxmlRecordSpec[];
  } = {},
): AxmlRecordSpec[] => [
  {
    kind: "startElement",
    name,
    ...(options.attributes === undefined
      ? {}
      : { attributes: options.attributes }),
  },
  ...(options.content ?? []),
  { kind: "endElement", name },
];

const manifest: AxmlDocumentSpec = {
  strings: [
    "android",
    ANDROID,
    "manifest",
    "package",
    "com.example",
    "versionCode",
    "width",
    "ratio",
    "scale",
    "color",
    "theme",
    "enabled",
    "flags",
    "offset",
    "empty",
  ],
  records: [
    { kind: "startNamespace", prefix: 0, uri: 1 },
    ...element(2, {
      attributes: [
        { name: 3, type: AxmlValueType.string, data: 4 },
        { ns: 1, name: 5, type: AxmlValueType.intDec, data: 7 },
        { ns: 1, name: 6, type: AxmlValueType.dimension, data: 0x1001 },
        { ns: 1, name: 7, type: AxmlValueType.fraction, data: 0x4010 },
        { ns: 1, name: 8, type: AxmlValueType.float, data: 0x3fc00000 },
        { ns: 1, name: 9, type: AxmlValueType.colorArgb8, data: 0xff336699 },
        { ns: 1, name: 10, type: AxmlValueType.reference, data: 0x7f120278 },
        { ns: 1, name: 11, type: AxmlValueType.boolean, data: 0xffffffff },
        { ns: 1, name: 12, type: AxmlValueType.intHex, data: 2 },
        { ns: 1, name: 13, type: AxmlValueType.intDec, data: 0xfffffe0c },
        { ns: 1, name: 14, type: AxmlValueType.reference, data: 0 },
      ],
    }),
    { kind: "endNamespace", prefix: 0, uri: 1 },
  ],
};

const manifestXml =
  `${DECLARATION}<manifest xmlns:android="${ANDROID}" package="com.example"` +
  ` android:versionCode="7" android:width="16dip" android:ratio="50%"` +
  ` android:scale="1.5" android:color="#ff336699" android:theme="@0x7f120278"` +
  ` android:enabled="true" android:flags="0x00000002" android:offset="-500"` +
  ` android:empty="@null"/>\n`;

describe("parseAndroidBinaryXml", () => {
  it("decodes namespaces, elements and every defined value type", () => {
    const { facts, xml } = decoded(manifest);
    expect(xml).toBe(manifestXml);
    expect(facts).toMatchObject({
      stringCount: 15,
      stringEncoding: "utf-16",
      namespaceCount: 1,
      elementCount: 1,
      attributeCount: 11,
      maximumDepth: 1,
      trailingBytes: 0,
      unknownValueTypeCount: 0,
    });
  });

  it("decodes a UTF-8 string pool to the same document", () => {
    const { facts, xml } = decoded({ ...manifest, utf8: true });
    expect(xml).toBe(manifestXml);
    expect(facts.stringEncoding).toBe("utf-8");
  });

  it("keeps character data exactly as compiled", () => {
    const { facts, xml } = decoded({
      strings: ["a", "Hello\r<&>", "b"],
      records: element(0, {
        content: [
          { kind: "characterData", text: 1 },
          ...element(2),
          { kind: "characterData", text: 1 },
        ],
      }),
    });
    expect(xml).toBe(
      `${DECLARATION}<a>Hello&#13;&lt;&amp;&gt;<b/>Hello&#13;&lt;&amp;&gt;</a>\n`,
    );
    expect(facts.characterDataCount).toBe(2);
  });

  it("writes attribute whitespace as character references", () => {
    const { xml } = decoded({
      strings: ["a", "v", 'one\ttwo\nthree\r"<&>'],
      records: element(0, {
        attributes: [{ name: 1, type: AxmlValueType.string, data: 2 }],
      }),
    });
    expect(xml).toBe(
      `${DECLARATION}<a v="one&#9;two&#10;three&#13;&quot;&lt;&amp;&gt;"/>\n`,
    );
  });

  it("keeps a leading U+FEFF in a UTF-16 string", () => {
    const { xml } = decoded({
      strings: ["a", "v", "﻿value"],
      records: element(0, {
        attributes: [{ name: 1, type: AxmlValueType.string, data: 2 }],
      }),
    });
    expect(xml).toBe(`${DECLARATION}<a v="﻿value"/>\n`);
  });

  it("renders a nameless attribute by its resource id", () => {
    const { facts, xml } = decoded({
      strings: ["", "a", "x"],
      resourceIds: [0x01010003],
      records: element(1, {
        attributes: [{ name: 0, type: AxmlValueType.string, data: 2 }],
      }),
    });
    expect(xml).toBe(`${DECLARATION}<a _0x01010003="x"/>\n`);
    expect(facts).toMatchObject({
      resourceIdCount: 1,
      namelessAttributeCount: 1,
    });
  });

  it("renders an undefined value type raw and counts it", () => {
    const { facts, xml } = decoded({
      strings: ["a", "v"],
      records: element(0, { attributes: [{ name: 1, type: 0x40, data: 5 }] }),
    });
    expect(xml).toBe(`${DECLARATION}<a v="(type 0x40)0x00000005"/>\n`);
    expect(facts.unknownValueTypeCount).toBe(1);
  });

  it("skips an unknown chunk and reports trailing bytes", () => {
    const { facts, xml } = decoded({
      strings: ["a"],
      records: [
        { kind: "chunk", type: 0x0200, body: [1, 2, 3, 4] },
        ...element(0),
      ],
      trailing: [0, 0],
    });
    expect(xml).toBe(`${DECLARATION}<a/>\n`);
    expect(facts).toMatchObject({ skippedChunkCount: 1, trailingBytes: 2 });
  });

  it("keeps a name in its namespace when a prefix is rebound", () => {
    const { xml } = decoded({
      strings: ["q", "A", "p", "B", "root", "child", "x", "v"],
      records: [
        { kind: "startNamespace", prefix: 0, uri: 1 },
        { kind: "startNamespace", prefix: 2, uri: 1 },
        { kind: "startElement", name: 4 },
        { kind: "startNamespace", prefix: 2, uri: 3 },
        ...element(5, {
          attributes: [{ ns: 1, name: 6, type: AxmlValueType.string, data: 7 }],
        }),
        { kind: "endNamespace", prefix: 2, uri: 3 },
        { kind: "endElement", name: 4 },
        { kind: "endNamespace", prefix: 2, uri: 1 },
        { kind: "endNamespace", prefix: 0, uri: 1 },
      ],
    });
    expect(xml).toBe(
      `${DECLARATION}<root xmlns:q="A" xmlns:p="A"><child xmlns:p="B" q:x="v"/></root>\n`,
    );
  });

  it("applies default-namespace rules to elements and attributes", () => {
    const { facts, xml } = decoded({
      strings: ["A", "root", "child", "x", "v"],
      records: [
        { kind: "startNamespace", uri: 0 },
        {
          kind: "startElement",
          ns: 0,
          name: 1,
          attributes: [{ ns: 0, name: 3, type: AxmlValueType.string, data: 4 }],
        },
        ...element(2),
        { kind: "endElement", ns: 0, name: 1 },
        { kind: "endNamespace", uri: 0 },
      ],
    });
    expect(xml).toBe(
      `${DECLARATION}<root xmlns="A" xmlns:ns0="A" ns0:x="v"><child xmlns=""/></root>\n`,
    );
    expect(facts.unboundNamespaceCount).toBe(0);
  });

  it("declares a namespace that has no record and counts it", () => {
    const { facts, xml } = decoded({
      strings: ["A", "a", "x", "v"],
      records: element(1, {
        attributes: [{ ns: 0, name: 2, type: AxmlValueType.string, data: 3 }],
      }),
    });
    expect(xml).toBe(`${DECLARATION}<a xmlns:ns0="A" ns0:x="v"/>\n`);
    expect(facts.unboundNamespaceCount).toBe(1);
  });
});

describe("parseAndroidBinaryXml refusals", () => {
  it("refuses a document cut short", () => {
    const bytes = androidBinaryXml(manifest);
    const result = parseAndroidBinaryXml(
      bytes.subarray(0, bytes.length - 4),
      BUDGET,
    );
    expect(result.ok ? undefined : result.error.kind).toBe("truncated");
  });

  it("refuses a record whose body would come from bytes after it", () => {
    // The end element declares no body; its namespace and name would
    // otherwise be read from the trailing bytes and match the open element.
    const error = failure({
      strings: ["a"],
      records: [
        { kind: "startElement", name: 0 },
        {
          kind: "chunk",
          type: 0x0103,
          header: [1, 0, 0, 0, 255, 255, 255, 255],
        },
      ],
      trailing: [255, 255, 255, 255, 0, 0, 0, 0],
    });
    expect(error).toMatchObject({ kind: "truncated" });
    expect(error.message).toContain("body");
  });

  it("refuses a string reference outside the pool", () => {
    expect(failure({ strings: ["a"], records: element(9) }).kind).toBe(
      "malformed",
    );
  });

  it("refuses an end element that does not match", () => {
    const error = failure({
      strings: ["a", "b"],
      records: [
        { kind: "startElement", name: 0 },
        { kind: "endElement", name: 1 },
      ],
    });
    expect(error.kind).toBe("malformed");
  });

  it("refuses a second root, a missing root and an open namespace", () => {
    expect(
      failure({ strings: ["a"], records: [...element(0), ...element(0)] }),
    ).toMatchObject({ kind: "malformed", message: "second root element" });
    expect(failure({ strings: ["a"], records: [] })).toMatchObject({
      kind: "malformed",
      message: "document has no root element",
    });
    expect(
      failure({
        strings: ["p", "A", "a"],
        records: [{ kind: "startNamespace", prefix: 0, uri: 1 }, ...element(2)],
      }).kind,
    ).toBe("truncated");
  });

  it("refuses names that would inject markup", () => {
    const error = failure({
      strings: ["real/><fake"],
      records: element(0),
    });
    expect(error.kind).toBe("malformed");
    expect(error.message).toContain("not a valid XML name");
  });

  it("refuses characters XML cannot carry", () => {
    const error = failure({
      strings: ["a", "v", "bell\u0007"],
      records: element(0, {
        attributes: [{ name: 1, type: AxmlValueType.string, data: 2 }],
      }),
    });
    expect(error.kind).toBe("malformed");
    expect(error.message).toContain("U+0007");
  });

  it("refuses a repeated attribute", () => {
    const value = { name: 1, type: AxmlValueType.string, data: 0 } as const;
    const error = failure({
      strings: ["a", "v"],
      records: element(0, { attributes: [value, value] }),
    });
    expect(error.kind).toBe("malformed");
  });

  it("refuses output beyond the expanded-bytes budget", () => {
    expect(failure(manifest, 64)).toMatchObject({
      kind: "limit",
      boundary: "memory",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective: 64,
        unit: "bytes",
      },
    });
  });

  it("charges decoded strings before they are cached", () => {
    // 400 pool entries share one 4,000-character string. Each namespace
    // start decodes a distinct entry, so the cache alone would retain far
    // more than the budget if strings were not charged before decoding.
    const entries = Array.from({ length: 400 }, () => 0);
    const records = entries.map((_, index): AxmlRecordSpec => ({
      kind: "startNamespace",
      uri: index,
    }));
    const error = failure(
      { strings: ["a".repeat(4000)], entries, records },
      BUDGET,
    );
    expect(error.kind).toBe("limit");
  });
});

describe("parseAndroidBinaryXml retained state and namespace rules", () => {
  it("refuses many namespace records at the allowance instead of failing", () => {
    const records = Array.from({ length: 150_000 }, (): AxmlRecordSpec => ({
      kind: "startNamespace",
      prefix: 0,
      uri: 1,
    }));
    expect(failure({ strings: ["p", "A"], records }).kind).toBe("limit");
  });

  it("charges open elements before the document ends", () => {
    // Without a charge per open element this reaches the end of the
    // document and reports unclosed elements after retaining all of them.
    const records = Array.from({ length: 20_000 }, (): AxmlRecordSpec => ({
      kind: "startElement",
      name: 0,
    }));
    expect(failure({ strings: ["a"], records }).kind).toBe("limit");
  });

  it("declares many distinct namespaces on one element in linear work", () => {
    const count = 3000;
    const uris = Array.from({ length: count }, (_, i) => `u${String(i)}`);
    const { facts, xml } = decoded({
      strings: ["a", "x", "v", ...uris],
      records: element(0, {
        attributes: uris.map((_, index) => ({
          ns: 3 + index,
          name: 1,
          type: AxmlValueType.string,
          data: 2,
        })),
      }),
    });
    expect(facts.unboundNamespaceCount).toBe(count);
    expect(xml).toContain(' xmlns:ns2999="u2999" ns2999:x="v"/>');
  });

  it("does not write a default namespace on an element outside it", () => {
    const { xml } = decoded({
      strings: ["A", "a", "b"],
      records: [
        { kind: "startNamespace", uri: 0 },
        { kind: "startElement", name: 1 },
        { kind: "startElement", ns: 0, name: 2 },
        { kind: "endElement", ns: 0, name: 2 },
        { kind: "endElement", name: 1 },
        { kind: "endNamespace", uri: 0 },
      ],
    });
    expect(xml).toBe(`${DECLARATION}<a><ns0:b xmlns:ns0="A"/></a>\n`);
  });

  it("declares a prefix once when it is started twice before an element", () => {
    const { xml } = decoded({
      strings: ["p", "A", "B", "a", "x", "v"],
      records: [
        { kind: "startNamespace", prefix: 0, uri: 1 },
        { kind: "startNamespace", prefix: 0, uri: 2 },
        ...element(3, {
          attributes: [{ ns: 2, name: 4, type: AxmlValueType.string, data: 5 }],
        }),
        { kind: "endNamespace", prefix: 0, uri: 2 },
        { kind: "endNamespace", prefix: 0, uri: 1 },
      ],
    });
    expect(xml).toBe(`${DECLARATION}<a xmlns:p="B" p:x="v"/>\n`);
  });

  it("writes the built-in xml namespace with its own prefix", () => {
    const { facts, xml } = decoded({
      strings: ["a", "lang", "en", "http://www.w3.org/XML/1998/namespace"],
      records: element(0, {
        attributes: [{ ns: 3, name: 1, type: AxmlValueType.string, data: 2 }],
      }),
    });
    expect(xml).toBe(`${DECLARATION}<a xml:lang="en"/>\n`);
    expect(facts.unboundNamespaceCount).toBe(0);
  });

  it("refuses a name in the reserved xmlns namespace", () => {
    const error = failure({
      strings: ["a", "x", "v", "http://www.w3.org/2000/xmlns/"],
      records: element(0, {
        attributes: [{ ns: 3, name: 1, type: AxmlValueType.string, data: 2 }],
      }),
    });
    expect(error.kind).toBe("malformed");
  });
});

describe("isAndroidBinaryXml", () => {
  it("recognizes a document start and rejects other bytes", () => {
    expect(isAndroidBinaryXml(androidBinaryXml(manifest).subarray(0, 16))).toBe(
      true,
    );
    expect(isAndroidBinaryXml(Uint8Array.from([0x03, 0x00, 0x08, 0x00]))).toBe(
      false,
    );
    expect(isAndroidBinaryXml(Buffer.from("<?xml version="))).toBe(false);
  });
});
