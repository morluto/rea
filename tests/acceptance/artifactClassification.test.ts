import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import {
  CPU,
  fatImage,
  machoImage,
} from "../../src/artifacts/apple/MachoImage.fixture.js";
import {
  JVM_CLASS_IDENTITY_LIMIT_REASON,
  MAX_JVM_CLASS_IDENTITY_BYTES,
} from "../../src/domain/java/jvmClassFile.js";
import { artifactOccurrenceAt } from "../fixtures/artifactEvidence.js";
import {
  javaClassFile,
  javaClassFileWithSize,
} from "../fixtures/javaClassFile.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { callOk } from "../support/mcp/toolResult.js";
import {
  parseArtifactInspectionEvidence,
  parseArtifactInventorySubstep,
} from "../support/parseArtifactInspectionEvidence.js";

const sharedMcp = lazyLocalToolsMcp();

cliTest(
  "reports the class identity limit separately from verified member hashes through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-class-limit-");
    const path = join(root, "limits.jar");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    const bytes = javaClassFileWithSize(MAX_JVM_CLASS_IDENTITY_BYTES + 1);
    const digests = new Map<string, string>();
    for (const name of ["renamed.bin", "preview.class"]) {
      if (name === "preview.class") bytes.writeUInt16BE(0xffff, 4);
      digests.set(name, createHash("sha256").update(bytes).digest("hex"));
      await writer.add(name, new Uint8ArrayReader(bytes));
    }
    await writer.add("small.class", new Uint8ArrayReader(javaClassFile()));
    await writeFile(path, await writer.close());

    const { graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
    );
    const { call } = await sharedMcp();
    const mcp = await callOk(call, "inspect_artifact", { path });
    expect(
      parseArtifactInventorySubstep(
        parseArtifactInspectionEvidence(mcp.structuredContent),
      ),
    ).toEqual(graph);
    expect(graph.coverage.status).toBe("complete");
    for (const [name, sha256] of digests) {
      const occurrence = artifactOccurrenceAt(graph, name);
      expect(occurrence, name).toMatchObject({
        artifact_format: "unknown",
        hash_status: "verified",
        limitations: [expect.stringContaining(JVM_CLASS_IDENTITY_LIMIT_REASON)],
      });
      expect(graph.nodes).toContainEqual(
        expect.objectContaining({
          artifact_id: occurrence.artifact_id,
          format: "unknown",
          architecture: null,
          size: bytes.length,
          sha256,
        }),
      );
    }
    expect(artifactOccurrenceAt(graph, "small.class")).toMatchObject({
      artifact_format: "jvm-class",
      hash_status: "verified",
      limitations: [],
    });
  },
);

cliTest.for(["jar", "zip"])(
  "distinguishes JVM classes from universal Mach-O files in %s inventory",
  async (extension, { cli }) => {
    const root = await createTestTempDirectory("rea-class-inventory-");
    const { call } = await sharedMcp();
    const large = javaClassFile(32_768, true);
    const classes = [
      ["Hello.class", javaClassFile()],
      ["pkg/Big.class", large],
      ["renamed.bin", javaClassFile(9_000)],
    ] as const;
    const nativeEntries: [string, Uint8Array][] = [];
    for (const wide of [false, true]) {
      for (const littleEndian of [false, true]) {
        nativeEntries.push([
          `fat${wide ? 64 : 32}-${littleEndian ? "le" : "be"}`,
          fatImage(
            [{ cpu: CPU.arm64, bytes: machoImage({ cpu: CPU.arm64 }) }],
            wide,
            littleEndian,
          ),
        ]);
      }
    }

    const scenarios = extension === "jar" ? [false, true] : [true];
    for (const includeNative of scenarios) {
      const path = join(
        root,
        `${includeNative ? "mixed" : "classes"}.${extension}`,
      );
      const selectedClasses = includeNative ? classes : classes.slice(0, 2);
      const writer = new ZipWriter(new Uint8ArrayWriter());
      if (!includeNative)
        await writer.add(
          "META-INF/MANIFEST.MF",
          new Uint8ArrayReader(Buffer.from("Manifest-Version: 1.0\n\n")),
        );
      for (const [name, bytes] of [
        ...selectedClasses,
        ...(includeNative ? nativeEntries : []),
      ])
        await writer.add(name, new Uint8ArrayReader(bytes));
      await writer.add("cut.bin", new Uint8ArrayReader(large.subarray(0, -1)));
      await writeFile(path, await writer.close());

      const reply = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      const { graph: inventory } = readArtifactInspection(reply);
      const mcp = await callOk(call, "inspect_artifact", { path });
      expect(
        parseArtifactInventorySubstep(
          parseArtifactInspectionEvidence(mcp.structuredContent),
        ),
      ).toEqual(inventory);
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "cut.bin",
          artifact_format: "unknown",
        }),
      );
      expect(
        inventory.occurrences
          .filter(({ logical_path }) => logical_path.endsWith(".class"))
          .map(({ logical_path }) => logical_path),
      ).toEqual(["Hello.class", "pkg/Big.class"]);
      if (includeNative) {
        for (const [name] of nativeEntries) {
          expect(inventory.occurrences).toContainEqual(
            expect.objectContaining({
              logical_path: name,
              artifact_kind: "executable",
              artifact_format: "mach-o-universal",
              limitations: [],
            }),
          );
        }
      }
      for (const [name, bytes] of selectedClasses) {
        const occurrence = inventory.occurrences.find(
          (item) => item.logical_path === name,
        );
        expect(occurrence, name).toMatchObject({
          artifact_kind: "resource",
          artifact_format: "jvm-class",
        });
        const node = inventory.nodes.find(
          (item) => item.artifact_id === occurrence?.artifact_id,
        );
        expect(node, name).toMatchObject({
          format: "jvm-class",
          architecture: null,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      }
    }
  },
);
