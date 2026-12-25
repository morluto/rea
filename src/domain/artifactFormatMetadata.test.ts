import { expect, it } from "vitest";

import { formatMetadataDeclaration } from "./artifactFormatMetadata.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";
import { artifactInventoryResultSchema } from "./artifactGraph.js";
import { squashfsEntryMetadataSchema } from "./formatMetadata/firmwareMetadata.js";

const digest = (character: string) => character.repeat(64);
const MD5 = "ab".repeat(16);

const historicalMd5 = {
  status: "valid" as const,
  stored: MD5,
  computed: MD5,
};

const flashMetadata = (md5: {
  readonly status: "valid";
  readonly stored: string;
  readonly computed: string;
  readonly entries_after_checksum?: number | undefined;
}) => ({
  kind: "esp-flash-image" as const,
  flash_offset: { value: 0, source: "default" as const },
  chip: null,
  bootloader: null,
  partition_table: {
    flash_address: 0x8000,
    method: "default" as const,
    partition_count: 1,
    md5,
  },
  partitions_outside_dump: [],
  apps: [],
  otadata: null,
  boot_selection: {
    basis: "none" as const,
    active_record: null,
    slot: null,
    partition_index: null,
    assumptions: [],
    running_partition: "unknown" as const,
  },
  undescribed: [],
});

const inventory = (
  metadata: ReturnType<typeof flashMetadata>,
): Record<string, unknown> => ({
  manifest: {
    manifest_id: `agm_${digest("b")}`,
    root_artifact_id: `art_${digest("a")}`,
    root_sha256: digest("c"),
    root_format: "esp-flash-image",
    graph_sha256: digest("d"),
    node_count: 1,
    occurrence_count: 1,
    edge_count: 0,
  },
  nodes: [
    {
      artifact_id: `art_${digest("a")}`,
      format: "file",
      sha256: digest("c"),
      size: 0,
      media_type: null,
      architecture: null,
      content_state: "materialized",
      limitations: [],
    },
  ],
  occurrences: [
    {
      occurrence_id: `occ_${digest("e")}`,
      artifact_id: `art_${digest("a")}`,
      parent_occurrence_id: null,
      logical_path: ".",
      entry_kind: "file",
      artifact_kind: "container",
      artifact_format: "esp-flash-image",
      declared_size: 0,
      compressed_size: 0,
      executable: false,
      encrypted: false,
      hash_status: "not-hashed",
      source_location: null,
      format_metadata: metadata,
      limitations: [],
    },
  ],
  edges: [],
  provenance: [],
  coverage: { scope: "container-entries", status: "complete" },
  integrity_contradictions: [],
  limitations: [],
});

const parsedMd5 = (input: Record<string, unknown>) => {
  const metadata =
    artifactInventoryResultSchema.parse(input).occurrences[0]?.format_metadata;
  if (metadata?.kind !== "esp-flash-image")
    throw new Error("expected ESP flash metadata");
  return metadata.partition_table.md5;
};

it("parses ESP flash Evidence saved before the checksum entry count", () => {
  const md5 = parsedMd5(inventory(flashMetadata(historicalMd5)));
  expect(md5).toEqual(historicalMd5);
  expect(md5).not.toHaveProperty("entries_after_checksum");
});

it("keeps a recorded checksum entry count on current ESP flash Evidence", () => {
  expect(
    parsedMd5(
      inventory(flashMetadata({ ...historicalMd5, entries_after_checksum: 2 })),
    ),
  ).toEqual({ ...historicalMd5, entries_after_checksum: 2 });
});

it("rejects an explicit undefined checksum entry count", () => {
  expect(
    artifactInventoryResultSchema.safeParse(
      inventory(
        flashMetadata({
          ...historicalMd5,
          entries_after_checksum: undefined,
        }),
      ),
    ).success,
  ).toBe(false);
});

it("keeps squashfs-entry metadata backward compatible for UTF-8 and validates stored_path_hex", () => {
  const utf8Entry = {
    kind: "squashfs-entry" as const,
    inode: 2,
    inode_type: 2,
    mode: 0o644,
    uid: 0,
    gid: 0,
    mtime: 1_700_000_000,
    link_count: 1,
    data_block_count: 0,
    sparse_block_count: 0,
    fragment_tail_bytes: 4,
  };
  const parsedUtf8 = squashfsEntryMetadataSchema.parse(utf8Entry);
  expect(parsedUtf8).toEqual(utf8Entry);
  expect(parsedUtf8).not.toHaveProperty("stored_path_hex");

  expect(
    squashfsEntryMetadataSchema.parse({ ...utf8Entry, stored_path_hex: "ff" }),
  ).toEqual({ ...utf8Entry, stored_path_hex: "ff" });

  for (const bad of [undefined, "", "f", "FF", "zz"])
    expect(
      squashfsEntryMetadataSchema.safeParse({
        ...utf8Entry,
        stored_path_hex: bad,
      }).success,
    ).toBe(false);
});

it("compares SWF script headers independently of layout and inferred text", () => {
  const script = swfScriptMetadataSchema.parse({
    kind: "swf-script",
    tag_code: 82,
    init_sprite_id: null,
    abc_name: "app",
    abc_flags: 1,
    normalized_tag_offset: 16,
    normalized_payload_offset: 26,
  });
  const before = formatMetadataDeclaration(script);
  expect(before).toBeDefined();
  for (const edit of [
    { tag_code: 72 },
    { abc_name: "app2" },
    { abc_flags: 0 },
  ] as const)
    expect(formatMetadataDeclaration({ ...script, ...edit })).not.toEqual(
      before,
    );
  const init = {
    ...script,
    tag_code: 59 as const,
    init_sprite_id: 4,
    abc_flags: null,
    abc_name: null,
  };
  expect(formatMetadataDeclaration({ ...init, init_sprite_id: 5 })).not.toEqual(
    formatMetadataDeclaration(init),
  );
  expect(
    formatMetadataDeclaration({
      ...init,
      normalized_tag_offset: 32,
      normalized_payload_offset: 36,
      reconstruction: { status: "limited", offset: 0 },
    }),
  ).toEqual(formatMetadataDeclaration(init));
});
