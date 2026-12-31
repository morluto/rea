import { readFile, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createSingleEntryZip } from "../../tests/fixtures/zipNames.js";
import { serveInProcessCli } from "../../tests/support/cli/serveInProcessCli.js";
import { expectRemoved } from "../../tests/support/expectRemoved.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
  type TestWorkspace,
} from "../../tests/support/workspace/workspaceFixture.js";
import * as batch from "../application/artifacts/ArtifactBatch.js";
import { cliFailureOutcome } from "../cliLogging.js";
import { createDirectAnalysis } from "../composition/directAnalysis.js";
import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";
import {
  artifactBatchConcurrencySchema,
  artifactBatchManifestSchema,
} from "../domain/artifactBatchManifest.js";
import { err } from "../domain/result.js";
import { CLI_COMMAND_REGISTRATIONS } from "./cliCommandRegistrations.js";
import { parseCliOutputArguments } from "./cliOutput.js";
import { createCliResultOutput } from "./cliResultOutput.js";
import { createCliShell } from "./cliShell.js";
import { closeCliResources } from "./cliResources.js";
import { directFailureProjection } from "./directAnalysisFailure.js";

let workspace: TestWorkspace;

beforeEach(async () => {
  workspace = await createTestWorkspace("rea-batch-artifacts-");
});

afterEach(async () => {
  await removeTestWorkspace(workspace.root);
});

const command = async () => {
  const registration = CLI_COMMAND_REGISTRATIONS.artifact;
  const analysis = createDirectAnalysis(workspace.environment);
  const inspect = vi.spyOn(analysis, "runProviderAnalysis");
  const cli = createCliShell({
    selectedEnvironment: workspace.environment,
    registrations: [{ registration, module: await registration.load() }],
    createAnalysis: () => analysis,
  });
  return {
    inspect,
    run: async (document: string, ...flags: string[]) => {
      const file = await workspace.write("manifest.json", document);
      return serveInProcessCli(cli, ["batch-artifacts", file, ...flags]);
    },
  };
};

it("returns ordered Evidence after a failed item and exits nonzero", async () => {
  const { run, inspect } = await command();
  const path = await workspace.write(
    "input file.zip",
    await createSingleEntryZip("sample.txt"),
  );
  const flash = {
    id: "missing",
    path: workspace.path("missing.bin"),
    format: "esp-flash-image",
    flash_offset: "0x1000",
    partition_table_offset: "0x8000",
  };
  const valid = {
    id: "archive",
    path,
    integrity_policy: "record-and-continue",
    artifact_limits: { expanded_bytes: 4096 },
  };
  const { stdout, exitCode } = await run(
    JSON.stringify({ items: [flash, valid] }),
    "--concurrency",
    "1",
    "--json",
  );
  expect(exitCode).toBe(1);
  const report = JSON.parse(stdout);
  expect(report).toMatchObject({
    summary: { total: 2, succeeded: 1, failed: 1 },
    items: [
      { id: flash.id, path: flash.path, status: "error" },
      {
        id: "archive",
        path,
        status: "ok",
        result: { operation: "inspect_artifact", caller_input_path: path },
      },
    ],
  });
  expect(
    analysisErrorProjectionSchema.safeParse(report.items[0].error).success,
  ).toBe(true);
  expect(report.items[0]).not.toHaveProperty("result");
  expect(report.items[1]).not.toHaveProperty("error");
  expect(inspect.mock.calls[0]?.[5]).toEqual({
    loadSelection: { format: "esp-flash-image" },
    espFlash: { flashOffset: 4096, partitionTableOffset: 32768 },
  });
  expect(inspect.mock.calls[1]?.slice(0, 3)).toEqual([
    path,
    "inspect_artifact",
    {
      integrity_policy: valid.integrity_policy,
      artifact_limits: valid.artifact_limits,
    },
  ]);
});

