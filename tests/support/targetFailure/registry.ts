import { readdir } from "node:fs/promises";

import type { TargetFailureKind } from "../../../src/domain/targetFailure.js";

export interface TargetFailureCase {
  readonly name: string;
  readonly kind: TargetFailureKind;
  readonly bytes: (root: string) => Buffer | Promise<Buffer>;
  readonly facts?: Readonly<Record<string, string | number>>;
  readonly cli?: readonly string[];
  readonly mcp?: Readonly<Record<string, unknown>>;
  readonly identity: boolean;
  readonly partialResult?: Readonly<Record<string, unknown>>;
}

export interface TargetFailureReader {
  readonly operation: string;
  readonly session?: true;
  readonly available?: boolean;
  readonly cases: readonly TargetFailureCase[];
}

export const targetFailureReaders = (
  readers: readonly TargetFailureReader[],
): readonly TargetFailureReader[] => readers;

const READERS = new URL("./readers/", import.meta.url);

export const loadTargetFailureReaders = async (): Promise<
  readonly TargetFailureReader[]
> => {
  const modules = (await readdir(READERS))
    .filter((name) => name.endsWith(".ts"))
    .sort();
  const readers: TargetFailureReader[] = [];
  for (const name of modules) {
    const module = (await import(new URL(name, READERS).href)) as {
      readonly default?: readonly TargetFailureReader[];
    };
    if (module.default === undefined)
      throw new Error(`Target failure module ${name} has no default export`);
    readers.push(...module.default);
  }
  const seen = new Set<string>();
  for (const { operation, cases } of readers)
    for (const { name } of cases) {
      const key = `${operation}/${name}`;
      if (seen.has(key)) throw new Error(`Duplicate conformance case ${key}`);
      seen.add(key);
    }
  return readers;
};
