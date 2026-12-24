import { expect, it } from "vitest";

import {
  MACOS_PKG_MAX_TOC_FILES,
  MACOS_PKG_MAX_TOC_PATH_BYTES,
  MACOS_PKG_MAX_TOC_XML_NODES,
} from "../../domain/macosPkgFormat.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../../domain/xmlDocument.js";
import { parseXarTocXml } from "./XarToc.js";

const toc = (body: string): Buffer =>
  Buffer.from(`<?xml version="1.0"?><xar><toc>${body}</toc></xar>`);

it("parses a TOC file record", () => {
  const parsed = parseXarTocXml(
    toc('<file id="1"><name>PackageInfo</name><type>file</type></file>'),
  );
  expect(parsed.ok && parsed.value.files.map((file) => file.path)).toEqual([
    "PackageInfo",
  ]);
});

it("reads a native XAR base64 filename as the decoded path component", () => {
  const parsed = parseXarTocXml(
    toc(
      '<file id="1"><name enctype="base64">5rGJ5a2X8J+Nji50eHQ=</name><type>file</type></file>',
    ),
  );
  expect(parsed.ok && parsed.value.files.map((file) => file.path)).toEqual([
    "汉字🍎.txt",
  ]);
});

it("unfolds a wrapped base64 name without trimming decoded filename data", () => {
  const name = "\uFEFF" + "汉".repeat(31) + " .txt";
  const encoded = Buffer.from(name).toString("base64");
  const parsed = parseXarTocXml(
    toc(
      '<file id="1"><name>parent</name><type>directory</type>' +
        `<file id="2"><name enctype="base64">${encoded.slice(0, 72)}\n${encoded.slice(72)}</name></file></file>`,
    ),
  );
  expect(parsed.ok && parsed.value.files.map((file) => file.path)).toEqual([
    "parent",
    `parent/${name}`,
  ]);
});

it.each(["bad%base64", "gA==", "Zm9sZGVyL2ZpbGU="])(
  "keeps a malformed encoded name as a refusal alongside valid siblings (%s)",
  (encoded) => {
    const parsed = parseXarTocXml(
      toc(
        `<file id="1"><name enctype="base64">${encoded}</name></file>` +
          '<file id="2"><name>PackageInfo</name></file>',
      ),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files.map((file) => file.path)).toEqual([
      "PackageInfo",
    ]);
    expect(parsed.value.refusals).toEqual([
      expect.objectContaining({
        path: null,
        error: expect.objectContaining({ kind: "malformed" }),
      }),
    ]);
  },
);

it("keeps file-name refusal precedence with mixed declarations", () => {
  const parsed = parseXarTocXml(
    toc(
      '<file/><file><name>..</name><name enctype="base64">!</name></file>' +
        "<file><name>..</name><name>valid</name></file>" +
        "<file><name>..</name></file><file><name>ok</name><name>ok</name></file>",
    ),
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.files.map(({ path }) => path)).toEqual(["ok"]);
  expect(parsed.value.refusals.map(({ error }) => error.message)).toEqual([
    "XAR TOC <file> omits <name>",
    "XAR TOC <name> is not valid base64-encoded UTF-8",
    "XAR TOC <file> has conflicting <name> declarations",
    "XAR TOC file name is not a single relative path component: ..",
  ]);
});

it("refuses TOC XML past the node allowance before building a DOM", () => {
  const parsed = parseXarTocXml(
    toc("<x/>".repeat(MACOS_PKG_MAX_TOC_XML_NODES)),
  );
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error).toMatchObject({
    kind: "limit",
    failure: {
      limit: {
        name: "macos_pkg_toc_xml_nodes",
        maximum: MACOS_PKG_MAX_TOC_XML_NODES,
      },
    },
  });
});

it("refuses TOC files past the file allowance without claiming a total", () => {
  const files = Array.from(
    { length: MACOS_PKG_MAX_TOC_FILES + 8 },
    (_, index) =>
      `<file id="${String(index + 1)}"><name>f${String(index)}</name><type>file</type></file>`,
  ).join("");
  const parsed = parseXarTocXml(toc(files));
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error).toMatchObject({
    kind: "limit",
    failure: {
      limit: { name: "macos_pkg_toc_files", maximum: MACOS_PKG_MAX_TOC_FILES },
    },
  });
  expect(parsed.error).not.toHaveProperty("failure.limit.required");
});

it("returns the syntax depth limit for a TOC instead of a malformed document", () => {
  const parsed = parseXarTocXml(
    toc(
      "<e>".repeat(XML_ELEMENT_DEPTH_LIMIT) +
        "</e>".repeat(XML_ELEMENT_DEPTH_LIMIT),
    ),
  );
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error).toMatchObject({
    kind: "limit",
    failure: {
      format: "xml",
      limit: {
        name: "xml-element-depth",
        maximum: XML_ELEMENT_DEPTH_LIMIT,
      },
    },
  });
});

it("still refuses a TOC DOCTYPE", () => {
  const parsed = parseXarTocXml(
    Buffer.from('<?xml version="1.0"?><!DOCTYPE xar><xar><toc/></xar>'),
  );
  expect(parsed.ok).toBe(false);
});

it("refuses TOC nested paths past the expanded path-byte allowance before joining", () => {
  const dir = "d".repeat(1024 * 1024);
  const children = Array.from(
    { length: 5 },
    (_, index) =>
      `<file id="${String(index + 2)}"><name>f${String(index)}</name><type>file</type></file>`,
  ).join("");
  const parsed = parseXarTocXml(
    toc(
      `<file id="1"><name>${dir}</name><type>directory</type>${children}</file>`,
    ),
  );
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error).toMatchObject({
    kind: "limit",
    failure: {
      limit: {
        name: "macos_pkg_toc_path_bytes",
        maximum: MACOS_PKG_MAX_TOC_PATH_BYTES,
      },
    },
  });
});

