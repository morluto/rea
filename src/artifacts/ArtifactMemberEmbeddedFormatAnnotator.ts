/** Nested member embedded-format annotation.
 *
 * The annotator is driven by the member content hash stream: `observe`
 * receives each chunk once, retains only a bounded window (the whole member
 * up to the annotation window, or just the tail for larger members), and
 * never keeps members in a traversal stack. On `finish` it runs the
 * existing lazy probes over the retained evidence — the Nuitka carrier
 * locator and the PyInstaller CArchive cookie/TOC probes over a
 * buffer-backed handle — and writes exactly one confirmed inner claim to
 * the occurrence's `artifact_format`/`format_metadata`. A member a Nuitka
 * payload declared is the one exception: it keeps that declaration as its
 * provenance, and the claim is recorded beside it as `nested`. A member larger
 * than the annotation window is not abandoned: when its appended-tail
 * trailer reveals a payload start, one bounded pinpoint replay through the
 * `ArtifactMemberRangeReader` confirms that payload. Exhausted budgets
 * record the same limitation and never become negative claims.
 *
 * Budget semantics: the retained evidence is already in memory, so probing
 * it spends no metadata budget; only decompression spends
 * `artifact_limits.nuitka.expanded_bytes`, and the bounded pinpoint replay
 * spends `artifact_limits.nuitka.metadata_read_bytes` through the range
 * reader. A member whose retained evidence yields no claim stays silently
 * unannotated: the inventory makes no Nuitka claim for it, so there is
 * nothing to qualify.
 */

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

/** A probe stopped on a budget: names the parameter that bound the work. */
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

/** What a Nuitka payload member records for a confirmed format in its own
 * bytes: the format, its range inside the member, what its owner named it
 * and the Python it was built for; a nested Nuitka product also keeps its
 * full facts. */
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

/** Cheap native-image sniff used only to stop retaining non-native member
 * bytes early; claims always come from the format owners, never from this
 * filter. */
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

/** A buffer acts as the probe source: the sequential hash stream already
 * paid for these bytes, so probes re-read the retained window without a
 * second I/O pass. */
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

/** Whether `outer` accounts for every byte of `inner`: the inner product is
 * content stored by the outer format, not a competing root claim. */
const claimContains = (outer: EmbeddedClaim, inner: EmbeddedClaim): boolean =>
  outer.start <= inner.start && inner.end <= outer.end;

/** The owning claim for an overlapping pair: a claim that accounts for the
 * other's entire range is the container, and the inner product is content
 * stored by it. Partial overlap without an owner stays a real conflict. */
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

  /** Consume one sequential hash-stream chunk. Called once per chunk in
   * member order; members that do not sniff as a native image are rejected
   * before any retention. */
  observe(chunk: Uint8Array): void {
    if (this.#dormant) return;
    // Count every delivered byte exactly once, including the bytes held in
    // the sniff pending buffer: the declared-extent comparison below needs
    // the whole stream accounted, not only the post-decision tail.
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

  /** Retain only the bytes the configured window can keep. The accepted
   * prefix is at most four bytes; `rest` stays a view until a bounded copy
   * is made, so a whole-member KAY chunk never gets copied twice. */
  #retainDecided(prefix: Buffer, rest: Uint8Array): void {
    const declaredSize = this.#entry.declaredSize;
    if (declaredSize !== null && declaredSize > this.#windowBytes) {
      // Keep only the last window of a large member. A whole-member KAY
      // chunk copies just its final tail; smaller chunks stay as separate
      // owned pieces for #retainTail to trim without concatenating them.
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
    // Whole leading chunks are dropped once they leave the window; only the
    // chunk straddling the window start is trimmed, as a view rather than a
    // copy, so a long member never recopies its retained tail per chunk.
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

  /** Resolve probes over the retained evidence and write at most one claim
   * to the occurrence. The member stays unannotated on conflict, budget
   * exhaustion, or an incomplete hash stream. */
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

  /** Release replay buffers and stream state; a failed release names the
   * retained resource in the occurrence's limitations. */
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

  /** Oversized member: only the retained tail and one bounded pinpoint
   * replay are examined. A confirmed claim records that only the tail was
   * searched; with no claim at all the member stays silently unannotated,
   * because the inventory makes no Nuitka claim that would need qualifying. */
  async #finishTailWindow(
    memberLength: number,
  ): Promise<EmbeddedMemberAnnotationOutcome> {
    const tail = Buffer.concat(this.#tailChunks);
    const windowStart = memberLength - tail.length;
    const claims: EmbeddedClaim[] = [];
    // The retained tail is probed at its real member coordinates. Passing the
    // tail length would make a cookie whose archive starts before the window
    // compute a negative archive start and drop the claim.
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

  /** One bounded replay when the appended-tail
   * trailer names a payload start inside the already-streamed region; the
   * range reader replays exactly that bounded range once. */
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
    // The locator reads the trailer, so hand it the replayed payload
    // followed by those 8 bytes.
    return this.#tailRevealedClaim(
      Buffer.from(payload),
      tail.subarray(tail.length - U64_BYTES),
      payloadStart,
      memberLength,
    );
  }

  /** Directory members re-check the full captured file identity; replayed
   * stream members advance their consumed counter by design, so only the
   * declared extent is compared. */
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

  /** One owner decides whether an appended tail is Nuitka: the carrier
   * locator's self-consistency admission of the stream or of the whole TOC,
   * never a magic sniff here. A bare zstd frame or a magic over bytes that
   * are not a member stream stays unconfirmed. */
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

  /** `undefined` means no confirmed claim. The probe reads the retained
   * in-memory evidence, so it spends no budget. */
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
        toc.value,
        hasEncryptionMarker(toc.value),
      ),
    };
  }

  /** Locates carriers in bytes already held in memory. The scan spends no
   * metadata budget (IN_MEMORY_SCAN_ALLOWANCE), while every decompression
   * during recognition is bounded by the annotator's remaining expanded
   * bytes and charged to it whatever the verdict is, so a rejected candidate
   * can neither overspend the allowance nor inflate first and be judged
   * afterwards. */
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
    // Recognition already stopped at the allowance; the charge records the
    // decompression it performed, for a conflict as for a located carrier.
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
      // A compiled module or accelerated executable nested in an archive
      // carries no payload carrier: its evidence is a verifiable constants
      // blob, found by the rule that decides a metadata-only root image.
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
    // A located candidate only proves the outer framing; the classifier's
    // bounded head checks are what refuse a corrupt per-file zstd frame.
    // Reusing them keeps a nested member's label equal to direct inspection.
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

  /** The owner's member-containment decision for a PyInstaller archive
   * stored inside a Nuitka member. The range is checked against the parsed
   * member content spans, not merely against the payload envelope. */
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
        // A format that owns the other's range keeps every confirmed fact:
        // the inner product is content stored by the outer container (a
        // PyInstaller archive stored inside a Nuitka payload, or vice versa),
        // exactly as the root classification treats a member's contents.
        // `#writeClaim` preserves a member's `nuitka-entry` declaration and
        // records the owner as that member's nested format.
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
      // Non-overlapping claims keep the existing root priority order
      // (PyInstaller before Nuitka); the other claim stays recorded.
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
    // A member a Nuitka payload declared keeps that declaration as its
    // provenance and stays a member in the summary. A confirmed format in its
    // own bytes is recorded beside the declaration, never in its place.
    if (current?.kind === "nuitka-entry") {
      // The declared format is the payload's own, never the path guess the
      // occurrence was created with.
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
