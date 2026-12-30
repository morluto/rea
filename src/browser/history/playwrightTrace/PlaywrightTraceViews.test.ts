import { expect, it } from "vitest";
import {
  playwrightTraceFixture,
  playwrightTracePathFixture,
} from "../../../../tests/fixtures/playwrightTrace.js";
import { projectView } from "../../../../tests/fixtures/projectAnalysisView.js";
import { closedAfterTest } from "../../../../tests/support/closedAfterTest.js";
import { freezeOwnedJsonTreeSnapshot } from "../../../domain/immutableJson.js";
import type { JsonValue } from "../../../domain/jsonValue.js";
import {
  playwrightTraceLimits,
  playwrightTraceSchema,
  type PlaywrightTrace,
} from "../../../domain/playwrightTrace/playwrightTrace.js";
import { ArtifactResourceScope } from "../../../resources/ArtifactResourceScope.js";
import { PlaywrightTraceDecoder } from "./PlaywrightTraceDecoder.js";

const readTrace = async (path: string) => {
  const resources = closedAfterTest(new ArtifactResourceScope());
  const result = await new PlaywrightTraceDecoder(resources).inspect(
    path,
    playwrightTraceLimits(),
  );
  if (!result.ok) throw result.error;
  return playwrightTraceSchema.parse(result.value);
};

const tracePages = (report: PlaywrightTrace, sealed: boolean) => {
  const parent = {
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "inspect_playwright_trace",
    predicateType: "rea.analysis",
    normalizedResult: sealed
      ? freezeOwnedJsonTreeSnapshot(report as unknown as JsonValue)
      : report,
    sealedResult: sealed,
    artifact: report.artifact,
    limitations: [],
  };
  return (view: Record<string, unknown>) =>
    projectView(parent, { kind: "playwright-trace", fields: [], ...view });
};

it.each([false, true])(
  "preserves recorder order and exact totals for selections and intersections (sealed: %s)",
  async (sealed) => {
    const report = await readTrace((await playwrightTraceFixture()).path);
    const select = tracePages(report, sealed);
    const { events } = report;
    const traceStreams = report.streams
      .filter((row) => row.role === "trace")
      .map((row) => row.stream_id);
    const network = events.filter((row) => row.kind === "network");
    const traceConsole = events.filter(
      (row) => row.kind === "console" && traceStreams.includes(row.stream_id),
    );
    expect(network.length).toBeGreaterThan(2);
    expect(traceConsole.length).toBeGreaterThan(0);
    const cases = [
      [{ kinds: ["network"] }, network, 1],
      [
        { kinds: ["network", "console", "network"] },
        events.filter(({ kind }) => kind === "network" || kind === "console"),
        0,
      ],
      [{ kinds: ["network"], stream_ids: traceStreams }, [], 0],
      [{ kinds: ["console"], stream_ids: traceStreams }, traceConsole, 0],
      [{ kinds: [], stream_ids: traceStreams }, [], 0],
      [{ kinds: ["network"] }, network, events.length + 1],
      [{ event_ids: [] }, [], 0],
      [{ stream_ids: [] }, [], 0],
      [{ kinds: [] }, [], 0],
      [{ call_ids: [] }, [], 0],
    ] as const;
    for (const [filter, matches, offset] of cases) {
      const expected = matches.slice(offset, offset + 2);
      const hasMore = offset + expected.length < matches.length;
      expect(
        select({ collection: "events", limit: 2, offset, ...filter }),
      ).toMatchObject({
        items: expected.map(({ event_id, ordinal, source }) => ({
          event_id,
          ordinal,
          source,
        })),
        coverage: {
          total: matches.length,
          examined: expected.length,
          next_offset: hasMore ? offset + expected.length : null,
          exhausted: !hasMore,
        },
      });
    }
  },
);

it("preserves original ZIP paths through resource lookup and exact member filters", async () => {
  const report = await readTrace((await playwrightTracePathFixture()).path);
  const { members, streams, events, summary } = report;
  for (const path of ["resources/x", "./resources/x"])
    expect(members).toContainEqual(
      expect.objectContaining({
        path,
        logical_path: "resources/x",
        limitations: [],
      }),
    );
  expect(streams.map((row) => row.state)).toEqual(Array(4).fill("supported"));
  expect(events).toHaveLength(4);
  expect(summary.unavailable_references).toBe(0);
  for (const event of events) {
    const source = members.find(
      (row) => row.member_id === event.source.member_id,
    );
    if (source === undefined) throw new Error("Expected a source member");
    const path = source.path.startsWith("./") ? "./resources/x" : "resources/x";
    expect(event.resource_references).toEqual([
      expect.objectContaining({
        path,
        state: "present-unread",
        member_id: members.find((row) => row.path === path)?.member_id,
        matching_members: 1,
      }),
    ]);
  }
  expect(
    events.filter((row) => row.kind === "network").map((row) => row.status),
  ).toEqual([200, 201]);
  expect(
    tracePages(
      report,
      true,
    )({ collection: "members", paths: ["./resources/x"] }),
  ).toMatchObject({
    items: [{ path: "./resources/x", logical_path: "resources/x" }],
    coverage: { total: 1, exhausted: true },
    source_coverage: { interpretation: "scoped" },
  });
});
