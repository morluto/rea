import { err, ok, type Result } from "../domain/result.js";
import { cliCommandFor } from "../contracts/cliCommandNames.js";

import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { jsonValueType, type JsonShape } from "../domain/jsonShape.js";
import { isRecord } from "../kernel/isRecord.js";
import { jsonLineParts } from "./jsonOutput.js";
import type { OutputFilterPath } from "./outputFilter.js";

export const JSON_LINES_PROTOCOL = "jsonl/v1";

interface JsonLinesErrorRecord {
  readonly $rea: typeof JSON_LINES_PROTOCOL;
  readonly type: "error";
  readonly ok: false;
  readonly result: unknown;
}

interface JsonLinesMetadataRecord {
  readonly $rea: typeof JSON_LINES_PROTOCOL;
  readonly type: "metadata";
  readonly records: {
    readonly path: readonly string[];
    readonly emitted: number;
    readonly source: number | null;
    readonly filter?: string;
  };
  readonly context: Readonly<Record<string, unknown>> | null;
}

const COLLECTION_KEYS = ["rows", "items", "records", "occurrences"] as const;
const ARTIFACT_COMPARISON = cliCommandFor("compare_artifacts");
const ARTIFACT_COMPARISON_COLLECTION_KEYS = [...COLLECTION_KEYS, "changes"];

const RECORD_BOUNDARIES =
  "JSON Lines needs a top-level array, or exactly one rows, items, records, or occurrences array directly in the result, under page, or under normalized_result.";

const RECORD_BOUNDARY_PATHS = [
  [],
  ["page"],
  ["normalized_result"],
  ["normalized_result", "page"],
] as const;

const JSON_LINES_SELECTION_REMEDIATION =
  "Use --format json for the complete document, or select one record collection with --filter-output.";

interface Collection {
  readonly records: readonly unknown[];
  readonly path: readonly string[];
}

export interface JsonLinesPlan extends Collection {
  readonly context: Readonly<Record<string, unknown>> | undefined;
  readonly sourceRecords: number | null;
  readonly filter: string | undefined;
}

