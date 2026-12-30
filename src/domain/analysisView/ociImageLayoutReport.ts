import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import {
  ociImageLayoutSchema,
  type OciImageLayout,
  type OciImageLayoutFinding,
} from "../oci/imageLayout.js";
import { createReportStepsReader } from "./analysisViewParent.js";

type Issues = z.core.$ZodIssue[];
type ReportPath = readonly PropertyKey[];
type CheckValue = (
  value: unknown,
  path: ReportPath,
  issues: Issues,
) => Generator<void, void>;
type CheckRow = (
  value: unknown,
  path: ReportPath,
  issues: Issues,
) => Generator<void, void> | void;

const ROWS_PER_CHECKPOINT = 64;

const addIssues = (
  target: Issues,
  error: z.ZodError,
  path: ReportPath,
): void => {
  for (const issue of error.issues)
    target.push({ ...issue, path: [...path, ...issue.path] });
};

function* checkRows(
  schema: z.ZodArray<z.ZodType>,
  value: unknown,
  path: ReportPath,
  issues: Issues,
  checkRow?: CheckRow,
): Generator<void, number> {
  if (!Array.isArray(value) || value.length === 0) {
    const result = schema.safeParse(value);
    if (!result.success) addIssues(issues, result.error, path);
    return 0;
  }

  for (const [index, row] of value.entries()) {
    if (index > 0 && index % ROWS_PER_CHECKPOINT === 0) yield;
    if (checkRow !== undefined) {
      const checked = checkRow(row, [...path, index], issues);
      if (checked !== undefined) yield* checked;
    } else {
      const parsed = schema.element.safeParse(row);
      if (!parsed.success) addIssues(issues, parsed.error, [...path, index]);
    }
  }
  return value.length;
}

const arrayField = (
  schema: z.ZodArray<z.ZodType>,
  checkRow?: CheckRow,
): CheckValue =>
  function* (value, path, issues) {
    yield* checkRows(schema, value, path, issues, checkRow);
  };

const nullableArrayField = (schema: z.ZodArray<z.ZodType>): CheckValue =>
  function* (value, path, issues) {
    if (value !== null) yield* checkRows(schema, value, path, issues);
  };

const objectFields = (
  schema: z.ZodObject,
  fields: Readonly<Record<string, CheckValue>>,
): CheckValue => {
  const entries = Object.entries(fields);
  const header = schema.extend(
    Object.fromEntries(entries.map(([name]) => [name, z.unknown()])),
  );
  return function* (value, path, issues) {
    const parsed = header.safeParse(value);
    if (!parsed.success) addIssues(issues, parsed.error, path);
    if (!isRecord(value)) return;
    for (const [name, check] of entries)
      yield* check(value[name], [...path, name], issues);
  };
};

const { indexes, images, blobs, findings, limitations } =
  ociImageLayoutSchema.shape;
const headerSchema = ociImageLayoutSchema.extend({
  indexes: z.unknown(),
  images: z.unknown(),
  blobs: z.unknown(),
  findings: z.unknown(),
  limitations: z.unknown(),
});
const index = indexes.element;
const descriptor = index.shape.entries.element;
const image = images.element;
const checkDescriptor = objectFields(descriptor, {
  annotations: arrayField(descriptor.shape.annotations),
});
const checkIndex = objectFields(index, {
  entries: arrayField(index.shape.entries, checkDescriptor),
});
const checkImage = objectFields(image, {
  env: arrayField(image.shape.env),
  entrypoint: nullableArrayField(image.shape.entrypoint.unwrap()),
  cmd: nullableArrayField(image.shape.cmd.unwrap()),
  exposed_ports: arrayField(image.shape.exposed_ports),
  volumes: arrayField(image.shape.volumes),
  labels: arrayField(image.shape.labels),
  rootfs_diff_ids: arrayField(image.shape.rootfs_diff_ids),
  history: arrayField(image.shape.history),
  layers: arrayField(image.shape.layers),
});

type SummaryFacts = {
  artifact: OciImageLayout["artifact"];
  coverage: OciImageLayout["coverage"];
  index_count: number;
  image_count: number;
  blob_count: number;
  finding_count: number;
  finding_kinds: OciImageLayoutFinding["kind"][];
  limitations: string[];
};

export const readOciImageLayoutSummary = createReportStepsReader<SummaryFacts>(
  function* (input) {
    const header = headerSchema.safeParse(input);
    if (!isRecord(input)) {
      return {
        success: false,
        error: new z.ZodError(header.success ? [] : header.error.issues),
      };
    }

    const issues: Issues = header.success ? [] : [...header.error.issues];
    const index_count = yield* checkRows(
      indexes,
      input.indexes,
      ["indexes"],
      issues,
      checkIndex,
    );
    const image_count = yield* checkRows(
      images,
      input.images,
      ["images"],
      issues,
      checkImage,
    );
    const blob_count = yield* checkRows(blobs, input.blobs, ["blobs"], issues);
    const kinds = new Set<OciImageLayoutFinding["kind"]>();
    const finding_count = yield* checkRows(
      findings,
      input.findings,
      ["findings"],
      issues,
      (value, path, issues) => {
        const parsed = findings.element.safeParse(value);
        if (parsed.success) kinds.add(parsed.data.kind);
        else addIssues(issues, parsed.error, path);
      },
    );
    const messages: string[] = [];
    yield* checkRows(
      limitations,
      input.limitations,
      ["limitations"],
      issues,
      (value, path, issues) => {
        const parsed = limitations.element.safeParse(value);
        if (parsed.success) messages.push(parsed.data);
        else addIssues(issues, parsed.error, path);
      },
    );
    if (!header.success || issues.length > 0)
      return { success: false, error: new z.ZodError(issues) };
    return {
      success: true,
      data: {
        artifact: header.data.artifact,
        coverage: header.data.coverage,
        index_count,
        image_count,
        blob_count,
        finding_count,
        finding_kinds: [...kinds],
        limitations: messages,
      },
    };
  },
);
