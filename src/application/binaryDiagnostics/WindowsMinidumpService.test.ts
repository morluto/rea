import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { WindowsMinidumpService } from "./WindowsMinidumpService.js";
import { WINDOWS_MINIDUMP_PROVIDER } from "../../domain/investigationProviders.js";
import { inspectWindowsMinidumpInputSchema } from "../../domain/native/windowsMinidump.js";
import { parseWindowsMinidump } from "../../native/minidump/WindowsMinidumpParser.js";
import { windowsMinidumpFixture } from "../../native/minidump/WindowsMinidump.fixture.js";
import { ok } from "../../domain/result.js";

const PATH = "/fixtures/recorded.dmp";
const observedReport = (moduleName?: string) => {
  const { bytes } = windowsMinidumpFixture(
    moduleName === undefined ? {} : { moduleName },
  );
  return parseWindowsMinidump(
    bytes,
    {
      path: PATH,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    inspectWindowsMinidumpInputSchema.parse({ path: PATH }),
  );
};
const serviceReturning = (
  report: Awaited<ReturnType<typeof observedReport>>,
  onInspect?: () => void,
) =>
  new WindowsMinidumpService({
    identity: WINDOWS_MINIDUMP_PROVIDER,
    inspect: () => {
      onInspect?.();
      return Promise.resolve(ok(report));
    },
  });

it("publishes observed Evidence with the recorded architecture", async () => {
  const result = await serviceReturning(await observedReport()).inspect({
    path: PATH,
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    operation: "inspect_windows_minidump",
    confidence: "observed",
    subject: { identity: { kind: "file", architecture: "x86_64" } },
  });
});

it("publishes a thread stack whose location is unknown", async () => {
  const report = await observedReport();
  report.threads[0]!.stack.location = null;
  const result = await serviceReturning(report).inspect({ path: PATH });
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    threads: [{ stack: { declared_bytes: 20, location: null } }],
  });
});

it("accepts a historical stack with its size only in the file location", async () => {
  const report = await observedReport();
  const stack = report.threads[0]!.stack;
  Reflect.deleteProperty(stack, "declared_bytes");
  const result = await serviceReturning(report).inspect({ path: PATH });
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    threads: [{ stack }],
  });
});

it.each(["", "C:\\Recorded\\module-測試.dll"])(
  "preserves the UTF-16LE name bytes in observed Evidence: %s",
  async (moduleName) => {
    const result = await serviceReturning(
      await observedReport(moduleName),
    ).inspect({
      path: PATH,
    });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      modules: [
        {
          recorded_name: moduleName,
          recorded_name_utf16le_hex: Buffer.from(
            moduleName,
            "utf16le",
          ).toString("hex"),
        },
      ],
      coverage: { unknown_streams: 1 },
    });
  },
);

it.each(["abc", "abcg", "ABCD", "abc\n"])(
  "rejects invalid recorded name hex before creating Evidence: %j",
  async (invalidHex) => {
    const report = await observedReport();
    report.modules[0]!.recorded_name_utf16le_hex = invalidHex;
    expect(
      await serviceReturning(report).inspect({ path: PATH }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  },
);

it.each([
  "different-path",
  "outside-range",
  "wrong-coverage",
  "wrong-stack-size",
  "missing-stack-size",
  "stream-count",
  "exception-register-outside",
])(
  "rejects invalid provider output before creating Evidence: %s",
  async (problem) => {
    const report = await observedReport();
    if (problem === "different-path") report.artifact.path = "/other.dmp";
    if (problem === "outside-range")
      report.memory[0]!.location.offset = report.artifact.bytes;
    if (problem === "wrong-coverage") report.coverage.unknown_streams = 9;
    if (problem === "wrong-stack-size")
      report.threads[0]!.stack.location!.bytes -= 1;
    if (problem === "missing-stack-size") {
      const stack = report.threads[0]!.stack;
      stack.location = null;
      Reflect.deleteProperty(stack, "declared_bytes");
    }
    if (problem === "stream-count") report.header.stream_count = 99;
    if (problem === "exception-register-outside")
      report.exception!.context.registers![0]!.location.offset =
        report.artifact.bytes;
    expect(
      await serviceReturning(report).inspect({ path: PATH }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  },
);

it("rejects relative paths and discards results after cancellation", async () => {
  const report = await observedReport();
  expect(
    await serviceReturning(report).inspect({ path: "relative.dmp" }),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
  const controller = new AbortController();
  expect(
    await serviceReturning(report, () => controller.abort()).inspect(
      { path: PATH },
      { signal: controller.signal },
    ),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
});
