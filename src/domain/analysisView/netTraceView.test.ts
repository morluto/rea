import { expect, it } from "vitest";
import { netTrace } from "../../../tests/fixtures/netTrace.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { parseNetTraceSteps } from "../netTrace/parseNetTrace.js";
import { projectAnalysisView } from "./analysisView.js";

it("rejects malformed .NET trace rows outside the summary preview at their original paths", () => {
  const bytes = netTrace(70);
  const trace = completeSteps(
    parseNetTraceSteps(
      bytes,
      {
        path: "/fixtures/provider.nettrace",
        sha256: "a".repeat(64),
        bytes: bytes.length,
      },
      { offset: 0, maxEvents: 70 },
    ),
  );
  const diagnostics = Array.from({ length: 5 }, () => ({
    code: "unknown-metadata",
    offset: null,
    message: "Fixture diagnostic",
  }));
  const projected = projectAnalysisView(
    {
      predicateType: "rea.analysis",
      evidenceId: `ev_${"b".repeat(64)}`,
      operation: "inspect_nettrace",
      normalizedResult: {
        ...trace,
        events: trace.events.map((event, index) =>
          index === 69 ? { ...event, payload_bytes: -1 } : event,
        ),
        loss: {
          ...trace.loss,
          threads: [{ capture_thread_id: "7", lost_events: -1 }],
        },
        diagnostics: [...diagnostics, { ...diagnostics[0], message: null }],
      },
      limitations: [],
    },
    { kind: "summary" },
  );
  expect(projected).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining(
        [
          ["events", 69, "payload_bytes"],
          ["loss", "threads", 0, "lost_events"],
          ["diagnostics", 5, "message"],
        ].map((path) =>
          expect.objectContaining({
            path: ["source", "normalized_result", ...path],
          }),
        ),
      ),
    },
  });
});
