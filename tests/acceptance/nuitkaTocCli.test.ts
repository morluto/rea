/** Public CLI acceptance for the Nuitka TOC layout:
 * 12/16-byte entry variants, uncompressed and zstd body
 * accounting with selected extraction, the `KAYKAY!` debug prefix, the
 * fixed 256 MiB TOC ceiling, symlink extraction refusal, and the root-level
 * Nuitka/PyInstaller format-conflict projection.
 *
 * Synthetic carriers prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  elfRoDataCarrier,
  machoConstCarrier,
  peRdataCarrier,
  tocPayload,
  fixtureCrc32,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { CARCHIVE_COOKIE_MAGIC } from "../../src/artifacts/pyinstaller/CArchive.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const digest = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const occurrence = (
  inventory: {
    readonly occurrences: readonly {
      readonly logical_path: string;
      readonly occurrence_id: string;
    }[];
  },
  path: string,
): string => {
  const found = inventory.occurrences.find(
    (entry) => entry.logical_path === path,
  );
  if (found === undefined) throw new Error(`Missing occurrence: ${path}`);
  return found.occurrence_id;
};

const inspectInventory = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
  return { reply, inspection, inventory };
};

const extractOccurrence = async (
  cli: TestCli,
  path: string,
  occurrenceId: string,
  output: string,
) => {
  const reply = await cli.run({
    arguments: [
      "extract-artifact",
      path,
      "--output-root",
      output,
      "--occurrence-id",
      occurrenceId,
      "--json",
    ],
  });
  return {
    reply,
    result:
      reply.exitCode === 0
        ? artifactExtractionResultSchema.parse(
            parseEvidence(reply.json).normalized_result,
          )
        : undefined,
  };
};

const tocMembers = [
  { name: "main.bin", executable: true, content: Buffer.from("hello world") },
  { name: "data.bin", content: Buffer.from("0123456789") },
];

/** One CArchive tail (data + TOC + cookie) inside the Nuitka carrier span:
 * the cookie confirms PyInstaller over a range overlapping the KAX payload,
 * which must become a root-level format conflict. */
const carchiveOverlapTail = (): Buffer => {
  const data = Buffer.alloc(16, 0x42);
  const toc = Buffer.alloc(32);
  toc.writeUInt32BE(32, 0);
  toc.writeUInt32BE(0, 4);
  toc.writeUInt32BE(data.length, 8);
  toc.writeUInt32BE(data.length, 12);
  toc[16] = 0;
  toc[17] = "z".charCodeAt(0);
  toc.write("x", 18, "ascii");
  const cookie = Buffer.alloc(88);
  CARCHIVE_COOKIE_MAGIC.copy(cookie, 0);
  cookie.writeUInt32BE(data.length + toc.length + 88, 8);
  cookie.writeUInt32BE(data.length, 12);
  cookie.writeUInt32BE(toc.length, 16);
  cookie.writeUInt32BE(310, 20);
  return Buffer.concat([data, toc, cookie]);
};

cliTest(
  "inspects and extracts the 12-byte TOC variant with uncompressed body accounting",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-toc12-");
    const path = join(root, "app");
    await writeFile(
      path,
      peRdataCarrier(tocPayload({ entries: tocMembers })).bytes,
    );

    const { inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const rootRow = inventory.occurrences.find(
      (row) => row.logical_path === ".",
    );
    expect(rootRow?.format_metadata).toMatchObject({
      kind: "nuitka",
      layout_family: "toc",
      carrier: "pe-section",
      compile_mode: "onefile",
      payload_compression: "none",
      payload_archive_mode: "none",
      entry_layout: "toc-without-crc32",
      // Header head (16 bytes) + 12-byte entries + uncompressed body.
      toc_offset: 16,
      body_size: 21,
    });
    const rootMeta = rootRow?.format_metadata;
    if (rootMeta?.kind !== "nuitka")
      throw new Error("Missing nuitka root metadata");
    // The payload extent equals head + table + body: body accounting fixed
    // the payload end exactly during recognition.
    expect(
      rootMeta.payload_end! - rootMeta.payload_offset! ===
        rootMeta.toc_offset! + rootMeta.toc_size! + rootMeta.body_size!,
    ).toBe(true);
    // The body accounts exactly for the declared member bytes.
    expect(
      inventory.occurrences
        .filter((row) => row.format_metadata?.kind === "nuitka-entry")
        .reduce((total, row) => total + (row.declared_size ?? 0), 0),
    ).toBe(21);

    const selected = occurrence(inventory, "main.bin");
    const output = join(root, "out");
    const { result } = await extractOccurrence(cli, path, selected, output);
    expect(result?.containment_verified).toBe(true);
    expect(result?.artifacts).toEqual([
      {
        artifact_id: expect.any(String),
        relative_path: "main.bin",
        sha256: digest(Buffer.from("hello world")),
        bytes_written: 11,
        created: true,
      },
    ]);
    expect(await readFile(join(output, "main.bin"), "utf8")).toBe(
      "hello world",
    );
  },
);

