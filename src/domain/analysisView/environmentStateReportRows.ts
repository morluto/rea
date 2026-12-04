import { z } from "zod";
import { jsonValueSchema } from "../jsonValue.js";

export const checkedSchema = z
  .array(z.number().int().nonnegative())
  .describe(
    "Latest init record per request line that the view reproduced from the state.",
  );
export const perResponseSchema = z
  .array(z.string())
  .optional()
  .describe(
    "Top-level members minted per response, such as a request id: a UUID or clock that differed on every repeat of every concrete path the view answers with no write between. Checks leave them out; serving keeps the recorded value, so a served response repeats it.",
  );

export const documentViewSchema = z.strictObject({
  tool: z.string(),
  shape: z.literal("document"),
  checked_record_ordinals: checkedSchema,
  per_response_members: perResponseSchema,
});

export const recordedViewSchema = z.strictObject({
  tool: z.string(),
  shape: z.literal("recorded"),
  reason: z.enum([
    "query-body",
    "method-replay",
    "no-init-recording",
    "body-unusable",
    "no-identity",
    "path-varies",
    "query-varies",
    "fields-differ",
    "envelope-varies",
    "list-differs",
    "rendered-oversize",
  ]),
});

export const stateReportRows = {
  timeline: z
    .enum(["recorded-start-time", "record-order"])
    .describe(
      "Records are ordered by recorded start time, or by record order when any start time is missing.",
    ),
  types: z.array(
    z.strictObject({
      collection_template: z.string(),
      id_field: z.string(),
      id_basis: z
        .enum(["path-parameter", "field-name"])
        .describe(
          "path-parameter: item responses repeat the requested path value in this field; field-name: inferred from listed items as the first identity name, else the first field ending in Id or _id shown distinct across at least two items, that every listed item carries distinctly.",
        ),
      init_before_ordinal: z
        .number()
        .int()
        .nonnegative()
        .nullable()
        .describe(
          "First recorded write whose path root relates to the type; state comes from records that finished before it.",
        ),
      volatile_fields: z
        .array(z.string())
        .describe(
          "Fields whose recorded values changed with no recorded write between; the state keeps the latest.",
        ),
    }),
  ),
  documents: z.array(
    z.strictObject({
      tool: z.string(),
      path: z.string(),
      value: jsonValueSchema,
      record_ordinal: z.number().int().nonnegative(),
    }),
  ),
};
