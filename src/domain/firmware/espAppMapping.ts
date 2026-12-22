import { z } from "zod";
import {
  artifactRootOccurrence,
  artifactGraphManifestSchema,
  artifactOccurrenceSchema,
} from "../artifactGraph.js";
import type { InventorySet } from "../artifactInventoryEvidence.js";
import {
  espImageMetadataSchema,
  espImageSegmentMetadataSchema,
} from "../formatMetadata/firmwareMetadata.js";
import { offset, uint32, sha256Hex } from "../formatMetadata/primitives.js";
import { completeOrUnknownCoverageSchema } from "../coverage.js";
import { err, ok, type Result } from "../result.js";
import { espAppChipSchema, type EspAppChip } from "./espAppChip.js";
import {
  espChipForId,
  espDeclaredPageBytes,
  espSegmentPlacement,
} from "./espChips.js";
import {
  ESP_IMAGE_SEGMENT_HEADER_BYTES,
  offsetText,
} from "./espImageStructures.js";

const addressEnd = 0x1_0000_0000;

export interface EspAppSelection {
  readonly occurrenceId: string;
  readonly chip: EspAppChip;
}

const mappingRangeSchema = espImageSegmentMetadataSchema.extend({
  classification: z.enum(["mapped", "loaded"]),
  app_offset: offset,
  dump_offset: offset,
  flash_address: uint32,
});

export const espAppMappingSchema = z.strictObject({
  manifest_id: artifactGraphManifestSchema.shape.manifest_id,
  root_sha256: sha256Hex,
  occurrence_id: artifactOccurrenceSchema.shape.occurrence_id,
  logical_path: artifactOccurrenceSchema.shape.logical_path,
  slot_sha256: sha256Hex,
  flash_offset: uint32,
  table_address: uint32,
  slot_offset: offset,
  slot_length: offset,
  image_end: offset,
  partial_partition: z
    .strictObject({
      allocated_bytes: offset,
      captured_bytes: offset,
      verified_image_end: offset,
      image_coverage: completeOrUnknownCoverageSchema,
      limitations: z.array(z.string()),
    })
    .exactOptional(),
  chip: espImageMetadataSchema.shape.chip
    .unwrap()
    .extend({ target: espAppChipSchema, isa: z.literal("riscv") }),
  mmu_page_bytes: z.number().int().positive().exactOptional(),
  entry: uint32,
  ranges: z.array(mappingRangeSchema).min(1),
});
export type EspAppMapping = z.output<typeof espAppMappingSchema>;

export type EspAppMappingRefusal =
  | {
      readonly kind: "chip-mismatch";
      readonly declaredChip: EspAppChip;
      readonly message: string;
    }
  | {
      readonly kind:
        | "wrong-source"
        | "invalid-occurrence"
        | "encrypted-partition"
        | "unbacked-partition"
        | "conflicting-app-facts"
        | "unrecognized-app"
        | "undescribed-trailing"
        | "short-image"
        | "image-integrity"
        | "unknown-image-coverage"
        | "unsupported-chip"
        | "unknown-segment"
        | "unbacked-segment"
        | "conflicting-load-ranges"
        | "unbacked-entry";
      readonly message: string;
    };

const refuse = (
  kind: Exclude<EspAppMappingRefusal["kind"], "chip-mismatch">,
  message: string,
) => err({ kind, message });

type EspInventory = Pick<InventorySet, "manifest" | "occurrences" | "nodes">;

export const selectEspAppMapping = (
  inventory: EspInventory,
  selection: EspAppSelection,
): Result<EspAppMapping, EspAppMappingRefusal> => {
  const mapping = mapPartition(
    inventory,
    inventory.occurrences.find(
      (row) => row.occurrence_id === selection.occurrenceId,
    ),
  );
  if (!mapping.ok || mapping.value.chip.target === selection.chip)
    return mapping;
  const declaredChip = mapping.value.chip.target;
  return err({
    kind: "chip-mismatch",
    declaredChip,
    message: `The app header declares ${declaredChip}. The requested chip was ${selection.chip}.`,
  });
};

export const hasMappableEspApp = (inventory: EspInventory): boolean =>
  inventory.occurrences.some(
    (row) =>
      row.format_metadata?.kind === "esp-flash-partition" &&
      row.format_metadata.type === 0 &&
      mapPartition(inventory, row).ok,
  );

