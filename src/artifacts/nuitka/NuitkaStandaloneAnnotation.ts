/** Standalone directory member annotation.
 *
 * Each directory member whose bytes classify as ELF/PE/Mach-O is checked
 * for a self-consistent Nuitka KAX/KAY carrier through the bounded member
 * range reader; only confirmed carrier evidence flips the member's
 * `artifact_format` to `nuitka` with member-scope metadata. A real `.dist`
 * output carries no payload carrier at all: its entry executable and
 * compiled modules are metadata-only structures, annotated when a verifiable
 * constants blob is found by the same rule that decides a root image.
 * Members are never read whole beyond the shared annotation window,
 * identity is re-checked before the annotation decision, a replaced member
 * fails alone as `integrity/member-identity`, an exhausted budget truncates
 * the remaining annotations, and unchecked members stay unannotated rather
 * than being claimed "non-Nuitka".
 */

import {
  MAX_MEMBER_RANGE_WINDOW_BYTES,
  openDirectoryMemberRangeReader,
  sameArtifactMemberIdentity,
  type MemberRangeBudgets,
} from "../ArtifactMemberRangeReader.js";
import { Budget } from "../../domain/budget.js";
import {
  DEFAULT_NUITKA_READER_LIMITS,
  type NuitkaReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import type { FileHandle } from "node:fs/promises";

import {
  ArtifactReaderFailure,
  DirectoryArtifactReader,
  type ArtifactEntry,
} from "../../resources/index.js";
import type { ArtifactOccurrence } from "../../domain/artifactGraph.js";
import {
  locateNuitkaCarriers,
  type NuitkaCarrierLocation,
  type NuitkaCarrierCandidate,
} from "./NuitkaCarrierLocator.js";
import {
  classifyNuitkaMetadataOnly,
  confirmNuitkaStreamCandidate,
} from "./NuitkaStructureClassifier.js";
import { observePyInstallerCookie } from "../pyinstaller/CArchiveLayout.js";
import {
  nuitkaMetadataSchema,
  type NuitkaMetadata,
} from "../../domain/nuitka/nuitkaFacts.js";

/** Member byte classifications the annotator accepts:
 * selected from bytes, never from extensions. */
export const STANDALONE_MEMBER_CONTENT_FORMATS = [
  "elf",
  "pe",
  "mach-o",
  "mach-o-universal",
] as const;

export type StandaloneAnnotationBudgets = MemberRangeBudgets;

/**
 * Scan allowance handed to the in-memory locators over retained evidence.
 * The buffer is already owned by the annotator and bounded by the annotation
 * window, so the metadata budget is not spent on probing it: locator read
 * accounting double-counts overlapping windows and cannot measure in-memory
 * work. Decompression still charges `artifact_limits.nuitka.expanded_bytes`,
 * and real member reads still charge `artifact_limits.nuitka.metadata_read_bytes`.
 */
export const IN_MEMORY_SCAN_ALLOWANCE = Number.MAX_SAFE_INTEGER;

/**
 * The annotation spends the caller's resolved limits: the failures it
 * reports name `artifact_limits.nuitka.metadata_read_bytes` and
 * `artifact_limits.nuitka.expanded_bytes`, so those parameters decide how
 * far the annotation gets. Member reads and carrier location are bounded by
 * the metadata budget; the decompression behind a member by the expanded one.
 */
export const nuitkaAnnotationBudgets = (
  limits: NuitkaReaderLimits,
): StandaloneAnnotationBudgets => ({
  metadataReadBytes: new Budget(limits.metadata_read_bytes),
  expandedBytes: new Budget(limits.expanded_bytes),
});

export type StandaloneMemberAnnotationOutcome =
  | { readonly status: "annotated" }
  | { readonly status: "absent" }
  | { readonly status: "conflict"; readonly limitation: string }
  | { readonly status: "truncated"; readonly limitation: string }
  | { readonly status: "identity-changed"; readonly limitation: string }
  | { readonly status: "unchecked"; readonly limitation: string };

const evidenceSource = (
  carrier: NuitkaCarrierCandidate["carrier"],
): NuitkaMetadata["evidence_source"] => {
  switch (carrier) {
    case "pe-resource":
      return "pe-resource";
    case "pe-section":
      return "pe-section";
    case "elf-section":
    case "macho-section":
      return "named-section";
    default:
      return "carrier-layout";
  }
};

/** Member-scope Nuitka metadata shared with the embedded nested-member
 * annotator: both annotate confirmed carriers from the same facts. */
export const nuitkaMemberMetadata = (
  candidate: NuitkaCarrierCandidate,
  memberLength: number,
): NuitkaMetadata => {
  const toc = candidate.toc;
  const payloadEnd = candidate.payloadOffset + candidate.payloadLength;
  return nuitkaMetadataSchema.parse({
    kind: "nuitka",
    layout_family: candidate.layout,
    layout_revision: null,
    carrier: candidate.carrier,
    carrier_resource_type: candidate.carrier === "pe-resource" ? 10 : null,
    carrier_resource_id: candidate.resourceId,
    carrier_section: null,
    // Member roles (entry/module/runtime/data) belong to the standalone
    // classifier; annotation only confirms the carrier layout.
    compile_mode: "unknown",
    nuitka_version: null,
    python_version: null,
    entry_module: null,
    payload_offset: candidate.payloadOffset,
    payload_size: candidate.payloadLength,
    payload_end: payloadEnd,
    payload_compression: toc === undefined ? "unknown" : toc.compression,
    payload_archive_mode:
      toc === undefined
        ? "unknown"
        : toc.compression === "zstd"
          ? "single-stream"
          : "none",
    payload_checksum_layout:
      toc === undefined
        ? "unknown"
        : toc.entryLayout === "toc-with-crc32"
          ? "with-crc32"
          : "without-crc32",
    payload_encrypted: false,
    // TOC and body offsets keep the payload origin they have in root
    // inspection; `payload_offset` already locates that payload inside the
    // member image, so adding it here would publish a second origin under
    // the same field names.
    toc_offset: toc === undefined ? null : toc.tocOffset,
    toc_size: toc === undefined ? null : toc.tocSize,
    body_offset: toc === undefined ? null : toc.bodyOffset,
    body_size: toc === undefined ? null : toc.bodySize,
    zero_padding_bytes: 0,
    trailing_carrier_bytes:
      memberLength >= payloadEnd ? memberLength - payloadEnd : null,
    entry_layout: toc === undefined ? null : toc.entryLayout,
    certificate_table_offset: candidate.certificateTableOffset,
    machine: candidate.machine,
    evidence_source: evidenceSource(candidate.carrier),
  });
};

/**
 * Metadata for a compiled module or accelerated executable: a verifiable
 * constants blob and no payload carrier. The native module shape decides
 * the compile mode, exactly as it does for a metadata-only root.
 */
export const nuitkaMetadataOnlyMetadata = (
  compileMode: "module" | "accelerated" | "unknown",
): NuitkaMetadata =>
  nuitkaMetadataSchema.parse({
    kind: "nuitka",
    layout_family: null,
    layout_revision: null,
    carrier: null,
    carrier_resource_type: null,
    carrier_resource_id: null,
    carrier_section: null,
    compile_mode: compileMode,
    nuitka_version: null,
    python_version: null,
    entry_module: null,
    payload_offset: null,
    payload_size: null,
    payload_end: null,
    payload_compression: "unknown",
    payload_archive_mode: "unknown",
    payload_checksum_layout: "unknown",
    payload_encrypted: false,
    toc_offset: null,
    toc_size: null,
    body_offset: null,
    body_size: null,
    zero_padding_bytes: 0,
    trailing_carrier_bytes: null,
    entry_layout: null,
    certificate_table_offset: null,
    machine: null,
    evidence_source: "module-metadata",
  });

/**
 * The metadata-only annotation of one member image that carries no payload
 * carrier: `annotated` when a verifiable constants blob is located,
 * `absent` otherwise, `limited` when the budget stops the blob search.
 */
export const locateNuitkaMetadataOnlyMember = async (
  image: Buffer,
  metadataReadBytes: number,
): Promise<
  | {
      readonly status: "annotated";
      readonly metadata: NuitkaMetadata;
      readonly limitations: readonly string[];
    }
  | { readonly status: "absent" }
  | { readonly status: "limited" }
> => {
  const verdict = await classifyNuitkaMetadataOnly(image, metadataReadBytes);
  if (verdict.status === "limited") return { status: "limited" };
  if (
    verdict.status !== "located" ||
    verdict.structure.layout !== "metadata-only"
  )
    return { status: "absent" };
  return {
    status: "annotated",
    metadata: nuitkaMetadataOnlyMetadata(verdict.structure.compileMode),
    limitations: verdict.structure.limitations,
  };
};

const ANNOTATION_TRUNCATION_LIMIT_PARAMETER =
  "artifact_limits.nuitka.metadata_read_bytes";
const ANNOTATION_EXPANDED_LIMIT_PARAMETER =
  "artifact_limits.nuitka.expanded_bytes";

/** Recognition of one in-memory member image. The image is already read and
 * spends no metadata budget; every decompression is bounded by the remaining
 * expanded bytes before it is inflated, and what recognition spent is
 * charged once a verdict exists. Returns the annotation limit that stopped
 * recognition, or the located verdict. */
const recognizeMemberImage = async (
  image: Buffer,
  budgets: StandaloneAnnotationBudgets,
  signal?: AbortSignal,
): Promise<
  | { readonly limit: string }
  | {
      readonly location: Exclude<NuitkaCarrierLocation, { status: "limited" }>;
    }
> => {
  const located = await locateNuitkaCarriers(
    image,
    {
      metadataReadBytes: IN_MEMORY_SCAN_ALLOWANCE,
      expandedBytes: budgets.expandedBytes.remaining,
    },
    signal,
  );
  if (located.status === "limited")
    return {
      limit:
        located.parameter === ANNOTATION_EXPANDED_LIMIT_PARAMETER
          ? ANNOTATION_EXPANDED_LIMIT_PARAMETER
          : ANNOTATION_TRUNCATION_LIMIT_PARAMETER,
    };
  if (
    located.status !== "absent" &&
    !budgets.expandedBytes.tryCharge(located.expandedBytesUsed)
  )
    return { limit: ANNOTATION_EXPANDED_LIMIT_PARAMETER };
  return { location: located };
};

/** Annotate one directory member after its bytes classified as a native
 * image. Mutates the occurrence only on a single confirmed carrier. A
 * budget stop returns `truncated` with the limitation text but does not
 * write it on the occurrence: the scan caller discloses the stop at
 * snapshot level only when the scan already confirmed Nuitka evidence,
 * so ordinary directories keep their `main`-era silent inventory. */
/** In-memory read handle for the package probe; it owns no file resource. */
const imageHandle = (image: Buffer): Pick<FileHandle, "read"> => {
  const read = async (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => ({
    bytesRead: image.subarray(position, position + length).copy(buffer, offset),
    buffer,
  });
  return { read } as Pick<FileHandle, "read">;
};

const hasCompetingPyInstallerArchive = async (
  image: Buffer,
  signal?: AbortSignal,
): Promise<boolean> => {
  const observed = await observePyInstallerCookie(
    imageHandle(image) as FileHandle,
    image.length,
    signal,
  );
  return observed.ok && observed.value.state === "located";
};

export const annotateStandaloneDirectoryMember = async (input: {
  readonly reader: Pick<DirectoryArtifactReader, "inspectFile">;
  readonly entry: ArtifactEntry;
  readonly occurrence: ArtifactOccurrence;
  readonly budgets: StandaloneAnnotationBudgets;
  readonly signal?: AbortSignal;
}): Promise<StandaloneMemberAnnotationOutcome> => {
  const { entry, occurrence, budgets, reader, signal } = input;
  const exhausted = (parameter: string): StandaloneMemberAnnotationOutcome => {
    const limitation = `Nuitka standalone annotation stopped: ${parameter} exhausted at ${entry.path}; remaining members were not checked.`;
    return { status: "truncated", limitation };
  };
  // Members with no readable extent, and members above the annotation
  // window, are not examined. The inventory makes no Nuitka claim for them,
  // so their state stays silent rather than recorded as a limitation.
  if (entry.declaredSize === null || entry.declaredSize <= 0)
    return { status: "absent" };
  if (entry.declaredSize > MAX_MEMBER_RANGE_WINDOW_BYTES)
    return { status: "absent" };
  const member = openDirectoryMemberRangeReader(entry, reader, budgets);
  let image: Buffer;
  try {
    const captured = await member.identity();
    image = Buffer.from(await member.read(0, entry.declaredSize, signal));
    const observed = await reader.inspectFile(
      entry,
      async (file) => file.stat({ bigint: true }),
      signal,
    );
    if (
      !sameArtifactMemberIdentity(captured, {
        kind: "directory-file",
        device: observed.dev,
        inode: observed.ino,
        size: observed.size,
        mode: observed.mode,
        mtimeNs: observed.mtimeNs,
        ctimeNs: observed.ctimeNs,
      })
    ) {
      const limitation = `Directory member changed during Nuitka annotation: ${entry.path}; its annotation was discarded (integrity/member-identity).`;
      occurrence.limitations.push(limitation);
      return { status: "identity-changed", limitation };
    }
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) {
      if (cause.reason === "limit")
        return exhausted(ANNOTATION_TRUNCATION_LIMIT_PARAMETER);
      if (cause.reason === "integrity") {
        const limitation = `Directory member changed during Nuitka annotation: ${entry.path}; its annotation was discarded (integrity/member-identity).`;
        occurrence.limitations.push(limitation);
        return { status: "identity-changed", limitation };
      }
    }
    throw cause;
  } finally {
    await member.close();
  }
  const recognition = await recognizeMemberImage(image, budgets, signal);
  if ("limit" in recognition) return exhausted(recognition.limit);
  const location = recognition.location;
  if (location.status === "absent") {
    // A real `.dist` carries no payload carrier: its entry executable and
    // compiled modules are metadata-only structures whose evidence is the
    // constants blob.
    const metadataOnly = await locateNuitkaMetadataOnlyMember(
      image,
      IN_MEMORY_SCAN_ALLOWANCE,
    );
    if (metadataOnly.status === "limited")
      return exhausted(ANNOTATION_TRUNCATION_LIMIT_PARAMETER);
    if (metadataOnly.status === "absent") return { status: "absent" };
    if (await hasCompetingPyInstallerArchive(image, signal)) {
      const limitation = `Directory member ${entry.path} carries both Nuitka evidence and a confirmed PyInstaller CArchive; the competing format claims stay unasserted.`;
      occurrence.limitations.push(limitation);
      return { status: "conflict", limitation };
    }
    occurrence.artifact_format = "nuitka";
    occurrence.format_metadata = metadataOnly.metadata;
    occurrence.limitations.push(...metadataOnly.limitations);
    return { status: "annotated" };
  }
  if (location.status === "conflict" || location.candidates.length !== 1) {
    const limitation =
      location.status === "conflict" && location.stoppedEarly
        ? `At least 2 self-consistent Nuitka carrier candidates in ${entry.path}; admission stopped at the second and later magic sites were not examined. The member stays unannotated.`
        : `${location.candidates.length} self-consistent Nuitka carrier candidates in ${entry.path}; the member stays unannotated.`;
    occurrence.limitations.push(limitation);
    return {
      status: "conflict",
      limitation,
    };
  }
  const candidate = location.candidates[0];
  if (candidate === undefined) return { status: "absent" };
  // The locator confirms the outer framing only; a corrupt per-file zstd
  // frame still has to pass the classifier's bounded head checks, exactly
  // as it would when the same bytes are inspected directly.
  if (candidate.layout !== "toc") {
    const confirmation = await confirmNuitkaStreamCandidate(image, candidate, {
      expandedBytesRemaining: budgets.expandedBytes.remaining,
      memberCount: DEFAULT_NUITKA_READER_LIMITS.member_count,
      memberBytes: DEFAULT_NUITKA_READER_LIMITS.member_bytes,
      ...(signal === undefined ? {} : { signal }),
    });
    if (confirmation.status === "limited")
      return exhausted(
        confirmation.limit === "artifact_limits.nuitka.expanded_bytes"
          ? ANNOTATION_EXPANDED_LIMIT_PARAMETER
          : ANNOTATION_TRUNCATION_LIMIT_PARAMETER,
      );
    if (!budgets.expandedBytes.tryCharge(confirmation.expandedBytesUsed))
      return exhausted(ANNOTATION_EXPANDED_LIMIT_PARAMETER);
    if (confirmation.status !== "located") return { status: "absent" };
  }
  if (await hasCompetingPyInstallerArchive(image, signal)) {
    const limitation = `Directory member ${entry.path} carries both a Nuitka carrier and a confirmed PyInstaller CArchive; the competing format claims stay unasserted.`;
    occurrence.limitations.push(limitation);
    return { status: "conflict", limitation };
  }
  occurrence.artifact_format = "nuitka";
  occurrence.format_metadata = nuitkaMemberMetadata(candidate, member.length);
  return { status: "annotated" };
};
