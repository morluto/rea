import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { Budget } from "../../domain/budget.js";
import {
  DEFAULT_NUITKA_READER_LIMITS,
  resolveArtifactReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import {
  ArtifactResourceScope,
  DirectoryArtifactReader,
  type ArtifactEntry,
} from "../../resources/index.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { asarHeaderBytes } from "../../../tests/fixtures/asarHeader.js";
import { minimalElfImage } from "../../../tests/fixtures/nativeHeaders.js";
import { createOccurrence } from "../inventory/ArtifactGraphConstruction.js";
import type { ArtifactOccurrence } from "../../domain/artifactGraph.js";
import { scanCanonicalArtifactInventoryInScope } from "../inventory/scanCanonical.js";
import { scanReader } from "../inventory/scanReader.js";
import {
  bytecodeChunkPart,
  carrierRegionBytes,
  constantValuesChunkPart,
  corruptKayPerFilePayload,
  elfRoDataCarrier,
  headerlessIncbinRegion,
  kaxPayload,
  kayGlobalPayload,
  NUITKA_BYTECODE_CHUNK_NAME,
  tocPayload,
} from "./Nuitka.fixture.js";
import * as constantsBlobLocator from "./NuitkaConstantsBlobLocator.js";
import { MAX_MEMBER_RANGE_WINDOW_BYTES } from "../ArtifactMemberRangeReader.js";
import {
  IN_MEMORY_SCAN_ALLOWANCE,
  annotateStandaloneDirectoryMember,
  nuitkaAnnotationBudgets,
  nuitkaMemberMetadata,
} from "./NuitkaStandaloneAnnotation.js";
import type { NuitkaCarrierCandidate } from "./NuitkaCarrierLocator.js";

const nuitkaKaxPayload = (): Buffer =>
  kaxPayload({
    dialect: "posix",
    members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
  });

const nuitkaElfMember = (): Buffer =>
  elfRoDataCarrier(nuitkaKaxPayload()).bytes;

/** A compiled module as a real `.dist` ships it: a verifiable constants
 * blob and no onefile payload carrier. */
const compiledModuleBytes = (elfType?: number): Buffer =>
  elfRoDataCarrier(
    headerlessIncbinRegion([
      {
        name: NUITKA_BYTECODE_CHUNK_NAME,
        part: bytecodeChunkPart(1),
      },
      {
        name: "app.main",
        part: constantValuesChunkPart([{ kind: "text", value: "hello" }]),
      },
    ]),
    "arm64",
    elfType === undefined ? {} : { elfType },
  ).bytes;

const annotationBudgets = () =>
  nuitkaAnnotationBudgets(DEFAULT_NUITKA_READER_LIMITS);

const fixture = async (files: Record<string, Buffer>) => {
  const root = await createTestTempDirectory("rea-nuitka-standalone-");
  for (const [name, bytes] of Object.entries(files))
    await writeFile(join(root, name), bytes);
  const reader = new DirectoryArtifactReader(root);
  const entries = new Map<string, ArtifactEntry>();
  for await (const entry of reader.entries()) entries.set(entry.path, entry);
  return { root, reader, entries };
};

const occurrenceFor = (entry: ArtifactEntry): ArtifactOccurrence =>
  createOccurrence(entry, entry.path, null);

describe("NuitkaStandaloneAnnotation per-member annotation", () => {
  it("annotates a confirmed ELF member as nuitka with member-scope metadata", async () => {
    const { reader, entries } = await fixture({
      "hello.bin": nuitkaElfMember(),
    });
    try {
      const entry = entries.get("hello.bin");
      if (entry === undefined) throw new Error("fixture omitted hello.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("annotated");
      expect(occurrence.artifact_format).toBe("nuitka");
      const metadata = occurrence.format_metadata;
      expect(metadata?.kind).toBe("nuitka");
      if (metadata?.kind !== "nuitka") return;
      expect(metadata.compile_mode).toBe("unknown");
      expect(metadata.carrier).toBe("elf-section");
      expect(metadata.evidence_source).toBe("named-section");
      expect(metadata.layout_family).toBe("kax-kay-stream");
      expect(metadata.payload_offset).toBeGreaterThan(0);
      expect(metadata.payload_size).toBe(nuitkaKaxPayload().length);
      expect(metadata.trailing_carrier_bytes).toBeGreaterThanOrEqual(0);
      expect(metadata.machine).not.toBeNull();
    } finally {
      await reader.close();
    }
  });

  it("keeps a member unannotated when its per-file frame is corrupt", async () => {
    // The locator accepts the outer KAY framing; the classifier's head
    // probe refuses the corrupt frame, so annotation must not claim it.
    const { reader, entries } = await fixture({
      "corrupt.bin": elfRoDataCarrier(corruptKayPerFilePayload()).bytes,
    });
    try {
      const entry = entries.get("corrupt.bin");
      if (entry === undefined) throw new Error("fixture omitted corrupt.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("absent");
      expect(occurrence.artifact_format).not.toBe("nuitka");
    } finally {
      await reader.close();
    }
  });

  it("reports a zstd TOC member as a single-stream archive, as the reader does", async () => {
    const { reader, entries } = await fixture({
      "app.bin": elfRoDataCarrier(
        tocPayload({
          entries: [
            {
              name: "main.bin",
              executable: true,
              content: Buffer.from("hello world"),
            },
          ],
          compression: "zstd",
          debugPrefix: true,
        }),
      ).bytes,
    });
    try {
      const entry = entries.get("app.bin");
      if (entry === undefined) throw new Error("fixture omitted app.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("annotated");
      const metadata = occurrence.format_metadata;
      if (metadata?.kind !== "nuitka") return;
      expect(metadata.payload_compression).toBe("zstd");
      expect(metadata.payload_archive_mode).toBe("single-stream");
    } finally {
      await reader.close();
    }
  });

  it("classifies a member whose section table exceeds the metadata budget: in-memory evidence spends no budget", async () => {
    const { reader, entries } = await fixture({
      "hello.bin": nuitkaElfMember(),
    });
    try {
      const entry = entries.get("hello.bin");
      if (entry === undefined) throw new Error("fixture omitted hello.bin");
      // Enough to read the member once through the range reader, less than
      // the locator's in-memory walk would naively charge: retained evidence
      // is probed without the metadata budget, so a tight budget cannot turn
      // the classification into a stop.
      const budgets = {
        metadataReadBytes: new Budget(nuitkaElfMember().length + 200),
        expandedBytes: new Budget(64 * 1024 * 1024),
      };
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets,
      });
      expect(outcome.status).toBe("annotated");
      expect(occurrence.artifact_format).toBe("nuitka");
    } finally {
      await reader.close();
    }
  });

  it("leaves a plain ELF member unannotated without claiming non-Nuitka", async () => {
    const { reader, entries } = await fixture({
      "native.bin": minimalElfImage(256),
    });
    try {
      const entry = entries.get("native.bin");
      if (entry === undefined) throw new Error("fixture omitted native.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("absent");
      expect(occurrence.artifact_format).not.toBe("nuitka");
      expect(occurrence.limitations).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  it("reports a stopped conflict without claiming a complete candidate list", async () => {
    // Three independent payloads one behind another: the second already
    // decides the conflict and the third site is not examined.
    const payload = (name: string) =>
      kaxPayload({
        dialect: "posix",
        members: [{ name, flags: 0, content: Buffer.from(name) }],
      });
    const { reader, entries } = await fixture({
      "nested.bin": elfRoDataCarrier(
        carrierRegionBytes(payload("two.bin"), {
          before: payload("one.bin"),
          after: payload("three.bin"),
        }),
      ).bytes,
    });
    try {
      const entry = entries.get("nested.bin");
      if (entry === undefined) throw new Error("fixture omitted nested.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("conflict");
      if (outcome.status !== "conflict") return;
      expect(outcome.limitation).toMatch(/At least 2 .*not examined/);
      expect(occurrence.artifact_format).not.toBe("nuitka");
    } finally {
      await reader.close();
    }
  });

  it("fails only the replaced member as identity-changed", async () => {
    const { root, reader, entries } = await fixture({
      "hello.bin": nuitkaElfMember(),
    });
    try {
      const entry = entries.get("hello.bin");
      if (entry === undefined) throw new Error("fixture omitted hello.bin");
      const replaced = `${join(root, "hello.bin")}.original`;
      await rename(join(root, "hello.bin"), replaced);
      await writeFile(join(root, "hello.bin"), nuitkaElfMember());
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("identity-changed");
      expect(occurrence.artifact_format).not.toBe("nuitka");
      expect(
        occurrence.limitations.some((limitation) =>
          limitation.includes("member-identity"),
        ),
      ).toBe(true);
    } finally {
      await reader.close();
    }
  });

  it("reports an exhausted annotation budget as truncated, not absence", async () => {
    const { reader, entries } = await fixture({
      "hello.bin": nuitkaElfMember(),
    });
    try {
      const entry = entries.get("hello.bin");
      if (entry === undefined) throw new Error("fixture omitted hello.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: {
          metadataReadBytes: new Budget(4),
          expandedBytes: new Budget(4),
        },
      });
      expect(outcome.status).toBe("truncated");
      if (outcome.status !== "truncated") return;
      expect(outcome.limitation).toContain("metadata_read_bytes");
      expect(occurrence.artifact_format).not.toBe("nuitka");
    } finally {
      await reader.close();
    }
  });

  it("bounds annotation decompression by the resolved nuitka expanded_bytes", () => {
    const limits = resolveArtifactReaderLimits({
      nuitka: { metadata_read_bytes: 4096, expanded_bytes: 512 },
    });

    const budgets = nuitkaAnnotationBudgets(limits.nuitka);

    expect(budgets.metadataReadBytes.remaining).toBe(4096);
    expect(budgets.expandedBytes.remaining).toBe(512);
  });

  it("does not spend the metadata budget on in-memory carrier location", async () => {
    const { reader, entries } = await fixture({
      "first.bin": nuitkaElfMember(),
      "second.bin": nuitkaElfMember(),
    });
    const windowBytes = 64 * 1024 * 1024;
    const budgets = {
      metadataReadBytes: new Budget(windowBytes),
      expandedBytes: new Budget(windowBytes),
    };
    const annotate = async (name: string) => {
      const entry = entries.get(name);
      if (entry === undefined) throw new Error(`fixture omitted ${name}`);
      return annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence: occurrenceFor(entry),
        budgets,
      });
    };
    try {
      expect((await annotate("first.bin")).status).toBe("annotated");
      expect((await annotate("second.bin")).status).toBe("annotated");
      // Only the two member reads spent the metadata budget; locating over
      // the retained in-memory images is free.
      expect(budgets.metadataReadBytes.remaining).toBe(
        windowBytes - nuitkaElfMember().length * 2,
      );
    } finally {
      await reader.close();
    }
  });

  it("charges each member's carrier decompression to the shared expanded budget", async () => {
    const { reader, entries } = await fixture({
      "kay.bin": elfRoDataCarrier(
        kayGlobalPayload({
          dialect: "posix",
          members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
        }),
      ).bytes,
    });
    try {
      const entry = entries.get("kay.bin");
      if (entry === undefined) throw new Error("fixture omitted kay.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: {
          metadataReadBytes: new Budget(64 * 1024),
          expandedBytes: new Budget(1),
        },
      });
      expect(outcome.status).toBe("truncated");
      if (outcome.status !== "truncated") return;
      expect(outcome.limitation).toContain("expanded_bytes");
    } finally {
      await reader.close();
    }
  });

  it("stays silently unannotated for a member above the annotation window", async () => {
    const { reader, entries } = await fixture({
      "hello.bin": nuitkaElfMember(),
    });
    try {
      const entry = entries.get("hello.bin");
      if (entry === undefined) throw new Error("fixture omitted hello.bin");
      const occurrence = occurrenceFor(entry);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("annotated");
      const oversizedOccurrence = occurrenceFor(entry);
      const oversized = await annotateStandaloneDirectoryMember({
        reader,
        entry: { ...entry, declaredSize: MAX_MEMBER_RANGE_WINDOW_BYTES + 1 },
        occurrence: oversizedOccurrence,
        budgets: annotationBudgets(),
      });
      expect(oversized.status).toBe("absent");
      expect(oversizedOccurrence.limitations).toEqual([]);
    } finally {
      await reader.close();
    }
  });
});

describe("NuitkaStandaloneAnnotation metadata-only members", () => {
  it("annotates a compiled module or accelerated executable that carries a constants blob and no payload carrier", async () => {
    // A real `.dist` has no onefile carrier: the entry executable and the
    // compiled modules are metadata-only structures.
    const { reader, entries } = await fixture({
      "hello.bin": compiledModuleBytes(),
      "app.cpython-313-aarch64-linux-gnu.so": compiledModuleBytes(3),
      "libnative.so": minimalElfImage(256),
    });
    try {
      for (const [name, compileMode] of [
        ["hello.bin", "accelerated"],
        ["app.cpython-313-aarch64-linux-gnu.so", "module"],
      ] as const) {
        const entry = entries.get(name);
        if (entry === undefined) throw new Error(`fixture omitted ${name}`);
        const occurrence = occurrenceFor(entry);
        const outcome = await annotateStandaloneDirectoryMember({
          reader,
          entry,
          occurrence,
          budgets: annotationBudgets(),
        });
        expect(outcome.status).toBe("annotated");
        const metadata = occurrence.format_metadata;
        if (metadata?.kind !== "nuitka")
          throw new Error(`${name} was not annotated`);
        expect(metadata.layout_family).toBeNull();
        expect(metadata.compile_mode).toBe(compileMode);
        expect(metadata.evidence_source).toBe("module-metadata");
        expect(metadata.payload_size).toBeNull();
        expect(occurrence.limitations).toEqual([]);
      }
      const native = entries.get("libnative.so");
      if (native === undefined) throw new Error("fixture omitted libnative.so");
      const plain = occurrenceFor(native);
      const outcome = await annotateStandaloneDirectoryMember({
        reader,
        entry: native,
        occurrence: plain,
        budgets: annotationBudgets(),
      });
      expect(outcome.status).toBe("absent");
      expect(plain.artifact_format).not.toBe("nuitka");
    } finally {
      await reader.close();
    }
  });

  it("probes retained in-memory evidence without the metadata budget", async () => {
    const locate = vi.spyOn(constantsBlobLocator, "locateNuitkaConstantsBlob");
    const { reader, entries } = await fixture({
      "hello.bin": compiledModuleBytes(),
    });
    try {
      const entry = entries.get("hello.bin");
      if (entry === undefined) throw new Error("fixture omitted hello.bin");
      const budgets = annotationBudgets();
      await annotateStandaloneDirectoryMember({
        reader,
        entry,
        occurrence: occurrenceFor(entry),
        budgets,
      });

      // The retained image is annotated evidence: the blob search runs with
      // the in-memory scan allowance instead of the caller's remaining
      // metadata budget, so a tight budget cannot stop the classification.
      expect(locate).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          metadataReadBytes: IN_MEMORY_SCAN_ALLOWANCE,
        }),
      );
      expect(budgets.metadataReadBytes.remaining).toBeLessThan(
        budgets.metadataReadBytes.maximum,
      );
    } finally {
      locate.mockRestore();
      await reader.close();
    }
  });
});

