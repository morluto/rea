import { appendFileSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import TestProgressReporter from "../../../scripts/ci/test-progress-reporter.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    openSync: vi.fn(original.openSync),
    appendFileSync: vi.fn(original.appendFileSync),
  };
});

it("keeps one journal descriptor open across module transitions", async () => {
  const journal = join(
    await createTestTempDirectory("rea-progress-journal-"),
    "progress.jsonl",
  );
  vi.stubEnv("REA_SHARD_JOURNAL", journal);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const reporter = new TestProgressReporter();
  reporter.onInit({
    onClose: () => {},
  } as unknown as Parameters<TestProgressReporter["onInit"]>[0]);
  const files = Array.from({ length: 4 }, (_, index) => ({
    id: `module-${index}`,
    relativeModuleId: `file-${index}.test.ts`,
  }));
  reporter.onTestRunStart(files);
  for (const file of files) {
    reporter.onTestModuleQueued(file);
    reporter.onTestModuleEnd({ id: file.id });
  }
  reporter.onTestRunEnd();
  expect(openSync).toHaveBeenCalledTimes(1);
  expect(appendFileSync).not.toHaveBeenCalled();
  const events = (await readFile(journal, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  expect(events).toEqual(
    files.flatMap(({ relativeModuleId }) =>
      ["queued", "ended"].map((event) => ({
        event,
        file: relativeModuleId,
        ms: expect.any(Number),
      })),
    ),
  );
});
