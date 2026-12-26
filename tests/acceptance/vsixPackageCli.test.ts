import { vsixPackageSchema } from "../../src/domain/vsix/vsixPackage.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { VSIX_PACKAGE_TOOL_CONTRACTS } from "../../src/contracts/vsix/vsixPackageToolContracts.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import {
  vsixPackageFixture,
  vsixPackageMalformedManifestFixture,
} from "../../src/vsix/VsixPackage.fixture.js";
import {
  CPU,
  fatImage,
  machoImage,
} from "../../src/artifacts/apple/MachoImage.fixture.js";
import { javaClassFile } from "../fixtures/javaClassFile.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
// distinct-adapter: CLI checks web extension host entry point, extension identity/activation, malformed manifest limitations and CLI/MCP budget parity. MCP checks default summary framing, manifest description bounds, absolute path validation and Zstandard refusal facts.

const vsixContract = contractNamed(
  VSIX_PACKAGE_TOOL_CONTRACTS,
  "inspect_vsix_package",
);
const completeVsixEvidenceSchema = vsixContract.outputSchema.safeExtend({
  normalized_result: vsixPackageSchema,
});

cliTest(
  "reports the exact VS Code web extension host entry point",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-browser-entry-");
    const path = join(root, "web.vsix");
    for (const { browser, members, expected, present } of [
      {
        browser: "web",
        members: ["web", "web.js"],
        expected: "web.js",
        present: true,
      },
      { browser: "web", members: ["web"], expected: "web", present: false },
      {
        browser: "web.mjs",
        members: ["web.mjs.js"],
        expected: "web.mjs",
        present: false,
      },
      {
        browser: "web.mjs",
        members: ["web.mjs"],
        expected: "web.mjs",
        present: true,
      },
    ]) {
      await writeFile(
        path,
        await vsixPackageFixture({
          packageJson: JSON.stringify({
            name: "hello",
            publisher: "demo",
            version: "1.2.3",
            browser: `./out/${browser}`,
          }),
          extraMembers: Object.fromEntries(
            members.map((member) => [
              `extension/out/${member}`,
              "/* fixture */",
            ]),
          ),
        }),
      );
      const result = await cli.run({
        arguments: ["inspect-vsix-package", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const evidence = completeVsixEvidenceSchema.parse(
        parseEvidence(result.json),
      );
      expect(evidence.normalized_result.entry_points.browser).toEqual({
        path: `extension/out/${expected}`,
        present,
      });
    }
  },
);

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

cliTest(
  "distinguishes JVM bytecode from universal Mach-O evidence in VSIX members",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-mach-o-");
    const path = join(root, "helpers.vsix");
    const slices = [CPU.arm64, CPU.x86_64].map((cpu) => ({
      cpu,
      bytes: machoImage({ cpu }),
    }));
    await writeFile(
      path,
      await vsixPackageFixture({
        extraBinaryMembers: {
          "extension/Hello.class": javaClassFile(),
          "extension/universal.node": fatImage(slices),
          "extension/wide.node": fatImage(slices, true),
          "extension/swapped.node": fatImage(slices, true, true),
        },
        binaryMemberModes: { "extension/Hello.class": 0o100755 },
      }),
    );
    const result = await cli.run({
      arguments: ["inspect-vsix-package", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = completeVsixEvidenceSchema.parse(
      result.json,
    ).normalized_result;
    expect(
      Object.fromEntries(
        report.interesting_members.map((member) => [
          member.path,
          member.classification,
        ]),
      ),
    ).toEqual({
      "extension/Hello.class": "inferred",
      "extension/universal.node": "observed",
      "extension/wide.node": "observed",
      "extension/swapped.node": "observed",
    });
  },
);

cliTest(
  "matches CLI and MCP observations for the same .vsix",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-cli-mcp-");
    const path = join(root, "demo.hello.vsix");
    await writeFile(path, await vsixPackageFixture());
    const output = await cli.run({
      arguments: ["inspect-vsix-package", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const report = completeVsixEvidenceSchema.parse(
      output.json,
    ).normalized_result;
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const reply = await call("inspect_vsix_package", { path });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(
      completeVsixEvidenceSchema.parse(reply.structuredContent)
        .normalized_result,
    ).toEqual(report);
  },
);

cliTest.for([
  {
    kind: "non-ZIP",
    bytes: Buffer.from("not a zip"),
    reason: "not a ZIP",
    failureKind: "unrecognized",
  },
  {
    kind: "ZIP with no central directory",
    bytes: Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(26),
    ]),
    reason: "ZIP archive is malformed",
    failureKind: "malformed",
  },
])("refuses a $kind file through the public CLI", async (input, { cli }) => {
  const root = await createTestTempDirectory("rea-vsix-cli-invalid-");
  const path = join(root, "not-an-extension.vsix");
  await writeFile(path, input.bytes);
  const result = await cli.run({
    arguments: ["inspect-vsix-package", path, "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.json).toMatchObject({
    code: "unsupported_target",
    category: "unsupported_target",
    details: {
      operation: "inspect_vsix_package",
      failure_kind: input.failureKind,
      reason: expect.stringContaining(input.reason),
    },
  });
});

cliTest(
  "returns inventory with limitations for a malformed vsixmanifest",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-cli-malformed-");
    const path = join(root, "broken.vsix");
    await writeFile(path, await vsixPackageMalformedManifestFixture());
    const result = await cli.run({
      arguments: ["inspect-vsix-package", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeVsixEvidenceSchema.parse(result.json);
    expect(evidence.normalized_result.vsix_identity).toBeNull();
    expect(evidence.normalized_result.package_identity?.name).toBe("hello");
    expect(evidence.normalized_result.limitations).toEqual(
      expect.arrayContaining([expect.stringContaining("not well-formed XML")]),
    );
  },
);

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
  "preserves selected budgets through CLI, MCP and retained views",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-provenance-");
    const path = join(root, "pkg.vsix");
    await writeFile(path, await vsixPackageFixture());
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const maximum of [undefined, 67108864, 8192]) {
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
        toolContract("get_evidence_bundle").outputSchema.parse(
          retained.structuredContent,
        ).result,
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
  "accepts three manifests within max-manifest-bytes through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-vsix-three-manifests-");
    const path = join(root, "dir-main.vsix");
    const vsixmanifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Id="demo.hello" Version="1.2.3" Publisher="demo" />
    <DisplayName>Hello Demo</DisplayName>
    <Description xml:space="preserve">${"x".repeat(350)}</Description>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" />
  </Assets>
</PackageManifest>
`;
    const packageJson = JSON.stringify({
      name: "hello",
      publisher: "demo",
      version: "1.2.3",
      engines: { vscode: "^1.74.0" },
      main: "./out",
      description: "p".repeat(780),
    });
    const outPackageJson = JSON.stringify({
      main: "./start.js",
      padding: "q".repeat(860),
    });
    await writeFile(
      path,
      await vsixPackageFixture({
        vsixmanifest,
        packageJson,
        includeMain: false,
        extraMembers: {
          "extension/out/package.json": outPackageJson,
          "extension/out/start.js": "exports.activate = () => {};",
        },
      }),
    );
    const output = await cli.run({
      arguments: [
        "inspect-vsix-package",
        path,
        "--json",
        "--max-manifest-bytes",
        "1024",
      ],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const cliReport = completeVsixEvidenceSchema.parse(
      output.json,
    ).normalized_result;
    expect(cliReport.entry_points.main).toEqual({
      path: "extension/out/start.js",
      present: true,
    });
    expect(cliReport.coverage.examined_manifest_bytes).toBeGreaterThan(2048);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const reply = await call("inspect_vsix_package", {
      path,
      max_manifest_bytes: 1024,
    });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const mcpReport = completeVsixEvidenceSchema.parse(
      reply.structuredContent,
    ).normalized_result;
    expect(mcpReport.entry_points.main).toEqual({
      path: "extension/out/start.js",
      present: true,
    });
    expect(mcpReport.coverage.examined_manifest_bytes).toBeGreaterThan(2048);
    expect(mcpReport).toEqual(cliReport);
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
