import { unknownTarget } from "../../src/domain/targetIdentity.js";
import { readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { createCli } from "../../src/cli.js";
import * as bundleCommands from "../../src/application/EvidenceBundleCommands.js";
import { compareEvidenceBundlesCommand } from "../../src/application/EvidenceBundleCommands.js";
import {
  readEvidenceBundle,
  readImmutableEvidenceBundle,
  writeEvidenceBundle,
} from "../../src/application/EvidenceBundleFiles.js";
import { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";
import { OwnedStagedOutput } from "../../src/filesystem/OwnedStagedOutput.js";
import { OwnedFileHandle } from "../../src/filesystem/OwnedFileHandle.js";
import { RetainedRegularFileCleanupFailure } from "../../src/process/RegularFileRead.js";
import * as bundleComparison from "../../src/domain/bundleComparison.js";
import * as bundleInspection from "../../src/application/investigation/InspectEvidenceBundle.js";
import {
  inspectEvidenceLinks,
  selectEvidenceRecords,
  summarizeEvidenceBundle,
} from "../../src/domain/evidenceRecordSummary.js";
import { bundleComparisonResultSchema } from "../../src/domain/bundleComparison.js";
import { processEvidence } from "../../src/application/ReconstructionObligationLedger.fixture.js";
import { processCaptureSchema } from "../../src/domain/process/processCapture.js";
import * as evidenceBundleDomain from "../../src/domain/evidenceBundle.js";
import * as evidenceDomain from "../../src/domain/evidence.js";
import { createServer } from "../../src/server/createServer.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../fixtures/mcpSchemaValidation.js";

const unexpectedBundleFailure = new TypeError("bundle authentication failed");

const injectBundleAuthenticationFailure = (failure: Error): void => {
  const authenticate = vi
    .spyOn(evidenceDomain, "authenticateParsedEvidence")
    .mockImplementation(() => {
      throw failure;
    });
  onTestFinished(() => authenticate.mockRestore());
};

const validBundleFile = async (directory: string, name = "bundle.json") => {
  const path = join(directory, name);
  const bundle = evidenceBundleDomain.createEvidenceBundle([processEvidence()]);
  await writeFile(path, evidenceBundleDomain.serializeEvidenceBundle(bundle));
  return { bundle, path };
};

it.each(["missing", "invalid", "cleanup"])(
  "retains the right bundle close owner when the left bundle has a %s failure",
  async (leftFailure) => {
    const directory = await createTestTempDirectory(
      "rea-bundle-mixed-cleanup-",
    );
    const { path: rightPath } = await validBundleFile(directory, "right.json");
    const leftPath = join(directory, "left.json");
    if (leftFailure === "invalid") await writeFile(leftPath, "{}");
    if (leftFailure === "cleanup")
      await validBundleFile(directory, "left.json");
    const rightIdentity = await stat(rightPath);
    const original = OwnedFileHandle.prototype.close;
    const owners = new Set<OwnedFileHandle>();
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        const identity = await this.handle.stat();
        if (identity.ino === rightIdentity.ino || leftFailure === "cleanup") {
          owners.add(this);
          throw new Error("injected bundle descriptor close failure");
        }
        await original.call(this);
      });
    onTestFinished(async () => {
      close.mockRestore();
      for (const owner of owners) await owner.close();
    });

    const result = await compareEvidenceBundlesCommand({ leftPath, rightPath });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cleanupIncomplete).toBe(true);
    const primary =
      leftFailure === "invalid"
        ? { _tag: "EvidenceIntegrityError" }
        : {
            _tag: "EvidenceFileError",
            path: leftPath,
            reason: leftFailure === "missing" ? "missing" : "io",
          };
    expect(result.error.cleanupPrimary).toMatchObject(primary);
    expect(result.error.cleanupResources).toContain(rightPath);
    if (leftFailure === "cleanup")
      expect(result.error.cleanupResources).toContain(leftPath);
    expect(owners.size).toBe(leftFailure === "cleanup" ? 2 : 1);
    expect([...owners].every((owner) => owner.handle.fd >= 0)).toBe(true);

    close.mockRestore();
    const retry = async (cause: unknown): Promise<void> => {
      if (cause instanceof RetainedRegularFileCleanupFailure) {
        await cause.cleanupLease.release();
      } else if (cause instanceof AggregateError) {
        for (const nested of cause.errors) await retry(nested);
      } else if (cause instanceof Error) await retry(cause.cause);
    };
    await retry(result.error);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect([...owners].every((owner) => owner.handle.fd < 0)).toBe(true);
  },
);

