import { windowedReads } from "../../../tests/fixtures/binaryDiagnostics/windowedReads.js";
import { fileIdentity } from "../../../tests/fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { expectResultError } from "../../../tests/support/expectResultValue.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { fileStringsSchema } from "../../domain/native/fileStrings.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { FileStringsService } from "./FileStringsService.js";

it("decodes strings that span short physical reads at their file offsets", async () => {
  const bytes = Buffer.concat([
    Buffer.from([0xff, 0xfe, 0x00]),
    Buffer.from("prefix-€-text", "utf8"),
    Buffer.from([0x00, 0x00, 0x01]),
    Buffer.from("wide string", "utf16le"),
    Buffer.from([0x00, 0x00]),
  ]);
  const path = await createTestTempFile(
    "rea-file-strings-short-reads-",
    "bytes",
    bytes,
  );
  const reads = windowedReads(7);
  const service = closedAfterTest(new FileStringsService(reads.files));
  const result = await service.inspect({ path, offset: 1 });
  if (!result.ok) throw result.error;
  const report = fileStringsSchema.parse(result.value.normalized_result);
  expect(report.window).toEqual({ offset: 1, length: bytes.length - 1 });
  expect(report.strings).toEqual([
    {
      offset: 3,
      byte_length: 15,
      encoding: "utf-8",
      length: 13,
      value: "prefix-€-text",
    },
    {
      offset: 21,
      byte_length: 22,
      encoding: "utf-16le",
      length: 11,
      value: "wide string",
    },
  ]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  expect(report.artifact).toEqual({ path, bytes: bytes.length, sha256 });
  expect(fileIdentity(result.value.subject).sha256).toBe(sha256);
  expect(reads.hadShortRead()).toBe(true);
});

it("forwards the caller's cancellation to the inspection", async () => {
  const path = await createTestTempFile(
    "rea-file-strings-cancel-",
    "bytes",
    Buffer.from("text"),
  );
  const reason = { request: "opaque cancellation" };
  const service = closedAfterTest(new FileStringsService());
  const error = expectResultError(
    await service.inspect({ path }, { signal: AbortSignal.abort(reason) }),
  );
  expect(error.cause).toBe(reason);
  expect(projectAnalysisError(error)).toMatchObject({ code: "cancelled" });
});
