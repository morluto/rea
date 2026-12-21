import { createHash } from "node:crypto";
import { tizenPackageSchema } from "../../domain/tvPackage/tvPackage.js";
import { writeFile } from "node:fs/promises";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { join } from "node:path";
import { crc32, gzipSync } from "node:zlib";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";
import { TvPackageService } from "./TvPackageService.js";
import { TvPackageProvider } from "../../tvPackage/TvPackageProvider.js";
import { inspectAnalysisView } from "../analysisView/AnalysisViewService.js";
import {
  tizenPackageSummaryViewResultSchema,
  webosPackageSummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/tvPackageSummarySchema.js";
import * as expansionBudget from "../../domain/artifactExpansionBudget.js";
import * as xmlDocument from "../../domain/xmlDocument.js";
import * as webosParser from "../../tvPackage/WebosPackageParser.js";
import { compressXz } from "../../compression/xzDecoder.js";
import { writeTarChecksum } from "../../../tests/fixtures/tar.js";

const TAR_BLOCK = 512;

const octalField = (value: number, width: number): string =>
  `${value.toString(8).padStart(width - 1, "0")}\0`;

const tarArchive = (
  entries: readonly { name: string; content: string; type?: string }[],
): Buffer => {
  const parts: Buffer[] = [];
  for (const { name, content, type = "0" } of entries) {
    const bytes = Buffer.from(content);
    const header = Buffer.alloc(TAR_BLOCK);
    header.write(name, 0, 100);
    header.write(octalField(0o644, 8), 100);
    header.write(octalField(0, 8), 108);
    header.write(octalField(0, 8), 116);
    header.write(octalField(bytes.length, 12), 124);
    header.write(octalField(0, 12), 136);
    header.write(type, 156, 1);
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write("root", 265);
    header.write("root", 297);
    writeTarChecksum(header);
    const padding = (TAR_BLOCK - (bytes.length % TAR_BLOCK)) % TAR_BLOCK;
    parts.push(header, bytes, Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(TAR_BLOCK * 2));
  return Buffer.concat(parts);
};

const arMember = (name: string, data: Buffer): Buffer => {
  const nameBytes = Buffer.from(name);
  const longName = nameBytes.length > 15;
  const payload = longName ? Buffer.concat([nameBytes, data]) : data;
  const header = Buffer.alloc(60, 0x20);
  header.write(longName ? `#1/${nameBytes.length}` : `${name}/`, 0, 16);
  header.write("0", 16);
  header.write("0", 28);
  header.write("0", 34);
  header.write("100644", 40);
  header.write(String(payload.length), 48, 10);
  header.write("`\n", 58);
  const padding =
    payload.length % 2 === 0 ? Buffer.alloc(0) : Buffer.from("\n");
  return Buffer.concat([header, payload, padding]);
};

const arArchive = (name: string, data: Buffer): Buffer =>
  Buffer.concat([Buffer.from("!<arch>\n"), arMember(name, data)]);

const paxRecord = (key: string, value: string): string => {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body);
  let length = bodyLength + 1;
  while (String(length).length + bodyLength !== length) length += 1;
  return `${length}${body}`;
};

const zip = async (
  entries: Record<string, string> = {
    "config.xml": '<widget id="tizen.app"><name>Tizen</name></widget>',
  },
) => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, content] of Object.entries(entries)) {
    await writer.add(name, new TextReader(content));
  }
  return writer.close();
};

const appInfo = {
  name: "appinfo.json",
  content: '{"id":"webos.app","title":"webOS"}',
};

const ipk = () => arArchive("data.tar.gz", gzipSync(tarArchive([appInfo])));

