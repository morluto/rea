import { expect, it, onTestFinished } from "vitest";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { structuredEvidence } from "../../support/mcp/toolResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { webPageInspectionSchema } from "../../../src/domain/browserObservationSchemas.js";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { inspectWebPageInputSchema } from "../../../src/domain/browserObservation.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { compareInspections } from "../../support/browser/webCaptureComparison.js";
import {
  frameNavigated,
  trackBrowser,
  waitFor,
} from "./cdpBrowserProvider.support.js";

const start = async () => {
  const state = {
    names: ["HTML", "BODY", "H1", "BUTTON", "BUTTON"],
    spacing: "normal",
    box: [10, 20, 100, 40],
    hidden: false,
    badReference: false,
    malformed: false,
    missingStyles: false,
    badColor: false,
    fragment: false,
    missing: false,
    child: false,
    duplicate: false,
    wrongFrame: false,
    width: 2,
  };
  const browser = await startFakeCdpBrowser({
    commandResult({ method, params }, origin) {
      if (method !== "DOMSnapshot.captureSnapshot") return undefined;
      const strings = [
        origin + "/app",
        "frame-main",
        "#document",
        "Go",
        "id",
        "secret",
        "frame-child",
        "https://private.example.test/frame",
      ];
      const properties = params.computedStyles;
      if (!Array.isArray(properties))
        throw new Error("Expected computedStyles");
      const index = (value: string) => strings.push(value) - 1;
      const elements = state.names;
      const withFragment = state.fragment && elements.at(-1) === "IMG";
      const nodes = withFragment
        ? {
            nodeType: [9, ...elements.slice(0, -1).map(() => 1), 11, 1, 3, 3],
            parentIndex: [-1, 0, 1, 2, 2, 2, 2, 6, 7, 7],
            nodeValue: [
              -1,
              ...elements.slice(0, -1).map(() => -1),
              -1,
              -1,
              3,
              3,
            ],
            nodeName: [
              2,
              ...elements.slice(0, -1).map(index),
              index("#document-fragment"),
              index("IMG"),
              index("#text"),
              index("#text"),
            ],
            attributes: [
              [],
              ...elements.slice(0, -1).map(() => [4, 5]),
              [],
              [],
              [],
              [],
            ],
          }
        : {
            nodeType: [9, ...elements.map(() => 1), 3, 3],
            parentIndex: [-1, ...elements.map((_, i) => Math.min(i, 2)), 4, 5],
            nodeValue: [-1, ...elements.map(() => -1), 3, 3],
            nodeName: [
              2,
              ...elements.map(index),
              index("#text"),
              index("#text"),
            ],
            attributes: [[], ...elements.map(() => [4, 5]), [], []],
          };
      const elementIndices = withFragment
        ? [...elements.slice(0, -1).map((_, i) => i + 1), elements.length + 1]
        : elements.map((_, i) => i + 1);
      const nodeIndex = [0, ...elementIndices]
        .reverse()
        .filter((i) => !state.hidden || i !== 3);
      if (state.duplicate) nodeIndex.push(3);
      const bounds = nodeIndex.map((i) =>
        i === 3 ? state.box : [0, 0, state.width, 2],
      );
      const styles = nodeIndex.map((i) =>
        i === 0
          ? []
          : properties.map((key) => {
              if (i === 3 && key === "letter-spacing")
                return state.badReference ? 999999 : index(state.spacing);
              if (state.badColor && i === 4 && key === "color")
                return index("oklch(62% 0.2 30)");
              if (key === "opacity") return index("1");
              if (key === "font-weight") return index("400");
              return index(
                key === "color" || key === "background-color"
                  ? "rgb(0, 0, 0)"
                  : "0px",
              );
            }),
      );
      const layout = {
        nodeIndex,
        bounds: state.malformed ? bounds.slice(1) : bounds,
        styles: state.missingStyles ? [] : styles,
      };
      const document = {
        documentURL: 0,
        frameId: state.wrongFrame ? 6 : 1,
        nodes,
        scrollOffsetX: 0,
        scrollOffsetY: 0,
        layout: state.missing ? undefined : layout,
      };
      return {
        strings,
        documents: [
          document,
          ...(state.child
            ? [
                { ...document, frameId: 6 },
                { ...document, documentURL: 7, frameId: 6 },
              ]
            : []),
        ],
      };
    },
  });
  onTestFinished(async () => {
    if (browser.isListening()) await browser.close();
  });
  const inspect = async (max_layout_elements: number | undefined = 32) => {
    const result = await new CdpBrowserProvider().inspectPage(
      inspectWebPageInputSchema.parse({
        ...browser.approvedPage,
        observation_ms: 0,
        ...(max_layout_elements ? { max_layout_elements } : {}),
      }),
    );
    if (!result.ok) throw result.error;
    return result.value;
  };
  return { state, browser, inspect };
};