it("records only caller-supplied integrity policies in batch Evidence", async () => {
  const { run } = await command();
  const path = await workspace.write(
    "archive.zip",
    await createSingleEntryZip("sample.txt"),
  );
  const items = [
    { id: "omitted", path },
    { id: "strict", path, integrity_policy: "fail" },
    { id: "continue", path, integrity_policy: "record-and-continue" },
  ];
  const { stdout, exitCode } = await run(JSON.stringify({ items }), "--json");
  expect(exitCode).toBe(0);
  const [omitted, strict, continued] = JSON.parse(stdout).items;
  expect(omitted.result.parameters).not.toHaveProperty("integrity_policy");
  expect(strict.result.parameters.integrity_policy).toBe("fail");
  expect(continued.result.parameters.integrity_policy).toBe(
    "record-and-continue",
  );
});

it("emits the completed report in the cleanup error and retries staging removal", async () => {
  const { run } = await command();
  const item = { id: "missing", path: workspace.path("missing.zip") };
  const host = batch.createArtifactBatchHost();
  const remove = vi.spyOn(host, "rm").mockRejectedValueOnce(new Error("busy"));
  const runBatch = batch.runArtifactBatch;
  const spy = vi
    .spyOn(batch, "runArtifactBatch")
    .mockImplementationOnce((manifest, options) =>
      runBatch(manifest, { ...options, host }),
    );
  try {
    const { stdout, exitCode } = await run(
      JSON.stringify({ items: [item] }),
      "--json",
    );
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        partial_observation: {
          summary: { total: 1, succeeded: 0, failed: 1 },
          items: [
            { ...item, status: "error", error: { code: "target_unavailable" } },
          ],
        },
      },
    });
  } finally {
    spy.mockRestore();
    await closeCliResources();
  }
  await expectRemoved(remove.mock.calls[0]?.[0].toString());
});

it("keeps unread staged records on disk across CLI shutdown when heap drops after staging", async () => {
  const { run } = await command();
  const first = { id: "first", path: workspace.path("first.zip") };
  const second = { id: "second", path: workspace.path("second.zip") };
  const host = batch.createArtifactBatchHost();
  const writes = vi.spyOn(host, "writeFile");
  const heap = host.getHeapStatistics();
  vi.spyOn(host, "getHeapStatistics").mockImplementation(() =>
    writes.mock.calls.length === 2
      ? { ...heap, total_available_size: 1024 }
      : heap,
  );
  const runBatch = batch.runArtifactBatch;
  const spy = vi
    .spyOn(batch, "runArtifactBatch")
    .mockImplementationOnce((manifest, options) =>
      runBatch(manifest, { ...options, host }),
    );
  let retainedDir: string | undefined;
  let secondStagedFile: string | undefined;
  try {
    const { stdout, exitCode } = await run(
      JSON.stringify({ items: [first, second] }),
      "--concurrency",
      "1",
      "--json",
    );
    expect(exitCode).toBe(1);
    const body = JSON.parse(stdout);
    retainedDir = body.details?.diagnostics?.retained_stage?.directory;
    secondStagedFile =
      body.details?.diagnostics?.retained_stage?.unread_records?.[1]
        ?.staged_file;
    expect(typeof retainedDir).toBe("string");
    expect(typeof secondStagedFile).toBe("string");
    if (retainedDir !== undefined) {
      const retainedPath = retainedDir;
      onTestFinished(() => rm(retainedPath, { recursive: true, force: true }));
    }
    expect(body).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "memory",
        diagnostics: {
          retained_stage: {
            directory: retainedDir,
            unread_records: [
              { index: 0, id: "first", path: first.path },
              { index: 1, id: "second", path: second.path },
            ],
          },
        },
      },
    });
    expect(body.remediation.action).toContain(retainedDir);
  } finally {
    spy.mockRestore();
    await closeCliResources();
  }
  if (typeof secondStagedFile !== "string")
    throw new Error("Expected staged file path");
  expect(JSON.parse(await readFile(secondStagedFile, "utf8"))).toMatchObject({
    id: "second",
    path: second.path,
    status: "error",
  });
});

