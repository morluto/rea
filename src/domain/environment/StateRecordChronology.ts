import { z } from "zod";
import type { OffsetDateTimeInstant } from "../offsetDateTime.js";

export const stateTimelineSchema = z
  .enum(["recorded-start-time", "record-order"])
  .describe(
    "Records are ordered by recorded start time, or by record order when any start time is missing.",
  );

export type StateTimeline = z.output<typeof stateTimelineSchema>;

export interface StateRecordFacts {
  readonly ordinal: number;
  readonly method: string;
  readonly path: string;
  readonly query: string | undefined;
  readonly status: number | null;
  readonly timing: {
    readonly start:
      | { readonly instant: OffsetDateTimeInstant; readonly ms: number }
      | undefined;
    readonly end: OffsetDateTimeInstant | undefined;
    readonly endMs: number | undefined;
  };
}

export class StateRecordChronology {
  readonly positions: ReadonlyMap<number, number>;

  constructor(
    records: readonly StateRecordFacts[],
    readonly timeline: StateTimeline,
  ) {
    this.positions = new Map(
      records.map((record, index) => [record.ordinal, index]),
    );
  }

  startMs(record: StateRecordFacts): number | undefined {
    return this.timeline === "record-order"
      ? this.positions.get(record.ordinal)
      : record.timing.start?.ms;
  }

  endMs(record: StateRecordFacts): number | undefined {
    return this.timeline === "record-order"
      ? this.positions.get(record.ordinal)
      : record.timing.endMs;
  }

  completedBefore(left: StateRecordFacts, right: StateRecordFacts): boolean {
    const end = this.endMs(left);
    const start = this.startMs(right);
    return end !== undefined && start !== undefined && end <= start;
  }
}
