import { artifactComparisonResultSchema } from "../../src/domain/artifactComparison.js";
import { writeFile } from "node:fs/promises";
import { arArchive } from "../../src/domain/arFormat.fixture.js";
import { join } from "node:path";
import { expect } from "vitest";

import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { tarFixture, tarHeader, tarMembers } from "../fixtures/tar.js";
import { expectCliEvidence } from "../support/cli/expectCliEvidence.js";

// distinct-adapter: CLI compares two tar files and checks the refusal's exit status. MCP checks summary, retained views and extraction in one session.
cliTest(
  "compares the stored TAR symlink destination and permissions",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-tar-link-compare-");
    const left = join(directory, "left.tar");
    const right = join(directory, "right.tar");
    const link = {
      name: "current",
      type: "2",
      linkname: "",
      mode: 0o777,
    };
    await writeFile(left, tarFixture([link]));
    const compare = async (other: string) => {
      const result = await cli.run({
        arguments: [
          "compare-artifacts",
          JSON.stringify({
            left: { kind: "path", path: left },
            right: { kind: "path", path: other },
          }),
          "--json",
        ],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      return artifactComparisonResultSchema.parse(
        expectCliEvidence(result.json).normalized_result,
      );
    };
    expect(await compare(left)).toMatchObject({
      status: "unchanged",
      changes: [],
    });
    await writeFile(right, tarFixture([{ ...link, linkname: "target-b" }]));
    expect((await compare(right)).changes).toContainEqual(
      expect.objectContaining({
        logical_path: "current",
        classification: "changed",
        dimensions: ["content"],
      }),
    );
    await writeFile(right, tarFixture([{ ...link, mode: 0o755 }]));
    expect((await compare(right)).changes).toContainEqual(
      expect.objectContaining({
        logical_path: "current",
        classification: "changed",
        dimensions: ["metadata"],
      }),
    );
  },
);

for (const member of ["PS-X EXE", "PK\u0003\u0004notes", "NES\u001a"]) {
  cliTest(
    `keeps a tar member named ${JSON.stringify(member)} through root admission and inventory`,
    async ({ cli }) => {
      const directory = await createTestTempDirectory("rea-tar-claims-");
      const source = join(directory, "package.bin");
      await writeFile(source, tarFixture([{ name: member, data: "report" }]));
      const { graph } = readArtifactInspection(
        await cli.run({ arguments: ["inspect-artifact", source, "--json"] }),
      );
      expect(graph.manifest.root_format).toBe("tar");
      expect(graph.coverage.status).toBe("complete");
      expect(graph.occurrences).toContainEqual(
        expect.objectContaining({ logical_path: member }),
      );
    },
  );
}

for (const size of [256, 512]) {
  cliTest(
    `recognizes ar with a tar marker inside a ${size}-byte member`,
    async ({ cli }) => {
      const directory = await createTestTempDirectory("rea-ar-claims-");
      const source = join(directory, "package.bin");
      const bytes = arArchive([{ name: "data.bin", data: Buffer.alloc(size) }]);
      bytes.write("ustar\0", 257, "ascii");
      await writeFile(source, bytes);
      const { graph } = readArtifactInspection(
        await cli.run({ arguments: ["inspect-artifact", source, "--json"] }),
      );
      expect(graph.manifest.root_format).toBe("ar");
      expect(graph.coverage.status).toBe("complete");
      expect(graph.occurrences).toContainEqual(
        expect.objectContaining({ logical_path: "data.bin" }),
      );
    },
  );
}

cliTest(
  "reports a truncated tar when the first name also looks like a Godot pack",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-tar-claims-");
    const source = join(directory, "package.bin");
    const header = tarHeader(
      { name: "GDPC.txt", dialect: "gnu", zeroMetadata: true },
      0,
    );
    await writeFile(source, header.subarray(0, 265));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode).not.toBe(0);
    expect(inspected.json).toMatchObject({
      details: {
        failure_kind: "truncated",
        format: "tar",
        offset: 0,
        field: "header",
        available_bytes: 265,
        required_bytes: 512,
      },
    });
  },
);

cliTest(
  "refuses a tar whose first header fails its checksum with that reason",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-tar-malformed-cli-");
    const source = join(directory, "bad.tar");
    const bytes = Buffer.concat([
      tarMembers([{ name: "a.txt", data: "a" }]),
      Buffer.alloc(512),
    ]);
    bytes[148] = 0x39;
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode).not.toBe(0);
    expect(inspected.json).toMatchObject({
      details: {
        constraint: "file_format_rejected",
        reason: "tar first header checksum does not match",
      },
    });
  },
);