it.each([
  new TypeError("capture validation implementation failed"),
  new z.ZodError([
    { code: "custom", path: [], message: "capture refinement failed" },
  ]),
])(
  "preserves unexpected process validation failures while reading a bundle: $name",
  async (failure) => {
    const directory = await createTestTempDirectory(
      "rea-bundle-capture-failure-",
    );
    const path = join(directory, "bundle.json");
    await writeFile(
      path,
      evidenceBundleDomain.serializeEvidenceBundle(
        evidenceBundleDomain.createEvidenceBundle([processEvidence()]),
      ),
    );
    const validator = vi
      .spyOn(processCaptureSchema, "safeParse")
      .mockImplementation(() => {
        throw failure;
      });
    onTestFinished(() => validator.mockRestore());

    await expect(
      compareEvidenceBundlesCommand({ leftPath: path, rightPath: path }),
    ).rejects.toBe(failure);
  },
);

it("propagates the original bundle authentication defect from read, comparison and write", async () => {
  const directory = await createTestTempDirectory("rea-bundle-reader-failure-");
  const { bundle, path } = await validBundleFile(directory);
  const outputPath = join(directory, "output.json");
  const resources = new ArtifactResourceScope();
  onTestFinished(async () => {
    await resources.close();
  });
  injectBundleAuthenticationFailure(unexpectedBundleFailure);

  await expect(readEvidenceBundle(path)).rejects.toBe(unexpectedBundleFailure);
  await expect(readImmutableEvidenceBundle(path)).rejects.toBe(
    unexpectedBundleFailure,
  );
  await expect(
    compareEvidenceBundlesCommand({ leftPath: path, rightPath: path }),
  ).rejects.toBe(unexpectedBundleFailure);
  await expect(
    writeEvidenceBundle(bundle, outputPath, false, resources),
  ).rejects.toBe(unexpectedBundleFailure);
  expect(await readdir(directory)).toEqual(["bundle.json"]);
  expect(resources.hasPending).toBe(false);
});

it("preserves unexpected bundle authentication failures through SDK import", async () => {
  const failure = unexpectedBundleFailure;
  const directory = await createTestTempDirectory("rea-bundle-import-failure-");
  const { path } = await validBundleFile(directory);
  const session = createTestBinarySession(() => {
    throw new Error("Evidence import must not launch a provider");
  });
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "bundle-import-failure", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  injectBundleAuthenticationFailure(failure);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const response = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path },
    });
    expect(response).toMatchObject({
      isError: true,
      content: [{ type: "text", text: failure.message }],
    });
    expect(response.structuredContent).toBeUndefined();
    expect(session.exportEvidenceBundle().records).toEqual([]);
    expect(session.exportEvidenceBundle().unknowns).toEqual([]);
  } finally {
    await Promise.allSettled([client.close(), server.close(), session.close()]);
  }
});

it("preserves the session ledger when bundle authentication throws", async () => {
  const failure = new Error("unexpected ledger import defect");
  const directory = await createTestTempDirectory("rea-ledger-import-failure-");
  const { bundle } = await validBundleFile(directory);
  const existing = evidenceDomain.createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "observe",
      parameters: {},
      result: { retained: true },
    },
  );
  const session = createTestBinarySession(() => {
    throw new Error("Evidence import must not launch a provider");
  });
  onTestFinished(async () => {
    await session.close();
  });
  expect(session.recordEvidence(existing).ok).toBe(true);
  const before = session.exportEvidenceBundle();
  injectBundleAuthenticationFailure(failure);

  expect(() => session.importEvidenceBundle(bundle)).toThrow(failure);
  expect(session.exportEvidenceBundle()).toEqual(before);
});

