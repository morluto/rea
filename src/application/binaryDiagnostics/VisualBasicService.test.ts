import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { VISUAL_BASIC_PROVIDER } from "../../domain/investigationProviders.js";
import {
  inspectVisualBasicInputSchema,
  type VisualBasicReport,
  visualBasicSchema,
} from "../../domain/native/visualBasic.js";
import { ok } from "../../domain/result.js";
import { visualBasicFixture } from "../../native/pe/VisualBasic.fixture.js";
import { VisualBasicProvider } from "../../native/pe/VisualBasicProvider.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { VisualBasicService } from "./VisualBasicService.js";

const providerReport = async (): Promise<VisualBasicReport> => {
  const root = await createTestTempDirectory("rea-visual-basic-service-");
  const path = join(root, "legacy.exe");
  await writeFile(path, visualBasicFixture().bytes);
  const provider = new VisualBasicProvider();
  try {
    const result = await provider.inspect(
      inspectVisualBasicInputSchema.parse({ path }),
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  } finally {
    await provider.close();
  }
};

const serve = (report: VisualBasicReport) =>
  new VisualBasicService({
    identity: VISUAL_BASIC_PROVIDER,
    inspect: () => Promise.resolve(ok(report)),
  }).inspect({ path: report.artifact.path });

it("accepts the provider's own report", async () => {
  expect(await serve(await providerReport())).toMatchObject({ ok: true });
});

it("accepts a name that starts in the file's last byte and continues in another section", async () => {
  const report = await providerReport();
  // `frmMain` read by address: its first byte ends the file, the rest is
  // mapped from a section stored earlier.
  report.objects[0]!.name!.offset = report.artifact.bytes - 1;
  expect(await serve(report)).toMatchObject({ ok: true });
});

it.each([
  [
    "a header that starts inside the file but ends past it",
    (report: VisualBasicReport) => {
      report.header!.place.offset = report.artifact.bytes - 1;
    },
  ],
  [
    "a control record that ends past the file",
    (report: VisualBasicReport) => {
      report.objects[0]!.controls[0]!.place.offset = report.artifact.bytes - 4;
    },
  ],
  [
    "an object name past the file",
    (report: VisualBasicReport) => {
      report.objects[0]!.name!.offset = report.artifact.bytes;
    },
  ],
  [
    "a project name past the file",
    (report: VisualBasicReport) => {
      report.header!.project_name!.offset = report.artifact.bytes;
    },
  ],
])(
  "rejects provider output with %s before creating Evidence",
  async (_case, corrupt) => {
    const report = await providerReport();
    corrupt(report);
    expect(await serve(report)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  },
);

it("checks the provider's report against the output schema once", async () => {
  const root = await createTestTempDirectory("rea-visual-basic-service-");
  const path = join(root, "legacy.exe");
  await writeFile(path, visualBasicFixture().bytes);
  const parse = vi.spyOn(visualBasicSchema, "parse");
  const safeParse = vi.spyOn(visualBasicSchema, "safeParse");
  const service = new VisualBasicService(new VisualBasicProvider());
  try {
    expect(await service.inspect({ path })).toMatchObject({ ok: true });
    expect(parse.mock.calls.length + safeParse.mock.calls.length).toBe(1);
  } finally {
    parse.mockRestore();
    safeParse.mockRestore();
    await service.close();
  }
});