it("keeps default snapshots unchanged and joins layout by node index, without attribute or text values", async () => {
  const { browser, inspect } = await start();
  const old = await inspect(0);
  expect(old.dom).not.toHaveProperty("layout");
  expect(browser.commands.map((c) => c.method)).not.toContain(
    "Page.getLayoutMetrics",
  );
  const before = await inspect();
  const requests = browser.commands.filter(
    (c) => c.method === "DOMSnapshot.captureSnapshot",
  );
  expect(requests).toHaveLength(2);
  expect(requests[0]?.params.computedStyles).toEqual([]);
  expect(requests[1]?.params.computedStyles).toContain("letter-spacing");
  expect(requests[1]?.params.computedStyles).not.toContain("background-image");
  expect(before.dom.layout).toMatchObject({
    frame_id: "frame-main",
    captured_elements: 5,
  });
  expect(before.dom.nodes[3]?.layout).toMatchObject({
    bounds: { x: 10, y: 20, width: 100, height: 40 },
    styles: { "letter-spacing": "normal" },
  });
  expect(JSON.stringify(before.dom)).not.toMatch(/secret|Go/u);
  expect(compareInspections(old, old).dimensions).not.toHaveProperty("layout");
  expect(compareInspections(old, before).dimensions.layout).toMatchObject({
    status: "unknown",
    unknown_elements: { before: null, after: 5 },
  });
  expect(compareInspections(before, before).dimensions.layout).toMatchObject({
    status: "unchanged",
    matched_elements: 5,
    total_changes: 0,
  });
});

it("compares only observed coordinates and properties at corresponding structural positions", async () => {
  const { state, inspect } = await start();
  const before = await inspect();
  state.spacing = "1px";
  const after = await inspect();
  expect(compareInspections(before, after).dimensions.layout).toMatchObject({
    status: "changed",
    total_changes: 1,
    changes: [
      {
        change: "modified",
        before_index: 3,
        after_index: 3,
        styles: [
          { property: "letter-spacing", before: "normal", after: "1px" },
        ],
        geometry: [],
      },
    ],
  });
  state.box = [4, 21, 124, 0];
  state.badReference = true;
  const partial = await inspect();
  expect(partial.completeness.unavailable_sections).toContain("layout");
  expect(compareInspections(before, partial).dimensions.layout).toMatchObject({
    status: "changed",
    reason: expect.any(String),
    changes: [
      {
        styles: [],
        geometry: [
          { property: "x", delta: -6 },
          { property: "y", delta: 1 },
          { property: "width", delta: 24 },
          { property: "height", delta: -40 },
        ],
      },
    ],
  });
  state.badReference = false;
  state.malformed = true;
  expect(
    compareInspections(before, await inspect()).dimensions.layout,
  ).toMatchObject({
    status: "changed",
    reason: expect.any(String),
    changes: [{ geometry: [], styles: [{ property: "letter-spacing" }] }],
  });
  state.missingStyles = true;
  const empty = await inspect();
  expect(empty.dom.layout?.captured_elements).toBe(0);
  expect(empty.dom.nodes[3]?.layout).toBeNull();
  expect(compareInspections(before, empty).dimensions.layout).toMatchObject({
    status: "unknown",
    matched_elements: 0,
    unknown_elements: { before: 5, after: null },
  });
  state.missing = true;
  expect(
    compareInspections(before, await inspect()).dimensions.layout?.status,
  ).toBe("unknown");
});

