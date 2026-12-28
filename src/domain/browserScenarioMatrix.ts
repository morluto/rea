import { z } from "zod";
import { ok, err, type Result } from "./result.js";
import {
  browserScenarioSchema,
  type BrowserScenario,
} from "./browserScenario.js";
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

type MatrixCell = {
  readonly cell_id: string;
  readonly scenario: BrowserScenario;
};
type MatrixFailure = {
  readonly _tag: "InvalidScreenshotMatrix";
  readonly path: string;
  readonly reason: string;
};

function matrixReason(
  issue: z.core.$ZodIssue | undefined,
  path: string,
): string {
  if (!issue) return "invalid_input";
  if (path === "viewports" || path === "color_schemes") {
    const label = path === "viewports" ? "viewports" : "color schemes";
    if (issue.code === "too_big") {
      const recovery =
        path === "viewports"
          ? "Split larger requests into separate matrices."
          : "Use light and dark at most once each.";
      return `Choose at most ${String(issue.maximum)} ${label}. ${recovery}`;
    }
    if (issue.code === "too_small")
      return path === "viewports"
        ? "Choose at least one viewport."
        : "Choose light, dark or both.";
    if (issue.code === "custom") return issue.message;
  }
  if (
    issue.code === "custom" &&
    (path === "browser" || path === "start_url.url")
  )
    return issue.message;
  return issue.code;
}

function invalid(error: z.ZodError): Result<never, MatrixFailure> {
  const issue = error.issues[0];
  const path = issue?.path.map(String).join(".") || "matrix";
  const reason = matrixReason(issue, path);
  return err({ _tag: "InvalidScreenshotMatrix", path, reason });
}

export function planScreenshotMatrix(
  request: unknown,
): Result<MatrixCell[], MatrixFailure> {
  const input = screenshotMatrixSchema.safeParse(request);
  if (!input.success) return invalid(input.error);
  const { browser, start_url, ready_selector, viewports, color_schemes } =
    input.data;
  const secretIndex = start_url.query.findIndex(
    ({ value }) => value.source === "secret",
  );
  if (secretIndex !== -1)
    return err({
      _tag: "InvalidScreenshotMatrix",
      path: `start_url.query.${String(secretIndex)}.value`,
      reason:
        "Use an individual browser scenario to declare secret references.",
    });
  const cells: MatrixCell[] = [];
  for (const { width, height } of viewports) {
    for (const color_scheme of color_schemes) {
      const scenario = browserScenarioSchema.safeParse({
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
      });
      if (!scenario.success) return invalid(scenario.error);
      cells.push({
        cell_id: width + "x" + height + "-" + color_scheme,
        scenario: scenario.data,
      });
    }
  }
  return ok(cells);
}
