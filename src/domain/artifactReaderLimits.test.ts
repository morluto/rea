import { constants as bufferConstants } from "node:buffer";

import { describe, expect, expectTypeOf, it } from "vitest";

import { issueFacts } from "../../tests/support/issueFacts.js";
import {
  type ArtifactReaderLimitFact,
  type ArtifactReaderLimitParameter,
  artifactMemberCountSelected,
  DEFAULT_ANDROID_VBMETA_READER_LIMITS,
  DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  DEFAULT_NUITKA_READER_LIMITS,
  DEFAULT_UBI_IMAGE_READER_LIMITS,
  DEFAULT_ZIP_READER_LIMITS,
  artifactReaderLimitMaximum,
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

describe("nuitka reader limits", () => {
  it("declares the contract defaults", () => {
    expect(DEFAULT_NUITKA_READER_LIMITS).toEqual({
      payload_bytes: 512 * 1024 * 1024,
      member_bytes: 512 * 1024 * 1024,
      expanded_bytes: 2 * 1024 * 1024 * 1024,
      member_count: 100_000,
      metadata_read_bytes: 64 * 1024 * 1024,
      representation_bytes: 256 * 1024 * 1024,
      constant_value_bytes: 64 * 1024 * 1024,
      module_count: 100_000,
      constant_count: 1_000_000,
      constant_nesting_depth: 64,
      path_parts: 256,
      path_nodes: 250_000,
    });
  });

  it("resolves the complete nuitka group from defaults", () => {
    expect(
      artifactReaderLimitsSchema.parse(resolveArtifactReaderLimits()).nuitka,
    ).toEqual(DEFAULT_NUITKA_READER_LIMITS);
  });

  it("keeps caller-selected nuitka fields over defaults", () => {
    const resolved = resolveArtifactReaderLimits({
      nuitka: { member_count: 1, constant_nesting_depth: 2 },
    });
    expect(resolved.nuitka.member_count).toBe(1);
    expect(resolved.nuitka.constant_nesting_depth).toBe(2);
    expect(resolved.nuitka.payload_bytes).toBe(
      DEFAULT_NUITKA_READER_LIMITS.payload_bytes,
    );
  });

  it("falls back to the global expanded_bytes only when the nuitka field is omitted", () => {
    const fallback = resolveArtifactReaderLimits({ expanded_bytes: 4096 });
    expect(fallback.nuitka.expanded_bytes).toBe(4096);
    const explicit = resolveArtifactReaderLimits({
      nuitka: { expanded_bytes: 8192 },
      expanded_bytes: 4096,
    });
    expect(explicit.nuitka.expanded_bytes).toBe(8192);
    const independent = resolveArtifactReaderLimits({
      nuitka: { member_count: 1 },
    });
    expect(independent.nuitka.expanded_bytes).toBe(
      DEFAULT_NUITKA_READER_LIMITS.expanded_bytes,
    );
  });

  it("leaves the global expanded_bytes selection untouched", () => {
    const resolved = resolveArtifactReaderLimits({ expanded_bytes: 4096 });
    expect(resolved.expanded_bytes).toBe(4096);
  });

  it("rejects unknown nuitka fields and groups", () => {
    expect(
      artifactReaderLimitsInputSchema.safeParse({
        nuitka: { payload_bytes: 1, unknown: 1 },
      }).success,
    ).toBe(false);
    expect(
      artifactReaderLimitsInputSchema.safeParse({ nuitkaa: {} }).success,
    ).toBe(false);
  });

  it("rejects illegal nuitka values", () => {
    for (const value of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        artifactReaderLimitsInputSchema.safeParse({
          nuitka: { payload_bytes: value },
        }).success,
      ).toBe(false);
    }
    expect(
      artifactReaderLimitsInputSchema.safeParse({
        nuitka: {
          representation_bytes: bufferConstants.MAX_STRING_LENGTH + 1,
        },
      }).success,
    ).toBe(false);
    expect(
      artifactReaderLimitsInputSchema.safeParse({
        nuitka: { constant_value_bytes: 0 },
      }).success,
    ).toBe(false);
  });

  it("reports the contract maximum for each nuitka field", () => {
    expect(
      artifactReaderLimitMaximum("artifact_limits.nuitka.representation_bytes"),
    ).toBe(bufferConstants.MAX_STRING_LENGTH);
    expect(
      artifactReaderLimitMaximum("artifact_limits.nuitka.constant_value_bytes"),
    ).toBe(bufferConstants.MAX_STRING_LENGTH);
    expect(
      artifactReaderLimitMaximum("artifact_limits.nuitka.payload_bytes"),
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(
      artifactReaderLimitMaximum("artifact_limits.nuitka.member_count"),
    ).toBe(0x7fffffff);
  });
});
