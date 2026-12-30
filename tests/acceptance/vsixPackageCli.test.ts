import { vsixPackageSchema } from "../../src/domain/vsix/vsixPackage.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { VSIX_PACKAGE_TOOL_CONTRACTS } from "../../src/contracts/vsix/vsixPackageToolContracts.js";
import { SESSION_TOOL_CONTRACTS } from "../../src/contracts/sessionToolContracts.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { vsixPackageFixture } from "../../src/vsix/VsixPackage.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
// distinct-adapter: CLI checks extension identity/activation and CLI/MCP budget parity. MCP checks default summary framing, manifest description bounds, absolute path validation and Zstandard refusal facts.

const vsixContract = contractNamed(
  VSIX_PACKAGE_TOOL_CONTRACTS,
  "inspect_vsix_package",
);
const completeVsixEvidenceSchema = vsixContract.outputSchema.safeExtend({
  normalized_result: vsixPackageSchema,
});

cliTest(
  "reports VS Code extension identity and activation through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-cli-");
    const path = join(root, "demo.hello-1.2.3.vsix");
    await writeFile(path, await vsixPackageFixture({ includeSignature: true }));
    const result = await cli.run({
      arguments: ["inspect-vsix-package", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeVsixEvidenceSchema.parse(result.json);
    expect(evidence).toMatchObject({
      confidence: "observed",
      subject: { local_path: path, identity: { format: "file" } },
    });
    expect(evidence.normalized_result.vsix_identity).toEqual({
      id: "demo.hello",
      version: "1.2.3",
      publisher: "demo",
      target_platform: "win32-x64",
      display_name: "Hello Demo",
      description: "A tiny fixture extension.",
    });
    expect(evidence.normalized_result.package_identity).toEqual({
      name: "hello",
      publisher: "demo",
      version: "1.2.3",
    });
    expect(
      evidence.normalized_result.activation_events.some(
        (event) => event.event === "*" && event.eager,
      ),
    ).toBe(true);
    expect(evidence.normalized_result.signatures).toEqual({
      p7s: true,
      manifest: true,
    });
    expect(evidence.normalized_result.coverage.status).toBe("complete");
  },
);

cliTest("refuses a non-ZIP file through the public CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-vsix-cli-invalid-");
  const path = join(root, "not-an-extension.vsix");
  await writeFile(path, "not a zip");
  const result = await cli.run({
    arguments: ["inspect-vsix-package", path, "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.json).toMatchObject({
    code: "unsupported_target",
    category: "unsupported_target",
    details: {
      operation: "inspect_vsix_package",
      failure_kind: "unrecognized",
      reason: expect.stringContaining("not a ZIP"),
    },
  });
});

cliTest(
  "uses the selected VSIX structure budget for refusal and retry in both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-structure-");
    const path = join(root, "pkg.vsix");
    await writeFile(
      path,
      await vsixPackageFixture({
        vsixmanifest: "<PackageManifest><Metadata/><Assets/></PackageManifest>",
        packageJson: '{"name":"hello","publisher":"demo","version":"1.0.0"}',
      }),
    );
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const [boundary, count] of [
      ["xml_nodes", 3],
      ["json_values", 7],
    ] as const) {
      const parameter = `max_${boundary}`;
      const flag = `--${parameter.replaceAll("_", "-")}`;
      const run = (maximum: number) =>
        cli.run({
          arguments: [
            "inspect-vsix-package",
            path,
            flag,
            String(maximum),
            "--json",
          ],
        });
      const failed = await run(1);
      expect(failed.exitCode).toBe(1);
      const refusal = {
        code: "resource_constraint",
        details: {
          reported_limits: { boundary, maximum: 1, lower_bound: 2 },
          limit: {
            control_kind: "parameter",
            parameter,
            effective_value: 1,
            minimum: 1,
            default_value: 1_048_576,
            unit: "count",
            applies_at: "next_call",
          },
        },
      };
      expect(failed.json).toMatchObject(refusal);
      expect(failed.json).toMatchObject({
        details: { limit: { cli_flag: flag } },
      });
      const error = parseMcpToolError(
        await call("inspect_vsix_package", { path, [parameter]: 1 }),
      ).error;
      expect(error).toMatchObject(refusal);
      expect(error).not.toHaveProperty("details.limit.cli_flag");
      for (const failure of [failed.json, error]) {
        expect(failure).not.toHaveProperty("details.limit.required_value");
        expect(failure).not.toHaveProperty("details.reported_limits.required");
      }
      const retried = await run(count);
      expect(retried.exitCode, retried.stderr).toBe(0);
      const input = { path, [parameter]: count };
      const reply = await call("inspect_vsix_package", input);
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      const evidence = completeVsixEvidenceSchema.parse(retried.json);
      const mcp = completeVsixEvidenceSchema.parse(reply.structuredContent);
      expect(evidence.parameters).toEqual(input);
      expect(mcp.parameters).toEqual(input);
      expect(mcp.normalized_result).toEqual(evidence.normalized_result);
      expect(evidence.normalized_result.package_identity?.name).toBe("hello");
    }
  },
);

