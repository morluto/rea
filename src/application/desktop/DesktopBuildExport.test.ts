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
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import type { ControlledComputer } from "../../ports/BuildComputerControl.js";
import { exportBuild } from "./DesktopBuildExport.js";

const runReaderDeadlineExport = async (
  computer: ControlledComputer,
  timeouts: readonly number[],
) =>
  exportBuild(
    computer,
    {
      folder: ".rea-build/c",
      attempt: 0,
      extraPackages: [],
      secrets: [],
      keep: async (handle: string) => handle,
      signIn: false,
      consents: [],
    },
    {
      directory: join(await createTestTempDirectory("build-export-"), "out"),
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
                reader: "r0",
              },
            ],
            readers: timeouts.map((timeout_s, index) => ({
              id: `r${String(index)}`,
              file: `f${String(index)}.bin`,
              argv: ["cat", "{file}"],
              output: "lines" as const,
              timeout_s,
            })),
          },
        },
      ],
    },
    new AbortController().signal,
  );

it.each([4, 8])(
  "gives the export time for both passes over %i readers",
  async (count) => {
    let passed: { timeout_s?: number } | undefined;
    let routeTimeout: number | undefined;
    const computer = {
      exec: (argv: readonly string[], timeout: number) => {
        if (argv[4] === "run-begin")
          passed = JSON.parse(argv.slice(5).join("")) as { timeout_s?: number };
        routeTimeout = Math.max(routeTimeout ?? 0, timeout);
        return Promise.resolve({
          exit_code: 0,
          stdout: '{"refused":"stopped for test"}\n',
          stderr: "",
          truncated: false,
          timed_out: false,
        });
      },
      homeFiles: () => Promise.resolve(new Map()),
      redacted: (text: string) => text,
    };
    await runReaderDeadlineExport(
      computer,
      Array.from({ length: count }, () => 300),
    );
    expect(passed?.timeout_s).toBeGreaterThanOrEqual(
      1800 + 2 * count * (300 + 30),
    );
    // The computer-exec/v1 protocol accepts no single call over 3,600 s.
    expect(routeTimeout).toBeLessThanOrEqual(3600);
  },
);

it.each([
  [[260, 260, 260], "run", 3600],
  [[261, 260, 260], "run-begin", 90],
] as const)(
  "keeps the computer-exec deadline within its protocol limit",
  async (timeouts, expected, routeTimeout) => {
    let command: string | undefined;
    let observedTimeout: number | undefined;
    const computer = {
      exec: async (argv: readonly string[], timeout: number) => {
        command = argv[4];
        observedTimeout = timeout;
        return {
          exit_code: 0,
          stdout: '{"refused":"stop for test"}\n',
          stderr: "",
          timed_out: false,
          truncated: false,
        };
      },
      homeFiles: async () => new Map(),
      redacted: (text: string) => text,
    };
    await runReaderDeadlineExport(computer, timeouts);
    expect(command).toBe(expected);
    expect(observedTimeout).toBe(routeTimeout);
  },
);

it("refuses an unusable output folder before running anything in the computer", async () => {
  const root = await createTestTempDirectory("build-export-");
  const file = join(root, "file");
  await writeFile(file, "file");
  let executions = 0;
  const computer = {
    exec: async () => {
      executions += 1;
      return {
        exit_code: 0,
        stdout: "{}\n",
        stderr: "",
        timed_out: false,
        truncated: false,
      };
    },
    homeFiles: async () => new Map(),
    redacted: (text: string) => text,
  };
  const result = await exportBuild(
    computer,
    {
      folder: ".rea-build/c",
      attempt: 0,
      extraPackages: [],
      secrets: [],
      keep: async (handle: string) => handle,
      signIn: false,
      consents: [],
    },
    {
      directory: file,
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
              },
            ],
          },
        },
      ],
    },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toBeInstanceOf(AnalysisInputError);
  if (!(result.error instanceof AnalysisInputError)) return;
  expect(result.error.issues).toContainEqual(
    expect.objectContaining({ path: ["directory"], reason: "invalid_value" }),
  );
  expect(executions).toBe(0);
});

