import { resolve } from "node:path";
import { expect, it } from "vitest";
import { browserScenarioSchema } from "./browserScenario.js";
import { planScreenshotMatrix } from "./browserScenarioMatrix.js";

const request = {
  browser: { mode: "launch", executable_path: resolve("example browser") },
  start_url: { url: "http://127.0.0.1:3000/" },
  ready_selector: "#ready",
  viewports: [
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ],
  color_schemes: ["light", "dark"],
};

it("creates four independently usable launch scenarios in caller order", () => {
  const result = planScreenshotMatrix(request);
  if (!result.ok) throw new Error(result.error.path);
  const cells = result.value;
  expect(cells.map((c) => c.cell_id)).toEqual([
    "390x844-light",
    "390x844-dark",
    "1280x720-light",
    "1280x720-dark",
  ]);
  for (const [i, cell] of cells.entries()) {
    const parsed = browserScenarioSchema.parse(
      JSON.parse(JSON.stringify(cell.scenario)),
    );
    expect(parsed.browser).toEqual({ ...request.browser, headless: true });
    expect(parsed.environment.viewport).toEqual({
      ...request.viewports[Math.floor(i / 2)],
      device_scale_factor: 1,
    });
    expect(parsed.environment.color_scheme).toBe(request.color_schemes[i % 2]);
    expect(parsed.capture.at_end).toEqual(["screenshot"]);
    expect(parsed.capture.after_each_step).toEqual([]);
    expect(parsed.actions).toMatchObject([
      {
        action: "wait_for",
        state: "visible",
        locator: { kind: "css", selector: "#ready" },
      },
    ]);
  }
});

it.each([
  { color_schemes: [] },
  { color_schemes: ["dark", "dark"] },
  { viewports: [...request.viewports, ...request.viewports] },
  {
    viewports: Array.from({ length: 9 }, (_, i) => ({
      width: 320 + i,
      height: 720,
    })),
  },
  { viewports: [{ width: 0, height: 720 }] },
  { ready_selector: " " },
  {
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "existing",
    },
  },
  { actions: [{ action: "click" }] },
])("rejects an unsafe or ambiguous matrix %j", (override) => {
  const result = planScreenshotMatrix({ ...request, ...override });
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "InvalidScreenshotMatrix" },
  });
});
it("reports the exact invalid size without echoing the input", () => {
  expect(
    planScreenshotMatrix({
      ...request,
      viewports: [{ width: "private", height: 720 }],
    }),
  ).toEqual({
    ok: false,
    error: {
      _tag: "InvalidScreenshotMatrix",
      path: "viewports.0.width",
      reason: "invalid_type",
    },
  });
});
