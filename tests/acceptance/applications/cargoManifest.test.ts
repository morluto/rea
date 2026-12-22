import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { cliTest } from "../../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { cargoManifestSchema } from "../../../src/domain/cargoManifest/cargoManifest.js";

const fixture = new URL(
  "../../fixtures/cargo/workspace-member.toml",
  import.meta.url,
);

cliTest(
  "inventories Cargo manifest declarations through MCP without resolving or building",
  async () => {
    const root = await createTestTempDirectory("rea-public-cargo-manifest-");
    const path = join(root, "Cargo.toml");
    const text = await readFile(fixture, "utf8");
    await writeFile(path, text);
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application,session",
    });

    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    const report = cargoManifestSchema.parse(evidence.normalized_result);

    expect(report.artifact).toMatchObject({ path, bytes: text.length });
    expect(report.packages).toMatchObject([
      { name: "rea-fixture-app", version: "0.3.1", edition: "2021" },
    ]);
    expect(report.workspace).toMatchObject({
      members: ["crates/*"],
      resolver: "2",
    });

    const byPointer = new Map(
      report.dependencies.map((dependency, index) => [
        dependency.source_pointer,
        index,
      ]),
    );
    const dependency = (pointer: string) =>
      report.dependencies[byPointer.get(pointer) ?? -1];

    expect(dependency("/dependencies/serde")).toMatchObject({
      source: "workspace",
      requirement: null,
    });
    expect(dependency("/dependencies/anyhow")).toMatchObject({
      source: "registry",
      requirement: "1",
    });
    expect(dependency("/dependencies/local-helper")).toMatchObject({
      source: "path",
      source_detail: "../local-helper",
    });
    expect(dependency("/dependencies/pinned-tool")).toMatchObject({
      source: "git",
      source_detail: "https://example.invalid/pinned-tool rev=abc123",
    });
    expect(dependency("/dependencies/json")).toMatchObject({
      name: "serde_json",
      alias: "json",
      optional: true,
    });
    expect(
      dependency("/target/cfg(windows)/dependencies/windows-sys"),
    ).toMatchObject({ target: "cfg(windows)", default_features: false });

    expect(report.summary).toMatchObject({
      packages: 1,
      dependencies: 7,
      workspace_dependencies: 1,
      inherited_dependencies: 1,
      git_dependencies: 1,
      path_dependencies: 1,
      target_dependencies: 1,
      diagnostics: 0,
    });
    expect(report.source_coverage).toMatchObject({
      status: "complete-within-scope",
      lockfile: "not-read",
      resolution: "not-attempted",
      workspace_member_manifests: "not-read",
      build_scripts: "not-executed",
    });
  },
);

cliTest(
  "reports the alternate registry of a dependency in a packaged manifest",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-packaged-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]
edition = "2021"
name = "demo"
version = "0.1.0"

[dependencies.helper]
version = "1"
registry-index = "https://example.test/index"
`,
    );
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application,session",
    });
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toMatchObject([
      {
        name: "helper",
        source: "registry",
        registry: "https://example.test/index",
      },
    ]);
    expect(report.diagnostics).toEqual([]);
  },
);

cliTest(
  "reports optional workspace dependencies without rejecting member opt-ins",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-optional-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[workspace.dependencies]
serde = { version = "1", optional = true }
regex = { version = "1", optional = false }

[package]
name = "demo"
version = "1.0.0"
edition = "2021"

[dependencies]
serde = { workspace = true, optional = true }
`,
    );
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application,session",
    });
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_pointer: "/workspace/dependencies/serde",
          optional: true,
        }),
        expect.objectContaining({
          source_pointer: "/dependencies/serde",
          source: "workspace",
          optional: true,
        }),
      ]),
    );
    expect(report.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/workspace/dependencies/serde",
        message: expect.stringContaining("optional"),
      },
    ]);
    expect(report.source_coverage.status).toBe("partial");
  },
);

cliTest(
  "preserves legacy Cargo default-feature declarations in MCP Evidence",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-legacy-features-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]\nname = "demo"\nedition = "2021"\n[dependencies]\nserde = { version = "1", default_features = false }\n`,
    );
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application,session",
    });
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "serde",
          default_features: false,
          source_pointer: "/dependencies/serde",
        }),
      ]),
    );
    expect(report.diagnostics).toEqual([]);
    await writeFile(
      path,
      `[package]\nname = "demo"\nedition.workspace = true\n[dependencies]\nserde = { version = "1", default-features = false, default_features = true }\n`,
    );
    const inherited = await call("inspect_cargo_manifest", { path });
    expect(inherited.isError, JSON.stringify(inherited.content)).not.toBe(true);
    const inheritedReport = cargoManifestSchema.parse(
      parseEvidence(inherited.structuredContent).normalized_result,
    );
    expect(inheritedReport.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "serde", default_features: false }),
      ]),
    );
  },
);

cliTest(
  "reports legacy dependency table names only where the Cargo edition disallows them",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-legacy-table-");
    const path = join(root, "Cargo.toml");
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application,session",
    });
    for (const edition of ["2024", "2021"]) {
      await writeFile(
        path,
        `[package]
name = "demo"
version = "1.0.0"
edition = "${edition}"

[dev_dependencies]
scope = "1"

[target.'cfg(unix)'.build_dependencies]
tool = "1"

[build-dependencies]
helper = "1"
`,
      );
      const response = await call("inspect_cargo_manifest", { path });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const report = cargoManifestSchema.parse(
        parseEvidence(response.structuredContent).normalized_result,
      );
      expect(
        report.dependencies.map(({ source_pointer }) => source_pointer),
      ).toEqual([
        "/dev_dependencies/scope",
        "/build-dependencies/helper",
        "/target/cfg(unix)/build_dependencies/tool",
      ]);
      expect(
        report.diagnostics.map(({ code, source_pointer }) => [
          code,
          source_pointer,
        ]),
      ).toEqual(
        edition === "2024"
          ? [
              ["invalid-dependency-table", "/dev_dependencies"],
              [
                "invalid-dependency-table",
                "/target/cfg(unix)/build_dependencies",
              ],
            ]
          : [],
      );
      expect(report.source_coverage.status).toBe(
        edition === "2024" ? "partial" : "complete-within-scope",
      );
    }
  },
);

cliTest(
  "reports a malformed Cargo manifest as a typed target failure",
  async () => {
    const root = await createTestTempDirectory("rea-malformed-cargo-manifest-");
    const path = join(root, "Cargo.toml");
    await writeFile(path, '[package\nname = "broken"\n');
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application",
    });
    const response = await call("inspect_cargo_manifest", { path });
    const failure = parseMcpToolError(response);
    expect(failure.error).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retryable: false,
      details: {
        failure_kind: "malformed",
        format: "cargo-manifest",
      },
    });
    expect(failure.error.details?.partial_observation).toMatchObject({
      kind: "file-snapshot-hash",
      path,
    });
  },
);
