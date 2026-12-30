import { expect, it } from "vitest";
import {
  classifyVisualBasic,
  type VisualBasicReport,
} from "../native/visualBasic.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { projectVisualBasicView } from "./visualBasicView.js";

const place = { rva: 0x1000, offset: 0x400 };

const savedReport = (): VisualBasicReport => {
  const facts = {
    architecture: "x86",
    entry: null,
    header: null,
    runtime: null,
  } as const;
  return {
    ...facts,
    artifact: { path: "/legacy.exe", sha256: "a".repeat(64), bytes: 4096 },
    format: "pe",
    image_base: "0x400000",
    verdict: classifyVisualBasic(facts),
    compilation: null,
    project: null,
    object_table: null,
    objects: [
      {
        index: 0,
        descriptor: place,
        info: null,
        optional_info: null,
        name: null,
        type_flags: 0x18083,
        kind: "form",
        method_name_count: 1,
        method_names: [null],
        unresolved_method_name_slots: 0,
        method_table_count: null,
        methods: [],
        event_count: null,
        control_count: null,
        controls: [],
      },
    ],
    gui_table: [],
    issues: [],
    coverage: {
      status: "complete",
      stop_reason: null,
      declared_objects: 1,
      examined_objects: 1,
      examined_controls: 0,
      examined_methods: 0,
      issues: 0,
    },
    limitations: ["bounded"],
  };
};

const project = (normalizedResult: unknown) => {
  const parent: AnalysisViewParent = {
    predicateType: "rea.analysis",
    evidenceId: `ev_${"b".repeat(64)}`,
    operation: "inspect_visual_basic",
    normalizedResult,
    limitations: [],
    artifact: { path: "/legacy.exe", sha256: "a".repeat(64) },
  };
  return projectVisualBasicView(parent, { kind: "summary" });
};

const withObject = (fields: Record<string, unknown>) => {
  const report = savedReport();
  return { ...report, objects: [{ ...report.objects[0], ...fields }] };
};

it("summarizes a saved Visual Basic report", () => {
  expect(project(savedReport())).toMatchObject({
    ok: true,
    value: {
      summary: {
        verdict: { status: "unknown", unknown_reason: "no_entry_stub" },
        objects: { items: [{ index: 0, kind: "form" }], omitted: 0 },
        issue_count: 0,
        limitation_count: 1,
      },
    },
  });
});

it.each([
  ["an object field", withObject({ kind: "macro" }), ["objects", 0, "kind"]],
  [
    "a method name",
    withObject({ method_names: [null, 5] }),
    ["objects", 0, "method_names", 1],
  ],
  ["a method", withObject({ methods: [null] }), ["objects", 0, "methods", 0]],
  [
    "a control list",
    withObject({ controls: null }),
    ["objects", 0, "controls"],
  ],
  [
    "a form table entry",
    { ...savedReport(), gui_table: [null] },
    ["gui_table", 0],
  ],
  [
    "an issue",
    {
      ...savedReport(),
      issues: [null],
      coverage: { ...savedReport().coverage, status: "partial", issues: 1 },
    },
    ["issues", 0],
  ],
  [
    "a verdict",
    {
      ...savedReport(),
      verdict: { status: "identified", unknown_reason: null, basis: "claimed" },
    },
    ["verdict"],
  ],
])(
  "refuses a saved report with %s malformed or unsupported",
  (_case, report, path) => {
    expect(project(report)).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: [
          expect.objectContaining({
            path: ["source", "normalized_result", ...path],
          }),
        ],
      },
    });
  },
);
