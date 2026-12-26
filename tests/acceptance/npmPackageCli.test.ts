import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { NPM_PACKAGE_TOOL_CONTRACTS } from "../../src/contracts/npm/npmPackageToolContracts.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { npmPackageSchema } from "../../src/domain/npm/npmPackage.js";
import {
  NPM_PACKAGE_FIXTURE_MANIFEST,
  NPM_PACKAGE_FIXTURE_MEMBERS,
  npmPackageFixture,
} from "../fixtures/npmPackage.js";
import { gzipTarFixture, type TarFixtureMember } from "../fixtures/tar.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks flags, exit codes and first contact. MCP checks advertised hints and budgeted Evidence delivery.
const completeNpmEvidenceSchema = contractNamed(
  NPM_PACKAGE_TOOL_CONTRACTS,
  "inspect_npm_package",
).outputSchema.safeExtend({ normalized_result: npmPackageSchema });

const savePackage = async (bytes: Buffer): Promise<string> => {
  const path = join(
    await createTestTempDirectory("rea-npm-cli-"),
    "demo-native-1.2.3.tgz",
  );
  await writeFile(path, bytes);
  return path;
};

cliTest(
  "lists install-time commands and outside dependencies identically through CLI and MCP",
  async ({ cli }) => {
    const bytes = npmPackageFixture();
    const path = await savePackage(bytes);
    const output = await cli.run({
      arguments: ["inspect-npm-package", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeNpmEvidenceSchema.parse(output.json);
    expect(evidence).toMatchObject({
      confidence: "observed",
      subject: { local_path: path, identity: { format: "file" } },
    });
    const { limitations: _limitations, ...report } = evidence.normalized_result;
    const manifestBytes = NPM_PACKAGE_FIXTURE_MEMBERS.filter(({ name }) =>
      name.endsWith("package.json"),
    ).reduce((total, { data }) => total + data.length, 0);
    expect(report).toEqual({
      artifact: {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
      install_scripts: [
        {
          location: ".",
          phase: "install",
          command: "node-gyp rebuild",
          source: "binding.gyp",
        },
        {
          location: ".",
          phase: "postinstall",
          command: "node install.js",
          source: "package.json",
        },
        {
          location: "node_modules/bundled",
          phase: "preinstall",
          command: "node fetch.js",
          source: "package.json",
        },
      ],
      manifest: {
        source: {
          name: "package/package.json",
          bytes: NPM_PACKAGE_FIXTURE_MANIFEST.length,
        },
        name: "@demo/native",
        version: "1.2.3",
        bundle_dependencies: ["bundled"],
        dependencies: [
          {
            group: "dependencies",
            name: "left-pad",
            spec: "^1.3.0",
            source: "registry",
          },
          {
            group: "dependencies",
            name: "helper",
            spec: "git+https://example.com/helper.git#v2",
            credentials_redacted: true,
            source: "git",
          },
          {
            group: "dependencies",
            name: "bundled",
            spec: "1.0.0",
            source: "registry",
          },
          {
            group: "optionalDependencies",
            name: "prebuilt",
            spec: "https://example.com/prebuilt.tgz",
            source: "url",
          },
        ],
      },
      contents: NPM_PACKAGE_FIXTURE_MEMBERS.map(({ name, data }) => ({
        name,
        path: name.slice("package/".length),
        bytes: data.length,
      })),
      coverage: {
        status: "complete",
        entries: 4,
        examined_manifest_bytes: manifestBytes,
        bundled_packages: 1,
        bundled_packages_read: 1,
      },
    });

    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const reply = await call("inspect_npm_package", { path });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(
      completeNpmEvidenceSchema.parse(reply.structuredContent)
        .normalized_result,
    ).toEqual(evidence.normalized_result);
  },
);

cliTest(
  "names the flag to raise when a package exceeds a budget",
  async ({ cli }) => {
    const bytes = npmPackageFixture();
    const path = await savePackage(bytes);
    const command = ["inspect-npm-package", path, "--json"];
    const entries = NPM_PACKAGE_FIXTURE_MEMBERS.length;
    const manifestBytes = NPM_PACKAGE_FIXTURE_MANIFEST.length;
    for (const [flag, value, limit] of [
      ["--max-file-bytes", 16, { parameter: "max_file_bytes" }],
      ["--max-expanded-bytes", 512, { parameter: "max_expanded_bytes" }],
      [
        "--max-entries",
        1,
        { parameter: "max_entries", required_value: entries },
      ],
      [
        "--max-manifest-bytes",
        1,
        { parameter: "max_manifest_bytes", required_value: manifestBytes },
      ],
    ] as const) {
      const refused = await cli.run({
        arguments: [...command, flag, String(value)],
      });
      expect(refused.exitCode, flag).toBe(1);
      expect(refused.json).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          limit: { ...limit, effective_value: value, applies_at: "next_call" },
        },
      });
    }
    const admitted = await cli.run({
      arguments: [
        ...command,
        "--max-file-bytes",
        String(bytes.length),
        "--max-expanded-bytes",
        String(gunzipSync(bytes).length),
        "--max-entries",
        String(entries),
        "--max-manifest-bytes",
        String(manifestBytes),
      ],
    });
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    expect(
      completeNpmEvidenceSchema.parse(admitted.json).normalized_result.coverage,
    ).toMatchObject({
      status: "partial",
      bundled_packages: 1,
      bundled_packages_read: 0,
    });
  },
);

cliTest.for([
  {
    kind: "non-tar",
    bytes: Buffer.from("not a tarball"),
    form: "unrecognized",
  },
  {
    kind: "cut-off",
    bytes: gunzipSync(npmPackageFixture()).subarray(0, 300),
    form: "truncated",
  },
])("refuses a $kind file through the public CLI", async (input, { cli }) => {
  const path = await savePackage(input.bytes);
  const refused = await cli.run({
    arguments: ["inspect-npm-package", path, "--json"],
  });
  expect(refused.exitCode, refused.stderr).toBe(1);
  expect(refused.json).toMatchObject({
    code: "unsupported_target",
    details: { operation: "inspect_npm_package", failure_kind: input.form },
  });
});

cliTest.for<{ kind: string; members: TarFixtureMember[]; suggested: boolean }>([
  {
    kind: "an npm package",
    members: [{ name: "node/package.json", data: "{}" }],
    suggested: true,
  },
  {
    kind: "another tarball",
    members: [{ name: "node/lib/package.json", data: "{}" }],
    suggested: false,
  },
])(
  "first contact suggests the npm reader for $kind: $suggested",
  async ({ members, suggested }, { cli }) => {
    const path = await savePackage(gzipTarFixture(members));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const { next_probes } = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    expect(
      next_probes.some(({ operation }) => operation === "inspect_npm_package"),
    ).toBe(suggested);
  },
);