it("does not invent membership across exclusions, missing boxes or repeated sibling insertions", async () => {
  const { state, inspect } = await start();
  const before = await inspect();
  state.hidden = true;
  expect(
    compareInspections(before, await inspect()).dimensions.layout,
  ).toMatchObject({ status: "unknown", total_changes: 0 });
  state.hidden = false;
  const limited = await inspect(3);
  expect(limited.completeness.truncated_sections).toContain("layout");
  expect(compareInspections(before, limited).dimensions.layout).toMatchObject({
    status: "unknown",
    total_changes: 0,
  });
  state.names.push("BUTTON");
  expect(
    compareInspections(before, await inspect()).dimensions.layout,
  ).toMatchObject({
    status: "unknown",
    ambiguous_elements: { before: 2, after: 3 },
    total_changes: 0,
  });
  state.names.pop();
  state.names.push("IMG");
  const extra = await inspect();
  expect(
    compareInspections(before, extra).dimensions.layout?.changes,
  ).toMatchObject([{ change: "added", after_index: 6 }]);
  expect(
    compareInspections(extra, before).dimensions.layout?.changes,
  ).toMatchObject([{ change: "removed", before_index: 6 }]);
  state.child = true;
  const nested = await inspect();
  expect(nested.dom.nodes.filter((n) => n.layout)).toHaveLength(6);
  expect(nested.completeness.policy_filtered_sections).toContain("layout");
  expect(compareInspections(extra, nested).dimensions.layout?.status).toBe(
    "unknown",
  );
});

it("keeps independent observations when a document fragment contains elements", async () => {
  const { state, inspect } = await start();
  const before = await inspect();
  state.fragment = true;
  state.names.push("IMG");
  const after = await inspect();
  const layout = compareInspections(before, after).dimensions.layout;
  expect(layout).toMatchObject({ status: "changed", total_changes: 1 });
  expect(layout?.changes).toMatchObject([
    { change: "added", node_name: "IMG" },
  ]);
});

it("retains proven membership changes beside unsupported computed values", async () => {
  const { state, inspect } = await start();
  const before = await inspect();
  state.badColor = true;
  state.names.push("IMG");
  const after = await inspect();
  const layout = compareInspections(before, after).dimensions.layout;
  expect(layout).toMatchObject({
    status: "changed",
    total_changes: 1,
    reason: expect.any(String),
    changes: [{ change: "added", node_name: "IMG" }],
  });
});

it("qualifies matching elements whose layout rows are unavailable in both captures", async () => {
  const { state, inspect } = await start();
  state.duplicate = true;
  const before = await inspect();
  const after = await inspect();
  const layout = compareInspections(before, after).dimensions.layout;
  expect(layout).toMatchObject({
    status: "unknown",
    reason: expect.any(String),
    total_changes: 0,
  });
});

it("returns unresolved layout when a document fragment parent cycle is present", async () => {
  const { state, inspect } = await start();
  const before = await inspect();
  state.fragment = true;
  state.names.push("IMG");
  const after = await inspect();
  after.dom.nodes[6]!.parent_index = 6;
  expect(compareInspections(before, after).dimensions.layout).toMatchObject({
    status: "unknown",
    reason: expect.any(String),
    total_changes: 0,
  });
});

