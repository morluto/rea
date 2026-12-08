import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPackage } from "@electron/asar";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createHash } from "node:crypto";
import { asarHeaderBytes } from "../../fixtures/asarHeader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scanArtifactInventory } from "../../fixtures/artifactInventory.js";

import {
  translateArtifactFailure,
  DirectoryArtifactReader,
} from "../../../src/resources/index.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
} from "../../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import {
  bytecodeChunkPart,
  constantValuesChunkPart,
  constantsStream,
  kaxPayload,
  NUITKA_BYTECODE_CHUNK_NAME,
  elfRoDataCarrier,
  peRdataCarrier,
} from "../../../src/artifacts/nuitka/Nuitka.fixture.js";
import { scanCanonicalArtifactInventoryInScope } from "../../../src/artifacts/inventory/scanCanonical.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import {
  artifactInventorySubject,
  parseArtifactInventoryEvidence,
  type InventorySet,
} from "../../../src/domain/artifactInventoryEvidence.js";

const nuitkaChunk = (name: string, part: Buffer) => ({ name, part });

/** Full-shaped Nuitka inventory fact over one root occurrence. */
const nuitkaFactShape = (rootOccurrenceId: string) => ({
  format_id: "nuitka",
  scope: "root",
  subject_occurrence_ids: [rootOccurrenceId],
  layout_family: "kax-kay-stream",
  carrier: "pe-section",
  compile_mode: "onefile",
  nuitka_version: null,
  python_version: null,
  entry_module: null,
  payload: {
    size: 128,
    archive_mode: "single-stream",
    checksum_layout: "with-crc32",
  },
  constants_blob: null,
  standalone: null,
  modules: [
    {
      module_ref: 0,
      owner_occurrence_id: rootOccurrenceId,
      record_index: 0,
      module_name: "hello",
      source_filename: null,
      architecture: null,
      module_kind: "unknown",
      constant_blob: null,
      protection: "open-source",
      evidence_source: "constants-chunk",
      limitations: [],
    },
  ],
  constants: [
    {
      module_ref: 0,
      index: 0,
      decoded: "complete",
      source_offset: 4,
      value: { value_kind: "int", integer_decimal: "42" },
      repeats_previous: false,
      limitations: [],
    },
  ],
  unattributed_constant_blobs: [],
  module_listing: {
    status: "complete",
    examined_count: 1,
    limitations: [],
  },
  constant_decoding: {
    status: "complete",
    decoded_count: 1,
    partial_count: 0,
    undecoded_count: 0,
    limitations: [],
  },
  limitations: [],
  unknowns: [],
});

/** PE `.rdata` carrier holding a decodable constants blob before the KAX payload. */
const nuitkaFactsCarrierBytes = (): Buffer => {
  const blob = constantsStream([
    nuitkaChunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
    nuitkaChunk(
      "hello",
      constantValuesChunkPart([
        { kind: "int", decimal: "42" },
        { kind: "text", value: "hi" },
      ]),
    ),
  ]);
  return peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
    }),
    { before: blob },
  ).bytes;
};

/** A directory member carrying a confirmed standalone-style Nuitka KAX
 * carrier: PE `.rdata` fixture bytes, no constants blob anchor, so
 * member roles come only from the carrier annotation. */
const standaloneMemberBytes = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
    }),
  ).bytes;

