import { fileSubjectDisplay } from "../../fixtures/evidenceSubject.js";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";
import { createSingleEntryZip } from "../../fixtures/zipNames.js";
import { machoImage } from "../../../src/artifacts/apple/MachoImage.fixture.js";

import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../../../src/domain/artifactGraph.js";
import { artifactIdForContent } from "../../../src/domain/artifactIdentity.js";
import { createEvidence, type Evidence } from "../../../src/domain/evidence.js";

import {
  compareArtifactInventories as compare,
  observeArtifact as inspect,
} from "../../fixtures/artifactComparison.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

const plist = (message: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>message</key><string>${message}</string></dict></plist>\n`;

const expectIntegrityMismatch = async (left: Evidence, right: Evidence) =>
  expect(compare(left, right)).rejects.toMatchObject({
    _tag: "EvidenceIntegrityError",
  });

const assertCoverageControls = async ({
  left,
  right,
  inventory,
}: {
  left: Evidence;
  right: Evidence;
  inventory: ArtifactInventoryResult;
}) => {
  const derive = (result: unknown) =>
    createEvidence(
      {
        path: right.subject?.local_path ?? "",
        sha256: inventory.manifest.root_sha256,
        format: "plist",
      },
      right.provider,
      {
        operation: "inventory_artifact",
        parameters: {},
        result: result,
        confidence: "derived",
        authority: "shipped-artifact",
      },
    );
  const partial = await compare(left, derive({ ...inventory, nodes: [] }));
  expect(partial).toMatchObject({
    status: "truncated",
    summary: { unchanged: 0, unknown: 1 },
  });
  const reworded = await compare(
    left,
    derive({
      ...inventory,
      coverage: { scope: "root", status: "complete" },
      limitations: ["Root bytes observed; no container children are modeled."],
    }),
  );
  expect(reworded).toMatchObject({
    status: "unchanged",
    summary: { unchanged: 1, unknown: 0 },
    limitations: expect.arrayContaining([
      "Right: Root bytes observed; no container children are modeled.",
    ]),
  });
  const gap = await compare(
    left,
    derive({
      ...inventory,
      coverage: { scope: "root", status: "unknown" },
      limitations: [],
    }),
  );
  expect(gap).toMatchObject({
    status: "unknown",
    summary: { unchanged: 0, unknown: 1 },
  });
  const differentScope = await compare(
    left,
    derive({
      ...inventory,
      coverage: { scope: "container-entries", status: "complete" },
    }),
  );
  expect(differentScope).toMatchObject({
    status: "unknown",
    limitations: expect.arrayContaining(["Artifact inventory scopes differ."]),
  });

  const { coverage: _coverage, ...withoutCoverage } = inventory;
  expect(() => artifactInventoryResultSchema.parse(withoutCoverage)).toThrow(
    expect.objectContaining({
      issues: [
        expect.objectContaining({ code: "invalid_type", path: ["coverage"] }),
      ],
    }),
  );
  expect(() =>
    artifactInventoryResultSchema.parse({
      ...inventory,
      coverage_status: "complete",
    }),
  ).toThrow(
    expect.objectContaining({
      issues: [
        expect.objectContaining({
          code: "unrecognized_keys",
          keys: ["coverage_status"],
        }),
      ],
    }),
  );
};

const assertMalformedImportsRejected = async (
  left: Evidence,
  right: Evidence,
  inventory: ArtifactInventoryResult,
) => {
  const sha256 = "f".repeat(64);
  const oversized = createEvidence(
    {
      path: fileSubjectDisplay(right.subject).local_path,
      sha256: inventory.manifest.root_sha256,
      format: inventory.manifest.root_format,
    },
    right.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: {
        ...inventory,
        nodes: [
          ...inventory.nodes,
          {
            ...inventory.nodes[0]!,
            sha256,
            artifact_id: artifactIdForContent(sha256),
          },
        ],
      },
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  await expectIntegrityMismatch(left, oversized);
  for (const result of [
    ...[
      { occurrence_id: `occ_${"f".repeat(64)}` },
      { artifact_id: null },
      { artifact_format: "unknown" },
      { entry_kind: "directory" },
      { parent_occurrence_id: `occ_${"f".repeat(64)}` },
    ].map((patch) => ({
      ...inventory,
      nodes: [],
      occurrences: inventory.occurrences.map((occurrence) => ({
        ...occurrence,
        ...patch,
      })),
    })),
    {
      ...inventory,
      nodes: [],
      manifest: {
        ...inventory.manifest,
        manifest_id: `agm_${"f".repeat(64)}`,
      },
    },
    {
      ...inventory,
      nodes: [],
      manifest: {
        ...inventory.manifest,
        root_artifact_id: artifactIdForContent(sha256),
      },
    },
  ]) {
    const malformed = createEvidence(
      {
        path: fileSubjectDisplay(right.subject).local_path,
        sha256: inventory.manifest.root_sha256,
        format: inventory.manifest.root_format,
      },
      right.provider,
      {
        operation: "inventory_artifact",
        parameters: {},
        result,
        confidence: "derived",
        authority: "shipped-artifact",
      },
    );
    await expectIntegrityMismatch(left, malformed);
  }
};

it("validates supplied edge commitments on imported partial inventories", async () => {
  const root = await createTestTempDirectory("rea-partial-edge-");
  const path = join(root, "input.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("abc"));
  await writer.add("b.txt", new TextReader("def"));
  await writeFile(path, await writer.close());
  const source = await inspect(path);
  const inventory = artifactInventoryResultSchema.parse(
    source.normalized_result,
  );
  const edge = inventory.edges[0]!;
  const occurrence = inventory.occurrences.find(
    (item) => item.occurrence_id === edge.occurrence_id,
  )!;
  const omittedNode = inventory.nodes.find(
    (node) =>
      node.artifact_id !== inventory.manifest.root_artifact_id &&
      node.artifact_id !== occurrence.artifact_id,
  )!;
  const partial = {
    ...inventory,
    nodes: inventory.nodes.filter(
      (node) => node.artifact_id !== omittedNode.artifact_id,
    ),
  };
  const derive = (result: unknown) =>
    createEvidence(
      {
        path,
        sha256: inventory.manifest.root_sha256,
        format: inventory.manifest.root_format,
      },
      source.provider,
      {
        operation: "inventory_artifact",
        parameters: {},
        result,
        confidence: "derived",
        authority: "shipped-artifact",
      },
    );
  const valid = await compare(derive(partial), derive(partial));
  expect(valid).toMatchObject({
    status: "truncated",
    summary: { changed: 0 },
  });
  const tampered = {
    ...partial,
    edges: partial.edges.map((item) =>
      item === edge ? { ...item, relation: "loads" } : item,
    ),
  };
  await expectIntegrityMismatch(derive(partial), derive(tampered));
  await expectIntegrityMismatch(
    derive(partial),
    derive({
      ...partial,
      occurrences: partial.occurrences.map((item) =>
        item === occurrence ? { ...item, artifact_id: null } : item,
      ),
    }),
  );
  const unresolved = await compare(
    derive(partial),
    derive({
      ...tampered,
      occurrences: tampered.occurrences.filter(
        (item) => item.occurrence_id !== edge.occurrence_id,
      ),
    }),
  );
  expect(unresolved).toMatchObject({
    status: "truncated",
  });
});

it("compares fully observed roots without inventing coverage gaps", async () => {
  const root = await createTestTempDirectory("rea-artifact-coverage-");
  const leftPath = join(root, "left.plist");
  const rightPath = join(root, "right.plist");
  await Promise.all([
    writeFile(leftPath, plist("hello")),
    writeFile(rightPath, plist("hello")),
  ]);
  const left = await inspect(leftPath);
  const right = await inspect(rightPath);
  const inventory = artifactInventoryResultSchema.parse(
    right.normalized_result,
  );
  await assertMalformedImportsRejected(left, right, inventory);
  expect(inventory.coverage).toEqual({ scope: "root", status: "complete" });
  expect(inventory.manifest).toMatchObject({
    root_format: "plist",
    node_count: 1,
    occurrence_count: 1,
    edge_count: 0,
  });
  expect(inventory.limitations).toEqual([
    expect.stringMatching(/root bytes only.*child.*not examined/iu),
  ]);
  const leftInventory = artifactInventoryResultSchema.parse(
    left.normalized_result,
  );
  expect(leftInventory.limitations).toEqual(inventory.limitations);
  const equal = await compare(left, right);
  expect(equal).toMatchObject({
    status: "unchanged",
    summary: { unchanged: 1, unknown: 0 },
    changes: [],
    limitations: [
      ...leftInventory.limitations.map((note) => `Left: ${note}`),
      ...inventory.limitations.map((note) => `Right: ${note}`),
    ],
  });
  await writeFile(rightPath, plist("world"));
  expect(await compare(left, await inspect(rightPath))).toMatchObject({
    status: "changed",
    summary: { unchanged: 0, changed: 1, unknown: 0 },
    changes: [
      expect.objectContaining({ logical_path: ".", dimensions: ["content"] }),
    ],
  });

  const zipPaths = [join(root, "left.zip"), join(root, "right.zip")] as const;
  const bytes = await createSingleEntryZip("same.txt", "same");
  await Promise.all(zipPaths.map((path) => writeFile(path, bytes)));
  const zip = await compare(
    await inspect(zipPaths[0]),
    await inspect(zipPaths[1]),
  );
  expect(zip).toMatchObject({
    status: "unchanged",
    summary: { unchanged: 2, unknown: 0 },
    changes: [],
  });

  await assertCoverageControls({ left, right, inventory });
});

it.skipIf(process.platform === "win32")(
  "preserves executable metadata changes for fully observed plist roots",
  async () => {
    const root = await createTestTempDirectory("rea-artifact-mode-");
    const leftPath = join(root, "left.plist");
    const rightPath = join(root, "right.plist");
    await Promise.all([
      writeFile(leftPath, plist("hello")),
      writeFile(rightPath, plist("hello")),
    ]);
    await Promise.all([chmod(leftPath, 0o644), chmod(rightPath, 0o755)]);
    expect(
      await compare(await inspect(leftPath), await inspect(rightPath)),
    ).toMatchObject({
      status: "changed",
      summary: { unchanged: 0, changed: 1, unknown: 0 },
      changes: [
        expect.objectContaining({
          logical_path: ".",
          dimensions: ["executable"],
        }),
      ],
    });
  },
);

it.skipIf(process.platform === "win32")(
  "reports a directory file that becomes a symlink without marking the link executable",
  async () => {
    const root = await createTestTempDirectory("rea-directory-symlink-");
    const leftPath = join(root, "l.app"),
      rightPath = join(root, "r.app");
    await Promise.all([mkdir(leftPath), mkdir(rightPath)]);
    await Promise.all(
      [leftPath, rightPath].flatMap((path) => [
        writeFile(
          join(path, "Info.plist"),
          "<plist><dict><key>CFBundleExecutable</key><string>main</string></dict></plist>",
        ),
        writeFile(join(path, "main"), machoImage({})),
        writeFile(join(path, "target.txt"), "target"),
      ]),
    );
    await writeFile(join(leftPath, "current"), "target.txt");
    await chmod(join(leftPath, "current"), 0o644);
    await symlink("target.txt", join(rightPath, "current"));
    const left = await inspect(leftPath);
    const right = await inspect(rightPath);
    const current = (evidence: Evidence) =>
      artifactInventoryResultSchema
        .parse(evidence.normalized_result)
        .occurrences.find(({ logical_path }) => logical_path === "current");
    expect(current(left)).toMatchObject({
      entry_kind: "file",
      executable: false,
    });
    expect(current(right)).toMatchObject({
      entry_kind: "symlink",
      executable: false,
    });
    const compared = await compare(left, right);
    expect(compared).toMatchObject({
      changes: expect.arrayContaining([
        expect.objectContaining({
          logical_path: "current",
          classification: "unknown",
          dimensions: ["metadata", "availability"],
        }),
      ]),
    });
  },
);

processTest.skipIf(process.platform === "win32")(
  "retains traversal uncertainty when a directory omits special filesystem entries",
  async ({ processes }) => {
    const root = await createTestTempDirectory("rea-gap-");
    const leftPath = join(root, "l.app"),
      rightPath = join(root, "r.app");
    await Promise.all([mkdir(leftPath), mkdir(rightPath)]);
    await Promise.all([
      writeFile(join(leftPath, "same.txt"), "same"),
      writeFile(join(rightPath, "same.txt"), "same"),
    ]);
    await Promise.all(
      [leftPath, rightPath].flatMap((path) => [
        writeFile(
          join(path, "Info.plist"),
          "<plist><dict><key>CFBundleExecutable</key><string>main</string></dict></plist>",
        ),
        writeFile(join(path, "main"), machoImage({})),
      ]),
    );
    const fifo = await processes.run("mkfifo", [join(leftPath, "p")]);
    expect(fifo.exitCode, fifo.stderr).toBe(0);
    const socket = createServer();
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.listen(join(leftPath, "s"), resolve);
    });
    try {
      const left = await inspect(leftPath);
      const right = await inspect(rightPath);
      const inventory = artifactInventoryResultSchema.parse(
        left.normalized_result,
      );
      expect(inventory.coverage).toEqual({
        scope: "container-entries",
        status: "unknown",
      });
      expect(inventory.limitations).toEqual(
        expect.arrayContaining([
          'Artifact traversal omitted fifo at "p".',
          'Artifact traversal omitted socket at "s".',
        ]),
      );
      const compared = await compare(left, right);
      expect(compared).toMatchObject({
        status: "unknown",
        summary: { unchanged: 0 },
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        socket.close((cause) =>
          cause === undefined ? resolve() : reject(cause),
        ),
      );
    }
  },
);

it("compares fully traversed case-distinct ZIP entries while retaining materialization limits", async () => {
  const root = await createTestTempDirectory("rea-case-coverage-");
  const leftPath = join(root, "left.zip"),
    rightPath = join(root, "right.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("A", new TextReader("upper"));
  await writer.add("a", new TextReader("lower"));
  const bytes = await writer.close();
  await Promise.all([writeFile(leftPath, bytes), writeFile(rightPath, bytes)]);
  const left = await inspect(leftPath);
  const right = await inspect(rightPath);
  const inventory = artifactInventoryResultSchema.parse(left.normalized_result);
  expect(inventory.coverage).toEqual({
    scope: "container-entries",
    status: "complete",
  });
  expect(
    inventory.occurrences.map(({ logical_path }) => logical_path).sort(),
  ).toEqual([".", "A", "a"]);
  const compared = await compare(left, right);
  expect(compared).toMatchObject({
    status: "unchanged",
    summary: { unchanged: 3, unknown: 0 },
    changes: [],
    limitations: expect.arrayContaining([
      expect.stringContaining("case-insensitive destination"),
    ]),
  });
});

it("keeps unreadable encrypted ZIP content unknown with complete traversal", async () => {
  const root = await createTestTempDirectory("rea-encrypted-comparison-");
  const leftPath = join(root, "left.zip");
  const rightPath = join(root, "right.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("secret.txt", new TextReader("secret bytes"), {
    password: "fixture-password",
  });
  const bytes = await writer.close();
  await Promise.all([writeFile(leftPath, bytes), writeFile(rightPath, bytes)]);
  const left = await inspect(leftPath);
  const right = await inspect(rightPath);
  for (const evidence of [left, right])
    expect(
      artifactInventoryResultSchema.parse(evidence.normalized_result),
    ).toMatchObject({
      coverage: { scope: "container-entries", status: "complete" },
      occurrences: expect.arrayContaining([
        expect.objectContaining({
          logical_path: "secret.txt",
          hash_status: "unavailable",
          encrypted: true,
        }),
      ]),
    });
  const compared = await compare(left, right);
  const result = compared;
  expect(result).toMatchObject({
    status: "unknown",
    summary: { unknown: expect.any(Number) },
  });
  expect(result).toHaveProperty("summary.unknown", 1);
});
