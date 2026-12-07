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
import {
  arArchive,
  paxRecord,
  tarArchive,
} from "../../deb/DebPackage.fixture.js";

const zip = async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(
    "config.xml",
    new TextReader('<widget id="tizen.app"><name>Tizen</name></widget>'),
  );
  return writer.close();
};

const appInfo = {
  name: "appinfo.json",
  content: '{"id":"webos.app","title":"webOS"}',
};

const ipk = () =>
  arArchive([{ name: "data.tar.gz", data: gzipSync(tarArchive([appInfo])) }]);

it.each([
  {
    boundary: "tar_extension_headers",
    maximum: 8,
    unit: "headers",
    name: "The tar extension header allowance",
    artifact: () => {
      const headers = Array.from({ length: 9 }, (_, index) => ({
        name: `PaxHeaders/${String(index)}`,
        type: "x",
        content: paxRecord(`key${String(index)}`, "value"),
      }));
      return arArchive([
        {
          name: "data.tar.gz",
          data: gzipSync(tarArchive([...headers, appInfo])),
        },
      ]);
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
      return arArchive([{ name: "data.tar.xz", data }]);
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
