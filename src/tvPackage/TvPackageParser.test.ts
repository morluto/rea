import { describe, expect, it, vi } from "vitest";
import * as xmlDocument from "../domain/xmlDocument.js";
import {
  inspectTizenPackageInputSchema,
  inspectWebosPackageInputSchema,
} from "../domain/tvPackage/tvPackage.js";
import { parseTizenPackage } from "./TizenPackageParser.js";
import { parseWebosPackage } from "./WebosPackageParser.js";

describe("TV package container admission", () => {
  it("rejects invalid ZIP magic", async () => {
    const input = inspectTizenPackageInputSchema.parse({ path: "/app.wgt" });
    await expect(
      parseTizenPackage(Buffer.from("invalid"), input),
    ).rejects.toThrow(/Input does not start with a ZIP local file/);
  });

  it("rejects invalid ar magic", async () => {
    const input = inspectWebosPackageInputSchema.parse({ path: "/app.ipk" });
    await expect(
      parseWebosPackage(Buffer.from("invalid"), input),
    ).rejects.toThrow(/Input does not start with the ar archive magic/);
  });
});

import { Uint8ArrayWriter, ZipWriter, TextReader } from "@zip.js/zip.js";
import { gzipSync } from "node:zlib";

const zipFixture = async (entries: [string, string][]) => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, value] of entries)
    await writer.add(name, new TextReader(value));
  return writer.close();
};

const tarFixture = (entries: [string, string][]) => {
  const chunks: Buffer[] = [];
  for (const [name, text] of entries) {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write("ustar\0", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
};

const arFixture = (entries: [string, Buffer][]) =>
  Buffer.concat([
    Buffer.from("!<arch>\n"),
    ...entries.flatMap(([name, data]) => {
      const header = `${(name + "/").padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\x60\n`;
      return [
        Buffer.from(header),
        data,
        ...(data.length % 2 ? [Buffer.from("\n")] : []),
      ];
    }),
  ]);

const tizenInput = inspectTizenPackageInputSchema.parse({ path: "/app.wgt" });
const webosInput = inspectWebosPackageInputSchema.parse({ path: "/app.ipk" });

describe("TV package archive fixtures", () => {
  it("reads Tizen metadata, signatures and member kinds", async () => {
    const result = await parseTizenPackage(
      await zipFixture([
        [
          "config.xml",
          '<widget id="app" version="1"><name>App</name><content src="index.html"/></widget>',
        ],
        [
          "author-signature.xml",
          '<Signature><Reference URI="index.html"/></Signature>',
        ],
        ["index.html", "html"],
        ["app.js", "js"],
        ["lib.so", "so"],
        ["app.wasm", "wasm"],
      ]),
      tizenInput,
    );
    expect(result.config_xml).toMatchObject({
      well_formed: true,
      widget_id: "app",
      content_src_present: true,
    });
    expect(result.signatures.referenced_uris).toContain("index.html");
    expect(result.contents.map((entry) => entry.path)).toContain("app.wasm");
  });

  it("reports missing and malformed Tizen manifests and traversal", async () => {
    for (const entries of [
      [["../evil.js", "x"]],
      [["config.xml", "<widget>"]],
    ] as [string, string][][]) {
      const result = await parseTizenPackage(
        await zipFixture(entries),
        tizenInput,
      );
      expect(result.coverage.status).toBe("partial");
    }
    const result = await parseTizenPackage(
      await zipFixture([["../evil.js", "x"]]),
      tizenInput,
    );
    expect(result.coverage.limitations.join(" ")).toContain("path-traversal");
  });

  it("preserves unknown ZIP listing coverage with or without a manifest", async () => {
    for (const entries of [
      [["config.xml", "<widget/>"]],
      [["index.html", "html"]],
    ] as [string, string][][]) {
      const original = Buffer.from(await zipFixture(entries));
      const directory = original.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      const bytes = Buffer.concat([
        original.subarray(0, directory),
        Buffer.from([0]),
        original.subarray(directory),
      ]);
      const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      bytes.writeUInt32LE(directory + 1, end + 16);

      const result = await parseTizenPackage(bytes, tizenInput);
      expect(result.coverage.status).toBe("unknown");
      expect(result.coverage.limitations.join(" ")).toContain(
        "ZIP central directory does not account for",
      );
    }
  });

  it("reports the XML node limit separately from malformed XML", async () => {
    const parse = vi.spyOn(xmlDocument, "parseXmlDocumentWithinNodeLimit");
    parse.mockReturnValueOnce({
      ok: false,
      error: { kind: "node-limit", maximum: 42, required: 43 },
    });
    try {
      const result = await parseTizenPackage(
        await zipFixture([["config.xml", "<widget/>"]]),
        tizenInput,
      );
      expect(result.coverage.limitations).toContain(
        'Manifest "config.xml" exceeds 42 XML nodes and was not parsed.',
      );
      expect(result.coverage.limitations).not.toContain(
        "config.xml is not well-formed XML.",
      );
    } finally {
      parse.mockRestore();
    }
  });

  it("refuses an ambiguous duplicate ZIP manifest", async () => {
    const bytes = Buffer.from(
      await zipFixture([
        ["config.xml", "<widget/>"],
        ["config.xm_", "<widget/>"],
      ]),
    );
    const original = Buffer.from("config.xm_");
    for (
      let at = bytes.indexOf(original);
      at !== -1;
      at = bytes.indexOf(original, at + 1)
    )
      bytes[at + original.length - 1] = 108;
    const result = await parseTizenPackage(bytes, tizenInput);
    expect(result.config_xml).toBeNull();
    expect(result.coverage.status).toBe("partial");
    expect(result.coverage.limitations.join(" ")).toContain(
      "Duplicate ZIP member path",
    );
  });

  it("reads webOS control and app metadata", async () => {
    const archive = arFixture([
      [
        "control.tar.gz",
        gzipSync(tarFixture([["control", "Package: app\nVersion: 1\n"]])),
      ],
      [
        "data.tar.gz",
        gzipSync(
          tarFixture([
            [
              "appinfo.json",
              JSON.stringify({
                id: "app",
                main: "index.html",
                requiredPermissions: ["network"],
                services: ["svc"],
              }),
            ],
            ["index.html", "ok"],
            ["app.js", "x"],
            ["lib.so", "x"],
            ["app.wasm", "x"],
          ]),
        ),
      ],
    ]);
    const result = await parseWebosPackage(archive, webosInput);
    expect(result.control).toMatchObject({ package: "app" });
    expect(result.appinfo).toMatchObject({
      id: "app",
      main_present: true,
      required_permissions: ["network"],
      services: ["svc"],
    });
  });

  it("reads webOS app metadata with a UTF-8 BOM", async () => {
    const archive = arFixture([
      [
        "data.tar.gz",
        gzipSync(tarFixture([["appinfo.json", '\uFEFF{"id":"bom.app"}']])),
      ],
    ]);
    const result = await parseWebosPackage(archive, webosInput);
    expect(result.appinfo).toMatchObject({ well_formed: true, id: "bom.app" });
  });

  it("reports missing and malformed webOS manifests", async () => {
    for (const entries of [[["index.html", "x"]], [["appinfo.json", "{"]]] as [
      string,
      string,
    ][][]) {
      const result = await parseWebosPackage(
        arFixture([["data.tar.gz", gzipSync(tarFixture(entries))]]),
        webosInput,
      );
      expect(result.coverage.status).toBe("partial");
    }
  });
});
