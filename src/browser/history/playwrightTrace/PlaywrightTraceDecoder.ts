import { appendToMapList } from "../../../domain/appendToMapList.js";
import type { StableRegularFileDescriptor } from "../../../filesystem/RegularFile.js";
import type { PlaywrightTracePort } from "../../../ports/playwrightTrace/PlaywrightTracePort.js";
import {
  ArtifactResourceScope,
  type ArtifactEntry,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  withArtifactRegularFile,
  projectStableArtifactFailure,
  hashStableRootArtifactHandle,
  assertArtifactFileSelectedSource,
  ZipArtifactReader,
  truncatedArtifact,
} from "../../../resources/index.js";
import { readFileHandleRange } from "../../../filesystem/readFileHandleRange.js";
import {
  hasTrailingZipArchive,
  hasZipSignature,
  ZIP_SIGNATURE_BYTES,
  zipPackageTruncation,
} from "../../../domain/zipPackageFormat.js";
import {
  AnalysisResourceConstraintError,
  cancelledBy,
  unrecognizedTarget,
} from "../../../domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../../../domain/analysisErrorCancellation.js";
import { fixedAllowanceOptions } from "../../../domain/fixedAllowanceRemediation.js";
import { err, ok } from "../../../domain/result.js";
import {
  playwrightTraceLimitRecovery,
  type PlaywrightTraceLimits,
  PLAYWRIGHT_TRACE_OPERATION as operation,
  PLAYWRIGHT_TRACE_PROVIDER,
  type PlaywrightTrace,
  type TraceMember,
  type TraceStream,
} from "../../../domain/playwrightTrace/playwrightTrace.js";
import type { FileSnapshotPartialObservation } from "../../../domain/fileSnapshotObservation.js";
import { TraceInventory } from "./TraceInventory.js";
import { readTraceStream } from "./TraceStream.js";
import { traceFailure } from "./TraceFailure.js";
import type { AnalysisSettingsReader } from "../../../domain/analysisSettings.js";
import type { ArtifactMemberCount } from "../../../domain/artifactReaderLimits.js";
import { operationZipMemberCount } from "../../../config/artifactMemberCount.js";

const PLAYWRIGHT_TRACE_FORMAT = "playwright-trace";

type SelectedMember = { entry: ArtifactEntry; member: TraceMember };

const assertTraceArchive = async (
  path: string,
  source: StableRegularFileDescriptor,
  size: number,
  signal: AbortSignal | undefined,
) => {
  const read = (offset: number, length: number) =>
    readFileHandleRange(source.handle, offset, length, () =>
      assertArtifactReadActive(signal),
    );
  const prefix = await read(0, Math.min(size, ZIP_SIGNATURE_BYTES));
  const truncation = await zipPackageTruncation(prefix, size);
  if (truncation !== undefined)
    throw truncatedArtifact(
      PLAYWRIGHT_TRACE_FORMAT,
      `Playwright trace ${truncation.reason}.`,
      { offset: 0, field: "header", ...truncation.extent },
    );
  if (!hasZipSignature(prefix) && !(await hasTrailingZipArchive(size, read)))
    throw unrecognizedTarget(
      operation,
      path,
      PLAYWRIGHT_TRACE_FORMAT,
      "Selected file is not a ZIP archive (Playwright trace).",
    );
};

