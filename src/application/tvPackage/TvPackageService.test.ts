import { writeFile } from "node:fs/promises";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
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

const zip = async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(
    "config.xml",
    new TextReader('<widget id="tizen.app"><name>Tizen</name></widget>'),
  );
  return writer.close();
};

const ipk = () => {
  const data = Buffer.from('{"id":"webos.app","title":"webOS"}');
  const header = Buffer.alloc(512);
  header.write("appinfo.json", 0);
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  header.write("00000000000\0", 136);
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write("ustar\0", 257);
  header.write(
    header
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  const tar = gzipSync(
    Buffer.concat([
      header,
      data,
      Buffer.alloc((512 - (data.length % 512)) % 512),
      Buffer.alloc(1024),
    ]),
  );
  const arHeader = `${"data.tar.gz/".padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(tar.length).padEnd(10)}\x60\n`;
  return Buffer.concat([
    Buffer.from("!<arch>\n"),
    Buffer.from(arHeader),
    tar,
    ...(tar.length % 2 ? [Buffer.from("\n")] : []),
  ]);
};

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
      schema.parse(view.value.normalized_result);
    } finally {
      await service.close();
    }
  },
);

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