it.each([
  {
    boundary: "tar_extension_headers",
    maximum: 8,
    unit: "headers",
    name: "The tar extension header allowance",
    artifact: () => {
      const headers = Array.from({ length: 9 }, (_, index) => ({
        name: `PaxHeaders/${String(index)}`,
        type: "g",
        content: paxRecord(`key${String(index)}`, "value"),
      }));
      return arArchive(
        "data.tar.gz",
        gzipSync(tarArchive([...headers, appInfo])),
      );
    },
  },
  {
    boundary: "xz_dictionary_bytes",
    maximum: 128 * 1024 * 1024,
    required: 256 * 1024 * 1024,
    unit: "bytes",
    name: "The XZ LZMA2 dictionary allowance",
    artifact: () => {
      const data = Buffer.from(compressXz(tarArchive([appInfo])));
      const blockStart = 12;
      const checksumOffset = blockStart + (data[blockStart]! + 1) * 4 - 4;
      // LZMA2 property 32 declares a 256 MiB dictionary.
      data[blockStart + 4] = 32;
      data.writeUInt32LE(
        crc32(data.subarray(blockStart, checksumOffset)),
        checksumOffset,
      );
      return arArchive("data.tar.xz", data);
    },
  },
])(
  "reports the fixed webOS allowance for $boundary",
  async ({ boundary, maximum, required, unit, name, artifact }) => {
    const dir = await createTestTempDirectory("rea-tv-service-test-");
    const service = new TvPackageService(new TvPackageProvider());
    try {
      const path = join(dir, "app.ipk");
      await writeFile(path, artifact());
      expect(await service.inspectWebos({ path })).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisResourceConstraintError",
          reportedLimits: {
            boundary,
            maximum,
            ...(required === undefined ? {} : { required }),
          },
          recovery: {
            retryable: false,
            fixedAllowance: { kind: "parser", name, limit: maximum, unit },
          },
        },
      });
    } finally {
      await service.close();
    }
  },
);

it.each(["config.xml", "author-signature.xml", "signature1.xml"])(
  "reports the actual XML depth allowance for %s",
  async (name) => {
    const dir = await createTestTempDirectory("rea-tv-depth-test-");
    const service = new TvPackageService(new TvPackageProvider());
    try {
      const root = name === "config.xml" ? "widget" : "Signature";
      const path = join(dir, "app.wgt");
      await writeFile(
        path,
        await zip({
          [name]: `<${root}>${"<x>".repeat(1024)}${"</x>".repeat(1024)}</${root}>`,
        }),
      );
      expect(await service.inspectTizen({ path })).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisResourceConstraintError",
          reportedLimits: {
            boundary: "xml-element-depth",
            maximum: 1024,
            required: 1025,
          },
          recovery: {
            retryable: false,
            fixedAllowance: { kind: "parser", limit: 1024, unit: "levels" },
          },
        },
      });
    } finally {
      await service.close();
    }
  },
);

it.each(["author-signature.xml", "signature1.xml"])(
  "retains completed widget facts when %s exceeds XML depth",
  async (name) => {
    const dir = await createTestTempDirectory("rea-tv-partial-test-");
    const service = new TvPackageService(new TvPackageProvider());
    try {
      const path = join(dir, "app.wgt");
      const earlier =
        name === "author-signature.xml"
          ? "signature1.xml"
          : "author-signature.xml";
      const bytes = await zip({
        "config.xml":
          '<widget id="retained.app"><content src="index.html"/></widget>',
        "index.html": "html",
        [earlier]: '<Signature><Reference URI="index.html"/></Signature>',
        [name]:
          "<Signature>" +
          "<x>".repeat(1024) +
          "</x>".repeat(1024) +
          "</Signature>",
      });
      await writeFile(path, bytes);
      const result = await service.inspectTizen({ path });
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisResourceConstraintError",
          reportedLimits: {
            boundary: "xml-element-depth",
            maximum: 1024,
            required: 1025,
          },
          partialObservation: {
            package_kind: "wgt",
            artifact: {
              path,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
            config_xml: {
              widget_id: "retained.app",
              content_src: "index.html",
              well_formed: true,
            },
            signatures: {
              referenced_uris: ["index.html"],
              references_complete: false,
              verified: false,
            },
            coverage: { status: "partial", entries: 4, total_entries: 4 },
          },
        },
      });
      if (result.ok) throw new Error("Expected depth refusal");
      const partial = tizenPackageSchema.parse(result.error.partialObservation);
      expect(partial.contents.map(({ path: member }) => member)).toEqual([
        "config.xml",
        "index.html",
        earlier,
        name,
      ]);
    } finally {
      await service.close();
    }
  },
);