const atPath = (
  value: unknown,
  path: readonly string[],
  scope: "boundary" | "selection" = "boundary",
): unknown => {
  for (const key of path) {
    if (!isRecord(value) && !(scope === "selection" && Array.isArray(value)))
      return undefined;
    if (!Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
};

interface BoundaryExamination {
  readonly found: readonly Collection[];
  readonly rejected: readonly Observation[];
}

const examineBoundaries = (
  value: unknown,
  { command, fullOutput }: Pick<JsonLinesOptions, "command" | "fullOutput">,
): BoundaryExamination => {
  const prefix = fullOutput ? ["data"] : [];
  const data = atPath(value, prefix);
  const found: Collection[] = [];
  const rejected: Observation[] = [];
  for (const boundary of RECORD_BOUNDARY_PATHS) {
    const object = atPath(data, boundary);
    const path = [...prefix, ...boundary];
    if (Array.isArray(object) && boundary.at(-1) !== "page")
      found.push({ records: object, path });
    if (!isRecord(object)) continue;
    const keys =
      command === ARTIFACT_COMPARISON &&
      boundary.length === 1 &&
      boundary[0] === "normalized_result"
        ? ARTIFACT_COMPARISON_COLLECTION_KEYS
        : COLLECTION_KEYS;
    for (const key of keys) {
      if (!Object.hasOwn(object, key)) continue;
      const records = object[key];
      if (Array.isArray(records)) found.push({ records, path: [...path, key] });
      else rejected.push(observe([...path, key], records));
    }
  }
  return { found, rejected };
};

type Shape = JsonShape["root_type"] | "absent";

interface Observation {
  readonly path: readonly (string | number)[];
  readonly shape: Shape;
}

const shapeOf = (value: unknown): Shape => {
  const type = jsonValueType(value);
  if (type !== "object" || typeof value === "object") return type;
  return typeof value === "bigint" ? "number" : "absent";
};

const observe = (
  path: readonly (string | number)[],
  value: unknown,
): Observation => ({ path, shape: shapeOf(value) });

const describe = ({ path, shape }: Observation): string =>
  `${path.length === 0 ? "the result" : path.join(".")} is ${
    shape === "absent" || shape === "null"
      ? shape
      : shape === "array" || shape === "object"
        ? `an ${shape}`
        : `a ${shape}`
  }`;

const selectionPaths = (
  paths: readonly OutputFilterPath[] | undefined,
): string[][] => {
  const selected = new Map<string, string[]>();
  for (const path of paths ?? []) {
    const keys: string[] = [];
    for (const segment of path) {
      if (!("key" in segment)) break;
      keys.push(segment.key);
    }
    selected.set(JSON.stringify(keys), keys);
  }
  return [...selected.values()];
};

const withoutRecords = (
  source: unknown,
  selected: unknown,
  path: readonly string[],
  filtered: boolean,
): Record<string, unknown> | undefined => {
  if (path.length === 0 || !isRecord(source)) return undefined;
  const context = { ...source };
  const selectedObject = isRecord(selected) ? selected : undefined;
  if (
    filtered &&
    Object.hasOwn(source, "evidence_id") &&
    typeof source.evidence_id === "string" &&
    Object.hasOwn(source, "normalized_result")
  ) {
    if (selectedObject && Object.hasOwn(selectedObject, "raw_result"))
      context.raw_result = selectedObject.raw_result;
    else delete context.raw_result;
  }
  const [key, ...rest] = path;
  if (key === undefined) return context;
  if (rest.length === 0) delete context[key];
  else
    context[key] = withoutRecords(
      source[key],
      selectedObject?.[key],
      rest,
      filtered,
    );
  return context;
};

interface JsonLinesOptions {
  readonly command: string;
  readonly source?: unknown;
  readonly filter?: string;
  readonly filterPaths?: readonly OutputFilterPath[];
  readonly fullOutput?: boolean;
}

const selectCollection = (
  selected: unknown,
  source: unknown,
  options: JsonLinesOptions,
  { found, rejected }: BoundaryExamination,
): Result<Collection, AnalysisInputError> => {
  const prefix = options.fullOutput === true ? ["data"] : [];
  const filtered = options.filter !== undefined;
  const selections = selectionPaths(options.filterPaths).filter(
    (path) => path.length > 0,
  );
  const subject =
    filtered && selections.length > 0
      ? `The --filter-output selection ${selections.map((path) => path.join(".")).join(", ")}`
      : "The command result";
  const refuse = (
    statement: string,
    observed: readonly Observation[],
    rule: string,
  ) => {
    const observation = `${subject} ${statement}: ${observed.map(describe).join("; ")}.`;
    return err(
      new AnalysisInputError(
        options.command,
        {
          userMessage: `${observation} ${rule}`,
          remediationAction: JSON_LINES_SELECTION_REMEDIATION,
        },
        [
          {
            path: [filtered ? "filter-output" : "format"],
            reason: "invalid_value",
            message: observation,
            observed: observed.map(({ path, shape }) => ({
              path: [...path],
              shape,
            })),
          },
        ],
      ),
    );
  };
  if (found.length > 1)
    return refuse(
      "is not one JSON Lines record collection",
      found.map(({ path }) => observe(path, [])),
      "Select one with --filter-output.",
    );
  const [collection] = found;
  if (collection === undefined) {
    const [selection] = selections;
    const path =
      selections.length === 1 && selection !== undefined
        ? [...prefix, ...selection]
        : undefined;
    const observed =
      rejected.length > 0
        ? rejected
        : [
            path === undefined
              ? observe(prefix, atPath(selected, prefix))
              : observe(path, atPath(source, path, "selection")),
          ];
    return refuse(
      "is not a JSON Lines record collection",
      observed,
      options.command === ARTIFACT_COMPARISON
        ? `${RECORD_BOUNDARIES} Artifact comparisons also support normalized_result.changes.`
        : RECORD_BOUNDARIES,
    );
  }
  for (const [index, record] of collection.records.entries()) {
    if (isRecord(record) && Object.hasOwn(record, "$rea"))
      return refuse(
        "uses the field JSON Lines reserves for control records",
        [observe([...collection.path, index, "$rea"], record.$rea)],
        "Nested $rea values are ordinary data.",
      );
  }
  return ok(collection);
};

export const prepareJsonLines = (
  selected: unknown,
  options: JsonLinesOptions,
): Result<JsonLinesPlan, AnalysisInputError> => {
  const examination = examineBoundaries(selected, options);
  const source = Object.hasOwn(options, "source") ? options.source : selected;
  const chosen = selectCollection(selected, source, options, examination);
  if (!chosen.ok) return chosen;
  const collection = chosen.value;
  const originalRecords = atPath(source, collection.path);
  const sourceMatches = Array.isArray(originalRecords);
  let context = withoutRecords(
    sourceMatches ? source : selected,
    selected,
    collection.path,
    options.filter !== undefined,
  );
  if (options.filter !== undefined && sourceMatches) {
    for (const peer of examineBoundaries(source, options).found) {
      if (peer.path.join(".") !== collection.path.join("."))
        context = withoutRecords(context, selected, peer.path, true);
    }
  }
  return ok({
    ...collection,
    context,
    sourceRecords: sourceMatches ? originalRecords.length : null,
    filter: options.filter,
  });
};

export const jsonLinesErrorRecord = (
  result: unknown,
): JsonLinesErrorRecord => ({
  $rea: JSON_LINES_PROTOCOL,
  type: "error" as const,
  ok: false as const,
  result,
});

export function* jsonLinesParts(plan: JsonLinesPlan): Generator<string> {
  for (const record of jsonLinesRecords(plan)) {
    yield* jsonLineParts(record);
  }
}

export function* jsonLinesRecords(plan: JsonLinesPlan): Generator<unknown> {
  yield* plan.records;
  if (plan.context !== undefined || plan.path.length > 0) {
    const metadata: JsonLinesMetadataRecord = {
      $rea: JSON_LINES_PROTOCOL,
      type: "metadata",
      records: {
        path: plan.path,
        emitted: plan.records.length,
        source: plan.sourceRecords,
        ...(plan.filter === undefined ? {} : { filter: plan.filter }),
      },
      context: plan.context ?? null,
    };
    yield metadata;
  }
}
