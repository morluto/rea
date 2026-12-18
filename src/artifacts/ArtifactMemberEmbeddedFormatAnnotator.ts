import type { FileHandle } from "node:fs/promises";

import { BinaryReader } from "../domain/binaryContainer.js";
import {
  ArtifactReaderFailure,
  abortIfNeeded,
  type ArtifactEntry,
} from "../resources/index.js";
import type { ArtifactOccurrence } from "../domain/artifactGraph.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import type { NuitkaNestedFormat } from "../domain/nuitka/nuitkaFacts.js";
import {
  sameArtifactMemberIdentity,
  type ArtifactMemberIdentity,
  type ArtifactMemberRangeReader,
  type MemberRangeBudgets,
} from "./ArtifactMemberRangeReader.js";
import {
  locateNuitkaCarriers,
  type NuitkaCarrierLocation,
} from "./nuitka/NuitkaCarrierLocator.js";
import { confirmNuitkaStreamCandidate } from "./nuitka/NuitkaStructureClassifier.js";
import {
  IN_MEMORY_SCAN_ALLOWANCE,
  locateNuitkaMetadataOnlyMember,
  nuitkaMemberMetadata,
} from "./nuitka/NuitkaStandaloneAnnotation.js";
import { claimInsideNuitkaStreamPayload } from "./ArtifactEmbeddedFormatProbes.js";
import {
  observePyInstallerCookie,
  readCArchiveToc,
  PYINSTALLER_COOKIE_SEARCH_BYTES,
} from "./pyinstaller/CArchiveLayout.js";
import { hasEncryptionMarker } from "./pyinstaller/CArchiveMembers.js";
import { cookieMetadata } from "./pyinstaller/PyInstallerMetadata.js";

const U64_BYTES = 8;

const ANNOTATION_METADATA_LIMIT_PARAMETER =
  "artifact_limits.nuitka.metadata_read_bytes";
const ANNOTATION_EXPANDED_LIMIT_PARAMETER =
  "artifact_limits.nuitka.expanded_bytes";

export type EmbeddedMemberFormat = "nuitka" | "pyinstaller";

export type EmbeddedMemberAnnotationOutcome =
  | { readonly status: "annotated" }
  | { readonly status: "absent" }
  | { readonly status: "conflict"; readonly limitation: string }
  | { readonly status: "limited"; readonly limitation: string };

interface EmbeddedBudgetStop {
  readonly limited: true;
  readonly parameter: string;
}

interface EmbeddedClaim {
  readonly format: EmbeddedMemberFormat;
  readonly start: number;
  readonly end: number;
  readonly metadata: NonNullable<ArtifactOccurrence["format_metadata"]>;
}

const nestedFormatOf = (claim: EmbeddedClaim): NuitkaNestedFormat => {
  const { metadata } = claim;
  const nuitka = metadata.kind === "nuitka" ? metadata : undefined;
  const pyinstaller = metadata.kind === "pyinstaller" ? metadata : undefined;
  return {
    format: claim.format,
    offset: claim.start,
    length: claim.end - claim.start,
    layout:
      nuitka !== undefined
        ? (nuitka.layout_family ??
          (nuitka.evidence_source === "module-metadata"
            ? "module-metadata"
            : null))
        : pyinstaller !== undefined
          ? `carchive ${pyinstaller.layout_version}`
          : null,
    python_version:
      nuitka?.python_version ??
      (pyinstaller?.python_major !== null &&
      pyinstaller?.python_major !== undefined &&
      pyinstaller.python_minor !== null &&
      pyinstaller.python_minor !== undefined
        ? `${pyinstaller.python_major}.${pyinstaller.python_minor}`
        : null),
    ...(nuitka === undefined ? {} : { nuitka }),
  };
};

