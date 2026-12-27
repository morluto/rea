import { describe, expect, it } from "vitest";

import {
  accountFullyObservedProcessCapture,
  compareUnverifiedProcessCaptures,
  emptyUnverifiedProcessCapture,
  processCaptureIssues,
} from "./processCapture.fixture.js";
import type { UnverifiedProcessCapture } from "./processCapture.js";
import { processCaptureComparisonSchema } from "./processComparison.js";
import { processTraceSpecificationSchema } from "./processTraceSpecification.js";
import type {
  ProcessTreeEvent,
  ProcessTreeObservation,
} from "./processTreeEvents.js";

const observed = {
  state: "observed",
  source: "linux_perf_task_events",
  completeness: "complete",
  observed_kinds: ["spawn", "exec", "exit"],
  parent_history: { scope: "endpoints_only", unresolved_endpoints: false },
  start_ms: 0,
  end_ms: 50,
  lost_records: 0,
  omitted_records: 0,
  gaps: [],
} as const satisfies ProcessTreeObservation["coverage"];
const spawn = {
  sequence: 0,
  at_ms: 10,
  process: 2,
  kind: "spawn",
  basis: "reported",
  creator: 1,
} as const satisfies ProcessTreeEvent;
const exit = {
  sequence: 1,
  at_ms: 20,
  process: 2,
  kind: "exit",
  basis: "reported",
  parent: 1,
} as const satisfies ProcessTreeEvent;
const exec = (
  sequence: number,
  process: number,
  at_ms: number,
  image: string,
): ProcessTreeEvent => ({
  sequence,
  at_ms,
  process,
  kind: "exec",
  basis: "reported",
  image,
});
const empty = { coverage: observed, events: [] };
const child = { coverage: observed, events: [spawn, exit] };
const lossy = {
  coverage: {
    ...observed,
    completeness: "partial" as const,
    lost_records: 3,
    gaps: ["records_lost" as const],
  },
  events: [spawn],
};
const unavailable = {
  coverage: {
    state: "unavailable" as const,
    reason: "observation_denied" as const,
    detail: "the kernel refused observation.",
  },
  events: [],
};
const capture = (tree?: ProcessTreeObservation): UnverifiedProcessCapture => ({
  ...emptyUnverifiedProcessCapture(),
  ...(tree === undefined ? {} : { process_tree: tree }),
});
const journal = (tree: ProcessTreeObservation) => ({
  ...capture(tree),
  event_journal: (
    [
      ["filesystem_checkpoints", 0],
      ["lifecycle", 0],
      ["lifecycle", 1],
      ...tree.events.map((_, index) => ["process_tree_events", index] as const),
      ["filesystem_checkpoints", 1],
    ] as const
  ).map(([collection, index], capture_order) => ({
    capture_order,
    collection,
    index,
  })),
});
const childOrder = { before: "born", after: "gone" };
const lifecycleOrder = { before: "root-exit", after: "settled" };
const unorderedWithRootExit = [
  { events: ["born", "root-exit"] },
  { events: ["gone", "root-exit"] },
];
const unorderedWithSettlement = [
  { events: ["born", "settled"] },
  { events: ["gone", "settled"] },
];
const independentStreams = {
  kind: "partial_order",
  happens_before: [childOrder, lifecycleOrder],
  unordered_groups: [...unorderedWithRootExit, ...unorderedWithSettlement],
} as const;
const compare = (
  left: ProcessTreeObservation | undefined,
  right: ProcessTreeObservation | undefined,
) => {
  const result = compareUnverifiedProcessCaptures(
    capture(left),
    capture(right),
  );
  expect(processCaptureComparisonSchema.parse(result)).toEqual(result);
  expect(result.process).toBe("unchanged");
  return result;
};

