import { expect, it } from "vitest";

import { xnb } from "../xnb.fixture.js";
import { parseXnbHeader, parseXnbManifest } from "../xnb.js";
import {
  xnbMetadataSchema,
  type XnbMetadata,
} from "../formatMetadata/xnbMetadata.js";
import { summaryRootMetadata } from "./espFlashImageSummary.js";
import { xnbSummaryMetadataSchema } from "./xnbSummary.js";

const metadataOf = (image: Buffer): XnbMetadata => {
  const { headerBytes, facts } = parseXnbHeader(image, image.length);
  const manifest =
    facts.compression === "none"
      ? parseXnbManifest(image.subarray(headerBytes))
      : undefined;
  if (manifest !== undefined && "problem" in manifest)
    throw new Error(manifest.problem);
  return xnbMetadataSchema.parse({
    kind: "xnb",
    file_bytes: image.length,
    ...facts,
    type_readers: manifest?.typeReaders ?? null,
    shared_resource_count: manifest?.sharedResourceCount ?? null,
  });
};

const summarize = (metadata: XnbMetadata) =>
  xnbSummaryMetadataSchema.parse(summaryRootMetadata(metadata));

it("keeps leading type readers and counts the rest of a long list", () => {
  const metadata = metadataOf(
    xnb({
      readers: Array.from({ length: 200 }, (_, index) => [
        `Example.Reader${String(index)}.${"n".repeat(180)}`,
        0,
      ]),
    }),
  );
  expect(JSON.stringify(metadata).length).toBeGreaterThan(40 * 1024);
  const { type_readers: listed } = summarize(metadata);
  const kept = listed?.items.length ?? 0;
  expect(kept).toBeGreaterThan(0);
  expect(listed).toEqual({
    items: metadata.type_readers?.slice(0, kept),
    omitted: 200 - kept,
  });
  expect(JSON.stringify(listed?.items).length).toBeLessThanOrEqual(8 * 1024);
});

it("lists every type reader of an ordinary asset", () => {
  const metadata = metadataOf(xnb());
  expect(summarize(metadata)).toEqual({
    ...metadata,
    kind: "xnb-summary",
    type_readers: { items: metadata.type_readers, omitted: 0 },
  });
});

it("keeps unread type readers null", () => {
  expect(summarize(metadataOf(xnb({ flags: 0x80 }))).type_readers).toBeNull();
});
