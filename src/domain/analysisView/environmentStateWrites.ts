import type { ExtractedState } from "./environmentStateRules.js";
import { EnvironmentStateWriteSimulation } from "./EnvironmentStateWriteSimulation.js";
import type { WriteSimulationInput } from "./environmentStateWriteEffects.js";
import { usesWriteClock } from "./environmentStateWriteRules.js";
import {
  compareOffsetDateTimeInstants,
  type OffsetDateTimeInstant,
} from "../offsetDateTime.js";

const LATEST_END_MS = 8_640_000_000_000_000 - 1000;

const clockStart = (
  records: WriteSimulationInput["records"],
): string | null => {
  if (records.some((record) => record.timing.endMs === undefined)) return null;
  let latest: OffsetDateTimeInstant | undefined;
  for (const record of records) {
    if (
      record.timing.endMs === undefined ||
      Math.abs(record.timing.endMs) > LATEST_END_MS
    )
      continue;
    const end = record.timing.end;
    if (end === undefined) return null;
    if (latest === undefined || compareOffsetDateTimeInstants(end, latest) > 0)
      latest = end;
  }
  return latest === undefined
    ? null
    : new Date(
        (latest.epochSecond + (latest.fraction === "" ? 0 : 1)) * 1000,
      ).toISOString();
};

export const extractWrites = (
  state: Pick<ExtractedState, "views" | "types" | "entities" | "documents">,
  input: Omit<
    WriteSimulationInput,
    "views" | "types" | "entities" | "documents"
  >,
): Pick<
  ExtractedState,
  "writes" | "write_clock" | "views" | "types" | "entities"
> => {
  const simulation = new EnvironmentStateWriteSimulation({
    ...input,
    views: new Map(state.views.map((view) => [view.tool, view])),
    types: state.types,
    entities: state.entities,
    documents: state.documents,
  });
  const writeClock =
    input.chronology.timeline === "recorded-start-time"
      ? clockStart(input.records)
      : null;
  const writes = simulation
    .run()
    .map((plan) =>
      plan.served && writeClock === null && usesWriteClock(plan)
        ? { ...plan, served: false, reason: "unknown-clock" as const }
        : plan,
    );
  const views = simulation.views(state.views);
  const backed = new Set<string>();
  const backedTypes = new Set<string>();
  for (const view of views)
    if (view.shape === "item" || view.shape === "list") {
      backed.add(view.tool);
      backedTypes.add(view.type);
    }
  return {
    writes,
    write_clock: writeClock,
    views,
    types: state.types.filter((type) =>
      backedTypes.has(type.collection_template),
    ),
    entities: state.entities
      .filter((entity) => backedTypes.has(entity.type))
      .map((entity) => ({
        ...entity,
        view_fields: entity.view_fields.filter((view) => backed.has(view.tool)),
      })),
  };
};
