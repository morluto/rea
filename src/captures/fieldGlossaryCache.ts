import { sha256Hex } from "../kernel/sha256Hex.js";
import type { ParsedFieldGlossaryRecord } from "./parseFieldDiscovery.js";

export interface FieldGlossaryIdentity {
  readonly path: string;
  readonly sha256: string;
  readonly versionBanner: string;
  readonly pluginsDigest: string;
}

export const pluginListDigest = (pluginsReport: string): string =>
  sha256Hex(
    pluginsReport
      .split("\n")
      .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
      .filter((line) => line.length > 0)
      .sort()
      .join("\n"),
    "utf8",
  );

export const FIELD_GLOSSARY_CACHE_BUDGET = 64 * 1024 * 1024;

export const FIELD_GLOSSARY_CACHE_MAX_RECORDS = 1_000_000;

export interface FieldGlossaryCache {
  readonly lookup: (
    identity: FieldGlossaryIdentity,
  ) => readonly ParsedFieldGlossaryRecord[] | undefined;
  readonly store: (
    identity: FieldGlossaryIdentity,
    records: readonly ParsedFieldGlossaryRecord[],
  ) => boolean;
  readonly clear: () => void;
}

export const createFieldGlossaryCache = (): FieldGlossaryCache => {
  let entry:
    | {
        readonly identity: FieldGlossaryIdentity;
        readonly records: readonly ParsedFieldGlossaryRecord[];
      }
    | undefined;
  return {
    lookup(identity) {
      if (entry === undefined) return undefined;
      const current = entry.identity;
      return current.path === identity.path &&
        current.sha256 === identity.sha256 &&
        current.versionBanner === identity.versionBanner &&
        current.pluginsDigest === identity.pluginsDigest
        ? entry.records
        : undefined;
    },
    store(identity, records) {
      let sourceBytes = 0;
      for (const record of records) sourceBytes += record.sourceByteLength;
      if (
        sourceBytes > FIELD_GLOSSARY_CACHE_BUDGET ||
        records.length > FIELD_GLOSSARY_CACHE_MAX_RECORDS
      )
        return false;
      entry = { identity, records: [...records] };
      return true;
    },
    clear() {
      entry = undefined;
    },
  };
};
