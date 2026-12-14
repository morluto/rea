import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import type { UndeliveredSourceClosure } from "../../src/application/AnalysisEvidenceSources.js";
import { readEvidenceFileSource } from "../../src/application/analysisView/evidenceFileSource.js";
import { inspectAnalysisView } from "../../src/application/analysisView/AnalysisViewService.js";
import { registerNativeFunctionMatchingCommands } from "../../src/cli/nativeFunctionMatchingCommands.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { createEvidence, parseEvidence } from "../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
} from "../../src/domain/evidenceBundle.js";
import { unknownTarget } from "../../src/domain/targetIdentity.js";
import { evidenceDeliverySchema } from "../../src/domain/sourceClosure.js";
import { silentLogger } from "../../src/logger.js";
import {
  nativeMatchingInventory,
  nativeMatchingProvider,
} from "../fixtures/nativeFunctionMatching.js";
import { createCommandCli } from "../support/cli/commandCli.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const fixture = async () => {
  const root = await createTestTempDirectory("rea-source-availability-");
  const dependency = createEvidence(
    unknownTarget("not-observed"),
    nativeMatchingProvider,
    {
      operation: "fixture_dependency",
      parameters: {},
      result: { source: "Synthetic dependency" },
    },
  );
  const left = nativeMatchingInventory(
    "1",
    [{ address: "0x10", value: "main" }],
    [dependency.evidence_id],
  );
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "main" },
  ]);
  const sources = join(root, "sources.json");
  await writeFile(sources, JSON.stringify(createEvidenceBundle([dependency])));
  const request = join(root, "request.json");
  await writeFile(request, JSON.stringify({ left, right, detail: "complete" }));
  return {
    root,
    dependency,
    left,
    right,
    request,
    sources,
    output: join(root, "evidence.json"),
  };
};

/** Run the registered command one-shot, as a caller without a bundle would. */
const runMatching = async (
  input: Awaited<ReturnType<typeof fixture>>,
  outputPath?: string,
  requestPath = input.request,
) => {
  const cli = createCommandCli();
  registerNativeFunctionMatchingCommands(cli, silentLogger, {});
  let stdout = "";
  const previous = process.exitCode;
  try {
    process.exitCode = undefined;
    await cli.serve(
      [
        "match-native-functions",
        requestPath,
        "--source_bundle",
        input.sources,
        ...(outputPath === undefined ? [] : ["--evidence_output", outputPath]),
        "--json",
      ],
      {
        stdout: (part) => {
          stdout += part;
        },
        exit: () => {},
      },
    );
    return { stdout, exitCode: process.exitCode };
  } finally {
    process.exitCode = previous;
  }
};

const closureOf = (stdout: string) => {
  const delivered = JSON.parse(stdout) as Record<string, unknown>;
  const closure = delivered.source_closure as
    | UndeliveredSourceClosure
    | undefined;
  if (closure === undefined)
    throw new Error(`No delivered source closure: ${stdout}`);
  return { delivered, closure };
};

it("names the cited sources a default one-shot delivery does not carry", async () => {
  const input = await fixture();
  const { stdout, exitCode } = await runMatching(input);
  expect(exitCode).toBeUndefined();
  const { delivered, closure } = closureOf(stdout);
  expect(closure.publication).toBe("not_published");
  expect(closure.complete).toBe(false);
  // A note names identities; it never duplicates the records themselves.
  expect(closure.records).toEqual([]);
  expect(closure.omitted_count).toBeGreaterThan(0);
  expect(closure.omitted.map(({ evidence_id: id }) => id).sort()).toEqual(
    [
      input.left.evidence_id,
      input.right.evidence_id,
      input.dependency.evidence_id,
    ].sort(),
  );
  expect(closure.omitted.every(({ reason }) => reason === "not_inlined")).toBe(
    true,
  );
  // The action is the caller's, and repeating the analysis is a new
  // observation rather than a replay of this one.
  expect(closure.recovery).toContain("--evidence_output <new-bundle-path>");
  expect(closure.recovery).toContain("new observation and may differ");
  expect(evidenceDeliverySchema.safeParse(delivered).success).toBe(true);
  // Nothing is written for a caller who chose no bundle.
  await expect(stat(input.output)).rejects.toThrow(/ENOENT/u);
  // The record beside the note is the record the analysis produced, and a
  // requested bundle still saves everything it cites.
  const bundled = parseEvidence(
    JSON.parse((await runMatching(input, input.output)).stdout),
  );
  const { source_closure: _note, ...record } = delivered;
  expect(
    toolContract("match_native_functions").outputSchema.safeParse(record)
      .success,
  ).toBe(true);
  expect(parseEvidence(record).evidence_id).toBe(bundled.evidence_id);
});

it("reads an annotated delivery through the file and inline Evidence sources", async () => {
  const input = await fixture();
  const { stdout } = await runMatching(input);
  const saved = join(input.root, "saved.json");
  await writeFile(saved, stdout);
  const { delivered } = closureOf(stdout);
  const read = await readEvidenceFileSource(saved);
  if (!read.ok) throw new Error(JSON.stringify(read.error));
  expect(read.value.evidence_id).toBe(delivered.evidence_id);

  const viewed = await inspectAnalysisView({
    source: { kind: "inline", evidence: delivered },
    view: { kind: "evidence-json" },
  });
  if (!viewed.ok) throw new Error(JSON.stringify(viewed.error));
  expect(viewed.value.normalized_result).toMatchObject({
    kind: "evidence-json",
    parent_evidence_id: delivered.evidence_id,
  });
});

it("takes an annotated delivery back inline as a paired source", async () => {
  const input = await fixture();
  // The document one invocation delivered is the source another one accepts:
  // its note is separated at authentication, and the record is unchanged.
  const request = join(input.root, "paired.json");
  await writeFile(
    request,
    JSON.stringify({
      left: {
        ...input.left,
        source_closure: {
          publication: "not_published",
          complete: false,
          records: [],
          omitted_count: 1,
          omitted: [
            {
              evidence_id: input.dependency.evidence_id,
              reason: "not_inlined",
            },
          ],
          recovery:
            "Rerun the same command with --evidence_output <new-bundle-path> to save the next result and its available linked records.",
        },
      },
      right: input.right,
      detail: "complete",
    }),
  );
  const { stdout, exitCode } = await runMatching(input, undefined, request);
  expect(exitCode).toBeUndefined();
  expect(stdout).not.toContain("evidence_integrity_mismatch");
  // The annotated source was used as delivered: the result links its record.
  const { source_closure: _note, ...record } = closureOf(stdout).delivered;
  expect(parseEvidence(record).evidence_links).toContain(
    input.left.evidence_id,
  );
});

it("publishes every cited source through a requested bundle without the note", async () => {
  const input = await fixture();
  const { stdout, exitCode } = await runMatching(input, input.output);
  expect(exitCode).toBeUndefined();
  expect(stdout).not.toContain("source_closure");
  const delivered = parseEvidence(JSON.parse(stdout));
  const saved = parseEvidenceBundle(
    JSON.parse(await readFile(input.output, "utf8")),
  );
  expect(saved.records.map((record) => record.evidence_id).sort()).toEqual(
    [
      delivered.evidence_id,
      input.dependency.evidence_id,
      input.left.evidence_id,
      input.right.evidence_id,
    ].sort(),
  );
});
