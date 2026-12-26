import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";

import { cliCommandFor } from "../../src/contracts/cliCommandNames.js";
import { lifecycleResultOf } from "../../src/contracts/toolOutputSchemaPrimitives.js";
import { evidenceRecordSelectionSchema } from "../../src/domain/evidenceRecordSummary.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
  retainedEvidenceDetailsSchema,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type SharedMcpCall } from "../support/cli/cliFixture.js";
import { callOk } from "../support/mcp/toolResult.js";
import { TARGET_FAILURE_CONTRACT } from "../support/targetFailure/contract.js";
import { loadTargetFailureReaders } from "../support/targetFailure/registry.js";

const commandsWithAnalysisFailureMarker = new Set([
  "inspect_artifact",
  "inspect_managed_artifact",
  "inspect_managed_members",
  "inspect_managed_native_boundaries",
]);

const cliFailureSchema = z.looseObject({
  error: z.string().optional(),
  details: z.record(z.string(), z.unknown()),
});

const fileIdentity = (path: string, bytes: Buffer) => ({
  kind: "file-snapshot-hash",
  path,
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
});

const readRetainedPartial = async (call: SharedMcpCall, details: unknown) => {
  const { partial_observation: retained } =
    retainedEvidenceDetailsSchema.parse(details);
  const bundle = await callOk(call, "get_evidence_bundle", {
    detail: "records",
    filters: { evidence_id: retained.evidence_id },
  });
  const { records } = lifecycleResultOf(evidenceRecordSelectionSchema).parse(
    bundle.structuredContent,
  ).result;
  expect(records.map((record) => record.evidence_id)).toEqual([
    retained.evidence_id,
  ]);
  return { retained, record: records[0] };
};

for (const {
  operation,
  session,
  cases,
  available,
} of await loadTargetFailureReaders()) {
  const command = cliCommandFor(operation);
  for (const testCase of cases) {
    cliTest.skipIf(available === false)(
      `${operation} refuses ${testCase.name} as ${testCase.kind} through CLI and MCP`,
      async ({ cli }) => {
        const root = await createTestTempDirectory("rea-target-failure-");
        const path = join(root, `${testCase.name}.bin`);
        const bytes = await testCase.bytes(root);
        await writeFile(path, bytes);
        const expected = {
          ...TARGET_FAILURE_CONTRACT[testCase.kind],
          details: {
            operation,
            path,
            failure_kind: testCase.kind,
            ...testCase.facts,
            ...(testCase.identity
              ? { partial_observation: fileIdentity(path, bytes) }
              : {}),
          },
        };

        const result = await cli.run({
          arguments: [command, path, ...(testCase.cli ?? []), "--json"],
        });
        expect(result.exitCode, result.stderr).toBe(1);
        const { error: marker, ...failure } = cliFailureSchema.parse(
          result.json,
        );
        expect(marker).toBe(
          commandsWithAnalysisFailureMarker.has(operation)
            ? "Analysis failed"
            : undefined,
        );
        expect(failure).toMatchObject(expected);
        expect(failure).not.toHaveProperty("recovery");
        expect(failure).not.toHaveProperty("details.issues");

        const call = await cli.sharedMcpCall!();
        if (session === true) {
          const opened = await call("open_binary", { path });
          expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
        }
        const response = await call(operation, {
          ...(session === true ? {} : { path }),
          ...testCase.mcp,
        });
        const { error } = parseMcpToolError(response);
        let comparable = failure;
        if (testCase.partialResult !== undefined) {
          const { retained, record } = await readRetainedPartial(
            call,
            error.details,
          );
          const inline = failure.details.partial_observation;
          expect(inline).toMatchObject({
            normalized_result: testCase.partialResult,
          });
          expectCliMcpEvidenceParity(inline, record, path);
          expect(error.remediation).toEqual(failure.remediation);
          comparable = {
            ...failure,
            details: { ...failure.details, partial_observation: retained },
          };
        }
        expectAdapterErrorParity(error, comparable, operation);
        expect((await readFile(path)).equals(bytes)).toBe(true);
      },
    );
  }
}
