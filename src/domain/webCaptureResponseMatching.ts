import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

export type ResponseFacts = readonly (string | number | boolean | null)[];
type CountedResponse = { key: string; facts: ResponseFacts; count: number };
type MatchBudget = { remaining: number };
export const defaultResponseMatchWork = 100_000;
// A passive sample has at least seven fields. Charging every candidate for
// its fields plus one bounds the synchronous graph to 50,000 candidate pairs.
export const maximumResponseMatchWork = 400_000;

export const createResponseMatchBudget = (
  limit = defaultResponseMatchWork,
) => ({
  remaining: limit,
  limit,
  limited: false,
});
export type ResponseMatchPolicy = ReturnType<typeof createResponseMatchBudget>;

export const describeResponseMatching = (
  policy: ResponseMatchPolicy,
  fromRequest: boolean,
) => ({
  work_limit: policy.limit,
  source: fromRequest ? ("parameter" as const) : ("default" as const),
  work_used: policy.limit - policy.remaining,
  limited: policy.limited,
  recovery: !policy.limited
    ? null
    : policy.limit < maximumResponseMatchWork
      ? {
          action: "increase_parameter" as const,
          parameter: "max_response_match_work" as const,
          maximum: maximumResponseMatchWork,
        }
      : { action: "compare_narrower_captures" as const },
});

const countRows = (rows: readonly ResponseFacts[]): CountedResponse[] => {
  const distinct = new Map<string, CountedResponse>();
  for (const facts of rows) {
    const key = JSON.stringify(facts);
    const previous = distinct.get(key);
    if (previous) previous.count++;
    else distinct.set(key, { key, facts, count: 1 });
  }
  return [...distinct.values()].sort((a, b) =>
    compareUnicodeCodePoints(a.key, b.key),
  );
};

const partition = (
  rows: readonly CountedResponse[],
  fixed: ReadonlySet<number>,
) => {
  const groups = new Map<string, CountedResponse[]>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.facts.length,
      ...Array.from(fixed, (i) => row.facts[i]),
    ]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
};

const total = (rows: readonly CountedResponse[]) =>
  rows.reduce((n, row) => n + row.count, 0);

/** Undefined means that the remaining work could establish either outcome. */
export const responseSamplesContained = (
  observed: readonly ResponseFacts[],
  complete: readonly ResponseFacts[],
  budget: MatchBudget = createResponseMatchBudget(),
): boolean | undefined => {
  if (observed.length === 0) return true;
  if (observed.length > complete.length) return false;
  const left = countRows(observed);
  const right = countRows(complete);
  const fixed = new Set(left[0]!.facts.keys());
  for (const { facts } of [...left, ...right])
    for (const i of fixed) if (facts[i] == null) fixed.delete(i);
  const previous = partition(left, fixed);
  const next = partition(right, fixed);
  let limited = false;
  for (const key of [...previous.keys()].sort(compareUnicodeCodePoints)) {
    const rows = previous.get(key)!;
    const peers = next.get(key);
    if (!peers || total(rows) > total(peers)) return false;
    const exact = new Map(peers.map((row) => [row.key, row.count]));
    if (rows.every((row) => row.count <= (exact.get(row.key) ?? 0))) continue;
    // A bijection is symmetric. Use the same graph orientation and budget
    // when two complete, equal-size groups are compared in reverse order.
    const orderKey = (group: readonly CountedResponse[]) =>
      JSON.stringify(group.map(({ key, count }) => [key, count]));
    const reverse =
      total(rows) === total(peers) && orderKey(rows) > orderKey(peers);
    const result = reverse
      ? matchCounts(peers, rows, budget)
      : matchCounts(rows, peers, budget);
    if (result === false) return false;
    if (result === undefined) limited = true;
  }
  return limited ? undefined : true;
};

type Edge = { to: number; reverse: number; capacity: number };

/** Capacities carry repeated observations over one edge in a single augmentation. */
const matchCounts = (
  rows: readonly CountedResponse[],
  peers: readonly CountedResponse[],
  budget: MatchBudget,
): boolean | undefined => {
  const comparisonCost =
    rows.length * peers.length * (1 + rows[0]!.facts.length);
  if (comparisonCost > budget.remaining) return undefined;
  budget.remaining -= comparisonCost;
  const source = rows.length + peers.length;
  const sink = source + 1;
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const connect = (from: number, to: number, capacity: number) => {
    const forward = graph[from]!;
    const backward = graph[to]!;
    forward.push({ to, reverse: backward.length, capacity });
    backward.push({ to: from, reverse: forward.length - 1, capacity: 0 });
  };
  for (const [i, row] of rows.entries()) {
    connect(source, i, row.count);
    for (const [j, peer] of peers.entries())
      if (
        row.facts.every(
          (v, k) => v === null || peer.facts[k] === null || v === peer.facts[k],
        )
      )
        connect(i, rows.length + j, Math.min(row.count, peer.count));
  }
  for (const [j, peer] of peers.entries())
    connect(rows.length + j, sink, peer.count);

  let remaining = total(rows);
  while (remaining > 0) {
    const queue = [source];
    const via = new Map<number, Edge>();
    for (let i = 0; i < queue.length && !via.has(sink); i++)
      for (const edge of graph[queue[i]!]!) {
        if (budget.remaining === 0) return undefined;
        budget.remaining--;
        if (edge.capacity === 0 || edge.to === source || via.has(edge.to))
          continue;
        via.set(edge.to, edge);
        queue.push(edge.to);
        if (edge.to === sink) break;
      }
    if (!via.has(sink)) return false;
    const path: Edge[] = [];
    let amount = remaining;
    for (let node = sink; node !== source;) {
      const edge = via.get(node)!;
      path.push(edge);
      amount = Math.min(amount, edge.capacity);
      node = graph[edge.to]![edge.reverse]!.to;
    }
    for (const edge of path) {
      edge.capacity -= amount;
      graph[edge.to]![edge.reverse]!.capacity += amount;
    }
    remaining -= amount;
  }
  return true;
};
