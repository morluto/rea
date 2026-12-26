import { constants as bufferConstants } from "node:buffer";

import { describe, expect, it } from "vitest";

import {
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
