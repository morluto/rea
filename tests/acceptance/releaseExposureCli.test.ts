import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";

import { RELEASE_EXPOSURE_TOOL_CONTRACTS } from "../../src/contracts/releaseExposureToolContracts.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { pe } from "../../src/domain/binaryTarget.fixture.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
// distinct-adapter: CLI checks exit codes and gate behavior across shipped source maps and text markers. MCP checks CodeView path bytes with unknown encoding and release exposure reads without changing the artifact.

const connectLocalToolsMcp = lazyLocalToolsMcp();

const PLANTED_SOURCE = "release-exposure-planted-secret-7c2e9a";
const releaseExposureContract = RELEASE_EXPOSURE_TOOL_CONTRACTS.find(
  (contract) => contract.name === "audit_release_exposure",
);
if (releaseExposureContract === undefined)
  throw new Error("Missing release exposure contract");
const outputSchema = releaseExposureContract.outputSchema;

cliTest(
  "retains observed findings without treating lossy text as complete",
  async ({ cli }) => {
    const cases = [
      {
        bytes: Buffer.from('const x = "ok";'),
        status: "not_observed",
      },
      {
        bytes: Buffer.concat([
          Buffer.from('const x = "'),
          Buffer.from([0xff]),
          Buffer.from('";'),
        ]),
        status: "unknown",
      },
      {
        bytes: Buffer.concat([
          Buffer.from("-----BEGIN PRIVATE KEY-----\n"),
          Buffer.from([0xff]),
        ]),
        status: "exposed",
      },
    ] as const;
    for (const item of cases) {
      const root = await createTestTempDirectory("rea-release-lossy-cli-");
      const file = join(root, "app.js");
      await writeFile(file, item.bytes);
      const hash = createHash("sha256").update(item.bytes).digest("hex");
      const result = await cli.run({
        arguments: ["audit-release-exposure", root, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const evidence = outputSchema.parse(result.json);
      expect(
        evidence.normalized_result.checks.find(
          ({ id }) => id === "text.credential_markers",
        )?.status,
      ).toBe(item.status);
      expect(
        createHash("sha256")
          .update(await readFile(file))
          .digest("hex"),
      ).toBe(hash);
      expect(JSON.stringify(evidence)).not.toContain(
        "-----BEGIN PRIVATE KEY-----",
      );
    }
  },
);

cliTest("exits 3 when a shipped source map embeds sources", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-release-exposure-cli-");
  await writeFile(join(root, "app.js"), "export const value = 1;\n");
  await writeFile(
    join(root, "app.js.map"),
    JSON.stringify({
      version: 3,
      file: "app.js",
      sources: ["app.js"],
      names: [],
      mappings: "",
      sourcesContent: [`export const value = "${PLANTED_SOURCE}";\n`],
    }),
  );
  const clean = await cli.run({
    arguments: ["audit-release-exposure", root, "--json"],
  });
  expect(clean.exitCode, clean.stderr).toBe(0);
  const evidence = outputSchema.parse(clean.json);
  const report = evidence.normalized_result;
  expect(
    report.checks.find((check) => check.id === "javascript.source_map_sources"),
  ).toMatchObject({ status: "exposed", severity: "high" });
  expect(
    report.checks.find((check) => check.id === "electron.run_as_node")?.status,
  ).toBe("unknown");
  expect(report.coverage.inapplicable_checks).toEqual(
    expect.arrayContaining(["native.pdb_path", "go.build_paths"]),
  );
  expect(
    report.checks.filter(({ id }) =>
      report.coverage.inapplicable_checks.includes(id),
    ),
  ).toEqual([]);
  expect(JSON.stringify(evidence)).not.toContain(PLANTED_SOURCE);
  const gated = await cli.run({
    arguments: ["audit-release-exposure", root, "--fail_on", "high", "--json"],
  });
  expect(gated.exitCode, gated.stderr).toBe(3);
  const full = await cli.run({
    arguments: [
      "audit-release-exposure",
      root,
      "--fail-on",
      "high",
      "--json",
      "--full-output",
    ],
  });
  expect(full.exitCode, full.stderr).toBe(3);
  expect(full.json).toMatchObject({
    ok: true,
    data: { normalized_result: report },
  });
});

cliTest(
  "gates a marker in a text file outside the extension list",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-release-exposure-key-");
    await writeFile(join(root, "hello.txt"), "hello\n");
    await writeFile(
      join(root, ".env.production"),
      "-----BEGIN PRIVATE KEY-----\n",
    );
    const result = await cli.run({
      arguments: [
        "audit-release-exposure",
        root,
        "--fail_on",
        "high",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(3);
    expect(
      outputSchema
        .parse(result.json)
        .normalized_result.checks.find(
          (check) => check.id === "text.credential_markers",
        ),
    ).toMatchObject({
      status: "exposed",
      locations: [
        { kind: "artifact-path", path: join(root, ".env.production") },
      ],
    });
  },
);

cliTest(
  "keeps a clean directory at exit 0 when the gate is high",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-release-exposure-clean-");
    await writeFile(join(root, "hello.txt"), "hello\n");
    const result = await cli.run({
      arguments: [
        "audit-release-exposure",
        root,
        "--fail_on",
        "high",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = outputSchema.parse(result.json).normalized_result;
    expect(report.summary.no_exposure_observed_in_assessed_checks).toBe(true);
    expect(report.summary.by_status.not_assessed).toBe(1);
    expect(report.checks.map(({ id }) => id)).toContain("android.manifest");
  },
);

cliTest(
  "omits checks that cannot apply to a single PE through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-release-exposure-pe-");
    const image = join(root, "app.exe");
    await writeFile(
      image,
      pe(0x8664, 64, 2, false, { pdbPath: Buffer.from("C:\\b\\app.pdb") }),
    );
    const result = await cli.run({
      arguments: ["audit-release-exposure", image, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = outputSchema.parse(result.json);
    const report = evidence.normalized_result;
    expect(report.target).toMatchObject({ kind: "executable", format: "pe" });
    expect(report.coverage.inapplicable_checks).toEqual(
      expect.arrayContaining([
        "electron.run_as_node",
        "electron.asar_integrity",
        "electron.only_load_from_asar",
        "electron.node_cli_inspect",
        "macho.hardened_runtime",
        "android.manifest",
      ]),
    );
    const reported = report.checks.map(({ id }) => id);
    expect(reported).toContain("native.pdb_path");
    expect(reported).toContain("native.hardening");
    expect(
      reported.filter((id) => report.coverage.inapplicable_checks.includes(id)),
    ).toEqual([]);
    expect(report.checks.map(({ next_probe }) => next_probe)).not.toContain(
      "inspect_electron_fuses",
    );
    expect(report.checks.map(({ next_probe }) => next_probe)).not.toContain(
      "inspect_signature",
    );
    const { call } = await connectLocalToolsMcp();
    const response = await call("audit_release_exposure", { path: image });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expectCliMcpEvidenceParity(evidence, response.structuredContent, image);
  },
);

cliTest(
  "names max_file_bytes and its range when a selected file exceeds it",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-release-exposure-budget-");
    const path = join(root, "blob.bin");
    await writeFile(path, Buffer.alloc(128, 1));
    const command = ["audit-release-exposure", path, "--json"];
    const refused = await cli.run({
      arguments: [...command, "--max-file-bytes", "64"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          effective_value: 64,
          unit: "bytes",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          default_value: 256 * 1024 * 1024,
          applies_at: "next_call",
        },
      },
    });
    const admitted = await cli.run({
      arguments: [...command, "--max-file-bytes", "128"],
    });
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    expect(outputSchema.parse(admitted.json).parameters).toMatchObject({
      max_file_bytes: 128,
    });
  },
);
