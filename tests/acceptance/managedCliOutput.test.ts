import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { elf, thinMach } from "../../src/domain/binaryTarget.fixture.js";
import { buildManagedPeFixture } from "../../src/dotnet/ManagedPe.fixture.js";
import {
  buildPortablePdbFixture,
  portablePdbGuidBytes,
  PORTABLE_PDB_FIXTURE_STAMP,
  PORTABLE_PDB_FIXTURE_GUID,
} from "../../src/dotnet/PortablePdb.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "delivers a managed artifact summary beside its complete Evidence bundle",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-cli-delivery-");
    const path = join(root, "fixture.dll");
    await writeFile(path, buildManagedPeFixture());
    const destination = join(root, "artifact.json");
    const result = await cli.run({
      arguments: [
        "inspect-managed-artifact",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        destination,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const bytes = await readFile(destination);
    expect(result.json).toMatchObject({
      evidence_bundle: { path: destination, bytes: bytes.length },
      summary: { operation: "inspect_analysis_view" },
    });
    expect(JSON.parse(bytes.toString())).toMatchObject({
      records: [{ operation: "inspect_managed_artifact" }],
    });
  },
);

cliTest(
  "recovers the same managed artifact through decimal CLI budgets and retains caller choices",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-cli-budgets-");
    const path = join(root, "fixture.dll");
    const bytes = buildManagedPeFixture();
    await writeFile(path, bytes);
    const command = ["inspect-managed-artifact", path];
    const refused = await cli.run({
      arguments: [
        ...command,
        "--max-snapshot-bytes",
        String(bytes.length - 1),
        "--json",
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: { max_snapshot_bytes: bytes.length - 1 },
        limit: {
          control_kind: "parameter",
          parameter: "max_snapshot_bytes",
          effective_value: bytes.length - 1,
          cli_flag: "--max-snapshot-bytes",
        },
      },
    });
    expect(refused.json).toMatchObject({
      remediation: {
        action: expect.stringContaining(
          "--max-snapshot-bytes on the next rea inspect-managed-artifact run",
        ),
      },
    });
    const admitted = ["--max-snapshot-bytes", String(bytes.length)];
    const partial = await cli.run({
      arguments: [
        ...command,
        ...admitted,
        "--max-metadata-representation-bytes",
        "1",
        "--full-output",
        "--json",
      ],
    });
    expect(partial.exitCode, partial.stderr).toBe(0);
    expect(partial.json).toMatchObject({
      data: {
        parameters: {
          max_snapshot_bytes: bytes.length,
          max_metadata_representation_bytes: 1,
        },
        normalized_result: {
          coverage: {
            state: "partial",
            issues: [
              expect.objectContaining({
                code: "resource-limit",
                limit: expect.objectContaining({
                  parameter: "max_metadata_representation_bytes",
                }),
              }),
            ],
          },
        },
      },
      meta: {
        cli_controls: {
          max_metadata_representation_bytes:
            "--max-metadata-representation-bytes",
        },
      },
    });
    const complete = await cli.run({
      arguments: [
        ...command,
        ...admitted,
        "--max-metadata-representation-bytes",
        "1048576",
        "--json",
      ],
    });
    expect(complete.exitCode, complete.stderr).toBe(0);
    expect(complete.json).toMatchObject({
      subject: {
        identity: { sha256: createHash("sha256").update(bytes).digest("hex") },
      },
      parameters: {
        max_snapshot_bytes: bytes.length,
        max_metadata_representation_bytes: 1048576,
      },
      normalized_result: { coverage: { state: "complete", issues: [] } },
    });
    for (const flag of [
      "--max-snapshot-bytes",
      "--max-metadata-representation-bytes",
    ]) {
      const malformed = await cli.run({
        arguments: [...command, flag, "1e3", "--json"],
      });
      expect(malformed.exitCode).toBe(1);
      expect(malformed.json).toMatchObject({ code: "VALIDATION_ERROR" });
    }
  },
);

cliTest(
  "managed CLI preserves evidence, filters, envelopes, and bounded token counts",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-cli-output-");
    const path = join(root, "fixture.dll");
    await writeFile(
      path,
      buildManagedPeFixture({
        ilBody: Buffer.from([0x0e, 0x17, 0x26, 0x2a]),
      }),
    );
    const argv = ["inspect-managed-members", path, "--json"];
    const result = await cli.run({ arguments: argv });
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      operation: "inspect_managed_members",
      provider: { id: "rea-dotnet-static" },
      subject: { local_path: path },
      normalized_result: {
        methods: [
          expect.objectContaining({
            token: expect.any(String),
            body: expect.objectContaining({
              status: "present",
              decoded_instruction_count: 3,
              anchors: [
                {
                  il_offset: 0,
                  opcode: "ldc.i4.1",
                  operand_kind: "none",
                  operand: null,
                },
                {
                  il_offset: 1,
                  opcode: "pop",
                  operand_kind: "none",
                  operand: null,
                },
                {
                  il_offset: 2,
                  opcode: "ret",
                  operand_kind: "none",
                  operand: null,
                },
              ],
            }),
          }),
        ],
      },
    });
    const filtered = await cli.run({
      arguments: [...argv, "--filter-output", "operation", "--full-output"],
    });
    expect(filtered.exitCode).toBe(0);
    expect(filtered.json).toMatchObject({
      ok: true,
      data: "inspect_managed_members",
      meta: {
        command: "inspect-managed-members",
        duration: expect.stringMatching(/^\d+ms$/u),
      },
    });
    const count = await cli.run({
      arguments: [...argv, "--filter-output", "operation", "--token-count"],
    });
    expect(count.exitCode).toBe(0);
    expect(count.stdout).toMatch(/^\d+\n$/u);
    const omittedCount = await cli.run({
      arguments: [...argv, "--filter-output", "toString", "--token-count"],
    });
    expect(omittedCount.exitCode).toBe(0);
    expect(omittedCount.stdout).toBe("1\n");
    const jsonl = await cli.run({
      arguments: [
        "inspect-managed-members",
        path,
        "--format",
        "jsonl",
        "--filter-output",
        "operation",
      ],
    });
    expect(jsonl.exitCode).toBe(1);
    expect(jsonl.json).toMatchObject({
      $rea: "jsonl/v1",
      type: "error",
      result: {
        code: "invalid_request",
        category: "invalid_input",
        remediation: {
          action: expect.stringMatching(
            /--format json.*record collection.*--filter-output/iu,
          ),
        },
        details: {
          issues: [
            {
              path: ["filter-output"],
              reason: "invalid_value",
              observed: [{ path: ["operation"], shape: "string" }],
            },
          ],
        },
      },
    });
  },
);

