import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { vsixPackageSchema, type VsixPackage } from "../vsix/vsixPackage.js";
import { createReportStepsReader } from "./analysisViewParent.js";

const ROWS_PER_CHECKPOINT = 64;
const fields = vsixPackageSchema.shape;
const ids = fields.extension_dependencies.shape;
const contributes = fields.contributes.shape;
const countOnlyArrays = {
  extension_kind: fields.extension_kind,
  enabled_api_proposals: fields.enabled_api_proposals,
  assets: fields.assets,
  contents: fields.contents,
  interesting_members: fields.interesting_members,
  duplicate_paths: fields.duplicate_paths,
};
const idsHeader = fields.extension_dependencies.extend({
  vsixmanifest: z.unknown(),
  package_json: z.unknown(),
});
const headerSchema = vsixPackageSchema.extend({
  identity_disagreements: z.unknown(),
  activation_events: z.unknown(),
  contributes: fields.contributes.extend({
    keys: z.unknown(),
    commands: z.unknown(),
  }),
  extension_dependencies: idsHeader,
  extension_pack: idsHeader,
  extension_kind: z.unknown(),
  enabled_api_proposals: z.unknown(),
  assets: z.unknown(),
  contents: z.unknown(),
  interesting_members: z.unknown(),
  duplicate_paths: z.unknown(),
  limitations: z.unknown(),
});

function* scanRows<Row>(
  schema: z.ZodArray<z.ZodType<Row>>,
  input: unknown,
  path: readonly PropertyKey[],
  issues: z.core.$ZodIssue[],
  visit?: (row: Row) => void,
): Generator<void, number> {
  if (!Array.isArray(input) || input.length === 0) {
    const result = schema.safeParse(input);
    if (!result.success)
      for (const issue of result.error.issues)
        issues.push({ ...issue, path: [...path, ...issue.path] });
    return 0;
  }

  let index = 0;
  for (const row of input) {
    if (index > 0 && index % ROWS_PER_CHECKPOINT === 0) yield;
    const result = schema.element.safeParse(row);
    if (result.success) visit?.(result.data);
    else
      for (const issue of result.error.issues)
        issues.push({ ...issue, path: [...path, index, ...issue.path] });
    index++;
  }
  return index;
}

type SummarySource = Pick<
  VsixPackage,
  | "artifact"
  | "vsix_identity"
  | "package_identity"
  | "identity_disagreements"
  | "engine"
  | "target_platform"
  | "entry_points"
  | "signatures"
  | "vsixmanifest"
  | "package_json"
  | "coverage"
  | "limitations"
> & {
  activation_event_count: number;
  eager_activation_event_count: number;
  contribute_key_count: number;
  command_count: number;
  content_count: number;
  interesting_member_count: number;
};

export const readVsixSummarySource = createReportStepsReader<SummarySource>(
  function* (input) {
    const header = headerSchema.safeParse(input);
    if (!isRecord(input))
      return {
        success: false,
        error: new z.ZodError(header.success ? [] : header.error.issues),
      };

    const issues = header.success ? [] : [...header.error.issues];
    const disagreements: VsixPackage["identity_disagreements"] = [];
    yield* scanRows(
      fields.identity_disagreements,
      input.identity_disagreements,
      ["identity_disagreements"],
      issues,
      (row) => disagreements.push(row),
    );
    let eager_activation_event_count = 0;
    const activation_event_count = yield* scanRows(
      fields.activation_events,
      input.activation_events,
      ["activation_events"],
      issues,
      (row) => {
        if (row.eager) eager_activation_event_count++;
      },
    );
    let contribute_key_count = 0;
    if (isRecord(input.contributes)) {
      contribute_key_count = yield* scanRows(
        contributes.keys,
        input.contributes.keys,
        ["contributes", "keys"],
        issues,
      );
      yield* scanRows(
        contributes.commands,
        input.contributes.commands,
        ["contributes", "commands"],
        issues,
      );
    }
    for (const key of ["extension_dependencies", "extension_pack"] as const) {
      const value = input[key];
      if (!isRecord(value)) continue;
      for (const manifest of ["vsixmanifest", "package_json"] as const)
        if (value[manifest] !== null)
          yield* scanRows(
            ids[manifest].unwrap(),
            value[manifest],
            [key, manifest],
            issues,
          );
    }
    const counts = { contents: 0, interesting_members: 0 };
    for (const [key, schema] of Object.entries(countOnlyArrays)) {
      const count = yield* scanRows<unknown>(schema, input[key], [key], issues);
      if (key === "contents" || key === "interesting_members")
        counts[key] = count;
    }
    const limitations: string[] = [];
    yield* scanRows(
      fields.limitations,
      input.limitations,
      ["limitations"],
      issues,
      (row) => limitations.push(row),
    );

    if (!header.success || issues.length > 0)
      return { success: false, error: new z.ZodError(issues) };
    const {
      artifact,
      vsix_identity,
      package_identity,
      engine,
      target_platform,
      entry_points,
      signatures,
      vsixmanifest,
      package_json,
      coverage,
      contributes: { commands_total },
    } = header.data;
    return {
      success: true,
      data: {
        artifact,
        vsix_identity,
        package_identity,
        identity_disagreements: disagreements,
        engine,
        target_platform,
        entry_points,
        signatures,
        vsixmanifest,
        package_json,
        coverage,
        limitations,
        activation_event_count,
        eager_activation_event_count,
        contribute_key_count,
        command_count: commands_total,
        content_count: counts.contents,
        interesting_member_count: counts.interesting_members,
      },
    };
  },
);