describe("comparison", () => {
  it("leaves two captures without an observer as they were", () => {
    const result = compare(undefined, undefined);
    expect(result).not.toHaveProperty("process_events");
    expect(result.status).toBe("unchanged");
    expect(result.limitations).toEqual([
      "Process-tree event coverage is unknown. Sampling may miss short-lived descendants.",
    ]);
  });

  it.each([
    ["denied", unavailable, unavailable],
    ["old and denied", undefined, unavailable],
  ])(
    "reports %s captures without lowering the verdict",
    (_name, left, right) => {
      const result = compare(left, right);
      expect(result).not.toHaveProperty("process_events");
      expect(result.status).toBe("unchanged");
      expect(result.limitations).toContain(
        "Process-tree events were not observed: the kernel refused observation.",
      );
    },
  );

  it.each([
    ["old and childless", undefined, empty],
    ["childless and old", empty, undefined],
    ["old and new", undefined, child],
    ["new and old", child, undefined],
    ["lossy and complete", lossy, child],
    ["complete and lossy", child, lossy],
    ["equal lossy", lossy, lossy],
    ["denied and childless", unavailable, empty],
  ])(
    "keeps the event verdict unknown for %s captures",
    (_name, left, right) => {
      expect(compare(left, right)).toMatchObject({
        process_events: "unknown",
        status: "unknown",
        first_divergence: { status: "unknown" },
      });
    },
  );

  it("distinguishes a childless interval from a missing observer", () => {
    expect(compare(empty, empty)).toMatchObject({
      process_events: "unchanged",
      status: "unchanged",
    });
  });

  it.each([
    ["lost events", lossy, child, "unknown", "unknown"],
    ["one observer", undefined, child, "unknown", "unknown"],
    ["complete events", child, child, "unchanged", "found"],
    ["sampled only", undefined, undefined, undefined, "found"],
  ] as const)(
    "locates the first divergence only with comparable coverage for %s",
    (_name, left, right, processEvents, firstStatus) => {
      const terminal = (
        tree: ProcessTreeObservation | undefined,
        data: string,
      ) =>
        accountFullyObservedProcessCapture({
          ...capture(tree),
          frames: [{ sequence: 0, at_ms: 30, data }],
        });
      const result = compareUnverifiedProcessCaptures(
        terminal(left, "left"),
        terminal(right, "right"),
      );
      expect(result.status).toBe("changed");
      expect(result.terminal).toBe("changed");
      expect(result.process_events).toBe(processEvents);
      expect(result.first_divergence).toMatchObject(
        firstStatus === "found"
          ? { status: firstStatus, dimension: "terminal", left_at_ms: 30 }
          : { status: firstStatus },
      );
    },
  );

  it("compares the recorded exit parent without claiming adoption history", () => {
    const externalExit = { ...exit, parent: "external" } as const;
    const withDerivedEvidence: ProcessTreeObservation = {
      coverage: observed,
      events: [
        spawn,
        {
          ...externalExit,
          parent_endpoint_difference: {
            basis: "derived",
            creator: spawn.creator,
          },
        },
      ],
    };
    const withReportedEndpoints: ProcessTreeObservation = {
      coverage: observed,
      events: [spawn, externalExit],
    };
    expect(compare(withDerivedEvidence, withReportedEndpoints)).toMatchObject({
      process_events: "unchanged",
      limitations: expect.arrayContaining([
        expect.stringContaining("Intermediate adoptions are unknown"),
      ]),
    });
    const traceSpecification = {
      events: [
        { id: "born", exact: spawn },
        { id: "gone", exact: externalExit },
      ].map((event) => ({
        ...event,
        source: "process_events" as const,
        cardinality: { kind: "required" as const },
      })),
      language: {
        kind: "finite_traces" as const,
        variants: [{ id: "reported", trace: ["born", "gone"] }],
      },
    };
    expect(
      compareUnverifiedProcessCaptures(
        journal(withDerivedEvidence),
        journal(withReportedEndpoints),
        { traceSpecification },
      ),
    ).toMatchObject({
      process_events: "unchanged",
      trace: { verdict: "equivalent" },
    });
    expect(
      compare(withDerivedEvidence, {
        coverage: observed,
        events: [spawn, exit],
      }),
    ).toMatchObject({
      process_events: "changed",
      first_divergence: {
        status: "found",
        dimension: "process_events",
        left_at_ms: exit.at_ms,
        right_at_ms: exit.at_ms,
        fields: ["events[1].parent"],
        left: { process: "root.1", events: withDerivedEvidence.events },
        right: { process: "root.1", events: [spawn, exit] },
      },
    });
  });

  it.each([
    ["added", empty, child, null, expect.anything()],
    ["removed", child, empty, expect.anything(), null],
  ])("locates an %s child", (status, left, right, before, after) => {
    expect(compare(left, right)).toMatchObject({
      process_events: status,
      status: "changed",
      first_divergence: {
        status: "found",
        dimension: "process_events",
        index: 0,
        left: before,
        right: after,
      },
    });
  });

  it.each([
    ["the earlier terminal difference", "terminal", 100],
    ["the changed exec", "process_events", 200],
  ] as const)("locates %s after a shared spawn", (_name, dimension, atMs) => {
    const side = (image: string) =>
      accountFullyObservedProcessCapture({
        ...capture({
          coverage: { ...observed, end_ms: 250 },
          events: [spawn, exec(1, 2, 200, image)],
        }),
        frames: [
          {
            sequence: 0,
            at_ms: 100,
            data: dimension === "terminal" ? image : "same",
          },
        ],
      });
    expect(
      compareUnverifiedProcessCaptures(side("one"), side("two")),
    ).toMatchObject({
      first_divergence: {
        status: "found",
        dimension,
        left_at_ms: atMs,
        right_at_ms: atMs,
      },
    });
  });

  it("finds the earlier change in a later lineage", () => {
    const side = (image: string) => ({
      coverage: { ...observed, end_ms: 250 },
      events: [
        spawn,
        { ...spawn, sequence: 1, at_ms: 20, process: 3 },
        exec(2, 3, 50, image),
        exec(3, 2, 200, image),
      ],
    });
    expect(compare(side("one"), side("two")).first_divergence).toMatchObject({
      status: "found",
      dimension: "process_events",
      index: 1,
      left_at_ms: 50,
      right_at_ms: 50,
    });
  });

  it("dates a missing trailing event on the observed side", () => {
    expect(
      compare({ coverage: observed, events: [spawn] }, child).first_divergence,
    ).toMatchObject({
      status: "found",
      dimension: "process_events",
      left_at_ms: null,
      right_at_ms: 20,
    });
  });

  it("keeps a later sibling paired when a descendant is added", () => {
    const sibling = { ...spawn, sequence: 1, at_ms: 15, process: 3 };
    const descendant = {
      ...spawn,
      sequence: 2,
      at_ms: 30,
      process: 4,
      creator: 2,
    };
    expect(
      compare(
        { coverage: observed, events: [spawn, sibling] },
        { coverage: observed, events: [spawn, sibling, descendant] },
      ).first_divergence,
    ).toMatchObject({
      status: "found",
      dimension: "process_events",
      index: 1,
      left_at_ms: null,
      right_at_ms: 30,
      left: null,
      right: { process: "root.1.1" },
    });
  });

  it("keeps separate histories for different children with unknown lineages", () => {
    const first = { ...spawn, creator: "external" as const };
    const second = { ...first, sequence: 1, at_ms: 15, process: 3 };
    const side = (image: string) => ({
      coverage: observed,
      events: [first, second, exec(2, 2, 30, image)],
    });
    expect(compare(side("one"), side("two")).first_divergence).toMatchObject({
      status: "found",
      dimension: "process_events",
      index: 0,
      left_at_ms: 30,
      right_at_ms: 30,
    });
  });

  it("does not let sample differences reach the event verdict", () => {
    const sampled = capture(child);
    const right = {
      ...sampled,
      process_samples: [
        {
          at_ms: 0,
          pid: 1,
          parent_pid: 0,
          command: "fixture",
          process_group_id: 1,
          session_id: 1,
        },
      ],
      truncation_details: {
        ...sampled.truncation_details,
        process: {
          ...sampled.truncation_details.process,
          retained_samples: 1,
        },
      },
    };
    expect(
      compareUnverifiedProcessCaptures(capture(child), right),
    ).toMatchObject({ process: "added", process_events: "unchanged" });
  });

  it("does not let a sampling unknown reach the event verdict", () => {
    const unknown = {
      ...capture(child),
      residual_unknowns: [
        { scope: "process" as const, reason: "Sampling was interrupted." },
      ],
    };
    expect(
      compareUnverifiedProcessCaptures(unknown, capture(child)),
    ).toMatchObject({ process: "unknown", process_events: "unchanged" });
  });

  it("applies timing only when a trace asks for it", () => {
    const later = {
      coverage: observed,
      events: [spawn, { ...exit, at_ms: 30 }],
    };
    expect(compare(child, later).process_events).toBe("unchanged");
    const traceSpecification = {
      events: [
        { id: "born", exact: spawn },
        { id: "gone", exact: exit },
      ].map((event) => ({
        ...event,
        source: "process_events" as const,
        cardinality: { kind: "required" as const },
      })),
      language: {
        kind: "finite_traces" as const,
        variants: [{ id: "timed", trace: ["born", "gone"] }],
      },
    };
    expect(
      compareUnverifiedProcessCaptures(journal(child), journal(later), {
        traceSpecification,
      }),
    ).toMatchObject({
      process: "unchanged",
      process_events: "changed",
      trace: { verdict: "different" },
      first_divergence: {
        status: "found",
        dimension: "process_events",
        left_at_ms: 20,
        right_at_ms: 30,
      },
    });
    expect(
      compareUnverifiedProcessCaptures(journal(lossyJournal), journal(child), {
        traceSpecification,
      }),
    ).toMatchObject({
      process_events: "unknown",
      trace: { verdict: "unknown" },
    });
  });

  it.each([
    [
      "child before root",
      {
        kind: "partial_order",
        happens_before: [
          childOrder,
          { before: "gone", after: "root-exit" },
          lifecycleOrder,
        ],
      },
      "unknown",
    ],
    [
      "root before child",
      {
        kind: "partial_order",
        happens_before: [
          lifecycleOrder,
          { before: "settled", after: "born" },
          childOrder,
        ],
      },
      "unknown",
    ],
    [
      "child not before root",
      {
        ...independentStreams,
        not_before: [{ event: "gone", anchor: "root-exit" }],
        unordered_groups: [
          { events: ["born", "root-exit"] },
          ...unorderedWithSettlement,
        ],
      },
      "unknown",
    ],
    [
      "mixed prefix",
      { ...independentStreams, prefix: ["root-exit"] },
      "unknown",
    ],
    ["mixed suffix", { ...independentStreams, suffix: ["gone"] }, "unknown"],
    ["known tree order in a mixed trace", independentStreams, "pass"],
    [
      "a known violation even when another edge is unknown",
      {
        kind: "partial_order",
        happens_before: [
          lifecycleOrder,
          { before: "settled", after: "gone" },
          { before: "gone", after: "born" },
        ],
      },
      "fail",
    ],
    [
      "mixed ordered variant",
      {
        kind: "finite_traces",
        variants: [
          { id: "ordered", trace: ["born", "gone", "root-exit", "settled"] },
        ],
      },
      "unknown",
    ],
    [
      "mixed unordered variant",
      {
        kind: "finite_traces",
        variants: [
          {
            id: "unordered",
            trace: [{ unordered: ["born", "gone", "root-exit", "settled"] }],
          },
        ],
      },
      "pass",
    ],
    [
      "mixed unordered alternative after an ordered candidate",
      {
        kind: "finite_traces",
        variants: [
          { id: "ordered", trace: ["born", "gone", "root-exit", "settled"] },
          {
            id: "unordered",
            trace: [{ unordered: ["born", "gone", "root-exit", "settled"] }],
          },
        ],
      },
      "pass",
    ],
    [
      "mixed variant with impossible tree order",
      {
        kind: "finite_traces",
        variants: [
          { id: "reversed", trace: ["gone", "root-exit", "born", "settled"] },
        ],
      },
      "fail",
    ],
  ] as const)(
    "evaluates %s without treating journal insertion as event time",
    (_case, language, status) => {
      const recorded = journal(child);
      const traceSpecification = processTraceSpecificationSchema.parse({
        events: [
          { id: "born", source: "process_events", exact: spawn },
          { id: "gone", source: "process_events", exact: exit },
          {
            id: "root-exit",
            source: "lifecycle",
            exact: { event: "exit", ...recorded.exit },
          },
          {
            id: "settled",
            source: "lifecycle",
            exact: { event: "settlement", ...recorded.settlement },
          },
        ],
        language,
      });
      const { trace } = compareUnverifiedProcessCaptures(recorded, recorded, {
        traceSpecification,
      });
      expect(trace?.left.status).toBe(status);
      if (status === "unknown") {
        expect(trace?.diagnostic).toMatchObject({
          message: expect.stringContaining(
            "order relative to other observations",
          ),
          locations: expect.arrayContaining([
            expect.objectContaining({ collection: "process_tree_events" }),
            expect.objectContaining({ collection: "lifecycle" }),
          ]),
        });
      }
    },
  );

  it("rejects a stored result whose status ignores the event dimension", () => {
    const result = compare(empty, child);
    expect(
      processCaptureComparisonSchema.safeParse({
        ...result,
        status: "unchanged",
      }).success,
    ).toBe(false);
  });

  it("attributes a missing optional event in a mixed variant to its own stream", () => {
    const complete = journal(child);
    const missingExit = journal({ coverage: observed, events: [spawn] });
    const traceSpecification = processTraceSpecificationSchema.parse({
      events: [
        { id: "born", source: "process_events", exact: spawn },
        {
          id: "gone",
          source: "process_events",
          exact: exit,
          cardinality: { kind: "optional" },
        },
        {
          id: "root-exit",
          source: "lifecycle",
          exact: { event: "exit", ...complete.exit },
        },
        {
          id: "settled",
          source: "lifecycle",
          exact: { event: "settlement", ...complete.settlement },
        },
      ],
      language: {
        kind: "finite_traces",
        variants: [
          {
            id: "all",
            trace: [{ unordered: ["born", "gone", "root-exit", "settled"] }],
          },
        ],
      },
    });
    expect(
      compareUnverifiedProcessCaptures(complete, missingExit, {
        traceSpecification,
      }),
    ).toMatchObject({
      exit: "unchanged",
      process_events: "changed",
      trace: {
        verdict: "different",
        diagnostic: { side: "right", event_ids: ["gone"] },
      },
    });
  });
});