it("propagates unexpected standalone-record classification failures", async () => {
  const failure = new Error("unexpected record classification defect");
  const directory = await createTestTempDirectory(
    "rea-bundle-classifier-failure-",
  );
  const path = join(directory, "record.json");
  const record = processEvidence();
  await writeFile(path, JSON.stringify(record));
  const parser = vi
    .spyOn(evidenceDomain, "parseEvidence")
    .mockImplementation(() => {
      throw failure;
    });
  onTestFinished(() => parser.mockRestore());

  await expect(readImmutableEvidenceBundle(path)).rejects.toBe(failure);
});

it.each([
  new TypeError("comparison output invariant failed"),
  new z.ZodError([
    { code: "custom", path: ["status"], message: "invalid generated result" },
  ]),
])(
  "keeps an internal comparison failure distinct from damaged Evidence: $name",
  async (failure) => {
    const directory = await createTestTempDirectory(
      "rea-bundle-compute-failure-",
    );
    const path = join(directory, "bundle.json");
    await writeFile(
      path,
      evidenceBundleDomain.serializeEvidenceBundle(
        evidenceBundleDomain.createEvidenceBundle([]),
      ),
    );
    const output = vi
      .spyOn(bundleComparisonResultSchema, "parse")
      .mockImplementation(() => {
        throw failure;
      });
    onTestFinished(() => output.mockRestore());

    const originalExitCode = process.exitCode;
    onTestFinished(() => {
      process.exitCode = originalExitCode;
    });
    process.exitCode = 0;
    let stdout = "";
    let exitCode = 0;
    await createCli({}).serve(["compare", path, path, "--json"], {
      env: {},
      stdout: (chunk) => {
        stdout += chunk;
      },
      exit: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode || Number(process.exitCode ?? 0)).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      code: "UNKNOWN",
      message: failure.message,
    });
    await expect(
      compareEvidenceBundlesCommand({ leftPath: path, rightPath: path }),
    ).rejects.toBe(failure);
  },
);

const standaloneBundleArguments = (
  command: string,
  path: string,
  output: string,
) =>
  command === "inspect-evidence-bundle"
    ? [command, JSON.stringify({ path })]
    : command === "compare"
      ? [command, path, path]
      : command === "evidence-export"
        ? [command, path, output]
        : [command, path];

it.each([
  ["evidence-import", "importEvidenceBundleCommand"],
  ["evidence-export", "exportEvidenceBundleCommand"],
  ["compare", "compareEvidenceBundlesCommand"],
] as const)(
  "keeps successful %s data even when it describes an error",
  async (command, operation) => {
    const value = {
      error: {
        code: "target_unavailable",
        category: "unavailable",
        message: "The source describes a missing target.",
        retryable: false,
        remediation: { action: "Check the original target." },
      },
    };
    const run = vi
      .spyOn(bundleCommands, operation)
      .mockResolvedValueOnce({ ok: true, value });
    const previous = process.exitCode;
    onTestFinished(() => {
      run.mockRestore();
      process.exitCode = previous;
    });
    process.exitCode = 0;
    let stdout = "";
    await createCli({}).serve(
      [
        ...standaloneBundleArguments(command, "source.json", "out.json"),
        "--json",
        "--full-output",
      ],
      {
        stdout: (chunk) => {
          stdout += chunk;
        },
        exit: () => {},
      },
    );
    expect(run).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, data: value });
  },
);