describe("artifact inventory snapshot", () => {
  it("retains the complete scan after the source directory changes", async () => {
    const root = await createTestTempDirectory("rea-inventory-snapshot-");
    await writeFile(join(root, "a.txt"), "a");
    await writeFile(join(root, "b.txt"), "b");
    const snapshot = await scanArtifactInventory(root);

    await rm(join(root, "b.txt"));
    expect(snapshot.occurrences.map(({ logical_path: path }) => path)).toEqual([
      ".",
      "a.txt",
      "b.txt",
    ]);
    expect(snapshot.manifest.occurrence_count).toBe(3);
  });

  it("projects complete observed inventory while owned snapshot cleanup needs retry", async () => {
    const root = await createTestTempDirectory("rea-inventory-cleanup-");
    const archive = join(root, "app.asar");
    const member = Buffer.from("observed");
    const bytes = Buffer.concat([
      asarHeaderBytes(
        JSON.stringify({
          files: { "observed.txt": { size: member.length, offset: "0" } },
        }),
      ),
      member,
    ]);
    await writeFile(archive, bytes);
    let snapshotRoot: string | undefined;
    const reader = new AsarArtifactReader(archive, {
      async removeSnapshot(path) {
        if (snapshotRoot === undefined) {
          snapshotRoot = path;
          throw new Error("injected snapshot removal failure");
        }
        await rm(path, { recursive: true, force: true });
      },
    });
    const resourceScope = new ArtifactResourceScope();
    onTestFinished(async () => {
      try {
        await resourceScope.close();
      } finally {
        await reader.close();
      }
    });
    const failure = await resourceScope
      .run(() =>
        scanCanonicalArtifactInventoryInScope(
          archive,
          { resourceScope },
          () => reader,
        ),
      )
      .then(
        () => {
          throw new Error("Expected snapshot cleanup to fail");
        },
        (cause: unknown) => cause,
      );
    if (snapshotRoot === undefined)
      throw new Error("ASAR snapshot was not observed");
    expect((await lstat(snapshotRoot)).isDirectory()).toBe(true);
    const error = translateArtifactFailure(
      "inventory_artifact",
      "/selected/artifact",
      failure,
    );
    const observation = {
      kind: "artifact-inventory",
      inventory: {
        coverage: { scope: "container-entries", status: "complete" },
        manifest: {
          root_sha256: createHash("sha256").update(bytes).digest("hex"),
          occurrence_count: 2,
        },
        occurrences: [
          { logical_path: "." },
          { logical_path: "observed.txt", hash_status: "verified" },
        ],
      },
    };
    expect(projectAnalysisError(error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        execution_failure: "artifact_operation_failed",
        resources: [snapshotRoot],
        partial_observation: observation,
      },
    });
    await resourceScope.close();
    await expect(lstat(snapshotRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(error.cleanupIncomplete).toBe(false);
    expect(
      projectAnalysisError(error).details?.partial_observation,
    ).toMatchObject(observation);
    await resourceScope.close();
    await expect(lstat(snapshotRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps nuitka container facts a whole-page invariant across inventory pages", async () => {
    const root = await createTestTempDirectory("rea-inventory-nuitka-pages-");
    await writeFile(join(root, "a.txt"), "a");
    const inventory = await scanArtifactInventory(root);
    const provider = {
      id: "rea-artifact-graph",
      name: "artifact inventory",
      version: "1",
    } as const;
    const rootOccurrenceId = inventory.occurrences.find(
      ({ logical_path }) => logical_path === ".",
    )!.occurrence_id;
    const nuitka = nuitkaFactShape(rootOccurrenceId);
    const page = (withMembers: boolean, withNuitka: boolean) =>
      createEvidence(artifactInventorySubject(root, inventory), provider, {
        operation: "inventory_artifact",
        parameters: {},
        confidence: "observed",
        authority: "shipped-artifact",
        result: {
          ...inventory,
          ...(withNuitka ? { nuitka } : {}),
          nodes: withMembers ? inventory.nodes : [],
          edges: withMembers ? inventory.edges : [],
          occurrences: withMembers ? [] : inventory.occurrences,
        },
      });
    const members = page(true, true);
    const remainder = page(false, true);
    const assembled: InventorySet = parseArtifactInventoryEvidence([
      members,
      remainder,
    ]).inventory;
    expect(assembled.complete).toBe(true);
    expect(assembled.nuitka).toEqual(nuitka);
    // One page carrying and one page omitting the fact is a composition
    // error, never a merged "partial modules" inventory.
    expect(() =>
      parseArtifactInventoryEvidence([page(false, false), members]),
    ).toThrow(/nuitka container fact/);
  });
});

it("publishes decoded nuitka module and constant facts into the canonical snapshot", async () => {
  const bytes = nuitkaFactsCarrierBytes();
  const root = await createTestTempDirectory("rea-inventory-nuitka-facts-");
  const path = join(root, "image.exe");
  await writeFile(path, bytes);
  const snapshot = await scanArtifactInventory(path);
  const nuitka = snapshot.nuitka;
  expect(nuitka).toBeDefined();
  expect(nuitka).toMatchObject({
    format_id: "nuitka",
    scope: "root",
    layout_family: "kax-kay-stream",
    compile_mode: "onefile",
    module_listing: { status: "complete", examined_count: 1 },
    constant_decoding: { status: "complete", decoded_count: 2 },
  });
  // The root occurrence owns every reference; module_ref is dense.
  const rootOccurrenceId = snapshot.occurrences.find(
    ({ logical_path }) => logical_path === ".",
  )!.occurrence_id;
  expect(nuitka?.subject_occurrence_ids).toEqual([rootOccurrenceId]);
  expect(nuitka?.modules.map(({ module_ref }) => module_ref)).toEqual([0]);
  expect(nuitka?.modules[0]?.owner_occurrence_id).toBe(rootOccurrenceId);
  // The module is the named chunk it was listed from.
  expect(nuitka?.modules[0]?.module_name).toBe("hello");
  expect(nuitka?.modules[0]?.evidence_source).toBe("constants-chunk");
  // Constants are ordered by (module_ref, index).
  expect(
    nuitka?.constants.map(({ module_ref, index }) => [module_ref, index]),
  ).toEqual([
    [0, 0],
    [0, 1],
  ]);
  expect(nuitka?.constants[1]?.value).toMatchObject({
    value_kind: "text",
    text: "hi",
    text_hex: Buffer.from("hi", "utf8").toString("hex"),
  });

  // The assembled Evidence set retains the same facts across pages.
  const assembled = parseArtifactInventoryEvidence(
    createEvidence(
      {
        path,
        sha256: snapshot.manifest.root_sha256,
        format: snapshot.manifest.root_format,
      },
      {
        id: "rea-artifact-graph",
        name: "artifact inventory",
        version: "1",
      },
      {
        operation: "inventory_artifact",
        parameters: {},
        confidence: "observed",
        authority: "shipped-artifact",
        result: snapshot,
      },
    ),
  ).inventory;
  expect(assembled.nuitka).toEqual(nuitka);
});

it("keeps the real 4.3.5-style unknown listing main path explicit in the snapshot", async () => {
  // Carrier image without any constants blob anchor: the aggregation
  // must publish subject facts with an explicit unknown listing and no
  // module or constant content inferred from members.
  const { bytes } = peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
    }),
  );
  const root = await createTestTempDirectory("rea-inventory-nuitka-unknown-");
  const path = join(root, "image.exe");
  await writeFile(path, bytes);
  const snapshot = await scanArtifactInventory(path);
  const nuitka = snapshot.nuitka;
  expect(nuitka).toBeDefined();
  expect(nuitka?.module_listing).toMatchObject({ status: "unknown" });
  expect(nuitka?.constants_blob).toBeNull();
  expect(nuitka?.modules).toEqual([]);
  expect(nuitka?.constants).toEqual([]);
  expect(nuitka?.constant_decoding).toMatchObject({ status: "undecoded" });
  expect(nuitka?.limitations.length).toBeGreaterThan(0);
});