describe("NuitkaStandaloneAnnotation scanReader integration", () => {
  it("annotates confirmed members inside a directory scan and keeps other members", async () => {
    const { root } = await fixture({
      "hello.bin": nuitkaElfMember(),
      "data.txt": Buffer.from("plain data"),
    });
    const reader = new DirectoryArtifactReader(root);
    try {
      const result = await scanReader(reader, [reader]);
      const hello = result.occurrences.find(
        ({ logical_path }) => logical_path === "hello.bin",
      );
      const data = result.occurrences.find(
        ({ logical_path }) => logical_path === "data.txt",
      );
      expect(hello?.artifact_format).toBe("nuitka");
      expect(hello?.format_metadata?.kind).toBe("nuitka");
      expect(data?.artifact_format).not.toBe("nuitka");
      expect(result.nuitkaStandalone.truncated).toBe(false);
      expect(result.nuitkaStandalone.limitations).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  it("stops later annotations on a budget truncation and stays silent without confirmed evidence", async () => {
    const { root } = await fixture({
      "hello.bin": nuitkaElfMember(),
      "second.bin": nuitkaElfMember(),
    });
    const reader = new DirectoryArtifactReader(root);
    try {
      const result = await scanReader(
        reader,
        [reader],
        undefined,
        "fail",
        undefined,
        undefined,
        {
          metadataReadBytes: new Budget(4),
          expandedBytes: new Budget(4),
        },
      );
      expect(result.nuitkaStandalone.truncated).toBe(true);
      const annotated = result.occurrences.filter(
        ({ artifact_format }) => artifact_format === "nuitka",
      );
      expect(annotated).toHaveLength(0);
      // Nothing was confirmed, so there is no Nuitka claim for the stop to
      // qualify: the truncation stays undisclosed.
      expect(result.nuitkaStandalone.limitations).toEqual([]);
      for (const occurrence of result.occurrences)
        expect(occurrence.artifact_format).not.toBe("unknown-checked-false");
    } finally {
      await reader.close();
    }
  });

  it("discloses a budget truncation once a member was annotated", async () => {
    const { root } = await fixture({
      "hello.bin": nuitkaElfMember(),
      "second.bin": nuitkaElfMember(),
    });
    const reader = new DirectoryArtifactReader(root);
    try {
      const memberLength = nuitkaElfMember().length;
      const result = await scanReader(
        reader,
        [reader],
        undefined,
        "fail",
        undefined,
        undefined,
        {
          // Covers the first member's read but not the second's, so the
          // stop lands after a confirmed Nuitka annotation.
          metadataReadBytes: new Budget(memberLength + 10),
          expandedBytes: new Budget(64 * 1024 * 1024),
        },
      );
      expect(result.nuitkaStandalone.truncated).toBe(true);
      const annotated = result.occurrences.filter(
        ({ artifact_format }) => artifact_format === "nuitka",
      );
      expect(annotated).toHaveLength(1);
      expect(result.nuitkaStandalone.limitations).toHaveLength(1);
      expect(result.nuitkaStandalone.limitations[0]).toContain(
        "metadata_read_bytes",
      );
    } finally {
      await reader.close();
    }
  });

  it("annotates metadata-only members inside a directory scan", async () => {
    const { root } = await fixture({
      "hello.bin": compiledModuleBytes(),
      "libnative.so": minimalElfImage(256),
    });
    const reader = new DirectoryArtifactReader(root);
    try {
      const result = await scanReader(reader, [reader]);
      const hello = result.occurrences.find(
        ({ logical_path }) => logical_path === "hello.bin",
      );
      const native = result.occurrences.find(
        ({ logical_path }) => logical_path === "libnative.so",
      );
      expect(hello?.artifact_format).toBe("nuitka");
      if (hello?.format_metadata?.kind !== "nuitka")
        throw new Error("hello.bin was not annotated");
      expect(hello.format_metadata.compile_mode).toBe("accelerated");
      expect(hello.format_metadata.evidence_source).toBe("module-metadata");
      expect(native?.artifact_format).not.toBe("nuitka");
    } finally {
      await reader.close();
    }
  });
});

describe("NuitkaStandaloneAnnotation caller limits", () => {
  it("publishes directory-scope facts for a real-shaped dist directory", async () => {
    const { root } = await fixture({
      "hello.bin": compiledModuleBytes(),
      "libnative.so": minimalElfImage(256),
    });
    const scope = new ArtifactResourceScope();
    try {
      const snapshot = await scanCanonicalArtifactInventoryInScope(
        root,
        { resourceScope: scope, integrity: "fail" },
        undefined,
        root,
      );
      // Before metadata-only annotation a real `.dist` produced no Nuitka
      // facts at all: its members carry no onefile payload carrier.
      expect(snapshot.nuitka).toMatchObject({
        scope: "directory",
        layout_family: null,
        carrier: null,
        payload: null,
        compile_mode: "unknown",
      });
      expect(snapshot.nuitka?.subject_occurrence_ids).toHaveLength(1);
      expect(snapshot.nuitka?.standalone?.module_occurrence_ids).toHaveLength(
        1,
      );
    } finally {
      await scope.close();
    }
  });

  it("keeps a non-Nuitka directory silent when the annotation budget runs out without confirmed evidence", async () => {
    const { root } = await fixture({
      "a.bin": minimalElfImage(600 * 1024),
      "b.bin": minimalElfImage(600 * 1024),
      "c.bin": minimalElfImage(600 * 1024),
    });
    const scope = new ArtifactResourceScope();
    try {
      const snapshot = await scanCanonicalArtifactInventoryInScope(
        root,
        {
          resourceScope: scope,
          integrity: "fail",
          readerLimits: resolveArtifactReaderLimits({
            nuitka: { metadata_read_bytes: 1024 * 1024 },
          }),
        },
        undefined,
        root,
      );
      // The annotation read budget runs out after a.bin. Nothing was
      // confirmed, so there is no Nuitka claim for the stop to qualify and
      // the inventory keeps the limitations list it had before the feature.
      expect(snapshot.nuitka).toBeUndefined();
      expect(
        snapshot.limitations.some((limitation) =>
          limitation.includes("annotation stopped"),
        ),
      ).toBe(false);
    } finally {
      await scope.close();
    }
  });
});

describe("Nuitka recognition size gate", () => {
  type Snapshot = Awaited<
    ReturnType<typeof scanCanonicalArtifactInventoryInScope>
  >;
  const inspect = async (bytes: Buffer): Promise<Snapshot> => {
    const { root, reader } = await fixture({ image: bytes });
    await reader.close();
    const path = join(root, "image");
    const scope = new ArtifactResourceScope();
    try {
      return await scanCanonicalArtifactInventoryInScope(
        path,
        {
          resourceScope: scope,
          integrity: "fail",
          // Smaller than the image: recognition is refused from the size
          // alone, before any byte is examined.
          readerLimits: resolveArtifactReaderLimits({
            nuitka: { metadata_read_bytes: 1024 },
          }),
        },
        undefined,
        path,
      );
    } finally {
      await scope.close();
    }
  };
  const disclosed = (snapshot: Snapshot): boolean =>
    snapshot.limitations.some((limitation) =>
      /^Nuitka structure recognition remains unknown: .*metadata_read_bytes/u.test(
        limitation,
      ),
    );

  it("keeps the coverage of an ordinary executable above the budget", async () => {
    const snapshot = await inspect(minimalElfImage(64 * 1024));
    expect(snapshot.manifest.root_format).toBe("elf");
    // Every byte was inventoried; only the optional Nuitka recognition was
    // skipped, and the limitation names the parameter that decides it.
    expect(snapshot.coverage.status).toBe("complete");
    expect(disclosed(snapshot)).toBe(true);
  });

  it("never reports an unexamined Nuitka carrier as a plain native image", async () => {
    // Larger than the budget, so recognition is refused from the size alone.
    const carrier = elfRoDataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          { name: "hello", flags: 1, content: Buffer.alloc(4096, 0x41) },
        ],
      }),
    ).bytes;
    const snapshot = await inspect(carrier);
    expect(snapshot.manifest.root_format).not.toBe("nuitka");
    expect(snapshot.coverage.status).toBe("complete");
    expect(disclosed(snapshot)).toBe(true);
  });
});

