import type { Client } from "@modelcontextprotocol/client";
import { expect, onTestFinished, vi } from "vitest";

import type { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { cancelledToolCall } from "./cancelledToolCall.js";

type Visit = (row?: unknown) => void;
type Identify = (value: unknown) => unknown;
type Restore = () => void;

export const cancelledViewScan = async ({
  client,
  session,
  parent,
  total,
  watch,
  view = { kind: "summary" },
}: {
  readonly client: Client;
  readonly session: Pick<BinarySession, "recordsForAnalysis">;
  readonly parent: Evidence;
  readonly total: number;
  readonly watch: (visit: Visit) => readonly Restore[];
  readonly view?: Readonly<Record<string, unknown>>;
}): Promise<Evidence> => {
  const recordIds = () =>
    session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
  const before = recordIds();
  expect(before).toContain(parent.evidence_id);
  const request = {
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view,
    },
  };
  const cancelled = cancelledToolCall(client, request);
  const visited = new Set<unknown>();
  const add = visited.add.bind(visited);
  const restores = watch((row = {}) => {
    if (visited.size === 0) cancelled.cancelNextTurn();
    add(row);
  });
  const restore = () => {
    for (const undo of restores) undo();
  };
  onTestFinished(restore);
  await cancelled.run();
  restore();
  expect.soft(visited.size).toBeLessThan(total);
  expect.soft(cancelled.replies).toEqual([]);
  expect(recordIds()).toEqual(before);
  await expect(client.ping()).resolves.toEqual({});

  const retry = await client.callTool(request);
  expect(retry.isError, JSON.stringify(retry.content)).not.toBe(true);
  const evidence = parseEvidence(retry.structuredContent);
  expect(evidence.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
  });
  return evidence;
};

const visitKnown = (identify: Identify, visit: Visit) => (value: unknown) => {
  const row = identify(value);
  if (row !== undefined) visit(row);
};

export const watchOwnKeys = (identify: Identify, visit: Visit): Restore => {
  const ownKeys = Reflect.ownKeys;
  const seen = visitKnown(identify, visit);
  const spy = vi.spyOn(Reflect, "ownKeys").mockImplementation((value) => {
    seen(value);
    return ownKeys(value);
  });
  return () => spy.mockRestore();
};

export const watchSafeParse = (
  schema: { safeParse(...args: never[]): unknown },
  identify: Identify,
  visit: Visit,
): Restore => {
  const parse = schema.safeParse;
  const seen = visitKnown(identify, visit);
  const spy = vi
    .spyOn(schema, "safeParse")
    .mockImplementation((...args: never[]) => {
      seen(args[0]);
      return Reflect.apply(parse, schema, args);
    });
  return () => spy.mockRestore();
};

type RowMethod =
  | "iterator"
  | "values"
  | "entries"
  | "map"
  | "filter"
  | "reduce";

export const watchRows = (
  expected: readonly unknown[],
  method: RowMethod,
  identify: Identify,
  visit: Visit,
): Restore => {
  const sample = [0, Math.floor(expected.length / 2), expected.length - 1];
  const identities = sample.map((index) => identify(expected[index]));
  expect(identities).not.toContain(undefined);
  const matches = (rows: readonly unknown[]) =>
    rows.length === expected.length &&
    sample.every((index, at) => identify(rows[index]) === identities[at]);
  const prototype: Record<PropertyKey, unknown> = Array.prototype as never;
  const key = method === "iterator" ? Symbol.iterator : method;
  const original = prototype[key] as (...args: unknown[]) => unknown;
  prototype[key] = function (this: unknown[], ...args: unknown[]) {
    if (!matches(this)) return Reflect.apply(original, this, args);
    const [callback, ...rest] = args;
    if (typeof callback === "function")
      return Reflect.apply(original, this, [
        function (this: unknown, ...row: unknown[]) {
          visit(row[method === "reduce" ? 1 : 0]);
          return Reflect.apply(callback, this, row);
        },
        ...rest,
      ]);
    const rows = Reflect.apply(original, this, args) as ArrayIterator<unknown>;
    const next = rows.next.bind(rows);
    rows.next = () => {
      const step = next();
      if (step.done !== true)
        visit(method === "entries" ? (step.value as unknown[])[1] : step.value);
      return step;
    };
    return rows;
  };
  return () => {
    prototype[key] = original;
  };
};