it.each([
  "evidence-import",
  "evidence-export",
  "compare",
  "inspect-evidence-bundle",
])(
  "retries retained read cleanup through the standalone %s owner",
  async (command) => {
    const directory = await createTestTempDirectory(
      "rea-standalone-bundle-cleanup-",
    );
    const { path } = await validBundleFile(directory);
    const output = join(directory, "output.json");
    const original = OwnedFileHandle.prototype.close;
    const attempts = new Map<OwnedFileHandle, number>();
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        const attempt = (attempts.get(this) ?? 0) + 1;
        attempts.set(this, attempt);
        if (attempt < 3) throw new Error("retryable descriptor close failure");
        return original.call(this);
      });
    onTestFinished(async () => {
      close.mockRestore();
      for (const owner of attempts.keys()) await owner.close();
    });
    let stdout = "";
    const previousExitCode = process.exitCode;
    try {
      await createCli({}).serve(
        [...standaloneBundleArguments(command, path, output), "--json"],
        {
          stdout: (part) => {
            stdout += part;
          },
          exit: () => {},
        },
      );
      expect(attempts.size).toBe(command === "compare" ? 2 : 1);
      expect([...attempts.values()]).toEqual(
        command === "compare" ? [3, 3] : [3],
      );
      expect([...attempts.keys()].every((owner) => owner.handle.fd < 0)).toBe(
        true,
      );
      const result = JSON.parse(stdout);
      expect(result).toMatchObject({ code: "execution_failure" });
      expect(result.details?.cleanup_incomplete).not.toBe(true);
      expect(await readdir(directory)).toEqual(["bundle.json"]);
    } finally {
      process.exitCode = previousExitCode;
    }
  },
);

it.each([
  "evidence-import",
  "evidence-export",
  "compare",
  "inspect-evidence-bundle",
])("handles SIGINT during the standalone %s input close", async (command) => {
  const directory = await createTestTempDirectory(
    "rea-standalone-bundle-cancel-",
  );
  const { path } = await validBundleFile(directory);
  const output = join(directory, "output.json");
  const original = OwnedFileHandle.prototype.close;
  const owners = new Set<OwnedFileHandle>();
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      owners.add(this);
      await original.call(this);
      process.emit("SIGINT");
    });
  onTestFinished(() => close.mockRestore());
  const before = process.listenerCount("SIGINT");
  const previousExitCode = process.exitCode;
  let stdout = "";
  try {
    process.exitCode = undefined;
    await createCli({}).serve(
      [...standaloneBundleArguments(command, path, output), "--json"],
      {
        stdout: (part) => {
          stdout += part;
        },
        exit: () => {},
      },
    );
    expect(JSON.parse(stdout)).toMatchObject({ code: "cancelled" });
    expect(process.exitCode).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(owners.size).toBeGreaterThan(0);
    expect([...owners].every((owner) => owner.handle.fd < 0)).toBe(true);
    expect(await readdir(directory)).toEqual(["bundle.json"]);
  } finally {
    process.exitCode = previousExitCode;
  }
});

it.each(["compare", "summary", "records", "links"] as const)(
  "retains completed %s output when SIGINT is queued during projection",
  async (projection) => {
    const directory = await createTestTempDirectory(
      "rea-standalone-bundle-projection-",
    );
    const { path, bundle } = await validBundleFile(directory);
    const queueInterrupt = () => {
      setImmediate(() => process.emit("SIGINT"));
    };
    const compare = bundleComparison.compareBundles;
    const compareSteps = bundleComparison.compareImmutableBundleSteps;
    const inspect = bundleInspection.inspectEvidenceBundle;
    const hook =
      projection === "compare"
        ? vi
            .spyOn(bundleComparison, "compareImmutableBundleSteps")
            .mockImplementation(function* (...args) {
              const result = yield* compareSteps(...args);
              queueInterrupt();
              return result;
            })
        : vi
            .spyOn(bundleInspection, "inspectEvidenceBundle")
            .mockImplementation(async (...args) => {
              const result = await inspect(...args);
              queueInterrupt();
              return result;
            });
    onTestFinished(() => hook.mockRestore());
    const previousExitCode = process.exitCode;
    const listeners = process.listenerCount("SIGINT");
    let stdout = "";
    try {
      process.exitCode = undefined;
      await createCli({}).serve(
        [
          ...(projection === "compare"
            ? ["compare", path, path]
            : [
                "inspect-evidence-bundle",
                JSON.stringify({ path, detail: projection }),
              ]),
          "--json",
        ],
        {
          stdout: (part) => {
            stdout += part;
          },
          exit: () => {},
        },
      );
      const expected =
        projection === "compare"
          ? compare(bundle, bundle)
          : {
              summary: summarizeEvidenceBundle,
              records: selectEvidenceRecords,
              links: inspectEvidenceLinks,
            }[projection](bundle);
      expect(JSON.parse(stdout)).toMatchObject({
        code: "cancelled",
        details: { diagnostics: { completed_result: expected } },
      });
      expect(hook).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(130);
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    } finally {
      process.exitCode = previousExitCode;
    }
  },
);

