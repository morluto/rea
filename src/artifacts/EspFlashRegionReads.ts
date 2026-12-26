import type { FileHandle } from "node:fs/promises";

import type { EspFlashImageMetadata } from "../domain/formatMetadata/firmwareMetadata.js";
import type { EspFlashWrittenExtent } from "../domain/firmware/espFlashLayout.js";
import {
  ESP8266_REGION_REFUSAL,
  createEspImageDecoder,
  recognizeEspImage,
} from "../domain/firmware/espImage.js";
import { firstUnerased } from "../domain/firmware/espImageStructures.js";
import { readArtifactFileChunks } from "../resources/index.js";

const LABEL = "ESP flash image";
const HEADER_BYTES = 24;
const PROBE_BYTES = 32;

export interface EspFlashReadContext {
  readonly handle: FileHandle;
  readonly fileSize: number;
  readonly signal?: AbortSignal | undefined;
}

type EspFlashImageFacts = NonNullable<
  EspFlashImageMetadata["bootloader"]
>["facts"];

const chunks = (
  { handle, signal }: EspFlashReadContext,
  start: number,
  length: number,
): AsyncIterable<Buffer> =>
  readArtifactFileChunks(
    handle,
    { start, end: start + length - 1, signal },
    () => `${LABEL} read cancelled`,
  ) as AsyncIterable<Buffer>;

export const readEspFlashRange = async (
  context: EspFlashReadContext,
  position: number,
  length: number,
): Promise<Buffer> => {
  const available = Math.min(length, context.fileSize - position);
  if (position < 0 || available <= 0) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  for await (const chunk of chunks(context, position, available))
    parts.push(chunk);
  return Buffer.concat(parts);
};

export const firstUnerasedInRange = async (
  context: EspFlashReadContext,
  range: { readonly start: number; readonly length: number },
  assertOpen: () => void,
): Promise<number | undefined> => {
  if (range.length <= 0) return undefined;
  let position = range.start;
  for await (const chunk of chunks(context, range.start, range.length)) {
    assertOpen();
    const found = firstUnerased(chunk, position);
    if (found !== undefined) return found;
    position += chunk.length;
  }
  return undefined;
};

type FileRange = { readonly start: number; readonly length: number };

interface WrittenSegment {
  readonly start: number;
  readonly end: number;
  first: number;
  last: number;
  bytes: number;
}

const coveredSegments = (ranges: readonly FileRange[]): WrittenSegment[] => {
  const deltas = new Map<number, number>();
  for (const { start, length } of ranges) {
    if (length <= 0) continue;
    deltas.set(start, (deltas.get(start) ?? 0) + 1);
    deltas.set(start + length, (deltas.get(start + length) ?? 0) - 1);
  }
  const cuts = [...deltas.keys()].sort((left, right) => left - right);
  const segments: WrittenSegment[] = [];
  let active = 0;
  for (let index = 0; index + 1 < cuts.length; index += 1) {
    const start = cuts[index]!;
    active += deltas.get(start) ?? 0;
    if (active > 0)
      segments.push({
        start,
        end: cuts[index + 1]!,
        first: -1,
        last: -1,
        bytes: 0,
      });
  }
  return segments;
};

const tally = (
  segment: WrittenSegment,
  bytes: Uint8Array,
  position: number,
): void => {
  for (let index = 0; index < bytes.length; index += 1)
    if (bytes[index] !== 0xff) {
      segment.bytes += 1;
      segment.last = position + index;
      if (segment.first < 0) segment.first = segment.last;
    }
};

const readSegments = async (
  context: EspFlashReadContext,
  segments: readonly WrittenSegment[],
  assertOpen: () => void,
): Promise<void> => {
  const start = segments[0]!.start;
  let position = start;
  let current = 0;
  for await (const chunk of chunks(
    context,
    start,
    segments.at(-1)!.end - start,
  )) {
    assertOpen();
    let offset = 0;
    while (offset < chunk.length) {
      const segment = segments[current]!;
      const taken = Math.min(chunk.length - offset, segment.end - position);
      tally(segment, chunk.subarray(offset, offset + taken), position);
      offset += taken;
      position += taken;
      if (position === segment.end) current += 1;
    }
  }
};

const regionExtent = (
  { start, length }: FileRange,
  segments: readonly WrittenSegment[],
): EspFlashWrittenExtent => {
  let first = -1;
  let last = -1;
  let bytes = 0;
  for (const segment of segments) {
    if (segment.start < start || segment.end > start + length) continue;
    bytes += segment.bytes;
    if (first < 0) first = segment.first;
    last = Math.max(last, segment.last);
  }
  return first < 0
    ? { offset: null, end: null, bytes: 0 }
    : { offset: first - start, end: last + 1 - start, bytes };
};

export const writtenExtents = async (
  context: EspFlashReadContext,
  regions: readonly FileRange[],
  assertOpen: () => void,
): Promise<EspFlashWrittenExtent[]> => {
  const segments = coveredSegments(regions.filter(({ length }) => length > 0));
  let run = 0;
  for (let index = 1; index <= segments.length; index += 1)
    if (
      index === segments.length ||
      segments[index]!.start !== segments[index - 1]!.end
    ) {
      await readSegments(context, segments.slice(run, index), assertOpen);
      run = index;
    }
  return regions.map((region) => regionExtent(region, segments));
};

const noImage = (
  status: "erased" | "unrecognized",
  limitations: readonly string[],
): EspFlashImageFacts => ({
  status,
  image: null,
  segments: [],
  signature_blocks: [],
  coverage: null,
  limitations: [...limitations],
});

export const decodeEspFlashImage = async (
  context: EspFlashReadContext,
  region: { readonly start: number; readonly length: number },
  assertOpen: () => void,
): Promise<EspFlashImageFacts> => {
  const prefix = await readEspFlashRange(
    { ...context, fileSize: region.start + region.length },
    region.start,
    PROBE_BYTES,
  );
  if (
    prefix.length > 0 &&
    prefix.subarray(0, HEADER_BYTES).every((byte) => byte === 0xff)
  )
    return noImage("erased", []);
  const recognized = recognizeEspImage(prefix, region.length);
  if (recognized === "esp8266")
    return noImage("unrecognized", [ESP8266_REGION_REFUSAL]);
  if (recognized !== "esp-image")
    return noImage("unrecognized", [
      "The region does not begin with a recognized ESP image header; it may be encrypted or hold other data.",
    ]);
  const decoder = createEspImageDecoder(region.length);
  for await (const chunk of chunks(context, region.start, region.length)) {
    assertOpen();
    decoder.write(chunk);
    if (decoder.satisfied) break;
  }
  const image = decoder.finish();
  if (!image.ok) return noImage("unrecognized", [image.error.message]);
  return {
    status: "esp-image",
    image: image.value.metadata,
    segments: image.value.segments.map(({ metadata }) => ({ ...metadata })),
    signature_blocks: image.value.signatureBlocks.map(({ metadata }) => ({
      ...metadata,
    })),
    coverage: image.value.coverage,
    limitations: [...image.value.limitations],
  };
};
