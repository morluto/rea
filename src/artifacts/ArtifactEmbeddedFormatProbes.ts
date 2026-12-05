import {
  probeBunStandaloneGraph,
  type BunStandaloneProbe,
} from "./bun/BunModuleGraphLayout.js";
import {
  locateDenoStandalone,
  type DenoStandaloneProbe,
} from "./deno/DenoStandaloneLocation.js";
import {
  resolveArtifactReaderLimits,
  type ArtifactReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type {
  StableRegularFileDescriptor,
  RegularFileState,
} from "../filesystem/RegularFile.js";
import {
  regularFileState,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";
import { findDotnetBundleHeader } from "./dotnet/DotnetBundle.js";
import {
  locateManagedImage,
  type ManagedImageLocationResult,
} from "./dotnet/ManagedImageLocation.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  ArtifactReaderFailure,
  abortIfNeeded,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { locateGodotPck, type GodotPckLocation } from "./GodotPckLocation.js";
import {
  locateNodeSea,
  type NodeSeaLocation,
} from "./nodeSea/NodeSeaLocation.js";
import {
  observePyInstallerCookie,
  type PyInstallerCookie,
  type PyInstallerCookieObservation,
} from "./pyinstaller/CArchiveLayout.js";
import { pyInstallerReaderFailure } from "./pyinstaller/PyInstallerFailure.js";
import { classifyNuitkaStructure } from "./nuitka/NuitkaStructureClassifier.js";
import type {
  NuitkaStructureProbe,
  NuitkaLocatedStructure,
} from "../domain/nuitka/NuitkaStructureProbe.js";
import { parseKaxKayStream } from "../domain/nuitka/NuitkaKaxKayStreamParser.js";
import { NUITKA_KAX_MAGIC } from "../domain/nuitka/NuitkaWireFormat.js";

const NODE_SEA_ISOLATED_LIMIT_PARAMETERS = new Set([
  "artifact_limits.node_sea.recognition_header_count",
  "artifact_limits.node_sea.recognition_load_command_bytes",
  "artifact_limits.node_sea.blob_bytes",
]);
const NUITKA_EXPANDED_LIMIT_PARAMETER = "artifact_limits.nuitka.expanded_bytes";

/** True for a Nuitka verdict the file size alone produced: no byte of the
 * image was examined, so the verdict says nothing about this image. */
export const gatedBySize = (nuitka: NuitkaStructureProbe): boolean =>
  nuitka.status === "limited" && nuitka.sizeGated === true;

/** Completed observations and explicit recognition limits; null alone is examined absence. */
export interface ArtifactEmbeddedFormatProbeFacts {
  readonly sourceState: RegularFileState;
  readonly readerLimits?: ArtifactReaderLimits;
  readonly bunStandalone?: BunStandaloneProbe;
  readonly denoStandalone?: DenoStandaloneProbe;
  readonly godotPck?: GodotPckLocation | null;
  readonly nodeSea?: NodeSeaLocation | null;
  readonly nodeSeaRecognitionFailure?: ArtifactReaderFailure;
  readonly dotnetBundleHeaderOffset?: number | null;
  readonly managedImage?: ManagedImageLocationResult;
  readonly pyInstaller?: PyInstallerCookieObservation;
  readonly nuitka?: NuitkaStructureProbe;
}

/** Share format observations only across admissions of the same unchanged regular file. */
export class ArtifactEmbeddedFormatProbes {
  #facts: ArtifactEmbeddedFormatProbeFacts;

  constructor(
    path: string,
    private readonly source: StableRegularFileDescriptor,
    private readonly signal?: AbortSignal,
    previous?: ArtifactEmbeddedFormatProbeFacts,
    private readonly limits: ArtifactReaderLimits = resolveArtifactReaderLimits(),
  ) {
    abortIfNeeded(signal);
    if (
      previous !== undefined &&
      !sameRegularFileState(previous.sourceState, source.initial)
    )
      throw new ArtifactReaderFailure(
        "integrity",
        `Root artifact changed before inventory: ${path}`,
        { integrityCheck: "container-identity" },
      );
    const reusable =
      previous !== undefined &&
      JSON.stringify(previous.readerLimits) === JSON.stringify(limits);
    if (previous !== undefined && !reusable) {
      const {
        bunStandalone: _bun,
        nodeSea: _sea,
        nodeSeaRecognitionFailure: _seaLimit,
        nuitka: _nuitka,
        ...facts
      } = previous;
      this.#facts = { ...facts, readerLimits: limits };
    } else
      this.#facts = previous ?? {
        sourceState: regularFileState(source.initial),
        readerLimits: limits,
      };
  }

  async godotPck(prefix?: Uint8Array): Promise<GodotPckLocation | undefined> {
    abortIfNeeded(this.signal);
    if (this.#facts.godotPck !== undefined)
      return this.#facts.godotPck ?? undefined;
    const location = await locateGodotPck(
      this.source.handle,
      this.source.initial.size,
      this.signal,
      prefix,
    );
    this.#facts = { ...this.#facts, godotPck: location ?? null };
    return location;
  }

  async nodeSea(): Promise<NodeSeaLocation | undefined> {
    abortIfNeeded(this.signal);
    if (this.#facts.nodeSeaRecognitionFailure !== undefined) return undefined;
    if (this.#facts.nodeSea !== undefined)
      return this.#facts.nodeSea ?? undefined;
    try {
      const location = await locateNodeSea(
        this.source.handle,
        this.source.initial.size,
        this.signal,
        this.limits.node_sea,
      );
      this.#facts = { ...this.#facts, nodeSea: location ?? null };
      return location;
    } catch (cause) {
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.readerLimit !== undefined &&
        NODE_SEA_ISOLATED_LIMIT_PARAMETERS.has(cause.readerLimit.parameter)
      ) {
        abortIfNeeded(this.signal);
        this.recordNodeSeaRecognitionFailure(cause);
        return undefined;
      }
      throw cause;
    }
  }

  recordNodeSeaRecognitionFailure(failure: ArtifactReaderFailure): void {
    const { nodeSea: _sea, ...facts } = this.#facts;
    this.#facts = { ...facts, nodeSeaRecognitionFailure: failure };
  }

  async pyInstaller(): Promise<PyInstallerCookie | undefined> {
    abortIfNeeded(this.signal);
    if (this.#facts.pyInstaller !== undefined)
      return this.#facts.pyInstaller.state === "located"
        ? this.#facts.pyInstaller.cookie
        : undefined;
    const found = await observePyInstallerCookie(
      this.source.handle,
      this.source.initial.size,
      this.signal,
    );
    abortIfNeeded(this.signal);
    if (!found.ok) throw pyInstallerReaderFailure(found.error);
    this.#facts = { ...this.#facts, pyInstaller: found.value };
    return found.value.state === "located" ? found.value.cookie : undefined;
  }

  async dotnetBundle(): Promise<number | undefined> {
    abortIfNeeded(this.signal);
    if (this.#facts.dotnetBundleHeaderOffset !== undefined)
      return this.#facts.dotnetBundleHeaderOffset ?? undefined;
    // An apphost inside a recognized CArchive cannot claim its outer carrier.
    const packaged = await this.pyInstaller();
    const header = await findDotnetBundleHeader(
      this.source.handle,
      this.source.initial.size,
      this.signal,
      packaged?.archiveStart ?? this.source.initial.size,
    );
    abortIfNeeded(this.signal);
    this.#facts = { ...this.#facts, dotnetBundleHeaderOffset: header ?? null };
    return header;
  }

  /** Where a managed PE keeps its metadata and embedded resources. */
  async managedImage(): Promise<ManagedImageLocationResult> {
    abortIfNeeded(this.signal);
    if (this.#facts.managedImage !== undefined) return this.#facts.managedImage;
    const observed = await locateManagedImage(
      (offset, length) =>
        readFileHandleRange(
          this.source.handle,
          offset,
          Math.max(0, Math.min(length, this.source.initial.size - offset)),
          () => abortIfNeeded(this.signal),
        ),
      this.source.initial.size,
    );
    abortIfNeeded(this.signal);
    this.#facts = { ...this.#facts, managedImage: observed };
    return observed;
  }

  async bunStandalone(): Promise<BunStandaloneProbe> {
    abortIfNeeded(this.signal);
    if (this.#facts.bunStandalone !== undefined)
      return this.#facts.bunStandalone;
    const observed = await probeBunStandaloneGraph(
      this.source.handle,
      this.source.initial.size,
      this.signal,
      this.limits.bun,
    );
    abortIfNeeded(this.signal);
    this.#facts = { ...this.#facts, bunStandalone: observed };
    return observed;
  }

  async denoStandalone(): Promise<DenoStandaloneProbe> {
    abortIfNeeded(this.signal);
    if (this.#facts.denoStandalone !== undefined)
      return this.#facts.denoStandalone;
    const packaged = await this.pyInstaller();
    const observed = await locateDenoStandalone(
      this.source.handle,
      this.source.initial.size,
      this.signal,
      packaged === undefined
        ? undefined
        : {
            start: packaged.archiveStart,
            end: packaged.archiveStart + packaged.packageLength,
          },
    );
    abortIfNeeded(this.signal);
    this.#facts = { ...this.#facts, denoStandalone: observed };
    return observed;
  }

  /**
   * Recognition gaps that leave coverage unknown: a verdict the budget
   * stopped after it examined bytes of this image, or an unresolved
   * conflict. A Nuitka verdict the file size alone produced is disclosed by
   * `recognitionNotes` instead.
   */
  recognitionLimitations(): string[] {
    const { bunStandalone, nodeSeaRecognitionFailure, nuitka } = this.#facts;
    return [
      ...(bunStandalone?.status === "limited"
        ? [
            `Bun graph recognition remains unknown: ${bunStandalone.failure.message}`,
          ]
        : []),
      ...(nodeSeaRecognitionFailure === undefined
        ? []
        : [
            `Node SEA recognition remains unknown: ${nodeSeaRecognitionFailure.message}`,
          ]),
      ...(nuitka === undefined || gatedBySize(nuitka)
        ? []
        : nuitka.status === "limited"
          ? [`Nuitka structure recognition remains unknown: ${nuitka.message}`]
          : nuitka.status === "unsupported" || nuitka.status === "conflict"
            ? [`Nuitka structure recognition is unresolved: ${nuitka.message}`]
            : []),
    ];
  }

  /**
   * Recognition skipped before any byte of this image was examined: the
   * whole-image size gate. The gap is still disclosed, so an image that may
   * carry a Nuitka payload is never reported as examined, but it says
   * nothing about how much of the artifact was inventoried and so does not
   * make coverage unknown. Without it every ordinary executable above
   * `artifact_limits.nuitka.metadata_read_bytes` lost its coverage.
   */
  recognitionNotes(): string[] {
    const { nuitka } = this.#facts;
    return nuitka !== undefined &&
      nuitka.status === "limited" &&
      gatedBySize(nuitka)
      ? [`Nuitka structure recognition remains unknown: ${nuitka.message}`]
      : [];
  }

  async nuitka(): Promise<NuitkaStructureProbe> {
    abortIfNeeded(this.signal);
    if (this.#facts.nuitka !== undefined) return this.#facts.nuitka;
    // A changed Nuitka reader limit never reuses the cached verdict; the
    // constructor already dropped the fact in that case.
    const probe = await classifyNuitkaStructure(
      this.source.handle,
      this.source.initial.size,
      this.signal,
      {
        metadataReadBytes: this.limits.nuitka.metadata_read_bytes,
        expandedBytes: this.limits.nuitka.expanded_bytes,
        memberCount: this.limits.nuitka.member_count,
      },
    );
    // A confirmed carrier whose decompression exceeds the budget is a
    // refused admission, never an unknown package: the reader would have
    // refused it the same way once recognition had located the structure.
    if (
      probe.status === "limited" &&
      probe.limit === NUITKA_EXPANDED_LIMIT_PARAMETER
    )
      throw artifactReaderLimitFailure(
        NUITKA_EXPANDED_LIMIT_PARAMETER,
        this.limits.nuitka.expanded_bytes,
        "bytes",
        undefined,
        "capacity",
      );
    this.#facts = { ...this.#facts, nuitka: probe };
    return probe;
  }

  /**
   * Whether one confirmed range claim lies fully inside a KAX/KAY member's
   * stored data span, which proves the claim is a nested member format
   * rather than a same-level overlap. Any read, budget or parse failure
   * keeps the claim (fail-closed conflict), and TOC layouts never prove
   * nesting here because their body accounting does not fix member
   * boundaries without the load phase.
   */
  async nestedInNuitkaStreamMember(
    claim: { readonly offset: number; readonly length: number | null },
    structure: Extract<NuitkaLocatedStructure, { layout: "kax-kay-stream" }>,
  ): Promise<boolean> {
    if (claim.length === null) return false;
    const start = claim.offset - structure.payloadOffset;
    const end = start + claim.length;
    if (start < 0 || end > structure.payloadLength) return false;
    const budget = this.limits.nuitka.metadata_read_bytes;
    if (structure.payloadLength > budget) return false;
    const payload = Buffer.alloc(structure.payloadLength);
    const read = await this.source.handle.read(
      payload,
      0,
      structure.payloadLength,
      structure.payloadOffset,
    );
    if (read.bytesRead !== structure.payloadLength) return false;
    const parsed = parseKaxKayStream({
      payload,
      dialect: structure.dialect,
      closedCarrier: structure.carrier === "pe-resource",
      carrierLength: structure.payloadLength,
    });
    if (parsed.status !== "parsed") return false;
    // Member content offsets live in the parser's post-magic stream
    // coordinates; only the plaintext (KAX and per-file KAY) layouts keep
    // them comparable to payload offsets. A KAY global frame stores
    // members inside a compressed stream whose span positions cannot be
    // mapped back, so nesting stays unproven there (fail-closed).
    if (parsed.archiveMode === "single-stream") return false;
    const streamStart = NUITKA_KAX_MAGIC.length;
    return parsed.entries.some((entry) => {
      const span = entry.contentOffset;
      const length = entry.compressedSize ?? entry.declaredSize;
      if (span === null || length === null) return false;
      const spanStart = span + streamStart;
      return start >= spanStart && end <= spanStart + length;
    });
  }

  completedFacts(): ArtifactEmbeddedFormatProbeFacts {
    return this.#facts;
  }
}
