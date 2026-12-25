import { appendToMapList } from "../appendToMapList.js";
import { parseUrlQueryParameterNames } from "../recordedTransportUrl.js";
import type { ObservedEntity } from "./environmentStateMerge.js";
import { appliesOrder } from "../environment/environmentStateOrderParameters.js";

const RANDOM = new Set(["random", "rand", "shuffle", "seed"]);

const defaultOrder = (query: string | null | undefined): boolean => {
  for (const name of parseUrlQueryParameterNames(query ?? ""))
    if (appliesOrder(name) || RANDOM.has(name.toLowerCase())) return false;
  return true;
};

export const orderByWholeLines = (
  entities: Iterable<ObservedEntity>,
  queryOf: (ordinal: number) => string | null | undefined,
): void => {
  const collections = new Map<string, ObservedEntity[]>();
  for (const entity of entities) {
    const key = `${entity.type}\u0000${entity.collection}`;
    appendToMapList(collections, key, entity);
  }
  for (const members of collections.values()) {
    const lines = new Map<number, { position: number; listed: number }>();
    for (const entity of members)
      for (const observation of entity.observations) {
        if (observation.item) continue;
        const line = lines.get(observation.ordinal);
        if (line === undefined)
          lines.set(observation.ordinal, {
            position: observation.position,
            listed: 1,
          });
        else line.listed += 1;
      }
    let first: [number, number] | undefined;
    for (const [ordinal, line] of lines)
      if (
        line.listed === members.length &&
        (first === undefined || line.position < first[1]) &&
        defaultOrder(queryOf(ordinal))
      )
        first = [ordinal, line.position];
    if (first === undefined) continue;
    for (const entity of members) {
      const sighting = entity.observations.find(
        (observation) => !observation.item && observation.ordinal === first[0],
      )!;
      entity.order = [sighting.position, sighting.index];
    }
  }
};