const readStreams = async (
  inventory: TraceInventory,
  reader: ZipArtifactReader,
  selected: SelectedMember[],
  signal?: AbortSignal,
) => {
  const budget = { decodedBytes: 0, limits: inventory.limits };
  const profiles = new Map<string, TraceStream[]>();
  for (const { entry, member } of selected.filter((row) =>
    row.member.path.endsWith(".trace"),
  )) {
    const stream = await readTraceStream({
      inventory,
      reader,
      entry,
      member,
      budget,
      profileKnown: false,
      ...(signal === undefined ? {} : { signal }),
    });
    inventory.streams.push(stream);
    appendToMapList(profiles, member.path, stream);
  }
  for (const { entry, member } of selected.filter((row) =>
    row.member.path.endsWith(".network"),
  )) {
    const expected = member.path.slice(0, -".network".length) + ".trace";
    const paired = profiles.get(expected) ?? [];
    const known =
      paired.length === 1 &&
      paired[0]?.version === 10 &&
      paired[0].state === "supported";
    inventory.streams.push(
      await readTraceStream({
        inventory,
        reader,
        entry,
        member,
        budget,
        profileKnown: known,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  }
};

class TraceArchiveRead {
  inventory: TraceInventory | undefined;
  identity: FileSnapshotPartialObservation | undefined;
  primary: unknown;
  complete: PlaywrightTrace | undefined;
  memberCount: ArtifactMemberCount | undefined = undefined;
  constructor(
    readonly resources: ArtifactResourceScope,
    readonly path: string,
    readonly limits: PlaywrightTraceLimits,
    readonly environment: Readonly<Record<string, string | undefined>>,
    readonly settings: AnalysisSettingsReader | undefined,
    readonly signal?: AbortSignal,
  ) {}

  async run() {
    try {
      const report = await this.resources.run(() =>
        withArtifactRegularFile(
          this.path,
          this.resources,
          this.signal,
          (source) => this.readSource(source),
        ),
      );
      assertArtifactReadActive(this.signal);
      return ok(report);
    } catch (cause) {
      const error = traceFailure(
        this.primary ?? artifactFilePrimaryFacts(cause).cause,
        this.path,
        this.limits,
        this.memberCount,
      );
      const partial =
        this.complete ??
        (this.inventory?.members.length
          ? this.inventory.finish(true)
          : this.identity);
      if (partial !== undefined) error.retainPartialObservation(partial);
      if (this.signal?.aborted)
        analysisErrorWithCancellation(
          error,
          cancelledBy(operation, this.signal),
        );
      return err(
        projectStableArtifactFailure(
          cause,
          error,
          this.path,
          PLAYWRIGHT_TRACE_PROVIDER.id,
          operation,
        ),
      );
    }
  }

  async readSource(source: StableRegularFileDescriptor) {
    if (source.initial.size > this.limits.archive_bytes)
      throw new AnalysisResourceConstraintError(
        operation,
        "file-size",
        `Trace archive exceeds the ${String(this.limits.archive_bytes)}-byte input allowance.`,
        {
          input_bytes: source.initial.size,
          max_archive_bytes: this.limits.archive_bytes,
        },
        playwrightTraceLimitRecovery("archive_bytes", this.limits),
      );
    const hash = await hashStableRootArtifactHandle(
      this.path,
      source.handle,
      source.initial,
      this.signal,
    );
    this.identity = {
      kind: "file-snapshot-hash",
      path: this.path,
      sha256: hash.sha256,
      bytes: hash.bytes,
    };
    const facts = new TraceInventory(
      {
        path: this.path,
        sha256: hash.sha256,
        bytes: hash.bytes,
      },
      this.limits,
    );
    this.inventory = facts;
    await assertTraceArchive(this.path, source, hash.bytes, this.signal);
    const memberCount = operationZipMemberCount(
      this.environment,
      this.settings,
    );
    this.memberCount = memberCount;
    const reader = new ZipArtifactReader(this.path, "zip", {
      maximumMetadataReadBytes: this.limits.metadata_bytes,
      admitted: source,
      memberCount: memberCount.value,
    });
    let outcome:
      | { kind: "completed"; value: PlaywrightTrace }
      | { kind: "failed"; cause: unknown };
    try {
      const selected: SelectedMember[] = [];
      for await (const entry of reader.entries(this.signal)) {
        const member = facts.member(entry);
        if (member.path.endsWith(".trace") || member.path.endsWith(".network"))
          selected.push({ entry, member });
      }
      if (selected.length === 0)
        throw unrecognizedTarget(
          operation,
          this.path,
          PLAYWRIGHT_TRACE_FORMAT,
          "Archive contains no Playwright trace or network stream members.",
        );
      if (!selected.some((row) => row.member.path.endsWith(".network")))
        facts.diagnostic(
          null,
          null,
          "missing-network-member",
          "No network stream was supplied; this does not establish absent traffic.",
        );
      await readStreams(facts, reader, selected, this.signal);
      await assertArtifactFileSelectedSource(
        this.path,
        source,
        "Playwright trace",
      );
      this.complete = facts.finish();
      outcome = { kind: "completed", value: this.complete };
    } catch (cause) {
      this.primary = cause;
      outcome = { kind: "failed", cause };
    }
    const released = await this.resources.release({
      kind: "reader",
      resource: `Playwright ZIP reader for ${this.path}`,
      reader,
    });
    if (outcome.kind === "completed" && this.signal?.aborted) {
      const cancellation = cancelledBy(operation, this.signal, {
        partialObservation: this.complete ?? this.identity,
      });
      this.primary = cancellation;
      outcome = { kind: "failed", cause: cancellation };
    }
    if (released.kind === "failed")
      throw this.resources.cleanupFailure(
        outcome,
        [released],
        this.complete ?? this.identity,
      );
    if (outcome.kind === "failed") throw outcome.cause;
    return outcome.value;
  }
}

export class PlaywrightTraceDecoder implements PlaywrightTracePort {
  #running = false;
  constructor(
    readonly resources: ArtifactResourceScope,
    readonly environment: Readonly<
      Record<string, string | undefined>
    > = process.env,
    readonly settings?: AnalysisSettingsReader,
  ) {}
  async inspect(
    path: string,
    limits: PlaywrightTraceLimits,
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    if (this.#running)
      return err(
        new AnalysisResourceConstraintError(
          operation,
          "capacity",
          "One trace archive import is already active in this decoder.",
          { maximum_concurrent_trace_imports: 1 },
          {
            retryable: true,
            measuredExhaustion: true,
            remediationAction:
              "Wait for the active import to finish, then retry. Queries against retained Evidence do not need another import.",
          },
        ),
      );
    this.#running = true;
    try {
      return await new TraceArchiveRead(
        this.resources,
        path,
        limits,
        this.environment,
        this.settings,
        signal,
      ).run();
    } finally {
      this.#running = false;
    }
  }
}
