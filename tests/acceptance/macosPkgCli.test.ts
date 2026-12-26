import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  appleDoubleHardLinkMembers,
  appleDoubleResourceFork,
  buildComponentPackage,
  buildProductArchive,
  buildStapledTicketTrailer,
  buildXar,
  gzipCpio,
  truncatedPkgHeader,
} from "../../src/artifacts/macosPkg/MacosPkg.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { readArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks exit codes and --output-root. MCP checks the open package session.
cliTest(
  "reports a truncated package header as incomplete inventory through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-macos-pkg-cli-");
    const source = join(root, "truncated.pkg");
    const bytes = truncatedPkgHeader();
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("pkg");
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.occurrences).toMatchObject([
      {
        logical_path: ".",
        format_metadata: {
          kind: "macos-pkg",
          refusals: [
            {
              code: "truncated-header",
              path: null,
              offset: 0,
              extent: { availableBytes: bytes.length, requiredBytes: 28 },
            },
          ],
        },
      },
    ]);
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "inventories a product archive whose Distribution uses the older root",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-macos-pkg-older-root-");
    const source = join(root, "product.pkg");
    await writeFile(
      source,
      buildProductArchive({ distributionRoot: "installer-script" }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "macos-pkg",
      archive_kind: "product",
      distribution: {
        title: "REA Fixture",
        pkg_refs: [
          {
            id: "com.rea.fixture.component",
            version: "1.0.0",
            install_kbytes: 1,
          },
        ],
        choices: ["default", "component"],
        allowed_os_versions: [{ min: "13.0", max: null }],
      },
      packages: [{ identifier: "com.rea.fixture.component" }],
      refusals: [],
    });
  },
);

cliTest(
  "lists nested bundles and bundle-specific install scripts of a component package",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-macos-pkg-scripts-");
    const source = join(root, "component.pkg");
    await writeFile(
      source,
      buildXar({
        files: [
          {
            path: "PackageInfo",
            bytes: Buffer.from(`<pkg-info identifier="org.example">
  <bundle path="./App.app" id="org.example.app">
    <bundle path="./Contents/XPCServices/Helper.xpc" id="org.example.helper"/>
  </bundle>
  <scripts>
    <postinstall file="./app-postinstall" component-id="org.example.app"/>
    <postinstall file="./postinstall"/>
  </scripts>
</pkg-info>`),
          },
        ],
      }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "macos-pkg",
      archive_kind: "component",
      packages: [
        {
          identifier: "org.example",
          preinstall: null,
          postinstall: "./postinstall",
          bundles: [
            { id: "org.example.app" },
            { id: "org.example.helper", parent_index: 0 },
          ],
          install_scripts: [
            {
              kind: "postinstall",
              file: "./app-postinstall",
              component_id: "org.example.app",
            },
            { kind: "postinstall", file: "./postinstall", component_id: null },
          ],
        },
      ],
    });
  },
);

cliTest(
  "extracts macOS package hard-link aliases without AppleDouble mix-ups",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-macos-pkg-hardlinks-");
    const source = join(root, "hardlinks.pkg");
    const metadata = appleDoubleResourceFork();
    const bytes = buildXar({
      files: [
        {
          path: "Payload",
          bytes: gzipCpio(appleDoubleHardLinkMembers(metadata)),
        },
      ],
    });
    await writeFile(source, bytes);
    const output = join(root, "extracted");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--output-root",
        output,
        "--json",
      ],
    });
    const result = readArtifactExtraction(extracted);
    expect(result.output_root).toBe(output);
    expect(result.containment_verified).toBe(true);
    for (const [path, expected] of Object.entries({
      ordinary: Buffer.from("A"),
      "._ordinary": Buffer.from("A"),
      "._base": metadata,
      base: Buffer.from("C"),
      alias: Buffer.from("C"),
      "._alias": Buffer.alloc(0),
    })) {
      const contents = await readFile(join(output, "Payload", path));
      expect(contents.equals(expected), path).toBe(true);
    }
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "reports stapled notarization ticket SHA-256, magic, and offline caveat through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-macos-pkg-stapled-cli-");
    const source = join(root, "stapled.pkg");
    const component = buildComponentPackage();
    const ticket = Buffer.from("s8ch-cli-ticket-bytes");
    const bytes = Buffer.concat([component, buildStapledTicketTrailer(ticket)]);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("pkg");
    expect(graph.coverage.status).toBe("complete");
    expect(graph.limitations).toContain(
      "Stapled notarization ticket cryptographic validity and revocation are not checked against Apple online services.",
    );
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "macos-pkg",
      stapled_ticket: {
        offset: component.length + 16,
        length: ticket.length,
        sha256: createHash("sha256").update(ticket).digest("hex"),
        magic: "s8ch",
      },
    });
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "reports only a lower bound when a compressed package member outgrows its declared size and the byte allowance",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pkg-inflate-");
    const source = join(root, "understated.pkg");
    const bytes = Buffer.alloc(256 * 1024, 65);
    await writeFile(
      source,
      buildXar({
        files: [
          {
            path: "contents.bin",
            bytes,
            encoding: "application/x-gzip",
            extractedSize: 1,
          },
        ],
      }),
    );
    const inspect = (expanded_bytes: number) =>
      cli.run({
        arguments: [
          "inspect-artifact",
          source,
          "--json",
          "--artifact-limits",
          JSON.stringify({ expanded_bytes }),
        ],
      });
    const result = await inspect(1024);
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "resource_constraint",
      details: {
        boundary: "memory",
        reader_limit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: 1024,
          lower_bound: expect.any(Number),
          can_increase: true,
        },
      },
    });
    expect(result.json).not.toHaveProperty(
      "details.reader_limit.required_value",
    );
    const {
      details: {
        reader_limit: { lower_bound },
      },
    } = result.json as {
      details: { reader_limit: { lower_bound: number } };
    };
    expect(lower_bound).toBeGreaterThan(1024);
    expect(lower_bound).toBeLessThan(bytes.length);
    const mismatch = await inspect(lower_bound);
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.json).toMatchObject({
      code: "unsupported_target",
      details: {
        field: "extracted-size",
        format: "macos-pkg",
        failure_kind: "malformed",
      },
      message: expect.stringContaining(`at least ${String(lower_bound)} bytes`),
    });
  },
);
