import { expect, it } from "vitest";
import { ok } from "../../domain/result.js";
import { requireAnalysisViewRetention } from "./AnalysisViewRetention.js";

const recordEvidence = () => ok("added" as const);
const evidenceById = () => undefined;

it.each([{}, { recordEvidence }, { evidenceById }])(
  "needs both a writer and a lookup before a summary: %o",
  (retention) => {
    expect(
      requireAnalysisViewRetention("inspect_fixture", {
        recordEvidence: undefined,
        evidenceById: undefined,
        ...retention,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        operation: "inspect_fixture",
      },
    });
  },
);

it("returns the writer and lookup of a retaining session", () => {
  expect(
    requireAnalysisViewRetention("inspect_fixture", {
      recordEvidence,
      evidenceById,
    }),
  ).toEqual(ok({ recordEvidence, evidenceById }));
});