it("unwinds every nested traversal and preserves its primary failure", async () => {
  const root = await createTestTempDirectory(
    "rea-inventory-traversal-cleanup-",
  );
  const contents = join(root, "contents");
  const bundle = join(root, "bundle");
  await Promise.all([mkdir(contents), mkdir(bundle)]);
  await writeFile(join(contents, "member.js"), "module.exports = 1;");
  await createPackage(contents, join(bundle, "app.asar"));
  const directory = new DirectoryArtifactReader(bundle);
  const resourceScope = new ArtifactResourceScope();
  const returned: string[] = [];
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await resourceScope.close();
  });
  const nestedEntries = AsarArtifactReader.prototype.entries;
  vi.spyOn(AsarArtifactReader.prototype, "entries").mockImplementation(
    function (
      this: AsarArtifactReader,
      signal,
    ): AsyncIterableIterator<ArtifactEntry> {
      const iterator = nestedEntries.call(this, signal)[Symbol.asyncIterator]();
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          await iterator.next();
          throw new ArtifactReaderFailure(
            "integrity",
            "primary nested member failure",
            { integrityCheck: "container-identity" },
          );
        },
        async return() {
          returned.push("nested");
          await iterator.return?.();
          return { done: true as const, value: undefined };
        },
      };
    },
  );
  const reader: ArtifactReader = {
    format: "directory",
    entries(signal): AsyncIterableIterator<ArtifactEntry> {
      const iterator = directory.entries(signal)[Symbol.asyncIterator]();
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: () => iterator.next(),
        async return() {
          returned.push("root");
          await iterator.return?.();
          throw new Error("root iterator cleanup failed");
        },
      };
    },
    open: (entry, signal) => directory.open(entry, signal),
    provenance: () => [],
    close: () => directory.close(),
  };

  const failure = await resourceScope
    .run(() =>
      scanCanonicalArtifactInventoryInScope(
        bundle,
        { resourceScope },
        () => reader,
      ),
    )
    .catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    reason: "integrity",
    message: "primary nested member failure",
    cleanup: {
      reason: "root iterator cleanup failed",
      resources: ["artifact traversal for directory"],
    },
  });
  expect(returned).toEqual(["nested", "root"]);
});

