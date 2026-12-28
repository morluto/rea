import { z } from "zod";
import { browserScenarioSchema } from "./browserScenario.js";
import {
  browserScenarioBrowserSchema,
  browserScenarioUrlSchema,
} from "./browserScenarioValues.js";

const viewport = z.strictObject({
  width: z.int().positive(),
  height: z.int().positive(),
});

const screenshotMatrixSchema = z
  .strictObject({
    browser: browserScenarioBrowserSchema.refine(
      (browser) => browser.mode === "launch",
      "Use an isolated launch for each screenshot.",
    ),
    start_url: browserScenarioUrlSchema,
    ready_selector: z.string().trim().min(1),
    viewports: z.array(viewport).min(1).max(8),
    color_schemes: z
      .array(z.enum(["light", "dark"]))
      .min(1)
      .max(2),
  })
  .superRefine((input, context) => {
    const sizes = input.viewports.map(
      ({ width, height }) => width + "x" + height,
    );
    if (new Set(sizes).size !== sizes.length)
      context.addIssue({
        code: "custom",
        path: ["viewports"],
        message: "Choose distinct viewport sizes.",
      });
    if (new Set(input.color_schemes).size !== input.color_schemes.length)
      context.addIssue({
        code: "custom",
        path: ["color_schemes"],
        message: "Choose distinct color schemes.",
      });
  });

export function planScreenshotMatrix(request: unknown) {
  const { browser, start_url, ready_selector, viewports, color_schemes } =
    screenshotMatrixSchema.parse(request);
  return viewports.flatMap(({ width, height }) =>
    color_schemes.map((color_scheme) => ({
      cell_id: width + "x" + height + "-" + color_scheme,
      scenario: browserScenarioSchema.parse({
        browser,
        start_url,
        environment: {
          viewport: { width, height, device_scale_factor: 1 },
          color_scheme,
        },
        actions: [
          {
            step_id: "ready",
            action: "wait_for",
            locator: { kind: "css", selector: ready_selector },
            state: "visible",
          },
        ],
        capture: { at_end: ["screenshot"] },
      }),
    })),
  );
}