const looksLikeNativeImage = (prefix: Buffer): boolean => {
  const reader = new BinaryReader(prefix, false, "native image sniff");
  if (prefix.length >= 4 && reader.u32(0) === 0x7f454c46) return true;
  if (prefix.length >= 2 && prefix[0] === 0x4d && prefix[1] === 0x5a)
    return true;
  if (prefix.length < 4) return false;
  const little = new BinaryReader(prefix, true, "native image sniff").u32(0);
  if (
    little === 0xfeedface ||
    little === 0xfeedfacf ||
    little === 0xcefaedfe ||
    little === 0xcffaedfe
  )
    return true;
  const big = reader.u32(0);
  return big === 0xcafebabe || big === 0xcafebabf;
};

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

const tailWindowHandle = (
  window: Buffer,
  windowStart: number,
): Pick<FileHandle, "read"> => {
  const read = async (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => {
    if (position < windowStart || position >= windowStart + window.length)
      return { bytesRead: 0, buffer };
    return {
      bytesRead: window.subarray(position - windowStart).copy(buffer, offset),
      buffer,
    };
  };
  return { read } as Pick<FileHandle, "read">;
};

const claimsOverlap = (a: EmbeddedClaim, b: EmbeddedClaim): boolean =>
  a.start < b.end && b.start < a.end;

const claimContains = (outer: EmbeddedClaim, inner: EmbeddedClaim): boolean =>
  outer.start <= inner.start && inner.end <= outer.end;

const claimOwner = (
  first: EmbeddedClaim,
  second: EmbeddedClaim,
): { readonly owner: EmbeddedClaim; readonly inner: EmbeddedClaim } | null => {
  if (claimContains(first, second)) return { owner: first, inner: second };
  if (claimContains(second, first)) return { owner: second, inner: first };
  return null;
};

export class ArtifactMemberEmbeddedFormatAnnotator {
  readonly #entry: ArtifactEntry;
  readonly #occurrence: ArtifactOccurrence;
  readonly #budgets: MemberRangeBudgets;
  readonly #signal: AbortSignal | undefined;
  readonly #rangeReader: ArtifactMemberRangeReader | undefined;
  readonly #windowBytes: number;
  readonly #tailKeepBytes: number;
  #dormant = false;
  #sniffRejected = false;
  #sniffDecided = false;
  #sniffPending: Buffer = Buffer.alloc(0);
  #fullWindow: Buffer[] = [];
  #fullWindowBytes = 0;
  #tailChunks: Buffer[] = [];
  #tailBytes = 0;
  #observedBytes = 0;

  constructor(input: {
    readonly entry: ArtifactEntry;
    readonly occurrence: ArtifactOccurrence;
    readonly budgets: MemberRangeBudgets;
    readonly signal?: AbortSignal;
    readonly rangeReader?: ArtifactMemberRangeReader | undefined;
    readonly annotationWindowBytes?: number;
  }) {
    this.#entry = input.entry;
    this.#occurrence = input.occurrence;
    this.#budgets = input.budgets;
    this.#signal = input.signal;
    this.#rangeReader = input.rangeReader;
    this.#windowBytes = input.annotationWindowBytes ?? 64 * 1024 * 1024;
    this.#tailKeepBytes = Math.min(
      this.#windowBytes,
      Math.max(PYINSTALLER_COOKIE_SEARCH_BYTES, U64_BYTES),
    );
  }

  observe(chunk: Uint8Array): void {
    if (this.#dormant) return;
    this.#observedBytes += chunk.length;
    if (!this.#sniffDecided) {
      const needed = 4 - this.#sniffPending.length;
      if (needed > 0) {
        const piece = chunk.subarray(0, Math.min(needed, chunk.length));
        this.#sniffPending = Buffer.concat([
          this.#sniffPending,
          Buffer.from(piece),
        ]);
        if (this.#sniffPending.length < 4) return;
        if (!looksLikeNativeImage(this.#sniffPending)) {
          this.#rejectSniff();
          return;
        }
        this.#sniffDecided = true;
        const prefix = this.#sniffPending;
        this.#sniffPending = Buffer.alloc(0);
        this.#retainDecided(prefix, chunk.subarray(piece.length));
        return;
      }
      this.#sniffDecided = true;
    }
    this.#retainDecided(Buffer.alloc(0), chunk);
  }

  #retainDecided(prefix: Buffer, rest: Uint8Array): void {
    const declaredSize = this.#entry.declaredSize;
    if (declaredSize !== null && declaredSize > this.#windowBytes) {
      if (rest.length >= this.#tailKeepBytes) {
        this.#retainTail(
          Buffer.from(rest.subarray(rest.length - this.#tailKeepBytes)),
        );
      } else {
        if (prefix.length > 0) this.#retainTail(prefix);
        if (rest.length > 0) this.#retainTail(Buffer.from(rest));
      }
      return;
    }
    if (
      this.#fullWindowBytes + prefix.length + rest.length >
      this.#windowBytes
    ) {
      this.#dormant = true;
      this.#fullWindow = [];
      this.#fullWindowBytes = 0;
      return;
    }
    if (prefix.length > 0) this.#fullWindow.push(prefix);
    if (rest.length > 0) this.#fullWindow.push(Buffer.from(rest));
    this.#fullWindowBytes += prefix.length + rest.length;
  }

  #rejectSniff(): void {
    this.#dormant = true;
    this.#sniffRejected = true;
    this.#sniffPending = Buffer.alloc(0);
  }

  #retainTail(bytes: Buffer): void {
    this.#tailChunks.push(bytes);
    this.#tailBytes += bytes.length;
    let excess = this.#tailBytes - this.#tailKeepBytes;
    while (excess > 0) {
      const head = this.#tailChunks[0]!;
      if (head.length <= excess) {
        this.#tailChunks.shift();
        this.#tailBytes -= head.length;
        excess -= head.length;
      } else {
        this.#tailChunks[0] = head.subarray(excess);
        this.#tailBytes -= excess;
        return;
      }
    }
  }

  async finish(): Promise<EmbeddedMemberAnnotationOutcome> {
    abortIfNeeded(this.#signal);
    if (this.#sniffRejected) return { status: "absent" };
    const declaredSize = this.#entry.declaredSize;
    if (declaredSize === null || !this.#memberFullyObserved(declaredSize))
      return {
        status: "limited",
        limitation: `Nested format annotation skipped for ${this.#entry.path}: the member hash stream did not cover the declared extent; nested formats stay unchecked.`,
      };
    if (this.#tailChunks.length > 0)
      return this.#finishTailWindow(declaredSize);
    if (this.#fullWindowBytes === 0) return { status: "absent" };
    const image = Buffer.concat(this.#fullWindow);
    return this.#finishFullImage(image, declaredSize);
  }

  async dispose(): Promise<void> {
    this.#fullWindow = [];
    this.#fullWindowBytes = 0;
    this.#tailChunks = [];
    this.#tailBytes = 0;
    const rangeReader = this.#rangeReader;
    if (rangeReader === undefined) return;
    const release = await rangeReader.close();
    if (release.kind === "failed")
      this.#occurrence.limitations.push(
        `Nested annotation replay resources were not fully released: ${release.resource}.`,
      );
  }

  #memberFullyObserved(declaredSize: number): boolean {
    return this.#observedBytes === declaredSize;
  }

  async #finishFullImage(
    image: Buffer,
    memberLength: number,
  ): Promise<EmbeddedMemberAnnotationOutcome> {
    const pyInstaller = await this.#pyInstallerClaimFromHandle(
      imageHandle(image),
      memberLength,
    );
    const nuitka = await this.#nuitkaClaimFromImage(image, memberLength);
    if (nuitka !== undefined && "limited" in nuitka)
      return this.#limitedOutcome(nuitka.parameter);
    return this.#combineClaims(
      pyInstaller === undefined ? [] : [pyInstaller],
      nuitka === undefined ? [] : [nuitka],
      memberLength,
      image,
    );
  }

  async #finishTailWindow(
    memberLength: number,
  ): Promise<EmbeddedMemberAnnotationOutcome> {
    const tail = Buffer.concat(this.#tailChunks);
    const windowStart = memberLength - tail.length;
    const claims: EmbeddedClaim[] = [];
    const claimed = await this.#pyInstallerClaimFromHandle(
      tailWindowHandle(tail, windowStart),
      memberLength,
      tail.length,
    );
    if (claimed !== undefined) claims.push(claimed);
    const replay = await this.#replayTailRevealedPayload(tail, memberLength);
    if (replay !== undefined && "limited" in replay)
      return this.#limitedOutcome(replay.parameter);
    if (replay !== undefined) claims.push(replay);
    if (claims.length === 0) return { status: "absent" };
    const limitation = `Nested format not fully examined for ${this.#entry.path}: only the retained tail and one bounded replay were examined above the ${String(this.#windowBytes)}-byte annotation window; the confirmed claim covers that evidence.`;
    this.#occurrence.limitations.push(limitation);
    return this.#combineClaims(claims, [], memberLength);
  }

  async #replayTailRevealedPayload(
    tail: Buffer,
    memberLength: number,
  ): Promise<EmbeddedClaim | undefined | EmbeddedBudgetStop> {
    const rangeReader = this.#rangeReader;
    if (rangeReader === undefined || tail.length < U64_BYTES) return undefined;
    const declared = new BinaryReader(
      tail.subarray(tail.length - U64_BYTES),
      true,
      "nuitka appended-tail trailer",
    ).word(0, 64);
    const payloadLength = Number(declared);
    const payloadStart = memberLength - U64_BYTES - payloadLength;
    if (
      payloadLength <= 0 ||
      payloadStart < 0 ||
      payloadLength > this.#windowBytes ||
      payloadLength > memberLength - U64_BYTES
    )
      return undefined;
    const before = await rangeReader.identity();
    let payload: Uint8Array;
    try {
      payload = await rangeReader.read(
        payloadStart,
        payloadLength,
        this.#signal,
      );
    } catch (cause: unknown) {
      if (cause instanceof ArtifactReaderFailure && cause.reason === "limit")
        return {
          limited: true,
          parameter:
            cause.readerLimit?.parameter ?? ANNOTATION_METADATA_LIMIT_PARAMETER,
        };
      return undefined;
    }
    const after = await rangeReader.identity();
    if (!this.#identityStableThroughReplay(before, after)) return undefined;
    return this.#tailRevealedClaim(
      Buffer.from(payload),
      tail.subarray(tail.length - U64_BYTES),
      payloadStart,
      memberLength,
    );
  }

  #identityStableThroughReplay(
    before: ArtifactMemberIdentity,
    after: ArtifactMemberIdentity,
  ): boolean {
    if (before.kind === "directory-file" && after.kind === "directory-file")
      return sameArtifactMemberIdentity(before, after);
    if (before.kind === "member-stream" && after.kind === "member-stream")
      return before.declaredSize === after.declaredSize;
    return false;
  }

  async #tailRevealedClaim(
    payload: Buffer,
    trailer: Buffer,
    payloadStart: number,
    memberLength: number,
  ): Promise<EmbeddedClaim | undefined | EmbeddedBudgetStop> {
    const replayed = Buffer.concat([payload, trailer]);
    const located = await this.#locateInMemory(replayed);
    if ("limited" in located) return located;
    if (located.status !== "located" || located.candidates.length !== 1)
      return undefined;
    const candidate = located.candidates[0];
    if (candidate === undefined) return undefined;
    return {
      format: "nuitka",
      start: payloadStart + candidate.payloadOffset,
      end: payloadStart + candidate.payloadOffset + candidate.payloadLength,
      metadata: nuitkaMemberMetadata(
        { ...candidate, payloadOffset: payloadStart + candidate.payloadOffset },
        memberLength,
      ),
    };
  }

  async #pyInstallerClaimFromHandle(
    handle: Pick<FileHandle, "read">,
    memberLength: number,
    tailBytes?: number,
  ): Promise<EmbeddedClaim | undefined> {
    abortIfNeeded(this.#signal);
    const observed = await observePyInstallerCookie(
      handle as FileHandle,
      memberLength,
      this.#signal,
      tailBytes,
    );
    if (!observed.ok) return undefined;
    if (observed.value.state !== "located") return undefined;
    const cookie = observed.value.cookie;
    const toc = await readCArchiveToc(
      handle as FileHandle,
      cookie,
      this.#signal,
    );
    if (!toc.ok) return undefined;
    return {
      format: "pyinstaller",
      start: cookie.archiveStart,
      end: cookie.archiveStart + cookie.packageLength,
      metadata: cookieMetadata(
        cookie,
        toc.value.entries,
        hasEncryptionMarker(toc.value.entries),
      ),
    };
  }

  async #locateInMemory(
    image: Buffer,
  ): Promise<NuitkaCarrierLocation | EmbeddedBudgetStop> {
    const location = await locateNuitkaCarriers(
      image,
      {
        metadataReadBytes: IN_MEMORY_SCAN_ALLOWANCE,
        expandedBytes: this.#budgets.expandedBytes.remaining,
      },
      this.#signal,
    );
    if (location.status === "limited")
      return {
        limited: true,
        parameter:
          location.parameter === "artifact_limits.nuitka.expanded_bytes"
            ? ANNOTATION_EXPANDED_LIMIT_PARAMETER
            : ANNOTATION_METADATA_LIMIT_PARAMETER,
      };
    if (
      (location.status === "located" || location.status === "conflict") &&
      !this.#budgets.expandedBytes.tryCharge(location.expandedBytesUsed)
    )
      return { limited: true, parameter: ANNOTATION_EXPANDED_LIMIT_PARAMETER };
    return location;
  }

  async #nuitkaClaimFromImage(
    image: Buffer,
    memberLength: number,
  ): Promise<EmbeddedClaim | undefined | EmbeddedBudgetStop> {
    abortIfNeeded(this.#signal);
    const location = await this.#locateInMemory(image);
    if ("limited" in location) return location;
    if (location.status === "absent") {
      const metadataOnly = await locateNuitkaMetadataOnlyMember(
        image,
        IN_MEMORY_SCAN_ALLOWANCE,
      );
      if (metadataOnly.status === "limited")
        return {
          limited: true,
          parameter: ANNOTATION_METADATA_LIMIT_PARAMETER,
        };
      if (metadataOnly.status === "absent") return undefined;
      return {
        format: "nuitka",
        start: 0,
        end: image.length,
        metadata: metadataOnly.metadata,
      };
    }
    if (location.status !== "located" || location.candidates.length !== 1)
      return undefined;
    const candidate = location.candidates[0];
    if (candidate === undefined) return undefined;
    if (candidate.layout !== "toc") {
      const confirmation = await confirmNuitkaStreamCandidate(
        image,
        candidate,
        {
          expandedBytesRemaining: this.#budgets.expandedBytes.remaining,
          memberCount: DEFAULT_NUITKA_READER_LIMITS.member_count,
          memberBytes: DEFAULT_NUITKA_READER_LIMITS.member_bytes,
          ...(this.#signal === undefined ? {} : { signal: this.#signal }),
        },
      );
      if (confirmation.status === "limited")
        return {
          limited: true,
          parameter:
            confirmation.limit === "artifact_limits.nuitka.expanded_bytes"
              ? ANNOTATION_EXPANDED_LIMIT_PARAMETER
              : ANNOTATION_METADATA_LIMIT_PARAMETER,
        };
      if (
        !this.#budgets.expandedBytes.tryCharge(confirmation.expandedBytesUsed)
      )
        return {
          limited: true,
          parameter: ANNOTATION_EXPANDED_LIMIT_PARAMETER,
        };
      if (confirmation.status !== "located") return undefined;
    }
    return {
      format: "nuitka",
      start: candidate.payloadOffset,
      end: candidate.payloadOffset + candidate.payloadLength,
      metadata: nuitkaMemberMetadata(candidate, memberLength),
    };
  }

  #nestedMemberOwner(
    image: Buffer | undefined,
    first: EmbeddedClaim,
    second: EmbeddedClaim,
  ): { readonly owner: EmbeddedClaim; readonly inner: EmbeddedClaim } | null {
    if (image === undefined) return null;
    const nuitka =
      first.format === "nuitka"
        ? first
        : second.format === "nuitka"
          ? second
          : undefined;
    const inner = nuitka === first ? second : first;
    if (nuitka === undefined || inner.format !== "pyinstaller") return null;
    const metadata = nuitka.metadata;
    if (
      metadata.kind !== "nuitka" ||
      metadata.payload_offset === null ||
      metadata.payload_size === null ||
      metadata.payload_size > IN_MEMORY_SCAN_ALLOWANCE
    )
      return null;
    const start = inner.start - metadata.payload_offset;
    const length = inner.end - inner.start;
    if (length <= 0 || start < 0 || start + length > metadata.payload_size)
      return null;
    const payload = image.subarray(
      metadata.payload_offset,
      metadata.payload_offset + metadata.payload_size,
    );
    return claimInsideNuitkaStreamPayload(
      payload,
      { offset: start, length },
      DEFAULT_NUITKA_READER_LIMITS.member_count,
    )
      ? { owner: nuitka, inner }
      : null;
  }

  #combineClaims(
    pyInstaller: readonly EmbeddedClaim[],
    nuitka: readonly EmbeddedClaim[],
    memberLength: number,
    image?: Buffer,
  ): EmbeddedMemberAnnotationOutcome {
    const claims = [...pyInstaller, ...nuitka];
    if (claims.length === 0) return { status: "absent" };
    const [first, second] = claims;
    if (first !== undefined && second !== undefined) {
      if (claimsOverlap(first, second)) {
        const nested = this.#nestedMemberOwner(image, first, second);
        const contained =
          nested ??
          (first.format === "nuitka" || second.format === "nuitka"
            ? null
            : claimOwner(first, second));
        if (contained !== null) {
          this.#writeClaim(contained.owner);
          return { status: "annotated" };
        }
        const limitation = `Nested format claims from ${first.format} and ${second.format} overlap inside ${this.#entry.path} (${String(first.start)}..${String(first.end)} vs ${String(second.start)}..${String(second.end)} of ${String(memberLength)} bytes); the member stays unannotated (format_conflict).`;
        this.#occurrence.limitations.push(limitation);
        return { status: "conflict", limitation };
      }
      this.#occurrence.limitations.push(
        `A confirmed nested ${second.format} claim (${String(second.start)}..${String(second.end)}) in ${this.#entry.path} was not annotated because the ${first.format} claim has priority.`,
      );
      this.#writeClaim(first);
      return { status: "annotated" };
    }
    const claim = first;
    if (claim === undefined) return { status: "absent" };
    this.#writeClaim(claim);
    return { status: "annotated" };
  }

  #writeClaim(claim: EmbeddedClaim): void {
    const current = this.#occurrence.format_metadata;
    if (current?.kind === "nuitka-entry") {
      this.#occurrence.artifact_format = "nuitka";
      this.#occurrence.format_metadata = {
        ...current,
        nested: nestedFormatOf(claim),
      };
      return;
    }
    this.#occurrence.artifact_format = claim.format;
    this.#occurrence.format_metadata = claim.metadata;
  }

  #limitedOutcome(parameter: string): EmbeddedMemberAnnotationOutcome {
    const limitation = `Nested format not fully examined for ${this.#entry.path}: ${parameter} was exhausted before all embedded package evidence was checked; the member stays unannotated.`;
    this.#occurrence.limitations.push(limitation);
    return { status: "limited", limitation };
  }
}