it.each(["tizen", "webos"] as const)(
  "inspects %s and validates its summary projection",
  async (kind) => {
    const dir = await createTestTempDirectory("rea-tv-service-test-");
    const service = new TvPackageService(new TvPackageProvider());
    try {
      const path = join(dir, kind === "tizen" ? "app.wgt" : "app.ipk");
      await writeFile(path, kind === "tizen" ? await zip() : ipk());
      const result =
        kind === "tizen"
          ? await service.inspectTizen({ path })
          : await service.inspectWebos({ path });
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject(
        kind === "tizen"
          ? { config_xml: { widget_id: "tizen.app" } }
          : { appinfo: { id: "webos.app" } },
      );
      const view = await inspectAnalysisView({
        source: { kind: "inline", evidence: result.value },
        view: { kind: "summary" },
      });
      if (!view.ok) throw view.error;
      const schema =
        kind === "tizen"
          ? tizenPackageSummaryViewResultSchema
          : webosPackageSummaryViewResultSchema;
      const { summary } = schema.parse(view.value.normalized_result);
      expect(summary).toMatchObject({
        text_truncated: false,
        lists_truncated: false,
      });
    } finally {
      await service.close();
    }
  },
);

it("keeps oversized Tizen manifest and signature facts within the summary budget", async () => {
  const dir = await createTestTempDirectory("rea-tv-service-test-");
  const service = new TvPackageService(new TvPackageProvider());
  const longText = "界".repeat(8_000);
  const longAttribute = longText.slice(0, 300);
  const references = Array.from(
    { length: 120 },
    (_, index) => `<Reference URI="${longAttribute}-${index}"/>`,
  );
  const access = `<access origin="${longAttribute}"/>`.repeat(20);
  const appControls = `<tizen:app-control>
    <tizen:operation name="${longAttribute}"/>
    <tizen:uri name="${longAttribute}"/>
    <tizen:mime name="${longAttribute}"/>
  </tizen:app-control>`.repeat(20);
  const signatures = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [
      `signature${index + 1}.xml`,
      "<Signature/>",
    ]),
  );
  try {
    const path = join(dir, "oversized.wgt");
    await writeFile(
      path,
      await zip({
        "config.xml": `<widget id="tizen.app" version="${longText}" xmlns:tizen="http://tizen.org/ns/widgets">
          <name>${longText}</name>
          <tizen:metadata key="label" value="${longText}"/>
          ${access}
          ${appControls}
        </widget>`,
        "author-signature.xml": `<Signature>${references.join("")}</Signature>`,
        ...signatures,
      }),
    );
    const result = await service.inspectTizen({ path });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      config_xml: { name: longText },
      signatures: {
        referenced_uris: expect.arrayContaining([`${longAttribute}-0`]),
      },
    });
    const view = await inspectAnalysisView({
      source: { kind: "inline", evidence: result.value },
      view: { kind: "summary" },
    });
    if (!view.ok) throw view.error;
    expect(Buffer.byteLength(JSON.stringify(view.value))).toBeLessThan(
      24 * 1024,
    );
    const { summary } = tizenPackageSummaryViewResultSchema.parse(
      view.value.normalized_result,
    );
    expect(summary).toMatchObject({
      config_xml: {
        widget_id: "tizen.app",
        widget_version: longText.slice(0, 200),
        name: longText.slice(0, 200),
        metadata: [{ key: "label", value: longText.slice(0, 200) }],
        access_origins: expect.arrayContaining([
          { origin: longText.slice(0, 200), subdomains: null },
        ]),
        app_controls: expect.arrayContaining([
          {
            operation: longText.slice(0, 200),
            uri: longText.slice(0, 200),
            mime: longText.slice(0, 200),
            src: null,
          },
        ]),
      },
      distributor_signature_count: 20,
      referenced_uri_count: 120,
      text_truncated: true,
      lists_truncated: true,
    });
    expect(summary.signatures.distributor_signatures).toHaveLength(16);
    expect(summary.signatures.referenced_uris.length).toBeLessThanOrEqual(16);
    expect(summary.signatures.referenced_uris[0]).toBe(longText.slice(0, 200));
  } finally {
    await service.close();
  }
});