cliTest(
  "reports the 16-byte caching variant and decompresses the zstd body once",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-toc16-");
    const path = join(root, "app");
    await writeFile(
      path,
      machoConstCarrier(
        tocPayload({
          entries: tocMembers,
          entryLayout: "with-crc32",
          compression: "zstd",
        }),
      ).bytes,
    );

    const { inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const rootRow = inventory.occurrences.find(
      (row) => row.logical_path === ".",
    );
    expect(rootRow?.format_metadata).toMatchObject({
      layout_family: "toc",
      carrier: "macho-section",
      payload_compression: "zstd",
      payload_archive_mode: "single-stream",
      entry_layout: "toc-with-crc32",
      // Body accounting reports the uncompressed member total, not the
      // stored frame length; per-member sizes stay undeclared.
      body_size: 21,
    });

    for (const [name, content] of [
      ["main.bin", Buffer.from("hello world")],
      ["data.bin", Buffer.from("0123456789")],
    ] as const) {
      const member = inventory.occurrences.find(
        (row) => row.logical_path === name,
      );
      expect(member?.format_metadata).toMatchObject({
        kind: "nuitka-entry",
        source_name: name,
        checksum_declared: true,
        crc32: fixtureCrc32(content),
        compressed_size: null,
        content_origin: "toc-body",
      });
      const { result } = await extractOccurrence(
        cli,
        path,
        occurrence(inventory, name),
        join(root, `out-${name}`),
      );
      expect(result?.artifacts.map((row) => row.sha256)).toEqual([
        digest(content),
      ]);
    }
  },
);

cliTest(
  "admits the KAYKAY! debug prefix and refuses the TOC ceiling breach",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-tocdebug-");
    const debugPath = join(root, "debug-app");
    await writeFile(
      debugPath,
      peRdataCarrier(tocPayload({ entries: tocMembers, debugPrefix: true }))
        .bytes,
    );
    const debug = await inspectInventory(cli, debugPath);
    const debugRoot = debug.inventory.occurrences.find(
      (row) => row.logical_path === ".",
    );
    expect(debugRoot?.format_metadata).toMatchObject({
      layout_family: "toc",
      // The 8-byte `KAYKAY!` marker precedes the 16-byte head.
      toc_offset: 24,
      entry_layout: "toc-without-crc32",
    });

    const ceilingPath = join(root, "ceiling-app");
    await writeFile(
      ceilingPath,
      peRdataCarrier(
        tocPayload({
          entries: tocMembers,
          tocSizeOverride: 256 * 1024 * 1024 + 8,
        }),
      ).bytes,
    );
    const ceiling = await inspectInventory(cli, ceilingPath);
    // The fixed format ceiling keeps the product unadmitted as Nuitka; the
    // PE host stays the root and no nuitka occurrence is claimed.
    expect(ceiling.inventory.manifest.root_format).not.toBe("nuitka");
    expect(
      ceiling.inventory.occurrences.some(
        (row) => row.artifact_format === "nuitka",
      ),
    ).toBe(false);
  },
);

cliTest(
  "declares the TOC symlink but refuses to materialize it",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-toclink-");
    const path = join(root, "app");
    await writeFile(
      path,
      elfRoDataCarrier(
        tocPayload({
          entries: [...tocMembers, { name: "link", linkTarget: "main.bin" }],
        }),
      ).bytes,
    );

    const { inventory } = await inspectInventory(cli, path);
    const link = inventory.occurrences.find(
      (row) => row.logical_path === "link",
    );
    expect(link).toMatchObject({
      entry_kind: "symlink",
      format_metadata: expect.objectContaining({
        kind: "nuitka-entry",
        symlink: true,
        link_target: "main.bin",
      }),
    });

    const reply = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        join(root, "out"),
        "--occurrence-id",
        link?.occurrence_id as string,
        "--json",
      ],
    });
    expect(reply.exitCode).toBe(1);
    expect(reply.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [{ path: ["occurrenceId"], reason: "invalid_value" }],
      },
    });
  },
);

cliTest(
  "reports overlapping Nuitka and PyInstaller claims as an unsupported target",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-conflict-");
    const path = join(root, "app");
    await writeFile(
      path,
      peRdataCarrier(kaxOverlapPayload(), { after: carchiveOverlapTail() })
        .bytes,
    );

    const reply = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(reply.exitCode).toBe(1);
    // Recognition never picks one of the overlapping claims: the target is
    // outside what the reader decodes, and the claims ride in the detail.
    expect(reply.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retryable: false,
      details: {
        operation: "inspect_artifact",
        path,
        failure_kind: "unsupported",
        format: "nuitka",
        field: "payload",
        reason: expect.stringMatching(
          /^Embedded format ranges overlap without provable nesting: nuitka \(kax-kay-stream, carrier pe-section\) payload at \d+\.\.\d+ and pyinstaller at \d+\.\.\d+ \(carchive-cookie\)\.$/u,
        ),
      },
    });
  },
);

/** Plaintext KAX stream whose payload extends to the carrier span end, so
 * the appended CArchive range overlaps it (candidates never merge). */
const kaxOverlapPayload = (): Buffer =>
  Buffer.concat([
    Buffer.from("KAX", "latin1"),
    Buffer.from("a.bin\0", "latin1"),
    Buffer.from([1]),
    Buffer.from([4, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from("DATA", "latin1"),
    Buffer.from([0]),
  ]);