describe("member metadata offsets", () => {
  it("keeps member TOC offsets on the payload origin used by root inspection", () => {
    const candidate: NuitkaCarrierCandidate = {
      carrier: "elf-section",
      payloadOffset: 4096,
      payloadLength: 512,
      layout: "toc",
      magic: null,
      resourceId: null,
      certificateTableOffset: null,
      machine: null,
      toc: {
        tocOffset: 16,
        tocSize: 64,
        bodyOffset: 80,
        bodySize: 400,
        storedBodySize: 400,
        entryLayout: "toc-without-crc32",
        compression: "none",
        debugPrefix: false,
        headerByteLength: 16,
        entries: [],
      },
    };

    const metadata = nuitkaMemberMetadata(candidate, 4608);

    // Root inspection publishes toc_offset 16 for this same payload. Adding
    // payload_offset here published a second origin under one field name, so
    // the same executable inspected directly and inside an archive disagreed.
    expect(metadata.toc_offset).toBe(16);
    expect(metadata.body_offset).toBe(80);
    // The payload's own location inside the member image is still available.
    expect(metadata.payload_offset).toBe(4096);
  });
});

describe("NuitkaStandaloneAnnotation mixed directory and embedded subjects", () => {
  it("collects embedded subjects alongside directory members in one scan", async () => {
    const nested = compiledModuleBytes();
    const archive = Buffer.concat([
      asarHeaderBytes(
        JSON.stringify({
          files: { "nested.bin": { size: nested.length, offset: "0" } },
        }),
      ),
      nested,
    ]);
    const { root } = await fixture({
      "hello.bin": compiledModuleBytes(),
      "bundle.asar": archive,
    });
    const scope = new ArtifactResourceScope();
    try {
      const snapshot = await scanCanonicalArtifactInventoryInScope(
        root,
        { resourceScope: scope, integrity: "fail" },
        undefined,
        root,
      );

      // The direct native file and the module inside the traversed ASAR are
      // both confirmed subjects. Choosing only the standalone list dropped
      // the embedded one from the summary and undercounted the subjects.
      expect(snapshot.nuitka?.subject_occurrence_ids).toHaveLength(2);
      // Standalone roles still belong to directory members only.
      expect(snapshot.nuitka?.standalone?.module_occurrence_ids).toHaveLength(
        1,
      );
    } finally {
      await scope.close();
    }
  });
});