const mapPartition = (
  inventory: EspInventory,
  slot: EspInventory["occurrences"][number] | undefined,
): Result<EspAppMapping, EspAppMappingRefusal> => {
  const { manifest, nodes } = inventory;
  const root = artifactRootOccurrence(inventory);
  const layout = root?.format_metadata;
  if (
    root === undefined ||
    layout?.kind !== "esp-flash-image" ||
    manifest.root_format !== "esp-flash-image"
  )
    return refuse(
      "wrong-source",
      "Select an ESP flash inventory as the source.",
    );

  const partition = slot?.format_metadata;
  if (
    slot === undefined ||
    slot.parent_occurrence_id !== root.occurrence_id ||
    slot.entry_kind !== "file" ||
    partition?.kind !== "esp-flash-partition" ||
    partition.type !== 0
  )
    return refuse(
      "invalid-occurrence",
      "Select an app partition occurrence ID from this exact ESP flash inventory.",
    );
  if (partition.encrypted || slot.encrypted)
    return refuse(
      "encrypted-partition",
      "The selected partition declares encryption. Select a plaintext app partition.",
    );

  const location = slot.source_location;
  const node = nodes.find((row) => row.artifact_id === slot.artifact_id);
  const origin = layout.flash_offset.value;
  const flashAddress = partition.flash_address;
  if (
    location === null ||
    location.length === 0 ||
    node === undefined ||
    slot.hash_status !== "verified" ||
    node.size !== location.length ||
    location.length > partition.size ||
    location.offset + origin !== flashAddress ||
    flashAddress + location.length > addressEnd ||
    root.declared_size === null ||
    location.offset + location.length > root.declared_size
  )
    return refuse(
      "unbacked-partition",
      "The captured partition span lacks a matching verified content record or flash extent. Reinspect the dump with the correct flash offset and partition table address.",
    );

  const apps = layout.apps.filter(
    (app) =>
      app.partition_index === partition.index && app.path === slot.logical_path,
  );
  if (apps.length > 1)
    return refuse(
      "conflicting-app-facts",
      "Multiple image records claim this partition occurrence. Reinspect the selected ESP flash dump.",
    );
  const facts = apps[0]?.facts;
  if (facts?.status !== "esp-image" || facts.image === null)
    return refuse(
      "unrecognized-app",
      "This occurrence has no recognized ESP app image. Check the selected partition and capture its complete image header.",
    );
  const { image } = facts;

  const trailing = image.undescribed_trailing[0];
  if (trailing !== undefined)
    return refuse(
      "undescribed-trailing",
      `Found ${String(trailing.length)} unexplained trailing bytes at app offset ${offsetText(trailing.offset)}. Check the partition extent and trailing bytes before mapping.`,
    );

  const imageEnd = image.image_end;
  if (imageEnd === null || imageEnd > location.length) {
    for (const segment of facts.segments) {
      const dataOffset = segment.header_offset + ESP_IMAGE_SEGMENT_HEADER_BYTES;
      const available = Math.max(0, location.length - dataOffset);
      if (available < segment.data_len)
        return refuse(
          "short-image",
          `Segment ${String(segment.index)} has ${String(available)} of ${String(segment.data_len)} bytes. Obtain the rest of the segment and the image trailer.`,
        );
    }
    if (
      image.checksum.status === "valid" &&
      image.appended_sha256.status === "unavailable"
    )
      return refuse(
        "short-image",
        "The captured segments and checksum are present. Obtain the complete appended SHA-256.",
      );
    return refuse(
      "short-image",
      "The complete ESP image extent is unavailable. Obtain the rest of the declared segments and image trailer.",
    );
  }
  if (
    image.checksum.status === "valid" &&
    image.appended_sha256.status === "not-appended"
  )
    return refuse(
      "image-integrity",
      "Checksum valid. The image omits the appended SHA-256 (not-appended) required for a verified map. To locate stored bytes, use the inventory view with collection occurrences and this ID in occurrence_ids. Read source_location for the partition offset and length.",
    );
  const checksumOffset = image.checksum.offset;
  if (
    image.checksum.status !== "valid" ||
    image.appended_sha256.status !== "valid"
  )
    return refuse(
      "image-integrity",
      `Image checksum status is ${image.checksum.status} and appended SHA-256 status is ${image.appended_sha256.status}. Select an intact image with a valid checksum and appended digest.`,
    );
  if (checksumOffset === null || checksumOffset >= imageEnd)
    return refuse(
      "image-integrity",
      "The verified checksum has no location within the image extent. Reinspect the dump to check the image trailer.",
    );

  const partial = location.length < partition.size;
  if (
    facts.coverage === null ||
    (!partial && facts.coverage !== "complete") ||
    image.header.segment_count !== facts.segments.length
  )
    return refuse(
      "unknown-image-coverage",
      "Image coverage is unresolved. Check the declared segments and capture the complete image and trailer.",
    );

  const chip = espAppMappingSchema.shape.chip.safeParse(image.chip).data;
  if (chip === undefined)
    return refuse(
      "unsupported-chip",
      `The app header declares ${image.chip?.target ?? `unknown chip ID ${offsetText(image.header.chip_id)}`}. Opening an app as code supports ${espAppChipSchema.options.join(", ")}.`,
    );

  const device = espChipForId(image.header.chip_id);
  const pageBytes = espDeclaredPageBytes(device, image.descriptor);
  const ranges: z.output<typeof mappingRangeSchema>[] = [];
  for (const segment of facts.segments) {
    const { classification, load_addr: start, data_len: length } = segment;
    if (classification === "not-loaded" || length === 0) continue;
    if (classification === "unknown")
      return refuse(
        "unknown-segment",
        `Segment ${String(segment.index)} at ${offsetText(start)} has unknown placement for ${chip.target}. Select an image whose segment placement is known.`,
      );
    const appOffset = segment.header_offset + ESP_IMAGE_SEGMENT_HEADER_BYTES;
    const end = start + length;
    if (appOffset + length > checksumOffset || end > addressEnd)
      return refuse(
        "unbacked-segment",
        `Segment ${String(segment.index)} extends past the image payload or the 32-bit load address space. Check the declared segment extent and use an intact image.`,
      );
    const placement = espSegmentPlacement(device, start, pageBytes);
    if (
      placement.classification !== classification ||
      end > placement.endExclusive
    ) {
      const boundary =
        placement.classification !== classification
          ? start
          : placement.endExclusive;
      return refuse(
        "unknown-segment",
        `Segment ${String(segment.index)} at ${offsetText(start)} cannot be treated as ${classification} throughout its range on ${chip.target}. Check the placement at ${offsetText(boundary)} against the chip and bootloader memory map.`,
      );
    }
    const overlap = ranges.find(
      (range) =>
        range.load_addr < end && start < range.load_addr + range.data_len,
    );
    if (overlap !== undefined)
      return refuse(
        "conflicting-load-ranges",
        `Segments ${String(overlap.index)} and ${String(segment.index)} declare overlapping load addresses. Select an image with disjoint load ranges.`,
      );
    ranges.push({
      ...segment,
      classification,
      app_offset: appOffset,
      dump_offset: location.offset + appOffset,
      flash_address: flashAddress + appOffset,
    });
  }

  const entry = image.header.entry_addr;
  if (
    !ranges.some(
      (range) =>
        range.load_addr <= entry && entry < range.load_addr + range.data_len,
    )
  )
    return refuse(
      "unbacked-entry",
      `The declared entry ${offsetText(entry)} has no backing in the mapped or loaded segments. Select an image with bytes at its declared entry address.`,
    );

  return ok({
    manifest_id: manifest.manifest_id,
    root_sha256: manifest.root_sha256,
    occurrence_id: slot.occurrence_id,
    logical_path: slot.logical_path,
    slot_sha256: node.sha256,
    flash_offset: origin,
    table_address: layout.partition_table.flash_address,
    slot_offset: location.offset,
    slot_length: location.length,
    image_end: imageEnd,
    ...(partial
      ? {
          partial_partition: {
            allocated_bytes: partition.size,
            captured_bytes: location.length,
            verified_image_end: imageEnd,
            image_coverage: facts.coverage,
            limitations: [...facts.limitations],
          },
        }
      : {}),
    chip,
    ...(pageBytes === undefined ? {} : { mmu_page_bytes: pageBytes }),
    entry,
    ranges,
  });
};
