import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import pino from "pino";
import { cliCommandFor } from "../../../src/contracts/cliCommandNames.js";
import { registerStructuredRasterCommands } from "../../../src/cli/structuredRasterCommands.js";
import { StructuredRasterExportService } from "../../../src/application/binaryDiagnostics/StructuredRasterExportService.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { createStructuredRasterExportService } from "../../../src/composition/binaryDiagnostics/raster.js";
import { ok } from "../../../src/domain/result.js";
import { sha256Hex } from "../../../src/kernel/sha256Hex.js";
import {
  ArtifactResourceScope,
  SafeOutputTree,
} from "../../../src/resources/index.js";
import { sessionResourceCleanupRetry } from "../../../src/server/sessionLifecycle.js";
import { structuredRasterFixture } from "../../fixtures/structuredRaster.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const operation = "export_structured_raster_resources";
const input = async () => {
  const root = await createTestTempDirectory("rea-review-observations-");
  const path = join(root, "test-raster"),
    bytes = structuredRasterFixture();
  await writeFile(path, bytes);
  return {
    path,
    output_directory: join(root, "export"),
    expected_sha256: sha256Hex(bytes),
  };
};

it("shared reset retries retained raster output without closing admission", async () => {
  const request = await input();
  const artifactResources = new ArtifactResourceScope();
  const service = createStructuredRasterExportService(artifactResources);
  const commit = vi
    .spyOn(SafeOutputTree.prototype, "commit")
    .mockRejectedValueOnce(new Error("fixture publication failure"));
  const rollback = vi
    .spyOn(SafeOutputTree.prototype, "rollback")
    .mockRejectedValueOnce(new Error("fixture cleanup refusal"));
  try {
    const result = await service.export(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(rollback).toHaveBeenCalledTimes(1);
    await access(request.output_directory);
    const reset = await sessionResourceCleanupRetry(
      {
        artifactResources,
        closeProcessResources: async () => ok(null),
      },
      "reset_investigation",
    )();
    expect(reset).toEqual(ok(null));
    expect(rollback).toHaveBeenCalledTimes(2);
    expect(result.error.cleanupIncomplete).toBe(false);
    await expect(access(request.output_directory)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await service.export(request)).ok).toBe(true);
  } finally {
    commit.mockRestore();
    rollback.mockRestore();
    await service.close();
  }
});

it("returns the published raster receipt if interrupted during final cleanup", async () => {
  const request = await input();
  const cli = createCommandCli();
  registerStructuredRasterCommands(cli, pino({ enabled: false }));
  const manifestPath = join(request.output_directory, "manifest.json");
  const previousExit = process.exitCode;
  const originalClose = StructuredRasterExportService.prototype.close;
  const close = vi
    .spyOn(StructuredRasterExportService.prototype, "close")
    .mockImplementation(async function (this: StructuredRasterExportService) {
      await access(manifestPath);
      await originalClose.call(this);
      process.emit("SIGINT");
    });
  try {
    let stdout = "";
    const exit = vi.fn();
    await cli.serve(
      [
        cliCommandFor(operation),
        request.path,
        "--output-directory",
        request.output_directory,
        "--expected-sha256",
        request.expected_sha256,
        "--json",
      ],
      {
        stdout: (value) => {
          stdout += value;
        },
        exit,
      },
    );
    expect(close).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    const result: unknown = JSON.parse(stdout);
    const manifest = await readFile(manifestPath);
    expect(result).toMatchObject({
      normalized_result: { manifest: { sha256: sha256Hex(manifest) } },
    });
    expect(process.exitCode).toBe(previousExit);
  } finally {
    close.mockRestore();
    process.exitCode = previousExit;
  }
});