it.each(["before-commit", "after-commit", "cleanup-retry"])(
  "preserves standalone export publication facts on SIGINT at %s",
  async (phase) => {
    const directory = await createTestTempDirectory(
      "rea-standalone-export-publication-",
    );
    const { path, bundle } = await validBundleFile(directory);
    const output = join(directory, "output.json");
    const method =
      phase === "before-commit" ? "assertReadyForPublication" : "close";
    const original = OwnedStagedOutput.prototype[method];
    let attempts = 0;
    const hook = vi
      .spyOn(OwnedStagedOutput.prototype, method)
      .mockImplementation(async function (
        this: OwnedStagedOutput,
        ...args: Parameters<OwnedStagedOutput[typeof method]>
      ) {
        attempts += 1;
        if (phase === "cleanup-retry" && attempts === 1)
          throw new Error("retry staged cleanup");
        await Reflect.apply(original, this, args);
        if (phase === "before-commit") process.emit("SIGINT");
        else setImmediate(() => process.emit("SIGINT"));
      });
    onTestFinished(() => hook.mockRestore());
    const previousExitCode = process.exitCode;
    const listeners = process.listenerCount("SIGINT");
    let stdout = "";
    try {
      process.exitCode = undefined;
      await createCli({}).serve(["evidence-export", path, output, "--json"], {
        stdout: (part) => {
          stdout += part;
        },
        exit: () => {},
      });
      const result = JSON.parse(stdout);
      expect(result).toMatchObject({ code: "cancelled" });
      expect(process.exitCode).toBe(130);
      expect(process.listenerCount("SIGINT")).toBe(listeners);
      if (phase === "before-commit") {
        expect(await readdir(directory)).toEqual(["bundle.json"]);
        expect(result).not.toHaveProperty(
          "details.diagnostics.evidence_bundle",
        );
      } else {
        const bytes = await stat(output);
        expect(result.details.diagnostics.evidence_bundle).toEqual({
          path: output,
          bytes: bytes.size,
        });
        const loaded = await readEvidenceBundle(output);
        expect(loaded).toEqual({ ok: true, value: bundle });
        expect((await readdir(directory)).sort()).toEqual([
          "bundle.json",
          "output.json",
        ]);
      }
      expect(attempts).toBe(phase === "cleanup-retry" ? 2 : 1);
    } finally {
      process.exitCode = previousExitCode;
    }
  },
);

it("reports an unconfirmed read cleanup after a completed comparison as cleanup_incomplete", async () => {
  const directory = await createTestTempDirectory("rea-bundle-close-failure-");
  const { path, bundle } = await validBundleFile(directory);
  const close = vi
    .spyOn(ArtifactResourceScope.prototype, "close")
    .mockRejectedValueOnce(new Error("injected scope close failure"));
  onTestFinished(() => close.mockRestore());
  const result = await compareEvidenceBundlesCommand({
    leftPath: path,
    rightPath: path,
  });
  if (result.ok) throw new Error("Expected an unconfirmed cleanup");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.diagnostics).toMatchObject({
    completed_result: bundleComparison.compareBundles(bundle, bundle),
  });
});
