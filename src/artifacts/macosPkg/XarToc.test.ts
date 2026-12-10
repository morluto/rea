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
  // The walk stops at the first excess file, so the TOC's count is unknown.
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