it("keeps valid TOC files and signatures alongside named refusals for damaged records", () => {
  const parsed = parseXarTocXml(
    toc(
      '<x-signature style="CMS"><offset>10</offset><size>4</size></x-signature>' +
        '<signature style="RSA"/>' +
        '<signature style="ignored"><offset>20</offset><size>5</size></signature>' +
        "<checksum><offset>0</offset><size>4</size></checksum>" +
        '<file id="1"><name>PackageInfo</name><type>file</type></file>' +
        '<file id="2"><name>broken.bin</name><type>file</type><data><offset>0</offset><length>4</length></data></file>' +
        '<file id="3"><name>../escape</name><type>file</type></file>' +
        '<file id="4"><name>Bom</name><type>file</type></file>',
    ),
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.files.map((file) => file.path)).toEqual([
    "PackageInfo",
    "Bom",
  ]);
  expect(parsed.value.signatures).toEqual([
    { kind: "signature", algorithm: "RSA", certificates: [] },
    { kind: "x-signature", algorithm: "CMS", certificates: [] },
  ]);
  expect(parsed.value.metadataRanges).toEqual([
    { offset: 0, size: 4 },
    { offset: 10, size: 4 },
  ]);
  expect(parsed.value.refusals).toEqual([
    expect.objectContaining({
      path: "broken.bin",
      error: expect.objectContaining({
        message: expect.stringContaining("<size>"),
      }),
    }),
    expect.objectContaining({
      path: null,
      error: expect.objectContaining({
        message: expect.stringContaining("../escape"),
      }),
    }),
  ]);
});

it.each([
  {
    names: "DN-escaped characters",
    der: "MIIBFjCByaADAgECAhQjNmatwds9wgFJzyVyBf/WiyLkfTAFBgMrZXAwGzEZMBcGA1UEAwwQQSAiQiIgPEM+OyBEXEUrRjAgFw0yNjEyMjMxMjU5MDNaGA8yMTI2MTEyOTEyNTkwM1owOjE4MDYGA1UEAwwvRGV2ZWxvcGVyIElEIEluc3RhbGxlcjogQWNtZSwgSW5jLiAoQko0SEFBQjlCMykwKjAFBgMrZXADIQA/dZmyXLl7l0ejbjTovbkSoydJp2bHoyL+/jJoILG/5TAFBgMrZXADQQCjbOg8Y4C+03tnuQscGRwymHnGPRQB24km05LmnfbqEn8FWnYy9ShohCNnUyAXo2iFmDOd2QbPUoXSbnlIdb8O",
    subjectCn: "Developer ID Installer: Acme, Inc. (BJ4HAAB9B3)",
    issuerCn: 'A "B" <C>; D\\E+F',
  },
  {
    names: "a multi-valued RDN and an organization containing CN=",
    der: "MIIBBTCBuKADAgECAhQ5HoZaz0q8AaRMxrXh3EAKIp0HozAFBgMrZXAwJzElMCMGA1UECgwcSXNzdWVyLCBDTj1Ob3QgYSBjb21tb24gbmFtZTAgFw0yNjEyMjMxMjU5MDNaGA8yMTI2MTEyOTEyNTkwM1owHTEbMAsGA1UECgwEQWNtZTAMBgNVBAMMBU11bHRpMCowBQYDK2VwAyEAmt/ZUjFz/J6Zy6cjQd3ZMDLL8RW7PLeauowRjfDIp2owBQYDK2VwA0EA6KS3PDfE4Q+1FDOWS/mIHHLCfKo7NAlrxcFB4vOs/XJQzqKgQ2VaATcwVhdjVCMmtRSb+7Zk37ztCwgie6UgDg==",
    subjectCn: "Multi",
    issuerCn: null,
  },
  {
    names: "repeated common names and a line break",
    der: "MIH+MIGxoAMCAQICFFzRQXMm0vgVAVePEbbHjzaKW4zBMAUGAytlcDAWMRQwEgYDVQQDDAtMaW5lCkNOPVR3bzAgFw0yNjEyMjMxMjU5MDRaGA8yMTI2MTEyOTEyNTkwNFowJzEUMBIGA1UEAwwLRmlyc3QsIEluYy4xDzANBgNVBAMMBlNlY29uZDAqMAUGAytlcAMhAC5CnbTGVNxUw5oIiluf/6Xw5yotsPLJNIZTNEwWRrOOMAUGAytlcANBALndW5rJWfZX8cOUEONHSrVbU5AZ5qV8t6qA1Pco99BpR0IgRRAOmYQDGW9uwrdlJ2vOW9nXGek0V42DXXe21A4=",
    subjectCn: "First, Inc.",
    issuerCn: "Line\nCN=Two",
  },
])(
  "reports certificate common name values for $names",
  ({ der, subjectCn, issuerCn }) => {
    const parsed = parseXarTocXml(
      toc(
        '<signature style="RSA"><offset>0</offset><size>256</size><KeyInfo><X509Data>' +
          `<X509Certificate>${der}</X509Certificate></X509Data></KeyInfo></signature>`,
      ),
    );
    expect(parsed.ok && parsed.value.signatures[0]?.certificates).toEqual([
      { subjectCn, issuerCn },
    ]);
  },
);
