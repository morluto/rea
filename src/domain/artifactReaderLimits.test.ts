import { expect, it } from "vitest";

import {
  artifactMemberCountSelected,
  DEFAULT_ANDROID_VBMETA_READER_LIMITS,
  DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  DEFAULT_UBI_IMAGE_READER_LIMITS,
  DEFAULT_ZIP_READER_LIMITS,
  artifactReaderLimitsInputSchema,
  artifactReaderLimitsSchema,
  resolveArtifactReaderLimits,
} from "./artifactReaderLimits.js";

it("resolves vbmeta admission and still parses Evidence recorded before it", () => {
  const resolved = resolveArtifactReaderLimits({
    android_vbmeta: { descriptor_count: 4097 },
  });
  expect(resolved.android_vbmeta).toEqual({
    ...DEFAULT_ANDROID_VBMETA_READER_LIMITS,
    descriptor_count: 4097,
  });
  expect(artifactReaderLimitsSchema.parse(resolved)).toEqual(resolved);

  const { android_vbmeta: _omitted, ...recorded } =
    resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);

  expect(
    artifactReaderLimitsInputSchema.safeParse({
      android_vbmeta: { descriptor_count: 0 },
    }).success,
  ).toBe(false);
  expect(
    artifactReaderLimitsInputSchema.safeParse({
      android_vbmeta: { signature_bytes: 1 },
    }).success,
  ).toBe(false);
});

it("keeps Evidence recorded before ZIP member admission", () => {
  const { zip: _omitted, ...recorded } = resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
  expect(resolveArtifactReaderLimits().zip).toEqual(DEFAULT_ZIP_READER_LIMITS);
});

it("keeps Evidence recorded before UBI image admission and validates bounds", () => {
  const { ubi_image: _omitted, ...recorded } = resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
  expect(resolveArtifactReaderLimits().ubi_image).toEqual(
    DEFAULT_UBI_IMAGE_READER_LIMITS,
  );
  const raised = resolveArtifactReaderLimits({
    ubi_image: {
      eraseblock_bytes: 32 * 1024 * 1024,
      eraseblock_count: 524_288,
    },
  });
  expect(raised.ubi_image).toEqual({
    eraseblock_bytes: 32 * 1024 * 1024,
    eraseblock_count: 524_288,
  });
  expect(artifactReaderLimitsSchema.parse(raised)).toEqual(raised);
  expect(
    artifactReaderLimitsInputSchema.safeParse({
      ubi_image: { eraseblock_bytes: 64 * 1024 * 1024 + 1 },
    }).success,
  ).toBe(false);
  expect(
    artifactReaderLimitsInputSchema.safeParse({
      ubi_image: { eraseblock_count: 1_048_576 + 1 },
    }).success,
  ).toBe(false);
  expect(
    artifactReaderLimitsInputSchema.safeParse({
      ubi_image: { eraseblock_bytes: 0 },
    }).success,
  ).toBe(false);
});

it("keeps Evidence recorded before Kubernetes audit-log admission", () => {
  const { kubernetes_audit_log: _omitted, ...recorded } =
    resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
  expect(resolveArtifactReaderLimits().kubernetes_audit_log).toEqual(
    DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  );
});

it("keeps Evidence recorded before audit-log file admission and selects each group alone", () => {
  const { auditd_log: _omitted, ...current } = resolveArtifactReaderLimits();
  const recorded = {
    ...current,
    kubernetes_audit_log: { line_bytes: 4 * 1024 * 1024 },
  };
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
  expect(
    resolveArtifactReaderLimits({
      kubernetes_audit_log: { file_bytes: 8_589_934_592 },
    }),
  ).toMatchObject({
    auditd_log: { file_bytes: 4_294_967_296 },
    kubernetes_audit_log: {
      file_bytes: 8_589_934_592,
      line_bytes: 4_194_304,
    },
  });
  expect(
    artifactReaderLimitsInputSchema.safeParse({ auditd_log: { file_bytes: 0 } })
      .success,
  ).toBe(false);
});

it("resolves ar header counts from the shared setting and keeps historical Evidence", () => {
  expect(resolveArtifactReaderLimits(undefined, 12).ar.header_count).toBe(12);
  expect(
    resolveArtifactReaderLimits({ ar: { header_count: 3 } }, 12).ar
      .header_count,
  ).toBe(3);
  const { ar: _omitted, ...recorded } = resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
  expect(
    artifactReaderLimitsInputSchema.safeParse({ ar: { name_bytes: 0 } })
      .success,
  ).toBe(false);
});

it("resolves .NET resource counts from the shared setting and keeps historical Evidence", () => {
  const resolved = resolveArtifactReaderLimits(undefined, 12).dotnet_resources;
  expect(resolved).toEqual({
    resource_count: 12,
    type_count: 4096,
    header_bytes: 16 * 1024 * 1024,
    retained_name_bytes: 16 * 1024 * 1024,
  });
  expect(
    resolveArtifactReaderLimits({ dotnet_resources: { resource_count: 3 } }, 12)
      .dotnet_resources.resource_count,
  ).toBe(3);
  expect(
    artifactMemberCountSelected(
      { dotnet_resources: { resource_count: 3 } },
      "artifact_limits.dotnet_resources.resource_count",
    ),
  ).toBe(true);
  const { dotnet_resources: _omitted, ...recorded } =
    resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
  expect(
    artifactReaderLimitsInputSchema.safeParse({
      dotnet_resources: { header_bytes: 0 },
    }).success,
  ).toBe(false);
});

it("resolves .NET assembly resource counts from the shared setting and keeps historical Evidence", () => {
  expect(resolveArtifactReaderLimits(undefined, 12).dotnet_assembly).toEqual({
    resource_count: 12,
    metadata_bytes: 64 * 1024 * 1024,
    representation_bytes: 64 * 1024 * 1024,
    retained_name_bytes: 16 * 1024 * 1024,
  });
  expect(
    artifactMemberCountSelected(
      { dotnet_assembly: { resource_count: 3 } },
      "artifact_limits.dotnet_assembly.resource_count",
    ),
  ).toBe(true);
  const { dotnet_assembly: _omitted, ...recorded } =
    resolveArtifactReaderLimits();
  expect(artifactReaderLimitsSchema.parse(recorded)).toEqual(recorded);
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