const lossyJournal = { ...lossy, events: [spawn, exit] };

describe("validation", () => {
  it.each([
    ["claimed completeness after loss", { lost_records: 1 }],
    [
      "a gap without its count",
      { completeness: "partial", gaps: ["records_lost"] },
    ],
    ["a reversed interval", { start_ms: 60 }],
    ["a repeated reported kind", { observed_kinds: ["exit", "exec", "exit"] }],
    ["events outside the interval", { end_ms: 15 }],
  ])("rejects %s", (_name, change) => {
    const tree = {
      coverage: { ...observed, ...change },
      events: [spawn, exit],
    };
    expect(
      processCaptureIssues(capture(tree as ProcessTreeObservation)),
    ).toEqual([expect.objectContaining({ path: "process_tree" })]);
  });

  it.each<[string, readonly ProcessTreeEvent[]]>([
    ["a missing spawn", [{ ...exit, sequence: 0 }]],
    ["a sequence gap", [spawn, { ...exit, sequence: 2 }]],
    ["reversed time", [spawn, { ...exit, at_ms: 5 }]],
    ["a second exit", [spawn, exit, { ...exit, sequence: 2 }]],
    ["an unseen parent", [spawn, { ...exit, parent: 9 }]],
    ["an unknown parent", [spawn, { ...exit, parent: "unknown" }]],
    ["a disclosed PID", [{ ...spawn, pid: 500 }, exit]],
    ["a root exit", [{ ...exit, sequence: 0, process: 1, parent: "external" }]],
    [
      "a parent endpoint difference without different endpoints",
      [
        spawn,
        {
          ...exit,
          parent: 1,
          parent_endpoint_difference: { basis: "derived", creator: 1 },
        },
      ],
    ],
  ])("rejects %s under complete coverage", (_name, events) => {
    expect(
      processCaptureIssues(
        capture({ coverage: observed, events: [...events] }),
      ),
    ).toEqual([expect.objectContaining({ path: "process_tree" })]);
  });

  it("rejects a spawn after its creator's exit", () => {
    const descendant = { ...spawn, process: 3, creator: 2 };
    expect(
      processCaptureIssues(
        capture({
          coverage: observed,
          events: [spawn, exit, { ...descendant, sequence: 2, at_ms: 25 }],
        }),
      ),
    ).toEqual([
      {
        path: "process_tree",
        message: "a process instance cannot create a child after its exit",
      },
    ]);
    expect(
      processCaptureIssues(
        capture({
          coverage: observed,
          events: [
            spawn,
            { ...descendant, sequence: 1, at_ms: 15 },
            { ...exit, sequence: 2 },
            {
              ...exit,
              process: 3,
              sequence: 3,
              at_ms: 30,
              parent_endpoint_difference: { basis: "derived", creator: 2 },
            },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it.each<[string, ProcessTreeEvent[]]>([
    ["creator", [{ ...spawn, creator: "unknown" }, exit]],
    ["exit parent", [spawn, { ...exit, parent: "unknown" }]],
  ])("requires coverage to disclose an unknown %s", (_name, events) => {
    expect(processCaptureIssues(capture({ ...lossy, events }))).toEqual([
      {
        path: "process_tree",
        message: "unknown relationships require unresolved parent endpoints",
      },
    ]);
    expect(
      processCaptureIssues(
        capture({
          coverage: {
            ...lossy.coverage,
            parent_history: {
              ...lossy.coverage.parent_history,
              unresolved_endpoints: true,
            },
          },
          events,
        }),
      ),
    ).toEqual([]);
  });

  it("rejects events from an unavailable observer", () => {
    expect(
      processCaptureIssues(capture({ ...unavailable, events: [spawn] })),
    ).toHaveLength(1);
  });

  it("requires a nonempty journal to reference every event", () => {
    const value = {
      ...capture(child),
      event_journal: (["filesystem_checkpoints", "lifecycle"] as const).flatMap(
        (collection, group) =>
          [0, 1].map((index) => ({
            capture_order: group * 2 + index,
            collection,
            index,
          })),
      ),
    };
    expect(processCaptureIssues(value)).toEqual([
      expect.objectContaining({ path: "event_journal" }),
    ]);
  });
});