it("reports a caller abort during the seed zip scan as cancellation", async () => {
  const zip = zipArchive([{ name: "profile.txt", data: "plain" }]);
  const zipPath = ".rea-build/c/bundle-0/seed/profile.zip";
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
          path: zipPath,
          size: zip.length,
          sha256: sha256Hex(zip),
        },
      ],
      skipped: [],
    }),
  );
  const controller = new AbortController();
  const reason = new Error("caller stopped the export");
  const computer: ControlledComputer = {
    exec: async (argv) => ({
      exit_code: 0,
      stdout: `${JSON.stringify(
        argv[4] === "list"
          ? { listing_bytes: listing.length }
          : { exit_code: 0, stdout_bytes: evidence.length, stderr: "" },
      )}\n`,
      stderr: "",
      truncated: false,
      timed_out: false,
    }),
    homeFiles: async (paths) => {
      const path = paths[0] ?? "";
      if (path.endsWith("/export-0.json")) return new Map([[path, evidence]]);
      if (path.endsWith(".listing.json")) return new Map([[path, listing]]);
      controller.abort(reason);
      return new Map([[path, zip]]);
    },
    redacted: (text) => text,
  };
  const result = await exportBuild(
    computer,
    {
      folder: ".rea-build/c",
      attempt: 0,
      extraPackages: [],
      secrets: [{ handle: "master", value: "declared-secret" }],
      keep: async (handle: string) => handle,
      signIn: false,
      consents: [],
    },
    {
      directory: join(await createTestTempDirectory("build-export-"), "out"),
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
              },
            ],
          },
        },
      ],
    },
    controller.signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  if (!(result.error instanceof AnalysisCancelledError)) return;
  expect(result.error.cause).toBe(reason);
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "cancelled",
    retry_class: "same_call",
  });
});

it("withholds a seed zip whose central directory does not cover the archive", async () => {
  const filler = "0123456789".repeat(200);
  const secret = "declared-secret";
  const zip = zipArchive([
    {
      name: "hidden.txt",
      data: `${filler}${secret}${filler}`,
      listed: false,
    },
    { name: "profile.txt", data: "hello" },
  ]);
  const zipPath = ".rea-build/c/bundle-0/seed/profile.zip";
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
      files: [{ path: zipPath, size: zip.length, sha256: sha256Hex(zip) }],
      skipped: [],
    }),
  );
  const directory = join(await createTestTempDirectory("build-export-"), "out");
  const computer: ControlledComputer = {
    exec: async (argv) => ({
      exit_code: 0,
      stdout: `${JSON.stringify(
        argv[4] === "list"
          ? { listing_bytes: listing.length }
          : { exit_code: 0, stdout_bytes: evidence.length, stderr: "" },
      )}\n`,
      stderr: "",
      truncated: false,
      timed_out: false,
    }),
    homeFiles: async (paths) => {
      const path = paths[0] ?? "";
      if (path.endsWith("/export-0.json")) return new Map([[path, evidence]]);
      if (path.endsWith(".listing.json")) return new Map([[path, listing]]);
      return new Map([[path, zip]]);
    },
    redacted: (text) => text,
  };
  const result = await exportBuild(
    computer,
    {
      folder: ".rea-build/c",
      attempt: 0,
      extraPackages: [],
      secrets: [{ handle: "master", value: secret }],
      keep: async (handle: string) => handle,
      signIn: false,
      consents: [],
    },
    {
      directory,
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
              },
            ],
          },
        },
      ],
    },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toBeInstanceOf(AnalysisInputError);
  if (!(result.error instanceof AnalysisInputError)) return;
  expect(result.error.userMessage).toContain("not a readable zip archive");
  expect(result.error.userMessage).not.toContain(secret);
  const published = await readdir(directory).catch(() => []);
  expect(published).toEqual([]);
});
