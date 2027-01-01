import { prefixedCanonicalId } from "../../../domain/canonicalDigest.js";
import { Budget } from "../../../domain/budget.js";
import { AnalysisResourceConstraintError } from "../../../domain/analysisErrorCore.js";
import {
  assertArtifactReadActive,
  yieldArtifactRead,
  type ArtifactEntry,
} from "../../../resources/index.js";
import {
  PLAYWRIGHT_TRACE_OPERATION,
  playwrightTraceLimitRecovery,
  type PlaywrightTraceLimits,
  type PlaywrightTrace,
  type TraceEvent,
  type TraceMember,
  type TraceStream,
} from "../../../domain/playwrightTrace/playwrightTrace.js";

const TRACE_EVENTS_PER_YIELD = 128;

const eventCounts = {
  "action-before": "action_before",
  "action-after": "action_after",
  console: "console",
  network: "network",
  screenshot: "screenshots",
} as const satisfies Record<
  TraceEvent["kind"],
  keyof PlaywrightTrace["summary"]
>;

export class TraceInventory {
  readonly members: TraceMember[] = [];
  readonly diagnostics: PlaywrightTrace["diagnostics"] = [];
  readonly #streams: TraceStream[] = [];
  readonly #events: TraceEvent[] = [];
  readonly #paths = new Map<string, TraceMember[]>();
  readonly #facts: Budget;
  #summary: PlaywrightTrace["summary"] = {
    events: 0,
    action_before: 0,
    action_after: 0,
    console: 0,
    network: 0,
    screenshots: 0,
    unavailable_references: 0,
  };
  #incompleteInventory = false;
  constructor(
    readonly artifact: PlaywrightTrace["artifact"],
    readonly limits: PlaywrightTraceLimits,
  ) {
    this.#facts = new Budget(limits.facts_bytes);
  }
  reserve(bytes: number): void {
    this.#facts.charge(
      bytes,
      () =>
        new AnalysisResourceConstraintError(
          PLAYWRIGHT_TRACE_OPERATION,
          "memory",
          `Trace facts exceed the ${String(this.limits.facts_bytes)}-byte retained representation allowance.`,
          { retained_fact_allowance: this.limits.facts_bytes },
          playwrightTraceLimitRecovery("facts_bytes", this.limits),
        ),
    );
  }
  retain(value: unknown): void {
    this.reserve(512 + Buffer.byteLength(JSON.stringify(value)) * 4);
  }
  member(entry: ArtifactEntry): TraceMember {
    const path = entry.sourcePath ?? entry.path;
    this.reserve(
      1024 +
        (path.length +
          entry.path.length +
          entry.limitations.reduce((sum, value) => sum + value.length, 0)) *
          12,
    );
    const row: TraceMember = {
      member_id: prefixedCanonicalId("trace_member", [
        this.artifact.sha256,
        entry.adapterKey,
      ]),
      path,
      logical_path: entry.path,
      kind: entry.kind,
      declared_bytes: entry.declaredSize,
      declared_compressed_bytes: entry.compressedSize,
      encrypted: entry.encrypted,
      decoded: false,
      limitations: [...entry.limitations],
    };
    this.members.push(row);
    this.#incompleteInventory ||= row.limitations.length > 0;
    const matches = this.#paths.get(row.path) ?? [];
    if (matches.length > 0)
      this.diagnostic(
        row,
        null,
        "duplicate-member-path",
        "Archive member names are ambiguous; directory occurrences keep distinct identity.",
      );
    matches.push(row);
    this.#paths.set(row.path, matches);
    return row;
  }
  diagnostic(
    member: TraceMember | null,
    line: number | null,
    code: string,
    message: string,
  ): void {
    const row = {
      diagnostic_id: prefixedCanonicalId("trace_diagnostic", [
        this.artifact.sha256,
        member?.member_id ?? null,
        line,
        code,
        this.diagnostics.length,
      ]),
      member_id: member?.member_id ?? null,
      line,
      code,
      message,
    };
    this.retain(row);
    this.diagnostics.push(row);
  }
  async commitStream(
    stream: TraceStream,
    pending: readonly TraceEvent[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    assertArtifactReadActive(signal);
    const start = this.#events.length;
    const summary = { ...this.#summary };
    try {
      for (let index = 0; index < pending.length; index++) {
        if (
          signal !== undefined &&
          index > 0 &&
          index % TRACE_EVENTS_PER_YIELD === 0
        )
          await yieldArtifactRead(signal);
        const event = pending[index]!;
        for (const reference of event.resource_references) {
          const matches = this.#paths.get(reference.path) ?? [];
          const member = matches.length === 1 ? matches[0] : undefined;
          reference.state =
            matches.length === 0
              ? "missing"
              : matches.length > 1
                ? "ambiguous"
                : member?.kind !== "file" || member.encrypted
                  ? "unavailable"
                  : "present-unread";
          reference.member_id = member?.member_id ?? null;
          reference.matching_members = matches.length;
          if (reference.state !== "present-unread")
            summary.unavailable_references++;
        }
        summary[eventCounts[event.kind]]++;
        this.#events.push(event);
      }
      assertArtifactReadActive(signal);
    } catch (cause) {
      this.#events.length = start;
      throw cause;
    }
    summary.events = this.#events.length;
    this.#summary = summary;
    this.#streams.push(stream);
    this.#incompleteInventory ||= stream.state !== "supported";
  }
  finish(incomplete = false): PlaywrightTrace {
    return {
      kind: "playwright-trace",
      trace_id: prefixedCanonicalId("playwright_trace", [
        this.artifact.sha256,
        10,
      ]),
      decoder_profile: "playwright-trace-v10",
      artifact: this.artifact,
      ordering: "per-stream-source-order-only",
      members: this.members,
      streams: this.#streams,
      events: this.#events,
      diagnostics: this.diagnostics,
      summary: this.#summary,
      source_coverage: {
        recording_completeness: "unknown",
        interpretation:
          incomplete ||
          this.diagnostics.length > 0 ||
          this.#incompleteInventory ||
          this.#summary.unavailable_references > 0
            ? "partial"
            : "scoped",
        resource_contents: "not-decoded",
      },
      limitations: [
        ...(incomplete
          ? [
              "Import stopped before all selected members completed; only fully verified stream facts are included.",
            ]
          : []),
        "Recorded producer declarations are not authenticated. The archive was read offline without browser launch, replay or requests to recorded URLs.",
        "Order is preserved within each source member only; no total order or clock alignment is inferred across trace and network streams.",
        "Only v10 action boundaries, console text/location, network metadata and screencast references are interpreted. Other event types, DOM, context options, most action arguments, results, stacks and resource contents are not analyzed. Original archive bytes remain the complete raw source.",
        "Only decoded stream members have checked decompression/CRC. Resource reference presence does not establish readable content, valid images, observed runtime behavior or complete capture coverage.",
      ],
    };
  }
}