it("checks sibling counts beyond the layout selection and never interprets an omitted field as removal", async () => {
  const { state, inspect } = await start();
  const before = await inspect(4);
  state.names.push("BUTTON");
  const after = await inspect(4);
  after.dom.nodes[4]!.layout!.bounds!.width = 75;
  expect(compareInspections(before, after).dimensions.layout).toMatchObject({
    status: "unknown",
    total_changes: 0,
    ambiguous_elements: { before: 1, after: 1 },
  });
  const full = await inspect();
  const missing = structuredClone(full);
  delete missing.dom.nodes[3]!.layout;
  missing.dom.layout!.captured_elements--;
  expect(compareInspections(full, missing).dimensions.layout).toMatchObject({
    status: "unknown",
    total_changes: 0,
  });
});

it("skips geometry across viewport, scale or scroll changes but preserves observed CSS differences", async () => {
  const { inspect } = await start();
  const before = await inspect();
  for (const field of ["width", "scale", "device_width"] as const) {
    const after = structuredClone(before);
    after.dom.layout!.viewport![field]++;
    after.dom.nodes[3]!.layout!.bounds!.width *= 2;
    expect(compareInspections(before, after).dimensions.layout?.status).toBe(
      "unknown",
    );
  }
  const scrolled = structuredClone(before);
  scrolled.dom.layout!.scroll_y = 25;
  scrolled.dom.nodes[3]!.layout!.bounds!.y += 25;
  scrolled.dom.nodes[3]!.layout!.styles["font-size"] = "32px";
  scrolled.dom.nodes[3]!.layout!.styles["letter-spacing"] = "1px";
  expect(compareInspections(before, scrolled).dimensions.layout).toMatchObject({
    status: "changed",
    reason: expect.stringContaining("scroll"),
    changes: [
      {
        geometry: [],
        styles: [{ property: "font-size" }, { property: "letter-spacing" }],
      },
    ],
  });
});

it("stops when the document changes before the layout metrics reply", async () => {
  const browser = await startFakeCdpBrowser({
    eventsBeforeReply: ["Page.getLayoutMetrics"],
    commandEvents: (command, origin) =>
      command.method === "Page.getLayoutMetrics"
        ? [
            frameNavigated(command, {
              id: "frame-main",
              loaderId: "new",
              url: origin + "/new",
            }),
          ]
        : undefined,
  });
  trackBrowser(browser);
  const result = await new CdpBrowserProvider().inspectPage(
    inspectWebPageInputSchema.parse({
      ...browser.approvedPage,
      observation_ms: 0,
      max_layout_elements: 10,
    }),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { reason: "target_changed" },
  });
  expect(browser.commands.map((c) => c.method)).not.toContain(
    "DOMSnapshot.captureSnapshot",
  );
});

it("drops invalid and URL-valued strings, duplicate rows and unverified document identities", async () => {
  const { inspect, state } = await start();
  const before = await inspect();
  for (const value of [
    "url(https://user:password@example.test/x)",
    "xxpx",
    "9".repeat(200) + "px",
  ]) {
    state.spacing = value;
    const invalid = await inspect();
    expect(JSON.stringify(invalid)).not.toContain(value);
    expect(invalid.dom.nodes[3]?.layout?.styles).not.toHaveProperty(
      "letter-spacing",
    );
    expect(compareInspections(before, invalid).dimensions.layout?.status).toBe(
      "unknown",
    );
  }
  state.duplicate = true;
  const duplicate = await inspect();
  expect(duplicate.dom.nodes[3]?.layout).toBeNull();
  expect(duplicate.completeness.unavailable_sections).toContain("layout");
  state.wrongFrame = true;
  const wrong = await inspect();
  expect(wrong.dom.layout).toBeNull();
  expect(wrong.dom.nodes.some((node) => node.layout !== undefined)).toBe(false);
  before.completeness.attach_limited_sections.push("frames");
  expect(compareInspections(before, before).dimensions.layout?.status).toBe(
    "unknown",
  );
});

