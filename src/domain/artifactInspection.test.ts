/**
 * Nuitka root facts and counts in inspect_artifact observations, plus
 * next probes that suggest payload extraction or native analysis without
 * promising source recovery.
 */
import { ARTIFACT_COMPARISON_EXAMPLE } from "../contracts/artifactComparisonExample.js";
import { nuitkaInventoryCarrier } from "../../tests/fixtures/nuitkaInventoryAnalysisView.js";
import { artifactInventoryResultSchema } from "./artifactGraph.js";
import { createArtifactInspection } from "./artifactInspection.js";
import { digestCanonicalValue } from "./canonicalDigest.js";
import { evidenceSemanticContent } from "./evidence.js";
import { expect, it } from "vitest";

const carrier = ARTIFACT_COMPARISON_EXAMPLE.left;
const nuitkaNormalized = artifactInventoryResultSchema.parse(
  carrier.normalized_result,
);
nuitkaNormalized.manifest.root_format = "nuitka";
const nuitkaFacts = nuitkaInventoryCarrier().nuitka;
if (nuitkaFacts !== undefined) nuitkaNormalized.nuitka = nuitkaFacts;

// Patching normalized_result invalidates the carrier's semantic Evidence ID;
// re-derive it so the inspection parser admits the fixture as one record.
const nuitkaRecord = {
  ...carrier,
  normalized_result: nuitkaNormalized,
  evidence_id: `ev_${digestCanonicalValue(
    evidenceSemanticContent({
      ...carrier,
      normalized_result: nuitkaNormalized,
    }),
    "Evidence",
  )}`,
};

const inspection = createArtifactInspection(nuitkaRecord);

it("retains one bounded Nuitka root observation with counts and statuses", () => {
  const observed = inspection.observations.filter(
    (row) => row.kind === "container-header",
  );
  expect(observed).toHaveLength(1);
  expect(observed[0]).toMatchObject({
    subject: expect.any(String),
    evidence_id: nuitkaRecord.evidence_id,
    value: {
      format_id: "nuitka",
      scope: "root",
      compile_mode: "onefile",
      module_count: 2,
      constant_count: 2,
      unattributed_constant_blob_count: 0,
      module_listing_status: "complete",
      constant_decoding_status: "partial",
      protection: "open-source",
    },
  });
});

it("proposes payload extraction and native analysis without promising source recovery", () => {
  const operations = inspection.next_probes.map((probe) => probe.operation);
  expect(operations).toContain("extract_artifact");
  expect(operations).toContain("open_binary");
  for (const probe of inspection.next_probes) {
    expect(probe.rationale).toMatch(
      /no source-code recovery|does not preserve/i,
    );
  }
  expect(
    inspection.unexplored_branches.some(
      (branch) => branch.next_probe?.operation === "extract_artifact",
    ),
  ).toBe(true);
});

it("keeps default probes when Evidence retains no Nuitka facts", () => {
  const plainNormalized = {
    ...artifactInventoryResultSchema.parse(carrier.normalized_result),
    manifest: {
      ...artifactInventoryResultSchema.parse(carrier.normalized_result)
        .manifest,
      root_format: "pe",
    },
  };
  const plain = createArtifactInspection({
    ...carrier,
    normalized_result: plainNormalized,
    evidence_id: `ev_${digestCanonicalValue(
      evidenceSemanticContent({
        ...carrier,
        normalized_result: plainNormalized,
      }),
      "Evidence",
    )}`,
  });
  expect(plain.next_probes.map((probe) => probe.operation)).not.toContain(
    "extract_artifact",
  );
});

it("keeps a directory's own probes when its members carry Nuitka facts", () => {
  const directoryInspection = (withNuitkaMembers: boolean) => {
    const base = artifactInventoryResultSchema.parse(carrier.normalized_result);
    const normalized = {
      ...base,
      manifest: { ...base.manifest, root_format: "directory" },
      occurrences: base.occurrences.map((row) => ({
        ...row,
        artifact_format: "mach-o",
      })),
      ...(withNuitkaMembers && nuitkaFacts !== undefined
        ? {
            nuitka: {
              ...nuitkaFacts,
              scope: "directory",
              compile_mode: "unknown",
              payload: null,
            },
          }
        : {}),
    };
    return createArtifactInspection({
      ...carrier,
      normalized_result: normalized,
      evidence_id: `ev_${digestCanonicalValue(
        evidenceSemanticContent({
          ...carrier,
          normalized_result: normalized,
        }),
        "Evidence",
      )}`,
    });
  };
  const plain = directoryInspection(false).next_probes.map(
    (probe) => probe.operation,
  );
  const mixed = directoryInspection(true).next_probes.map(
    (probe) => probe.operation,
  );
  // The container's own probes stay; Nuitka members only add theirs.
  expect(plain).toContain("inspect_macho");
  expect(mixed.slice(0, plain.length)).toEqual(plain);
  expect(mixed).toContain("open_binary");
});

it("proposes extraction for a fat KAX/KAY root with no single payload", () => {
  const base = artifactInventoryResultSchema.parse(carrier.normalized_result);
  const normalized = {
    ...base,
    ...(nuitkaFacts === undefined
      ? {}
      : {
          nuitka: {
            ...nuitkaFacts,
            scope: "root" as const,
            layout_family: "kax-kay-stream" as const,
            payload: null,
          },
        }),
  };
  const fatInspection = createArtifactInspection({
    ...carrier,
    normalized_result: normalized,
    evidence_id: `ev_${digestCanonicalValue(
      evidenceSemanticContent({
        ...carrier,
        normalized_result: normalized,
      }),
      "Evidence",
    )}`,
  });

  // Each slice owns its payload, so the root has none; the extractable
  // members still make extraction the next step.
  expect(fatInspection.next_probes.map((probe) => probe.operation)).toContain(
    "extract_artifact",
  );
});
