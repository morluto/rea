import { writeSpanIndex } from "./environmentStateRules.js";
import type {
  StateRecordChronology,
  StateRecordFacts,
} from "../environment/StateRecordChronology.js";

export interface RewriteSpan {
  readonly type: string;
  readonly earlier: number;
  readonly later: number;
}

export const rewriteCuts = (
  spans: readonly RewriteSpan[],
  writes: readonly StateRecordFacts[],
  byOrdinal: ReadonlyMap<number, StateRecordFacts>,
  chronology: StateRecordChronology,
): Map<string, StateRecordFacts> => {
  const possibleWrite = writeSpanIndex(writes, chronology);
  const cuts = new Map<string, number>();
  for (const span of spans) {
    const earlier = byOrdinal.get(span.earlier);
    const later = byOrdinal.get(span.later);
    if (earlier === undefined || later === undefined) continue;
    const index = possibleWrite(earlier, later);
    if (index !== undefined)
      cuts.set(span.type, Math.min(index, cuts.get(span.type) ?? index));
  }
  return new Map([...cuts].map(([type, index]) => [type, writes[index]!]));
};