it("cancels the opt-in viewport read without issuing the snapshot", async () => {
  const browser = await startFakeCdpBrowser({
    hangOnMethod: "Page.getLayoutMetrics",
  });
  trackBrowser(browser);
  const controller = new AbortController();
  const pending = new CdpBrowserProvider().inspectPage(
    inspectWebPageInputSchema.parse({
      ...browser.approvedPage,
      observation_ms: 0,
      max_layout_elements: 32,
    }),
    { signal: controller.signal },
  );
  await waitFor(
    () => browser.commands.some((c) => c.method === "Page.getLayoutMetrics"),
    "layout metrics did not start",
  );
  controller.abort();
  await expect(pending).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  expect(browser.commands.map((c) => c.method)).not.toContain(
    "DOMSnapshot.captureSnapshot",
  );
});

cliTest(
  "pages changes from retained summaries after disconnect and agrees with the CLI on the same captures",
  async ({ cli }) => {
    const { state, browser } = await start();
    state.names.push(...Array.from({ length: 65 }, () => "DIV"));
    const { call } = await connectLocalToolsMcp(
      {},
      onTestFinished,
      {},
      undefined,
      "budgeted",
    );
    const input = {
      ...browser.approvedPage,
      observation_ms: 0,
      max_layout_elements: 128,
    };
    const capture = async () =>
      parseEvidence(budgetedSummaryOf(await call("inspect_web_page", input)));
    const before = await capture();
    expect(before).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        summary: { dom: { layout: { captured_elements: 70 } } },
      },
    });
    const reference = (evidence_id: string) => ({
      kind: "retained-evidence",
      evidence_id,
    });
    const page = structuredEvidence(
      await call("inspect_analysis_view", {
        source: reference(before.evidence_links[0]!),
        view: {
          kind: "web-page",
          collection: "dom",
          limit: 1,
          node_names: ["H1"],
        },
      }),
    );
    expect(page.normalized_result).toMatchObject({
      items: [{ layout: { bounds: { width: 100 } } }],
    });
    const captureFile = async () => {
      const reply = await cli.run({
        arguments: [
          "inspect-web-page",
          browser.endpoint,
          input.target_id,
          "--observation-ms",
          "0",
          "--max-layout-elements",
          "128",
          "--detail",
          "complete",
          "--json",
        ],
      });
      expect(reply.exitCode, reply.stderr).toBe(0);
      const evidence = parseEvidence(reply.json);
      expect(evidence.parameters).toMatchObject({ max_layout_elements: 128 });
      return createTestTempFile(
        "rea-layout-",
        "capture.json",
        JSON.stringify({
          inspection: webPageInspectionSchema.parse(evidence.normalized_result),
        }),
      );
    };
    const left = await captureFile();
    state.width = 4;
    const right = await captureFile();
    const after = await capture();
    await browser.close();
    const pair = {
      before: { inspection: reference(before.evidence_id) },
      after: { inspection: reference(after.evidence_id) },
    };
    const first = structuredEvidence(await call("compare_web_captures", pair));
    expect(first).toMatchObject({
      evidence_links: [before.evidence_links[0], after.evidence_links[0]],
      normalized_result: {
        dimensions: {
          layout: {
            matched_elements: 70,
            total_changes: 69,
            coverage: { next_offset: 64, examined: 64 },
          },
        },
      },
    });
    const next = structuredEvidence(
      await call("compare_web_captures", { ...pair, layout_change_offset: 64 }),
    );
    expect(next).toMatchObject({
      parameters: { layout_change_offset: 64 },
      normalized_result: {
        dimensions: {
          layout: { coverage: { examined: 5, next_offset: null } },
        },
      },
    });
    const reply = await cli.run({
      arguments: [
        "compare-web-captures",
        left,
        right,
        "--layout-change-offset",
        "64",
        "--json",
      ],
    });
    expect(reply.exitCode, reply.stderr).toBe(0);
    expect(parseEvidence(reply.json).normalized_result).toEqual(
      next.normalized_result,
    );
  },
);