it("keeps oversized webOS manifests and ar inventory within the summary budget", async () => {
  const dir = await createTestTempDirectory("rea-tv-service-test-");
  const service = new TvPackageService(new TvPackageProvider());
  const longText = "界".repeat(8_000);
  const longName = "m".repeat(250);
  const title = `${"t".repeat(199)}😀${longText}`;
  const control = {
    name: "control",
    content: `Package: webos.app\nDescription: ${longText}\n`,
  };
  const info = {
    name: "appinfo.json",
    content: JSON.stringify({ id: "webos.app", title, vendor: longText }),
  };
  try {
    const path = join(dir, "oversized.ipk");
    await writeFile(
      path,
      Buffer.concat([
        arArchive("control.tar.gz", gzipSync(tarArchive([control]))),
        arMember("data.tar.gz", gzipSync(tarArchive([info]))),
        ...Array.from({ length: 120 }, (_, index) =>
          arMember(`${longName}-${index}`, Buffer.alloc(0)),
        ),
      ]),
    );
    const result = await service.inspectWebos({ path });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      control: { description: longText },
      appinfo: { title },
      ar_members: expect.arrayContaining([
        { name: `${longName}-0`, bytes: 0, role: "unknown" },
      ]),
    });
    const view = await inspectAnalysisView({
      source: { kind: "inline", evidence: result.value },
      view: { kind: "summary" },
    });
    if (!view.ok) throw view.error;
    expect(Buffer.byteLength(JSON.stringify(view.value))).toBeLessThan(
      24 * 1024,
    );
    const { summary } = webosPackageSummaryViewResultSchema.parse(
      view.value.normalized_result,
    );
    expect(summary).toMatchObject({
      control: { package: "webos.app", description: longText.slice(0, 200) },
      appinfo: {
        id: "webos.app",
        title: "t".repeat(199),
        vendor: longText.slice(0, 200),
      },
      ar_member_count: 122,
      text_truncated: true,
      lists_truncated: true,
    });
    expect(summary.ar_members.length).toBeLessThanOrEqual(16);
    expect(summary.ar_members[2]).toEqual({
      name: longName.slice(0, 200),
      bytes: 0,
      role: "unknown",
    });
  } finally {
    await service.close();
  }
});

it("propagates cancellation through both parser paths", async () => {
  const dir = await createTestTempDirectory("rea-tv-service-test-");
  const service = new TvPackageService(new TvPackageProvider());
  const tizenAbort = new AbortController();
  const webosAbort = new AbortController();
  const xml = vi.spyOn(xmlDocument, "parseXmlDocumentWithinNodeLimit");
  const originalXml = xml.getMockImplementation()!;
  const originalWebos = webosParser.parseWebosPackage;
  const webos = vi.spyOn(webosParser, "parseWebosPackage");
  try {
    const tizenPath = join(dir, "app.wgt");
    const webosPath = join(dir, "app.ipk");
    await writeFile(tizenPath, await zip());
    await writeFile(webosPath, ipk());
    xml.mockImplementation((...args) => {
      tizenAbort.abort();
      return originalXml(...args);
    });
    webos.mockImplementation((bytes, input, signal) => {
      expect(signal).toBe(webosAbort.signal);
      webosAbort.abort();
      return originalWebos(bytes, input, signal);
    });
    expect(
      await service.inspectTizen(
        { path: tizenPath },
        { signal: tizenAbort.signal },
      ),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
    expect(
      await service.inspectWebos(
        { path: webosPath },
        { signal: webosAbort.signal },
      ),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
    expect(webos).toHaveBeenCalledOnce();
  } finally {
    xml.mockRestore();
    webos.mockRestore();
    await service.close();
  }
});

it.each(["tizen", "webos"] as const)(
  "reports the derived expansion allowance for %s",
  async (kind) => {
    const dir = await createTestTempDirectory("rea-tv-service-test-");
    const service = new TvPackageService(new TvPackageProvider());
    const budget = vi
      .spyOn(expansionBudget, "artifactExpansionBudgetBytes")
      .mockReturnValue(10);
    try {
      const path = join(dir, kind === "tizen" ? "app.wgt" : "app.ipk");
      await writeFile(path, kind === "tizen" ? await zip() : ipk());
      const result =
        kind === "tizen"
          ? await service.inspectTizen({ path })
          : await service.inspectWebos({ path });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected expansion limit");
      expect(result.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: { boundary: "max_expansion_bytes", maximum: 10 },
        recovery: {
          retryable: false,
          fixedAllowance: { kind: "parser", limit: 10, unit: "bytes" },
        },
      });
    } finally {
      budget.mockRestore();
      await service.close();
    }
  },
);
