import { expect, it } from "vitest";

import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { inspectWebPageInputSchema } from "../../../src/domain/browserObservation.js";
import { compareWebCaptures } from "../../../src/domain/webCaptureDiff.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { trackBrowser } from "./cdpBrowserProvider.support.js";

const capture = async (
  inventory: (origin: string) => Readonly<Record<string, unknown>>,
) => {
  const browser = await startFakeCdpBrowser({
    commandResult: (command, origin) =>
      command.method === "Target.getTargets" ? inventory(origin) : undefined,
  });
  trackBrowser(browser);
  const result = await new CdpBrowserProvider().inspectPage(
    inspectWebPageInputSchema.parse({
      cdp_endpoint: browser.endpoint,
      target_id: "allowed-page",
      allowed_origins: [browser.allowedOrigin],
      observation_ms: 0,
      include_accessibility_text: true,
    }),
  );
  if (!result.ok) throw result.error;
  return {
    origin: browser.allowedOrigin,
    workers: result.value.workers,
    completeness: result.value.completeness,
    inspection: result.value,
  };
};

const worker = (targetId: string, url: string) => ({
  targetId,
  type: "worker",
  url,
  attached: false,
});

it.each([{ parentId: "allowed-page" }, { parentFrameId: "frame-main" }])(
  "does not claim equality for an unobserved iframe target (%j)",
  async (parent) => {
    const { inspection, completeness, workers } = await capture(() => ({
      targetInfos: [{ type: "iframe", targetId: "remote-child", ...parent }],
    }));
    expect(workers).toEqual([]);
    expect(completeness.attach_limited_sections).toEqual(
      expect.arrayContaining([
        "frames",
        "dom",
        "accessibility",
        "scripts",
        "resources",
        "source_maps",
      ]),
    );
    const diff = compareWebCaptures({
      before: { inspection, webmcp: null },
      after: { inspection: structuredClone(inspection), webmcp: null },
    });
    for (const dimension of [
      "dom_structure",
      "accessibility",
      "resources",
    ] as const)
      expect(diff.dimensions[dimension].status).toBe("unknown");
    expect(inspection.limitations).toContainEqual(
      expect.stringContaining("1 out-of-process child-frame"),
    );
  },
);

it("preserves missing child coverage when a remote frame disappears during capture", async () => {
  let snapshots = 0;
  const { completeness, inspection } = await capture(() => ({
    targetInfos:
      snapshots++ === 0
        ? [
            {
              type: "iframe",
              targetId: "remote-child",
              parentFrameId: "frame-main",
            },
          ]
        : [],
  }));
  expect(snapshots).toBe(2);
  expect(completeness.attach_limited_sections).toEqual(
    expect.arrayContaining([
      "frames",
      "dom",
      "accessibility",
      "scripts",
      "resources",
    ]),
  );
  const diff = compareWebCaptures({
    before: { inspection, webmcp: null },
    after: { inspection: structuredClone(inspection), webmcp: null },
  });
  expect(diff.dimensions.dom_structure.status).toBe("unknown");
});

it("follows remote-frame ancestry in any target order and ignores another page's frames", async () => {
  const own = await capture(() => ({
    targetInfos: [
      {
        type: "iframe",
        targetId: "remote-grandchild",
        parentId: "remote-child",
      },
      { type: "iframe", targetId: "foreign-child", parentId: "another-page" },
      { type: "iframe", targetId: "remote-child", parentFrameId: "frame-main" },
    ],
  }));
  expect(own.inspection.limitations).toContainEqual(
    expect.stringContaining("2 out-of-process child-frame"),
  );
  const foreign = await capture(() => ({
    targetInfos: [
      {
        type: "iframe",
        targetId: "foreign-grandchild",
        parentId: "foreign-child",
      },
      { type: "iframe", targetId: "foreign-child", parentId: "another-page" },
      { type: "page", targetId: "another-page" },
    ],
  }));
  for (const section of ["frames", "dom", "accessibility", "resources"])
    expect(foreign.completeness.attach_limited_sections).not.toContain(section);
  const empty = await capture(() => ({ targetInfos: [] }));
  expect(foreign.completeness).toEqual(empty.completeness);
});

it.each([
  { type: "iframe", targetId: "unattributed" },
  { type: "iframe", targetId: "orphan", parentId: "missing-parent" },
  { type: "iframe", targetId: "cycle", parentId: "cycle" },
  { type: "iframe", targetId: "", parentFrameId: "frame-main" },
  null,
])(
  "keeps frame coverage unknown for an unattributed target %j",
  async (target) => {
    const { completeness, inspection } = await capture(() => ({
      targetInfos: [target],
    }));
    expect(completeness.attach_limited_sections).toEqual(
      expect.arrayContaining(["frames", "dom", "accessibility"]),
    );
    const diff = compareWebCaptures({
      before: { inspection, webmcp: null },
      after: { inspection: structuredClone(inspection), webmcp: null },
    });
    expect(diff.dimensions.dom_structure.status).toBe("unknown");
  },
);

