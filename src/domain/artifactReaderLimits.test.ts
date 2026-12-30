import { expect, expectTypeOf, it } from "vitest";

import { issueFacts } from "../../tests/support/issueFacts.js";
import {
  type ArtifactReaderLimitFact,
  type ArtifactReaderLimitParameter,
  artifactMemberCountSelected,
  DEFAULT_ANDROID_VBMETA_READER_LIMITS,
  DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  DEFAULT_UBI_IMAGE_READER_LIMITS,
  DEFAULT_ZIP_READER_LIMITS,
  artifactReaderLimitsInputSchema,
  artifactReaderLimitsSchema,
  resolveArtifactReaderLimits,
} from "./artifactReaderLimits.js";

expectTypeOf<
  ArtifactReaderLimitFact["parameter"]
>().toEqualTypeOf<ArtifactReaderLimitParameter>();
expectTypeOf<
  Omit<ArtifactReaderLimitFact, "required_value" | "lower_bound"> & {
    required_value: number;
    lower_bound: number;
  }
>().not.toExtend<ArtifactReaderLimitFact>();

it.each([
  "android_vbmeta",
  "ar",
  "auditd_log",
  "dotnet_assembly",
  "dotnet_resources",
  "kubernetes_audit_log",
  "ubi_image",
  "zip",
] as const)("keeps Evidence recorded before %s admission", (group) => {
  const { [group]: _omitted, ...recorded } = resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
});

it("keeps Evidence recorded before the audit-log file limit", () => {
  const recorded = {
    ...resolveArtifactReaderLimits(),
    kubernetes_audit_log: { line_bytes: 4 * 1024 * 1024 },
  };
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
});

it("resolves an omitted request to each reader's defaults", () => {
  expect(resolveArtifactReaderLimits()).toMatchObject({
    android_vbmeta: DEFAULT_ANDROID_VBMETA_READER_LIMITS,
    kubernetes_audit_log: DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
    ubi_image: DEFAULT_UBI_IMAGE_READER_LIMITS,
    zip: DEFAULT_ZIP_READER_LIMITS,
  });
});

it("raises only the selected limits", () => {
  const ubi_image = {
    eraseblock_bytes: 32 * 1024 * 1024,
    eraseblock_count: 524_288,
  };
  const resolved = resolveArtifactReaderLimits({
    android_vbmeta: { descriptor_count: 4097 },
    kubernetes_audit_log: { file_bytes: 8_589_934_592 },
    ubi_image,
  });
  expect(resolved).toEqual({
    ...resolveArtifactReaderLimits(),
    android_vbmeta: {
      ...DEFAULT_ANDROID_VBMETA_READER_LIMITS,
      descriptor_count: 4097,
    },
    auditd_log: { file_bytes: 4_294_967_296 },
    kubernetes_audit_log: {
      file_bytes: 8_589_934_592,
      line_bytes: 4_194_304,
    },
    ubi_image,
  });
  expect(artifactReaderLimitsSchema.parse(resolved)).toEqual(resolved);
});

it.each([
  ["android_vbmeta", "descriptor_count", 0],
  ["android_vbmeta", "signature_bytes", 1],
  ["ar", "name_bytes", 0],
  ["auditd_log", "file_bytes", 0],
  ["dotnet_resources", "header_bytes", 0],
  ["ubi_image", "eraseblock_bytes", 0],
  ["ubi_image", "eraseblock_bytes", 64 * 1024 * 1024 + 1],
  ["ubi_image", "eraseblock_count", 1_048_576 + 1],
])("refuses %s.%s of %i", (group, field, value) => {
  const { error } = artifactReaderLimitsInputSchema.safeParse({
    [group]: { [field]: value },
  });
  expect(issueFacts(error!)).toEqual([`${group}.${field}`]);
});

it("takes member counts from the shared setting unless a reader selects its own", () => {
  const shared = resolveArtifactReaderLimits(undefined, 12);
  expect(shared.ar.header_count).toBe(12);
  expect(shared.dotnet_resources).toEqual({
    resource_count: 12,
    type_count: 4096,
    header_bytes: 16 * 1024 * 1024,
    retained_name_bytes: 16 * 1024 * 1024,
  });
  expect(shared.dotnet_assembly).toEqual({
    resource_count: 12,
    metadata_bytes: 64 * 1024 * 1024,
    representation_bytes: 64 * 1024 * 1024,
    retained_name_bytes: 16 * 1024 * 1024,
  });
  const selected = {
    ar: { header_count: 3 },
    dotnet_assembly: { resource_count: 3 },
    dotnet_resources: { resource_count: 3 },
  };
  expect(resolveArtifactReaderLimits(selected, 12)).toMatchObject(selected);
  for (const reader of ["dotnet_assembly", "dotnet_resources"] as const)
    expect(
      artifactMemberCountSelected(
        selected,
        `artifact_limits.${reader}.resource_count`,
      ),
    ).toBe(true);
});

it("resolves Zigbee OTA sub-element counts from the shared setting", () => {
  expect(resolveArtifactReaderLimits(undefined, 12).zigbee_ota).toEqual({
    sub_element_count: 12,
  });
  const selected = { zigbee_ota: { sub_element_count: 3 } };
  expect(resolveArtifactReaderLimits(selected, 12).zigbee_ota).toEqual({
    sub_element_count: 3,
  });
  expect(
    artifactMemberCountSelected(
      selected,
      "artifact_limits.zigbee_ota.sub_element_count",
    ),
  ).toBe(true);
  expect(
    artifactMemberCountSelected(
      undefined,
      "artifact_limits.zigbee_ota.sub_element_count",
    ),
  ).toBe(false);
});
