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
import { ArtifactReaderFailure, abortIfNeeded } from "../resources/index.js";
import { locateGodotPck, type GodotPckLocation } from "./GodotPckLocation.js";
import type { QtResourceCollection } from "../domain/qtResourceFormat.js";
import { locateEmbeddedQtResources } from "./QtResourceLocation.js";
import { artifactFileByteSource } from "./ArtifactFileRange.js";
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

const NODE_SEA_ISOLATED_LIMIT_PARAMETERS = new Set([
  "artifact_limits.node_sea.recognition_header_count",
  "artifact_limits.node_sea.recognition_load_command_bytes",
  "artifact_limits.node_sea.blob_bytes",
]);

export interface ArtifactEmbeddedFormatProbeFacts {
  readonly sourceState: RegularFileState;
  readonly readerLimits?: ArtifactReaderLimits;
  readonly bunStandalone?: BunStandaloneProbe;
  readonly denoStandalone?: DenoStandaloneProbe;
  readonly godotPck?: GodotPckLocation | null;
  readonly qtResources?: readonly QtResourceCollection[];
  readonly qtResourceRecognitionFailure?: ArtifactReaderFailure;
  readonly nodeSea?: NodeSeaLocation | null;
  readonly nodeSeaRecognitionFailure?: ArtifactReaderFailure;
  readonly dotnetBundleHeaderOffset?: number | null;
  readonly managedImage?: ManagedImageLocationResult;
  readonly pyInstaller?: PyInstallerCookieObservation;
}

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
        qtResources: _qt,
        qtResourceRecognitionFailure: _qtLimit,
        nodeSea: _sea,
        nodeSeaRecognitionFailure: _seaLimit,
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
      artifactFileByteSource(
        this.source.handle,
        this.source.initial.size,
        this.signal,
        prefix,
      ),
      this.signal,
    );
    this.#facts = { ...this.#facts, godotPck: location ?? null };
    return location;
  }

  async qtResources(): Promise<readonly QtResourceCollection[]> {
    abortIfNeeded(this.signal);
    if (this.#facts.qtResources !== undefined) return this.#facts.qtResources;
    try {
      const qtResources = await locateEmbeddedQtResources(
        artifactFileByteSource(
          this.source.handle,
          this.source.initial.size,
          this.signal,
        ),
        this.limits.qt_rcc,
        this.signal,
      );
      this.#facts = { ...this.#facts, qtResources };
      return qtResources;
    } catch (cause: unknown) {
      if (
        !(cause instanceof ArtifactReaderFailure) ||
        cause.readerLimit === undefined
      )
        throw cause;
      abortIfNeeded(this.signal);
      this.#facts = {
        ...this.#facts,
        qtResources: [],
        qtResourceRecognitionFailure: cause,
      };
      return [];
    }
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
    const packaged = await this.pyInstaller();
    const header = await findDotnetBundleHeader(
      artifactFileByteSource(
        this.source.handle,
        this.source.initial.size,
        this.signal,
      ),
      this.signal,
      packaged?.archiveStart ?? this.source.initial.size,
    );
    abortIfNeeded(this.signal);
    this.#facts = { ...this.#facts, dotnetBundleHeaderOffset: header ?? null };
    return header;
  }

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
      artifactFileByteSource(
        this.source.handle,
        this.source.initial.size,
        this.signal,
      ),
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

  recognitionLimitations(): string[] {
    const {
      bunStandalone,
      nodeSeaRecognitionFailure,
      qtResourceRecognitionFailure,
    } = this.#facts;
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
      ...(qtResourceRecognitionFailure === undefined
        ? []
        : [
            `Qt resource recognition remains unknown: ${qtResourceRecognitionFailure.message}`,
          ]),
    ];
  }

  completedFacts(): ArtifactEmbeddedFormatProbeFacts {
    return this.#facts;
  }
}