it("projects scoped worker relationships and classifies malformed and denied siblings", async () => {
  const malformedFields = [
    { type: undefined },
    { type: 7 },
    { type: "" },
    { targetId: undefined },
    { targetId: "" },
    { url: undefined },
    { attached: "true" },
    { attached: null },
    { openerId: "" },
    { openerId: null },
    { parentFrameId: null },
    { parentFrameId: "" },
  ];
  const { origin, workers, completeness } = await capture((origin) => ({
    targetInfos: [
      { type: "page", targetId: 7, openerId: null },
      null,
      {
        ...worker("by-opener", `${origin}/opener.js`),
        type: "service_worker",
        attached: true,
        openerId: "allowed-page",
      },
      ...malformedFields.map((fields, index) => ({
        ...worker(
          `malformed-${String(index)}`,
          "https://outside.example/worker.js",
        ),
        openerId: "other-page",
        ...fields,
      })),
      {
        ...worker("by-frame", `${origin}/frame.js`),
        type: "shared_worker",
        openerId: "other-page",
        parentFrameId: "frame-main",
      },
      {
        ...worker("foreign-opener", `${origin}/foreign-opener.js`),
        attached: true,
        openerId: "other-page",
      },
      {
        ...worker("foreign", `${origin}/foreign.js`),
        attached: true,
        parentFrameId: "other-frame",
      },
      { ...worker("empty-url", ""), openerId: "allowed-page" },
      {
        ...worker("foreign-origin", "https://outside.example/worker.js"),
        openerId: "allowed-page",
      },
      {
        ...worker("unsupported-url", "file:///fixture/worker.js"),
        openerId: "allowed-page",
      },
      "malformed",
    ],
  }));
  expect(workers).toHaveLength(2);
  expect(workers).toEqual(
    expect.arrayContaining([
      {
        target_id: "by-opener",
        type: "service_worker",
        url: `${origin}/opener.js`,
        origin,
        attached: true,
        opener_target_id: "allowed-page",
        parent_frame_id: null,
      },
      {
        target_id: "by-frame",
        type: "shared_worker",
        url: `${origin}/frame.js`,
        origin,
        attached: false,
        opener_target_id: "other-page",
        parent_frame_id: "frame-main",
      },
    ]),
  );
  const excluded = completeness.excluded.filter(
    ({ section }) => section === "workers",
  );
  expect(excluded).toHaveLength(5);
  expect(excluded).toEqual(
    expect.arrayContaining([
      {
        section: "workers",
        reason: "invalid_protocol_value",
        count: malformedFields.length + 2,
      },
      { section: "workers", reason: "out_of_target_scope", count: 2 },
      { section: "workers", reason: "unattributed_origin", count: 1 },
      { section: "workers", reason: "disallowed_origin", count: 1 },
      { section: "workers", reason: "unsupported_url", count: 1 },
    ]),
  );
  expect(completeness.attach_limited_sections).toContain("workers");
  expect(completeness.unavailable_sections).toContain("workers");
  expect(completeness.policy_filtered_sections).toContain("workers");
});

it("reports unattributed workers independently of attachment and origin", async () => {
  const { workers, completeness } = await capture((origin) => ({
    targetInfos: [
      {
        ...worker("unknown-origin-known", `${origin}/worker.js`),
        attached: true,
      },
      worker("unknown-origin-empty", ""),
    ],
  }));
  expect(workers).toEqual([]);
  expect(completeness.policy_filtered_sections).not.toContain("workers");
  expect(completeness.attach_limited_sections).toContain("workers");
  expect(completeness.unavailable_sections).toContain("workers");
  expect(
    completeness.excluded.filter(({ section }) => section === "workers"),
  ).toEqual([{ section: "workers", reason: "unattributed_target", count: 2 }]);
});

it("filters unowned workers outside the URL scope without calling workers unavailable", async () => {
  const { workers, completeness } = await capture(() => ({
    targetInfos: [
      worker("extension", "chrome-extension://fixture/background.js"),
      worker("foreign-origin", "https://foreign.test/sw.js"),
    ],
  }));
  expect(workers).toEqual([]);
  expect(completeness.unavailable_sections).not.toContain("workers");
  expect(completeness.policy_filtered_sections).toContain("workers");
  expect(
    completeness.excluded.filter(({ section }) => section === "workers"),
  ).toEqual([
    { section: "workers", reason: "disallowed_origin", count: 1 },
    { section: "workers", reason: "unsupported_url", count: 1 },
  ]);
});

it.each([
  { label: "empty", envelope: { targetInfos: [] }, unavailable: false },
  { label: "missing", envelope: {}, unavailable: true },
  {
    label: "non-array",
    envelope: { targetInfos: { length: 1 } },
    unavailable: true,
  },
])(
  "distinguishes the $label worker inventory on the wire",
  async ({ envelope, unavailable }) => {
    const { workers, completeness } = await capture(() => envelope);
    expect(workers).toEqual([]);
    expect(completeness.attach_limited_sections).toContain("workers");
    expect(completeness.unavailable_sections.includes("workers")).toBe(
      unavailable,
    );
    for (const section of ["frames", "dom", "accessibility"] as const)
      expect(completeness.attach_limited_sections.includes(section)).toBe(
        unavailable,
      );
    const invalidInventory = {
      section: "workers",
      reason: "invalid_protocol_value",
      count: null,
    };
    expect(
      completeness.excluded.filter(({ section }) => section === "workers"),
    ).toEqual(unavailable ? [invalidInventory] : []);
  },
);
