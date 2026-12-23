import { writeFile } from "node:fs/promises";
import { createEvidence } from "../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { inspectEvidenceView } from "../../support/cli/inspectEvidenceView.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { expect } from "vitest";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "pages one saved objdump stream offline with the default window",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-objdump-view-");
    const path = join(root, "saved.json");
    const stdout = "a".repeat(2048) + "尾\r\n";
    const source = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: null },
      {
        operation: "inspect_with_objdump",
        parameters: { operation: "architectures" },
        result: {
          stdout,
          stderr: "diagnostic",
          exit_code: 0,
          signal: null,
          output_truncated: false,
          completion_status: "complete",
          artifact_sha256_after: null,
          artifact_changed: null,
        },
      },
    );
    await writeFile(path, JSON.stringify(source));
    const read = inspectEvidenceView(cli, path, join(root, "view.json"));
    const view = { kind: "objdump-output", stream: "stdout" };
    const first = await read(view);
    expect(first).toMatchObject({
      parent_evidence_id: source.evidence_id,
      source_provider: source.provider,
      item: { text: stdout.slice(0, 2048) },
      coverage: { total: stdout.length, next_offset: 2048 },
    });
    expect(
      await read({ ...view, offset: first.coverage?.next_offset }),
    ).toMatchObject({
      parent_evidence_id: source.evidence_id,
      item: { text: "尾\r\n" },
      coverage: { exhausted: true, next_offset: null },
    });
  },
);

cliTest(
  "does not attribute a caller-selected command to GNU objdump",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "inspect-with-objdump",
        process.execPath,
        "file_headers",
        "--format",
        "json",
      ],
      environment: { REA_OBJDUMP_COMMAND: process.execPath },
    });

    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      provider: {
        id: "objdump.command",
        name: "objdump command",
        version: null,
      },
      parameters: { provider_executable: process.execPath },
      normalized_result: {
        exit_code: expect.any(Number),
        completion_status: "complete",
      },
    });

    const architectures = await cli.run({
      arguments: ["list-objdump-architectures", "--format", "json"],
      environment: { REA_OBJDUMP_COMMAND: process.execPath },
      input: "",
    });
    expect(architectures.exitCode).toBe(0);
    expect(architectures.json).toMatchObject({
      provider: {
        id: "objdump.command",
        name: "objdump command",
        version: null,
      },
      subject: {
        identity: unknownTarget("not-observed"),
        name: null,
        local_path: null,
      },
    });

    const missing = join(tmpdir(), `missing-objdump-${randomUUID()}`);
    const failed = await cli.run({
      arguments: [
        "inspect-with-objdump",
        process.execPath,
        "file_headers",
        "--format",
        "json",
      ],
      environment: { REA_OBJDUMP_COMMAND: missing },
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.json).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: "objdump.command",
        diagnostics: { command: missing },
      },
    });
  },
);
