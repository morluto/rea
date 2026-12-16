import { expect, it } from "vitest";
import { isAnalysisErrorTag } from "./analysisErrorBase.js";
import { analysisErrorCatalogue } from "./analysisErrorClassification.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import { ArtifactOperationError } from "./artifactOperationError.js";
import { BinaryTargetError } from "./configurationErrors.js";
import { EvidenceFileError, EvidenceReferenceError } from "./evidenceErrors.js";
import {
  capacityConstraint,
  fixedCeilingConstraint,
} from "./analysisErrorCore.js";

const catalogue = analysisErrorCatalogue();
it("keeps occupied capacity recovery distinct from a fixed transport ceiling", () => {
  const capacity = capacityConstraint("inspect_adb_ui", "runner occupied", {
    remediationAction:
      "Let the admitted request settle, then inspect current state.",
    diagnostics: { runner_instance: "selected-runner" },
  });
  expect(capacity).toMatchObject({
    resource: "capacity",
    reportedLimits: null,
    diagnostics: { runner_instance: "selected-runner" },
  });
  expect(capacity.fixedAllowance).toBeUndefined();
  expect(projectAnalysisError(capacity)).toMatchObject({
    code: "resource_constraint",
    retryable: true,
  });
  const ceiling = fixedCeilingConstraint(
    "inspect_adb_ui",
    "transport",
    "request too large",
    {
      name: "ADB UI request",
      kind: "bytes",
      limit: 16384,
      unit: "bytes",
    },
  );
  expect(ceiling.fixedAllowance).toMatchObject({ limit: 16384, unit: "bytes" });
  expect(projectAnalysisError(ceiling)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
  });
});
const entry = (tag: string, discriminant: string) =>
  catalogue.find((row) => row.tag === tag && row.discriminant === discriminant);

it("lists each domain error case once", () => {
  const keys = catalogue.map((row) => `${row.tag}|${row.discriminant}`);
  expect(new Set(keys).size).toBe(keys.length);
  for (const row of catalogue) expect(isAnalysisErrorTag(row.tag)).toBe(true);
});

it.each([
  "not-file",
  "exists",
  "wrong-kind",
  "invalid-json",
  "missing",
  "path-limit",
  "storage-limit",
  "symlink-traversal",
  "io",
] as const)(
  "reports an evidence file %s failure as its catalogue row",
  (reason) => {
    const projected = projectAnalysisError(
      new EvidenceFileError("read", reason),
    );
    expect(entry("EvidenceFileError", `reason=${reason}`)).toMatchObject({
      code: projected.code,
      category: projected.category,
      retry: projected.retry_class,
      retryableByDefault: projected.retryable,
    });
  },
);

it.each(["cancelled", "integrity", "path", "unavailable", "io"] as const)(
  "reports an artifact operation %s failure as its catalogue row",
  (reason) => {
    const projected = projectAnalysisError(
      new ArtifactOperationError("inspect_artifact", reason),
    );
    expect(entry("ArtifactOperationError", `reason=${reason}`)).toMatchObject({
      code: projected.code,
      category: projected.category,
    });
  },
);

it("keeps a refused target's constraint category beside its permission code", () => {
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  const projected = projectAnalysisError(
    new BinaryTargetError("/target", "refused", {
      constraint: "file_format_rejected",
      cause: denied,
    }),
  );
  expect(projected).toMatchObject({
    code: "access_denied",
    category: "unsupported_target",
  });
  expect(
    entry(
      "BinaryTargetError",
      "constraint=file_format_rejected; read permission denied",
    ),
  ).toMatchObject({ code: projected.code, category: projected.category });
});

it("reports a budget-exceeded bundle target as its catalogue row", () => {
  const projected = projectAnalysisError(
    new BinaryTargetError("/target", "refused", {
      constraint: "bundle_info_plist_decode_budget_exceeded",
    }),
  );
  expect(projected).toMatchObject({
    code: "target_unavailable",
    category: "unavailable",
  });
  expect(
    entry(
      "BinaryTargetError",
      "constraint=bundle_info_plist_decode_budget_exceeded",
    ),
  ).toMatchObject({ code: projected.code, category: projected.category });
  const denied = projectAnalysisError(
    new BinaryTargetError("/target", "refused", {
      constraint: "bundle_info_plist_decode_budget_exceeded",
      cause: Object.assign(new Error("denied"), { code: "EACCES" }),
    }),
  );
  expect(denied).toMatchObject({
    code: "access_denied",
    category: "unavailable",
  });
  expect(
    entry(
      "BinaryTargetError",
      "constraint=bundle_info_plist_decode_budget_exceeded; read permission denied",
    ),
  ).toMatchObject({ code: denied.code, category: denied.category });
});

