import { z } from "zod";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { digestSchema } from "../digests.js";
import { ok } from "../result.js";
import type { WebNetworkCapture } from "../webNetworkCapture.js";
import { pageViewCoverage } from "./analysisViewCoverage.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { readRecordedResponseBody } from "./recordedResponseBody.js";

export const captureResponseSearchRequestSchema = z.strictObject({
  kind: z.literal("capture-response-search"),
  literal: z
    .string()
    .min(1)
    .describe("Case-sensitive text to find in retained HAR response bodies."),
  max_body_bytes: z
    .int()
    .positive()
    .default(16 * 1024 * 1024)
    .describe(
      "Search complete bodies up to this many decoded bytes; raise this per-call budget to include larger bodies.",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const captureResponseSearchResultFields = {
  kind: z.literal("capture-response-search"),
  view: captureResponseSearchRequestSchema.omit({ literal: true }).extend({
    literal_sha256_utf16le: digestSchema,
  }),
  items: z.array(
    z.strictObject({
      record_ordinal: z.int().nonnegative(),
      body_pointer: z.string(),
    }),
  ),
  source_records: z.strictObject({
    total: z.int().nonnegative(),
    retained: z.int().nonnegative(),
    searched: z.int().nonnegative(),
    unavailable: z.int().nonnegative(),
    over_body_limit: z.int().nonnegative(),
  }),
};

export const projectCaptureResponseSearch = <
  Shared extends { readonly parent_evidence_id: string },
>(
  report: WebNetworkCapture,
  request: z.output<typeof captureResponseSearchRequestSchema>,
  shared: Shared,
) => {
  const { literal, ...selection } = request;
  const view = {
    ...selection,
    literal_sha256_utf16le: sha256Hex(literal, "utf16le"),
  };
  const source_records = {
    total: report.total_records,
    retained: report.records.length,
    searched: 0,
    unavailable: 0,
    over_body_limit: 0,
  };
  const indices: number[] = [];
  for (const [index, record] of report.records.entries()) {
    const body = readRecordedResponseBody(record, view.max_body_bytes);
    if (
      body.bodyCut ||
      (body.bodyText !== null &&
        Buffer.byteLength(body.bodyText, body.bodyEncoding ?? "utf8") >
          view.max_body_bytes)
    ) {
      source_records.over_body_limit++;
    } else if (body.bodyText === null || body.bodyEncoding !== undefined) {
      source_records.unavailable++;
    } else {
      source_records.searched++;
      if (body.bodyText.includes(literal)) indices.push(index);
    }
  }
  const envelope = { ...shared, kind: view.kind, view, source_records };
  const page = selectByteBoundedViewRows(
    indices,
    view,
    {
      matches: undefined,
      project: (index) => ({
        record_ordinal: report.records[index]!.ordinal,
        body_pointer: `/normalized_result/records/${index}/reported/response/content/text`,
      }),
    },
    byteBoundedItemsPageOwner(
      shared.parent_evidence_id,
      "matching HAR response",
      envelope,
    ),
  );
  if (!page.ok) return page;
  const { rows, total } = page.value;
  return ok({
    ...envelope,
    items: rows,
    coverage: pageViewCoverage(view.offset, rows.length, total),
  });
};
