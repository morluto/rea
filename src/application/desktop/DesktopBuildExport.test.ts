import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  AnalysisCancelledError,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { zipArchive } from "../../domain/desktop/zipArchive.fixture.js";
import { createEvidence } from "../../domain/evidence.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { expectResultError } from "../../../tests/support/expectResultValue.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import type { ControlledComputer } from "../../ports/BuildComputerControl.js";
import { exportBuild } from "./DesktopBuildExport.js";

const FOLDER = ".rea-build/c";

const answering = (value: unknown) => ({
  exit_code: 0,
  stdout: `${JSON.stringify(value)}\n`,
  stderr: "",
  truncated: false,
  timed_out: false,
});

const fakeComputer = (
  exec: ControlledComputer["exec"],
  homeFiles: ControlledComputer["homeFiles"] = async () => new Map(),
): ControlledComputer => ({ exec, homeFiles, redacted: (text) => text });

const exportTask = async (
  computer: ControlledComputer,
  options: {
    readonly directory?: string;
    readonly secret?: string;
    readonly signal?: AbortSignal;
    readonly readerTimeouts?: readonly number[];
  } = {},
) => {
  const readers = options.readerTimeouts?.map((timeout_s, index) => ({
    id: `r${String(index)}`,
    file: `f${String(index)}.bin`,
    argv: ["cat", "{file}"],
    output: "lines" as const,
    timeout_s,
  }));
  return exportBuild(
    computer,
    {
      folder: FOLDER,
      attempt: 0,
      extraPackages: [],
      secrets:
        options.secret === undefined
          ? []
          : [{ handle: "master", value: options.secret }],
      keep: async (handle: string) => handle,
      signIn: false,
      consents: [],
    },
    {
      directory:
        options.directory ??
        join(await createTestTempDirectory("build-export-"), "out"),
      tasks: [
        {
          task: {
            name: "t",
            prompt: "Task",
            checks: [
              {
                kind: "lines_present",
                file: "f0.bin",
                lines: ["x"],
                ...(readers === undefined ? {} : { reader: "r0" }),
              },
            ],
            ...(readers === undefined ? {} : { readers }),
          },
        },
      ],
    },
    options.signal ?? new AbortController().signal,
  );
};

const computerWithSeedZip = (
  zip: Buffer,
  onZipRead: () => void = () => undefined,
): ControlledComputer => {
  const evidence = Buffer.from(
    JSON.stringify(
      createEvidence(
        unknownTarget("not-observed"),
        { id: "agentenv", name: "agentenv", version: "0" },
        {
          operation: "export_build_environment",
          parameters: {},
          result: {
            environment: "env",
            seed_files: ["seed/profile.zip"],
            scrubbed_files: [],
            unscrubbed_files: [],
            limitations: [],
            tasks: [],
          },
        },
      ),
    ),
  );
  const listing = Buffer.from(
    JSON.stringify({
      files: [
        {
          path: `${FOLDER}/bundle-0/seed/profile.zip`,
          size: zip.length,
          sha256: sha256Hex(zip),
        },
      ],
      skipped: [],
    }),
  );
  return fakeComputer(
    async (argv) =>
      answering(
        argv[4] === "list"
          ? { listing_bytes: listing.length }
          : { exit_code: 0, stdout_bytes: evidence.length, stderr: "" },
      ),
    async (paths) => {
      const path = paths[0] ?? "";
      if (path.endsWith("/export-0.json")) return new Map([[path, evidence]]);
      if (path.endsWith(".listing.json")) return new Map([[path, listing]]);
      onZipRead();
      return new Map([[path, zip]]);
    },
  );
};

it.each([4, 8])(
  "gives the export time for both passes over %i readers",
  async (count) => {
    let passed: { timeout_s?: number } | undefined;
    const timeouts: number[] = [];
    await exportTask(
      fakeComputer(async (argv, timeout) => {
        if (argv[4] === "run-begin")
          passed = JSON.parse(argv.slice(5).join("")) as { timeout_s?: number };
        timeouts.push(timeout);
        return answering({ refused: "stopped for test" });
      }),
      { readerTimeouts: Array.from({ length: count }, () => 300) },
    );
    expect(passed?.timeout_s).toBeGreaterThanOrEqual(
      1800 + 2 * count * (300 + 30),
    );
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(3600);
  },
);

it.each([
  [[260, 260, 260], "run", 3600],
  [[261, 260, 260], "run-begin", 90],
] as const)(
  "keeps the computer-exec deadline for readers of %j within its protocol limit",
  async (readerTimeouts, command, routeTimeout) => {
    let last: readonly unknown[] = [];
    await exportTask(
      fakeComputer(async (argv, timeout) => {
        last = [argv[4], timeout];
        return answering({ refused: "stop for test" });
      }),
      { readerTimeouts },
    );
    expect(last).toEqual([command, routeTimeout]);
  },
);

it("refuses an unusable output folder before running anything in the computer", async () => {
  const file = join(await createTestTempDirectory("build-export-"), "file");
  await writeFile(file, "file");
  let executions = 0;
  const error = expectResultError(
    await exportTask(
      fakeComputer(async () => {
        executions += 1;
        return answering({});
      }),
      { directory: file },
    ),
  );
  expect(error).toBeInstanceOf(AnalysisInputError);
  expect(error).toMatchObject({
    issues: expect.arrayContaining([
      expect.objectContaining({ path: ["directory"], reason: "invalid_value" }),
    ]),
  });
  expect(executions).toBe(0);
});

it("reports a caller abort during the seed zip scan as cancellation", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped the export");
  const error = expectResultError(
    await exportTask(
      computerWithSeedZip(
        zipArchive([{ name: "profile.txt", data: "plain" }]),
        () => controller.abort(reason),
      ),
      { secret: "declared-secret", signal: controller.signal },
    ),
  );
  expect(error).toBeInstanceOf(AnalysisCancelledError);
  expect(error.cause).toBe(reason);
  expect(projectAnalysisError(error)).toMatchObject({
    code: "cancelled",
    retry_class: "same_call",
  });
});

it("withholds a seed zip whose central directory does not cover the archive", async () => {
  const filler = "0123456789".repeat(200);
  const secret = "declared-secret";
  const directory = join(await createTestTempDirectory("build-export-"), "out");
  const error = expectResultError(
    await exportTask(
      computerWithSeedZip(
        zipArchive([
          {
            name: "hidden.txt",
            data: `${filler}${secret}${filler}`,
            listed: false,
          },
          { name: "profile.txt", data: "hello" },
        ]),
      ),
      { directory, secret },
    ),
  );
  expect(error).toBeInstanceOf(AnalysisInputError);
  expect(error.userMessage).toContain("not a readable zip archive");
  expect(error.userMessage).not.toContain(secret);
  await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" });
});