it("preserves retained_stage diagnostics on an interactive terminal when no staged record fits in heap", async () => {
  const first = { id: "first", path: workspace.path("first.zip") };
  const analysis = createDirectAnalysis(workspace.environment);
  const host = batch.createArtifactBatchHost();
  const writes = vi.spyOn(host, "writeFile");
  const heap = host.getHeapStatistics();
  vi.spyOn(host, "getHeapStatistics").mockImplementation(() =>
    writes.mock.calls.length === 1
      ? { ...heap, total_available_size: 1024 }
      : heap,
  );
  const outcome = await batch.runArtifactBatch(
    artifactBatchManifestSchema.parse({ items: [first] }),
    {
      concurrency: artifactBatchConcurrencySchema.parse(1),
      signal: new AbortController().signal,
      retainCleanup: vi.fn(),
      host,
      inspect: async (path, parameters, signal, selection) => {
        const result = await analysis.runProviderAnalysis(
          path,
          "inspect_artifact",
          parameters,
          undefined,
          signal,
          selection,
        );
        return result.ok ? result : err(directFailureProjection(result));
      },
    },
  );
  if (outcome.ok) throw new Error("Expected heap constraint failure");
  const retainedStage = outcome.error.diagnostics?.retained_stage;
  if (
    typeof retainedStage !== "object" ||
    retainedStage === null ||
    !("directory" in retainedStage) ||
    typeof retainedStage.directory !== "string"
  )
    throw new Error("Expected retained_stage directory");
  const retainedDir = retainedStage.directory;
  onTestFinished(() => rm(retainedDir, { recursive: true, force: true }));
  const stream = Object.assign(new PassThrough(), { isTTY: true });
  let written = "";
  stream.on("data", (chunk: Buffer | string) => {
    written += chunk.toString();
  });
  const output = createCliResultOutput(parseCliOutputArguments([]), stream);
  if (output === undefined) throw new Error("Expected CLI result output");
  await output.write(cliFailureOutcome(outcome.error), {
    command: "batch-artifacts",
    duration: "1ms",
    failure: true,
  });
  await output.finish();
  expect(written).toContain("retained_stage");
  expect(
    written.includes(retainedDir) ||
      written.includes(JSON.stringify(retainedDir)),
  ).toBe(true);
  expect(written).toContain("unread_records");
  expect(written).toContain("0.json");
});

it("succeeds with no items and with a directory using the default concurrency", async () => {
  const { run, inspect } = await command();
  const empty = await run('{"items":[]}', "--format", "json");
  expect(empty.exitCode).toBe(0);
  expect(JSON.parse(empty.stdout)).toEqual({
    summary: { total: 0, succeeded: 0, failed: 0 },
    items: [],
  });
  expect(inspect).not.toHaveBeenCalled();
  await workspace.write("build/index.txt", "contents");
  const item = { id: "tree", path: workspace.path("build") };
  const directory = await run(
    JSON.stringify({ items: [item] }),
    "--format",
    "json",
  );
  expect(directory.exitCode).toBe(0);
  expect(JSON.parse(directory.stdout)).toMatchObject({
    summary: { total: 1, succeeded: 1, failed: 0 },
    items: [
      { ...item, status: "ok", result: { operation: "inspect_artifact" } },
    ],
  });
});

it("refuses the entire input before dispatch for invalid JSON, bad later entries or invalid concurrency", async () => {
  const { run, inspect } = await command();
  const item = { id: "first", path: "./first.zip" };
  for (const document of [
    "{",
    JSON.stringify({ items: [item, item] }),
    JSON.stringify({
      items: [item, { ...item, id: "other", provider_id: "ida" }],
    }),
  ]) {
    const result = await run(document, "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: "invalid_request",
    });
  }
  const invalid = await run(
    JSON.stringify({ items: [item] }),
    "--json",
    "--concurrency",
    "0",
  );
  expect(invalid.exitCode).toBe(1);
  expect(inspect).not.toHaveBeenCalled();
});