cliTest(
  "managed CLI binds a selected Portable PDB and the embedded one",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-pdb-cli-");
    const pdbBytes = buildPortablePdbFixture({
      documents: [
        {
          name: "/src/Program.cs",
          hashAlgorithm: "sha-256",
          language: "csharp",
        },
      ],
      methods: [
        {
          document: 1,
          points: [
            { il: 0, startLine: 4, startColumn: 2, endLine: 4, endColumn: 18 },
          ],
        },
      ],
    });
    const path = join(root, "fixture.dll");
    const pdbPath = join(root, "fixture.pdb");
    await writeFile(
      path,
      buildManagedPeFixture({
        codeview: {
          guid: portablePdbGuidBytes(PORTABLE_PDB_FIXTURE_GUID),
          age: 1,
          stamp: PORTABLE_PDB_FIXTURE_STAMP,
        },
        embeddedPortablePdb: pdbBytes,
      }),
    );
    await writeFile(pdbPath, pdbBytes);
    const external = await cli.run({
      arguments: ["inspect-managed-members", path, "--pdb", pdbPath, "--json"],
    });
    expect(external.exitCode).toBe(0);
    expect(external.json).toMatchObject({
      normalized_result: {
        debug_map: {
          status: "bound",
          source: { kind: "external", path: pdbPath },
          identity: { status: "matched" },
          documents: [expect.objectContaining({ name: "/src/Program.cs" })],
          methods: [
            expect.objectContaining({
              token: "0x06000001",
              state: "decoded",
              sequence_points: [
                expect.objectContaining({ il_offset: 0, start_line: 4 }),
              ],
            }),
          ],
        },
      },
    });
    const embedded = await cli.run({
      arguments: ["inspect-managed-members", path, "--pdb-embedded", "--json"],
    });
    expect(embedded.exitCode).toBe(0);
    expect(embedded.json).toMatchObject({
      normalized_result: {
        debug_map: {
          status: "bound",
          source: { kind: "embedded" },
          identity: { status: "matched" },
        },
      },
    });
    const conflicting = await cli.run({
      arguments: [
        "inspect-managed-members",
        path,
        "--pdb",
        pdbPath,
        "--pdb-embedded",
        "--json",
      ],
    });
    expect(conflicting.exitCode).toBe(1);
    expect(conflicting.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["pdb"],
            message: expect.stringContaining("mutually exclusive"),
          },
        ],
      },
    });
  },
);

cliTest(
  "managed CLI rejects repeated or empty type selections as invalid input",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-cli-types-");
    const path = join(root, "fixture.dll");
    await writeFile(path, buildManagedPeFixture());
    for (const [types, message] of [
      [["Fixture.Empty0", "Fixture.Empty0"], "must not repeat a name"],
      [[""], ">=1 characters"],
    ] as const) {
      const result = await cli.run({
        arguments: [
          "inspect-managed-members",
          path,
          ...types.flatMap((type) => ["--type", type]),
          "--json",
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        code: "VALIDATION_ERROR",
        fieldErrors: [
          expect.objectContaining({
            path: expect.stringMatching(/^type/u),
            message: expect.stringContaining(message),
          }),
        ],
      });
    }
  },
);

cliTest(
  "managed CLI refuses non-PE executables as unsupported targets",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-non-pe-");
    for (const [command, name, bytes, format] of [
      ["inspect-managed-artifact", "native.elf", elf(2, 1, 0x3e), "elf"],
      [
        "inspect-managed-members",
        "native.macho",
        thinMach(0xfeedfacf, 0x01000007),
        "mach-o",
      ],
      [
        "inspect-managed-native-boundaries",
        "native.elf",
        elf(2, 1, 0x3e),
        "elf",
      ],
    ] as const) {
      const path = join(root, name);
      await writeFile(path, bytes);
      const result = await cli.run({ arguments: [command, path, "--json"] });
      expect(result.exitCode).not.toBe(0);
      expect(result.json).toMatchObject({
        code: "unsupported_target",
        category: "unsupported_target",
        retryable: false,
        retry_class: "never",
        remediation: {
          action: expect.stringContaining(
            "Choose another operation or provider for this target.",
          ),
        },
        details: {
          operation: command.replaceAll("-", "_"),
          path,
          failure_kind: "unsupported",
          format,
          reason: `Managed static triage requires a PE target; observed ${format}.`,
        },
      });
    }
  },
);
