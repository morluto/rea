import { describe, expect, it, vi } from "vitest";
import { optionalZip64Archive } from "../../tests/fixtures/optionalZip64.js";
import { rewriteZipMemberName } from "../../tests/fixtures/zipNames.js";
import { writeTarChecksum } from "../../tests/fixtures/tar.js";
import * as xmlDocument from "../domain/xmlDocument.js";
import {
  inspectTizenPackageInputSchema,
  inspectWebosPackageInputSchema,
  tizenPackageSchema,
} from "../domain/tvPackage/tvPackage.js";
import { parseTizenPackage, TIZEN_LIMITATIONS } from "./TizenPackageParser.js";
import { parseWebosPackage } from "./WebosPackageParser.js";
import { TvPackageProvider } from "./TvPackageProvider.js";
import {
  projectTizenPackageView,
  projectWebosPackageView,
  tizenPackageSummarySchema,
  webosPackageSummarySchema,
} from "../domain/analysisView/tvPackageView.js";
import { writeFile } from "node:fs/promises";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { join } from "node:path";
import * as expansionBudget from "../domain/artifactExpansionBudget.js";
import * as gzipDocument from "../domain/desktop/gzipDocument.js";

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
    header[156] = 48;
    header.write("ustar\0", 257);
    writeTarChecksum(header);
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
  it.each([75, 76, 77])(
    "reads a WGT with an optional ZIP64 tail and a %i-byte first directory record",
    async (firstRecordBytes) => {
      const bytes = await zipFixture([
        ["config.xml", '<widget id="zip64.app"/>'],
        ["index.html", "content"],
      ]);
      const result = await parseTizenPackage(
        optionalZip64Archive(bytes, { firstRecordBytes }).bytes,
        tizenInput,
      );
      expect(result.config_xml).toMatchObject({
        well_formed: true,
        widget_id: "zip64.app",
      });
      expect(result.coverage).toMatchObject({
        total_entries: 2,
        truncated: false,
      });
      expect(result.contents.map(({ path }) => path)).toEqual([
        "config.xml",
        "index.html",
      ]);
    },
  );

  it("decodes legacy ZIP member names through the shared directory reader", async () => {
    const bytes = rewriteZipMemberName(
      Buffer.from(await zipFixture([["name.txt", "content"]])),
      "name.txt",
      Buffer.from([0x82, 0x61, 0x6d, 0x65, 0x2e, 0x74, 0x78, 0x74]),
      { utf8Flag: false },
    );
    const result = await parseTizenPackage(bytes, tizenInput);
    expect(result.contents.map(({ path }) => path)).toEqual(["éame.txt"]);
    await expect(
      parseTizenPackage(
        rewriteZipMemberName(
          Buffer.from(await zipFixture([["name.txt", "content"]])),
          "name.txt",
          Buffer.from([0x82, 0x61, 0x6d, 0x65, 0x2e, 0x74, 0x78, 0x74]),
          { utf8Flag: true },
        ),
        tizenInput,
      ),
    ).rejects.toThrow(/ZIP filename is not valid UTF-8/u);
  });

  it.each(["config.xml", "author-signature.xml", "signature1.xml"])(
    "preserves the XML depth allowance for %s",
    async (name) => {
      const root = name === "config.xml" ? "widget" : "Signature";
      const document = (depth: number) =>
        `<${root}>${"<x>".repeat(depth - 1)}${"</x>".repeat(depth - 1)}</${root}>`;
      const admitted = await parseTizenPackage(
        await zipFixture([[name, document(1024)]]),
        tizenInput,
      );
      if (name === "config.xml")
        expect(admitted.config_xml?.well_formed).toBe(true);
      else expect(admitted.coverage.unreadable_entries).toBe(0);
      await expect(
        parseTizenPackage(
          await zipFixture([[name, document(1025)]]),
          tizenInput,
        ),
      ).rejects.toMatchObject({
        failure: {
          kind: "limit",
          limit: { name: "xml-element-depth", maximum: 1024, required: 1025 },
        },
      });
    },
  );

  it("retains ZIP64-sized member declarations in its schema", async () => {
    const result = await parseTizenPackage(
      await zipFixture([["index.html", "html"]]),
      tizenInput,
    );
    const member = result.contents[0]!;
    expect(
      tizenPackageSchema.safeParse({
        ...result,
        artifact: { path: "/app.wgt", bytes: 4, sha256: "0".repeat(64) },
        contents: [
          { ...member, bytes: 5_000_000_000, compressed_bytes: 5_000_000_000 },
        ],
      }).success,
    ).toBe(true);
  });
  it("retains safe aggregate manifest byte counts in reports and summaries", async () => {
    const result = await parseTizenPackage(
      await zipFixture([["config.xml", "<widget/>"]]),
      tizenInput,
    );
    const artifact = { path: "/app.wgt", bytes: 1, sha256: "a".repeat(64) };
    const report = { ...result, artifact };
    for (const bytes of [0, 0xffffffff, 0x100000000, Number.MAX_SAFE_INTEGER]) {
      const normalized = tizenPackageSchema.parse({
        ...report,
        coverage: { ...report.coverage, examined_manifest_bytes: bytes },
      });
      const view = projectTizenPackageView(
        {
          evidenceId: `ev_${"a".repeat(64)}`,
          operation: "inspect_tizen_package",
          predicateType: "test",
          limitations: [],
          normalizedResult: normalized,
        },
        { kind: "summary" },
      );
      if (!view.ok) throw view.error;
      expect(
        tizenPackageSummarySchema.parse(view.value.summary).coverage
          .examined_manifest_bytes,
      ).toBe(bytes);
    }
    for (const bytes of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        tizenPackageSchema.safeParse({
          ...report,
          coverage: { ...report.coverage, examined_manifest_bytes: bytes },
        }).success,
      ).toBe(false);
    }
    expect(
      tizenPackageSchema.safeParse({
        ...report,
        coverage: { ...report.coverage, entries: 0x100000000 },
      }).success,
    ).toBe(false);
  });

  it("counts decoded config and signature bytes together", async () => {
    const documents: [string, string][] = [
      ["config.xml", '<widget id="aggregate"/>'],
      ["author-signature.xml", "<Signature><!-- é --></Signature>"],
      ["signature1.xml", "<Signature/>"],
    ];
    const result = await parseTizenPackage(
      await zipFixture(documents),
      tizenInput,
    );
    expect(result.coverage.examined_manifest_bytes).toBe(
      documents.reduce((total, [, text]) => total + Buffer.byteLength(text), 0),
    );
    expect(result.signatures.referenced_uris).toEqual([]);
  });

  it.each([
    '<tizen:privilege xmlns:tizen="http://tizen.org/ns/widgets" name="local"/>',
    '<privilege xmlns="http://tizen.org/ns/widgets" name="local"/>',
  ])("recognizes locally declared Tizen namespace: %s", async (element) => {
    const xml = `<widget xmlns="http://www.w3.org/ns/widgets">${element}<ext:privilege xmlns:ext="urn:foreign" name="foreign"/></widget>`;
    const result = await parseTizenPackage(
      await zipFixture([["config.xml", xml]]),
      tizenInput,
    );
    expect(result.config_xml?.privileges).toEqual(["local"]);
  });

  it("ignores foreign Tizen metadata", async () => {
    const xml = `<widget xmlns="http://www.w3.org/ns/widgets" xmlns:tizen="http://tizen.org/ns/widgets" xmlns:ext="urn:foreign"><ext:application id="spoof"/><ext:privilege name="spoof"/><tizen:application id="real"/><tizen:privilege name="real"/></widget>`;
    const result = await parseTizenPackage(
      await zipFixture([["config.xml", xml]]),
      tizenInput,
    );
    expect(result.config_xml?.tizen_application?.id).toBe("real");
    expect(result.config_xml?.privileges).toEqual(["real"]);
  });

  it("reports config.xml beyond the entry limit without claiming it is absent", async () => {
    const result = await parseTizenPackage(
      await zipFixture([
        ["index.html", "html"],
        ["config.xml", "<widget/>"],
      ]),
      { ...tizenInput, max_entries: 1 },
    );
    expect(result.config_xml).toBeNull();
    expect(result.coverage.truncated).toBe(true);
    expect(result.coverage.total_entries).toBe(2);
    expect(result.coverage.limitations).toContain(
      "config.xml appears beyond the max_entries limit and was not parsed.",
    );
    expect(result.coverage.limitations).not.toContain(
      TIZEN_LIMITATIONS.noConfigXml,
    );
  });

  it.each(["config.xml", "author-signature.xml", "signature1.xml"])(
    "refuses a duplicate %s beyond the listing limit",
    async (name) => {
      const alternate = name.replace(/\.xml$/, ".xm_");
      const xml =
        name === "config.xml"
          ? "<widget/>"
          : '<Signature><Reference URI="index.html"/></Signature>';
      const bytes = Buffer.from(
        await zipFixture([
          [name, xml],
          [alternate, xml],
        ]),
      );
      const original = Buffer.from(alternate);
      for (
        let at = bytes.indexOf(original);
        at !== -1;
        at = bytes.indexOf(original, at + 1)
      )
        bytes[at + original.length - 1] = 108;
      const result = await parseTizenPackage(bytes, {
        ...tizenInput,
        max_entries: 1,
      });
      expect(result.coverage.unreadable_entries).toBe(1);
      expect(result.coverage.limitations.join(" ")).toContain(
        `Duplicate ZIP member path "${name}"`,
      );
      if (name === "config.xml") expect(result.config_xml).toBeNull();
      else expect(result.signatures.referenced_uris).toEqual([]);
    },
  );

  it("tracks later duplicates only for retained ZIP paths", async () => {
    const bytes = await zipFixture([
      ["config.xml", "<widget/>"],
      ["first.html", "first"],
      ["./first.html", "duplicate"],
      ["tail.html", "tail"],
      ["./tail.html", "duplicate"],
    ]);
    const limited = await parseTizenPackage(bytes, {
      ...tizenInput,
      max_entries: 2,
    });
    expect(limited.contents.map(({ path }) => path)).toEqual([
      "config.xml",
      "first.html",
    ]);
    expect(limited.coverage).toMatchObject({
      entries: 2,
      total_entries: 5,
      truncated: true,
    });
    expect(limited.coverage.limitations).toContain(
      TIZEN_LIMITATIONS.duplicatePath("first.html"),
    );
    expect(limited.coverage.limitations).not.toContain(
      TIZEN_LIMITATIONS.duplicatePath("tail.html"),
    );
    expect(
      limited.interesting_members.find((entry) => entry.path === "first.html")
        ?.sha256,
    ).toBeNull();

    const complete = await parseTizenPackage(bytes, tizenInput);
    expect(complete.coverage.limitations).toEqual(
      expect.arrayContaining([
        TIZEN_LIMITATIONS.duplicatePath("first.html"),
        TIZEN_LIMITATIONS.duplicatePath("tail.html"),
      ]),
    );
  });

  it("reports fixed webOS tar output recovery through the provider", async () => {
    const maximum = 256 * 1024 * 1024;
    const budget = vi
      .spyOn(expansionBudget, "artifactExpansionBudgetBytes")
      .mockReturnValue(maximum * 2);
    const gunzip = vi
      .spyOn(gzipDocument, "gunzip")
      .mockReturnValue({ ok: false, error: "too_large" });
    const provider = new TvPackageProvider();
    try {
      const dir = await createTestTempDirectory("rea-webos-tar-limit-");
      const path = join(dir, "app.ipk");
      await writeFile(
        path,
        arFixture([["data.tar.gz", gzipSync(tarFixture([]))]]),
      );
      const result = await provider.inspectWebos({ ...webosInput, path });
      expect(gunzip).toHaveBeenCalledWith(expect.any(Buffer), maximum);
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisResourceConstraintError",
          reportedLimits: { boundary: "decoded_tar_bytes", maximum },
          recovery: {
            retryable: false,
            fixedAllowance: {
              name: "The webOS decoded tar byte ceiling",
              kind: "parser",
              limit: maximum,
              unit: "bytes",
            },
          },
        },
      });
    } finally {
      gunzip.mockRestore();
      budget.mockRestore();
      await provider.close();
    }
  });

  it.each([
    ["pages/my%20page.html?mode=1#top", true],
    ["./pages/my%20page.html#top", true],
    ["missing.html?x=1", false],
    ["https://example.com/index.html", null],
    ["http:/index.html", null],
    ["bad%ZZ.html", null],
  ])("resolves content URI %s", async (src, present) => {
    const result = await parseTizenPackage(
      await zipFixture([
        ["config.xml", `<widget><content src="${src}"/></widget>`],
        ["pages/my page.html", "html"],
      ]),
      tizenInput,
    );
    expect(result.config_xml?.content_src).toBe(src);
    expect(result.config_xml?.content_src_present).toBe(present);
  });

  it("keeps missing content unknown when the listing is truncated", async () => {
    const bytes = await zipFixture([
      ["config.xml", '<widget><content src="index.html"/></widget>'],
      ["index.html", "html"],
    ]);
    const result = await parseTizenPackage(bytes, {
      ...tizenInput,
      max_entries: 1,
    });
    expect(result.coverage.truncated).toBe(true);
    expect(result.config_xml?.content_src_present).toBeNull();
    expect(result.signatures.author_signature_present).toBeNull();
  });

  it.each(["author-signature.xml", "signature1.xml"])(
    "reports unreadable signature %s for each skipped reason",
    async (name) => {
      const writer = new ZipWriter(new Uint8ArrayWriter());
      await writer.add("config.xml", new TextReader("<widget/>"));
      await writer.add(name, new TextReader("<Signature/>"), {
        password: "fixture",
      });
      const encrypted = await parseTizenPackage(
        await writer.close(),
        tizenInput,
      );
      expect(encrypted.coverage).toMatchObject({
        status: "partial",
        unreadable_entries: 1,
      });
      expect(encrypted.coverage.limitations.join(" ")).toContain(
        `Signature "${name}" is encrypted`,
      );

      const oversized = await parseTizenPackage(
        await zipFixture([
          ["config.xml", "<widget/>"],
          [name, "<Signature/>" + " ".repeat(100)],
        ]),
        { ...tizenInput, max_manifest_bytes: 32 },
      );
      expect(oversized.coverage).toMatchObject({
        status: "partial",
        unreadable_entries: 1,
      });
      expect(oversized.coverage.limitations.join(" ")).toContain(
        `Manifest "${name}" exceeds`,
      );

      const alternate = name.replace(/\.xml$/, ".xm_");
      const duplicate = Buffer.from(
        await zipFixture([
          ["config.xml", "<widget/>"],
          [name, "<Signature/>"],
          [alternate, "<Signature/>"],
        ]),
      );
      const original = Buffer.from(alternate);
      for (
        let at = duplicate.indexOf(original);
        at !== -1;
        at = duplicate.indexOf(original, at + 1)
      )
        duplicate[at + original.length - 1] = 108;
      const ambiguous = await parseTizenPackage(duplicate, tizenInput);
      expect(ambiguous.coverage).toMatchObject({
        status: "partial",
        unreadable_entries: 1,
      });
      expect(ambiguous.coverage.limitations.join(" ")).toContain(
        `Duplicate ZIP member path "${name}"`,
      );
    },
  );

  it("reports author signature presence with complete and truncated listings", async () => {
    const absent = await parseTizenPackage(
      await zipFixture([["config.xml", "<widget/>"]]),
      tizenInput,
    );
    expect(absent.signatures.author_signature_present).toBe(false);
    const present = await parseTizenPackage(
      await zipFixture([
        ["author-signature.xml", "<Signature/>"],
        ["config.xml", "<widget/>"],
      ]),
      { ...tizenInput, max_entries: 1 },
    );
    expect(present.coverage.truncated).toBe(true);
    expect(present.signatures.author_signature_present).toBe(true);
  });

  it("reports malformed signature XML as unreadable", async () => {
    const result = await parseTizenPackage(
      await zipFixture([
        ["config.xml", "<widget/>"],
        ["author-signature.xml", "<Signature>"],
      ]),
      tizenInput,
    );
    expect(result.coverage.unreadable_entries).toBe(1);
    expect(result.coverage.status).toBe("partial");
    expect(result.coverage.limitations).toContain(
      'Signature "author-signature.xml" is not well-formed XML.',
    );
  });

  it("propagates a signature expansion budget failure", async () => {
    const budget = vi
      .spyOn(expansionBudget, "artifactExpansionBudgetBytes")
      .mockReturnValue(10);
    try {
      await expect(
        parseTizenPackage(
          await zipFixture([
            ["config.xml", "<widget/>"],
            ["author-signature.xml", "<Signature/>"],
          ]),
          tizenInput,
        ),
      ).rejects.toMatchObject({
        failure: { kind: "limit", limit: { name: "max_expansion_bytes" } },
      });
    } finally {
      budget.mockRestore();
    }
  });

  it("bounds summary manifest arrays while retaining complete evidence", async () => {
    const many = Array.from({ length: 20 }, (_, i) => `item${i}`);
    const manifest = `<widget xmlns:tizen="http://tizen.org/ns/widgets">${many.map((v) => `<tizen:privilege name="${v}"/><feature name="${v}"/><access origin="${v}"/><tizen:metadata key="${v}" value="v"/><tizen:app-control/>`).join("")}</widget>`;
    const tizen = await parseTizenPackage(
      await zipFixture([["config.xml", manifest]]),
      tizenInput,
    );
    const webos = await parseWebosPackage(
      arFixture([
        [
          "data.tar.gz",
          gzipSync(
            tarFixture([
              [
                "appinfo.json",
                JSON.stringify({ requiredPermissions: many, services: many }),
              ],
            ]),
          ),
        ],
      ]),
      webosInput,
    );
    const artifact = { path: "/app", bytes: 1, sha256: "a".repeat(64) };
    const parent = {
      evidenceId: `ev_${"a".repeat(64)}`,
      operation: "inspect_tizen_package",
      predicateType: "test",
      limitations: [],
      normalizedResult: { ...tizen, artifact },
    };
    const tizenView = projectTizenPackageView(parent, { kind: "summary" });
    if (!tizenView.ok) throw tizenView.error;
    const tizenSummary = tizenPackageSummarySchema.parse(
      tizenView.value.summary,
    );
    for (const field of [
      "privileges",
      "features",
      "access_origins",
      "metadata",
      "app_controls",
    ] as const)
      expect(tizenSummary.config_xml?.[field]).toHaveLength(16);
    expect(tizen.config_xml?.privileges).toHaveLength(20);
    expect(tizenSummary).toMatchObject({
      lists_truncated: true,
      text_truncated: false,
    });
    const webosView = projectWebosPackageView(
      {
        ...parent,
        operation: "inspect_webos_package",
        normalizedResult: { ...webos, artifact },
      },
      { kind: "summary" },
    );
    if (!webosView.ok) throw webosView.error;
    const webosSummary = webosPackageSummarySchema.parse(
      webosView.value.summary,
    );
    expect(webosSummary.appinfo?.required_permissions).toHaveLength(16);
    expect(webosSummary.appinfo?.services).toHaveLength(16);
    expect(webosSummary).toMatchObject({
      lists_truncated: true,
      text_truncated: false,
    });
  });

  it("returns cancellation when Tizen parsing is aborted", async () => {
    const dir = await createTestTempDirectory("rea-tv-package-test-");
    const provider = new TvPackageProvider();
    const controller = new AbortController();
    const parse = vi.spyOn(xmlDocument, "parseXmlDocumentWithinNodeLimit");
    const original = parse.getMockImplementation();
    try {
      const path = join(dir, "app.wgt");
      await writeFile(path, await zipFixture([["config.xml", "<widget/>"]]));
      parse.mockImplementation((...args) => {
        controller.abort();
        return original!(...args);
      });
      const result = await provider.inspectTizen(
        { ...tizenInput, path },
        { signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error).toMatchObject({ _tag: "AnalysisCancelledError" });
    } finally {
      parse.mockRestore();
      await provider.close();
    }
  });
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
      expect(result.signatures.author_signature_present).toBeNull();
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

describe("bounded retained TV package facts", () => {
  const config =
    '<widget xmlns="http://www.w3.org/ns/widgets" id="example" version="1"><content src="index.html"/></widget>';

  it("keeps oversized Tizen member hashes explicitly incomplete", async () => {
    const bytes = await zipFixture([
      ["config.xml", config],
      ["index.html", "html"],
      ["app.js", "x".repeat(64)],
    ]);
    const value = await parseTizenPackage(bytes, {
      ...tizenInput,
      max_member_bytes: 32,
    });
    expect(value.coverage.status).toBe("partial");
    expect(
      value.interesting_members.find((item) => item.path === "app.js"),
    ).toMatchObject({ sha256: null, bytes: null });
    expect(value.coverage.limitations.join(" ")).toContain(
      "max_member_bytes=32",
    );
  });

  it("charges distinct retained signature references once", async () => {
    const signature =
      '<Signature><Reference URI="alpha"/><Reference URI="alpha"/></Signature>';
    const bytes = await zipFixture([
      ["config.xml", config],
      ["index.html", "html"],
      ["author-signature.xml", signature],
      [
        "signature1.xml",
        '<Signature><Reference URI="alpha"/><Reference URI="beta"/></Signature>',
      ],
    ]);
    const alphaBytes = 2 * "alpha".length + 64;
    const betaBytes = 2 * "beta".length + 64;
    const limited = await parseTizenPackage(bytes, {
      ...tizenInput,
      max_signature_reference_bytes: alphaBytes,
    });
    expect(limited.signatures.referenced_uris).toEqual(["alpha"]);
    expect(limited.signatures.references_complete).toBe(false);
    expect(limited.coverage.status).toBe("partial");
    expect(limited.coverage.limitations.join(" ")).toContain(
      "max_signature_reference_bytes=" + String(alphaBytes),
    );
    const complete = await parseTizenPackage(bytes, {
      ...tizenInput,
      max_signature_reference_bytes: alphaBytes + betaBytes,
    });
    expect(complete.signatures.referenced_uris).toEqual(["alpha", "beta"]);
    expect(complete.signatures.references_complete).toBe(true);
    expect(complete.coverage.status).toBe("complete");
  });

  it("does not claim complete physical coverage after directory bookkeeping stops", async () => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("config.xml", new TextReader(config));
    for (let index = 0; index < 20; index += 1)
      await writer.add("folder" + String(index) + "/", undefined, {
        directory: true,
      });
    await writer.add("index.html", new TextReader("html"));
    const value = await parseTizenPackage(await writer.close(), {
      ...tizenInput,
      max_entries: 1,
    });
    expect(value.contents).toHaveLength(1);
    expect(value.coverage.total_entries).toBe(2);
    expect(value.coverage.status).toBe("unknown");
    expect(value.signatures.references_complete).toBe(false);
    expect(value.coverage.limitations.join(" ")).toContain(
      "physical-record verification stopped",
    );
  });

  it("keeps completed webOS control facts when later data parsing fails", async () => {
    const bytes = arFixture([
      [
        "control.tar",
        tarFixture([["control", "Package: example.app\nVersion: 1.2\n"]]),
      ],
      ["data.tar", Buffer.from("broken tar")],
    ]);
    const root = await createTestTempDirectory("rea-webos-partial-");
    const path = join(root, "app.ipk");
    await writeFile(path, bytes);
    const provider = new TvPackageProvider();
    try {
      const result = await provider.inspectWebos(
        inspectWebosPackageInputSchema.parse({ path }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected malformed data tar to fail");
      expect(result.error.partialObservation).toMatchObject({
        package_kind: "ipk",
        control: { package: "example.app", version: "1.2" },
        ar_members: [{ name: "control.tar" }, { name: "data.tar" }],
        coverage: { status: "partial", total_entries: null },
      });
      expect(result.error.message).toMatch(/tar/i);
    } finally {
      await provider.close();
    }
  });
});
