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
          refusals: [{ code: "truncated-header" }],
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