it("aggregates annotated standalone members into directory-scoped nuitka facts that survive the occurrence rekey", async () => {
  const root = await createTestTempDirectory("rea-inventory-nuitka-dir-");
  const directory = join(root, "dist");
  await mkdir(directory);
  await writeFile(join(directory, "app.exe"), standaloneMemberBytes());
  await writeFile(join(directory, "readme.txt"), "not native");
  const snapshot = await scanArtifactInventory(directory);
  const nuitka = snapshot.nuitka;
  expect(nuitka).toBeDefined();
  const member = snapshot.occurrences.find(
    ({ logical_path }) => logical_path === "app.exe",
  )!;
  expect(member.artifact_format).toBe("nuitka");
  expect(nuitka).toMatchObject({
    format_id: "nuitka",
    scope: "directory",
    subject_occurrence_ids: [member.occurrence_id],
    // No entry or runtime evidence exists at member level, so the
    // directory compile mode stays unknown.
    compile_mode: "unknown",
    layout_family: "kax-kay-stream",
    carrier: "pe-section",
    // The single subject's confirmed payload facts aggregate directly.
    payload: { size: 20, archive_mode: "unknown", checksum_layout: "unknown" },
    constants_blob: null,
    modules: [],
    constants: [],
    module_listing: { status: "unknown" },
    constant_decoding: { status: "undecoded" },
  });
  expect(nuitka?.standalone).toMatchObject({
    entry_occurrence_id: null,
    module_occurrence_ids: [member.occurrence_id],
    runtime_occurrence_ids: [],
    data_occurrence_ids: [],
  });
  // Directory root keeps its own format; it never impersonates a Nuitka
  // container.
  const rootOccurrence = snapshot.occurrences.find(
    ({ logical_path }) => logical_path === ".",
  )!;
  expect(rootOccurrence.artifact_format).toBe("directory");
  expect(nuitka?.subject_occurrence_ids).not.toContain(
    rootOccurrence.occurrence_id,
  );

  // The assembled Evidence set keeps the same facts and no reference
  // dangles after the rekey.
  const assembled = parseArtifactInventoryEvidence(
    createEvidence(
      artifactInventorySubject(directory, snapshot),
      {
        id: "rea-artifact-graph",
        name: "artifact inventory",
        version: "1",
      },
      {
        operation: "inventory_artifact",
        parameters: {},
        confidence: "observed",
        authority: "shipped-artifact",
        result: snapshot,
      },
    ),
  ).inventory;
  expect(assembled.complete).toBe(true);
  expect(assembled.nuitka).toEqual(nuitka);
});

it("keeps directory-level layout fields unknown when annotated subjects disagree", async () => {
  const root = await createTestTempDirectory("rea-inventory-nuitka-mix-");
  const directory = join(root, "dist");
  await mkdir(directory);
  await writeFile(join(directory, "app.exe"), standaloneMemberBytes());
  const elf = elfRoDataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
    }),
  ).bytes;
  await writeFile(join(directory, "lib.so"), elf);
  const snapshot = await scanArtifactInventory(directory);
  const nuitka = snapshot.nuitka;
  expect(nuitka).toBeDefined();
  expect(nuitka?.scope).toBe("directory");
  expect(nuitka?.subject_occurrence_ids.length).toBe(2);
  expect(nuitka?.standalone?.module_occurrence_ids.length).toBe(2);
  // Same layout family, conflicting carriers: the directory-level carrier
  // stays unknown with an explicit limitation instead of picking one.
  expect(nuitka?.layout_family).toBe("kax-kay-stream");
  expect(nuitka?.carrier).toBeNull();
  expect(
    nuitka?.limitations.some((limitation) => /carrier/i.test(limitation)),
  ).toBe(true);
});

it("keeps directories without confirmed Nuitka members free of nuitka facts", async () => {
  const root = await createTestTempDirectory("rea-inventory-nuitka-plain-");
  const directory = join(root, "dist");
  await mkdir(directory);
  await writeFile(
    join(directory, "tool"),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
  );
  const snapshot = await scanArtifactInventory(directory);
  expect(snapshot.nuitka).toBeUndefined();
});