cliTest(
  "reports and applies the VSIX manifest budget through the CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-manifest-budget-");
    const path = join(root, "pkg.vsix");
    await writeFile(path, await vsixPackageFixture());
    const run = (maximum: number) =>
      cli.run({
        arguments: [
          "inspect-vsix-package",
          path,
          "--max-manifest-bytes",
          String(maximum),
          "--json",
        ],
      });
    const refused = await run(64);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: { boundary: "max_manifest_bytes", maximum: 64 },
        limit: {
          parameter: "max_manifest_bytes",
          cli_flag: "--max-manifest-bytes",
          effective_value: 64,
        },
      },
    });
    const retried = await run(4096);
    expect(retried.exitCode, retried.stderr).toBe(0);
    expect(completeVsixEvidenceSchema.parse(retried.json).parameters).toEqual({
      path,
      max_manifest_bytes: 4096,
    });
  },
);

cliTest(
  "preserves selected budgets through CLI, MCP and retained views",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-provenance-");
    const path = join(root, "pkg.vsix");
    await writeFile(path, await vsixPackageFixture());
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const maximum of [undefined, 8192]) {
      const input = {
        path,
        ...(maximum === undefined ? {} : { max_file_bytes: maximum }),
      };
      const output = await cli.run({
        arguments: [
          "inspect-vsix-package",
          "./pkg.vsix",
          "--json",
          ...(maximum === undefined
            ? []
            : ["--max-file-bytes", String(maximum)]),
        ],
        cwd: root,
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const cliEvidence = completeVsixEvidenceSchema.parse(output.json);
      expect(cliEvidence.caller_input_path).toBe("./pkg.vsix");
      expect(cliEvidence.parameters).toEqual(input);
      const reply = await call("inspect_vsix_package", input);
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      const evidence = completeVsixEvidenceSchema.parse(
        reply.structuredContent,
      );
      expect(evidence.parameters).toEqual(input);
      expect(evidence.normalized_result).toEqual(cliEvidence.normalized_result);
      const view = await call("inspect_analysis_view", {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: { kind: "summary" },
      });
      expect(view.isError, JSON.stringify(view)).not.toBe(true);
      expect(JSON.stringify(view.structuredContent)).toContain("demo.hello");
      const retained = await call("get_evidence_bundle", {
        detail: "complete",
      });
      expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
      const bundle = parseEvidenceBundle(
        contractNamed(
          SESSION_TOOL_CONTRACTS,
          "get_evidence_bundle",
        ).outputSchema.parse(retained.structuredContent).result,
      );
      expect(
        bundle.records.find(
          (record) => record.evidence_id === evidence.evidence_id,
        ),
      ).toEqual(evidence);
    }
  },
);

cliTest(
  "points first-contact inspection of a .vsix to the VSIX reader",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-first-contact-");
    const path = join(root, "demo.hello.vsix");
    await writeFile(path, await vsixPackageFixture());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    expect(inspection.next_probes.map((probe) => probe.operation)).toContain(
      "inspect_vsix_package",
    );
  },
);