it("reports missing referenced Evidence as recoverable by importing it", () => {
  const missing = projectAnalysisError(
    new EvidenceReferenceError("evidence-1", "missing", {
      expected: "retained Evidence",
      actual: null,
    }),
  );
  expect(missing).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    retryable: false,
    retry_class: "change_first",
  });
  expect(
    entry(
      "EvidenceIntegrityError",
      "referenced Evidence missing from this session",
    ),
  ).toMatchObject({ retry: "change_first" });
  expect(
    projectAnalysisError(
      new EvidenceReferenceError("evidence-1", "identity_mismatch", {
        expected: "sha256:a",
        actual: "sha256:b",
      }),
    ),
  ).toMatchObject({ retry_class: "never" });
});

it("reports a release-fixed artifact ceiling as never retryable", () => {
  const projected = projectAnalysisError(
    new ArtifactOperationError(
      "inspect_artifact",
      "limit",
      undefined,
      undefined,
      {
        fixedAllowance: { name: "The fixture integer ceiling", kind: "count" },
      },
    ),
  );
  expect(projected).toMatchObject({
    code: "resource_constraint",
    category: "resource_constraint",
    retry_class: "never",
  });
});

it.each([
  ["reader limit that can be raised", true, "change_first"],
  ["reader limit already at its maximum", false, "never"],
] as const)(
  "catalogues an artifact %s as the error it projects",
  (row, canIncrease, retry) => {
    const projected = projectAnalysisError(
      new ArtifactOperationError(
        "inspect_artifact",
        "limit",
        undefined,
        undefined,
        {
          readerLimit: {
            parameter: "artifact_limits.zip.member_count",
            effective_value: 2,
            unit: "count",
            minimum: 1,
            maximum: canIncrease ? 10 : 2,
            applies_at: "next_operation",
            agent_editable: true,
            can_increase: canIncrease,
            update_mode: "parameter",
            pending_restart: false,
          },
        },
      ),
    );
    const catalogued = entry("ArtifactOperationError", `reason=limit; ${row}`);
    expect(catalogued).toMatchObject({
      code: projected.code,
      category: projected.category,
      retry,
    });
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retry_class: retry,
    });
  },
);

it("catalogues a release-fixed artifact allowance as the error it projects", () => {
  const projected = projectAnalysisError(
    new ArtifactOperationError(
      "inspect_artifact",
      "limit",
      undefined,
      undefined,
      {
        fixedAllowance: { name: "The fixture integer ceiling", kind: "count" },
      },
    ),
  );
  expect(
    entry("ArtifactOperationError", "reason=limit; release-fixed allowance"),
  ).toMatchObject({
    code: projected.code,
    category: projected.category,
    retry: projected.retry_class,
  });
});

it("keeps a limit without admission facts as a result cut short", () => {
  expect(
    projectAnalysisError(
      new ArtifactOperationError("inspect_artifact", "limit", undefined),
    ),
  ).toMatchObject({ code: "partial", category: "partial" });
});

it("reports a stale admitted identity as recoverable by reopening", () => {
  const projected = projectAnalysisError(
    new ArtifactOperationError(
      "inspect_keyed_archive",
      "integrity",
      undefined,
      undefined,
      { integrityCheck: "admitted-identity" },
    ),
  );
  expect(projected).toMatchObject({
    code: "artifact_operation_failed",
    category: "integrity_mismatch",
    retryable: false,
    retry_class: "change_first",
  });
  expect(
    entry(
      "ArtifactOperationError",
      "reason=integrity; the session's admitted identity no longer matches",
    ),
  ).toMatchObject({ retry: "change_first" });
});

it("requires and projects producer-owned hard-link refusal recovery", () => {
  expect(() => {
    // @ts-expect-error A hard-link refusal must carry its producer-owned recovery.
    new EvidenceFileError("write", "hardlink-publication-refused");
  }).toThrow(TypeError);
  const error = new EvidenceFileError("write", "hardlink-publication-refused", {
    recovery: {
      retry: "change_first",
      remediationAction: "Select the explicitly verified destination.",
    },
  });
  const projected = projectAnalysisError(error);
  expect(projected.retry_class).toBe("change_first");
  expect(projected.remediation.action).toContain(
    "Select the explicitly verified destination.",
  );
  expect(
    entry("EvidenceFileError", "reason=hardlink-publication-refused"),
  ).toMatchObject({
    code: projected.code,
    category: projected.category,
    retry: projected.retry_class,
  });
});
