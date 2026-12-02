import { samplesContained } from "./valueCounts.js";

export type ResponseFacts = readonly (string | number | boolean | null)[];

const compatible = (left: ResponseFacts, right: ResponseFacts): boolean =>
  left.length === right.length &&
  left.every(
    (value, index) =>
      value === null || right[index] === null || value === right[index],
  );

/** Each observed response needs a distinct compatible peer in the complete inventory. */
export const responseSamplesContained = (
  observed: readonly ResponseFacts[],
  complete: readonly ResponseFacts[],
): boolean => {
  if (observed.length === 0) return true;
  if (observed.length > complete.length) return false;
  const serialize = (row: ResponseFacts) => JSON.stringify(row);
  if (samplesContained(observed.map(serialize), complete.map(serialize)))
    return true;

  // Only search within rows with the same fully known facts. The first fact
  // fingerprints the redirect chain, selected shapes and comparable initiator.
  const fixed = observed[0]!
    .map((_, index) => index)
    .filter(
      (index) =>
        observed.every((row) => row[index] != null) &&
        complete.every((row) => row[index] != null),
    );
  const group = (rows: readonly ResponseFacts[]) => {
    const groups = new Map<string, ResponseFacts[]>();
    for (const row of rows) {
      const key = JSON.stringify(fixed.map((index) => row[index]));
      const peers = groups.get(key) ?? [];
      peers.push(row);
      groups.set(key, peers);
    }
    return groups;
  };
  const peers = group(complete);
  for (const [key, rows] of group(observed)) {
    const candidates = peers.get(key);
    if (
      candidates === undefined ||
      rows.length > candidates.length ||
      !matchResponses(rows, candidates)
    )
      return false;
  }
  return true;
};

/** An alternating path can move an earlier, less specific observation to another peer. */
const matchResponses = (
  rows: readonly ResponseFacts[],
  peers: readonly ResponseFacts[],
): boolean => {
  const owners = new Map<number, number>();
  const assigned = new Map<number, number>();
  for (let start = 0; start < rows.length; start++) {
    const queue = [start];
    const parents = new Map<number, number>();
    let free: number | undefined;
    for (let i = 0; i < queue.length && free === undefined; i++) {
      const row = queue[i]!;
      for (let peer = 0; peer < peers.length; peer++) {
        if (parents.has(peer) || !compatible(rows[row]!, peers[peer]!))
          continue;
        parents.set(peer, row);
        const owner = owners.get(peer);
        if (owner === undefined) {
          free = peer;
          break;
        }
        queue.push(owner);
      }
    }
    if (free === undefined) return false;
    while (free !== undefined) {
      const row = parents.get(free)!;
      const previous = assigned.get(row);
      owners.set(free, row);
      assigned.set(row, free);
      free = previous;
    }
  }
  return true;
};
