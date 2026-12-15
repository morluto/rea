import { describe, expect, it } from "vitest";
import { analysisErrorRemediationAction } from "../domain/analysisErrorPresentation.js";
import { cdpCommandDeadlineRecovery } from "../domain/browserDeadline.js";
import { browserScenarioSchema } from "../domain/browserScenario.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { BrowserScenarioSecrets } from "./BrowserScenarioSecrets.js";

const SHORT = "private-token";
const LONG = "private-token-suffix";

/** Declared secrets resolved from the environment, in the given declaration order. */
const secretsFor = (order: readonly string[]): BrowserScenarioSecrets => {
  const scenario = browserScenarioSchema.parse({
    browser: { mode: "launch", executable_path: "/fixture/chrome" },
    start_url: { url: "https://example.test/" },
    actions: [{ step_id: "pause", action: "wait_for_timeout", duration_ms: 1 }],
    secrets: order.map((_, index) => ({
      secret_id: `secret_${String(index)}`,
      environment_variable: `REA_TEST_SECRET_${String(index)}`,
    })),
  });
  const resolved = BrowserScenarioSecrets.resolve(
    scenario,
    Object.fromEntries(
      order.map((value, index) => [`REA_TEST_SECRET_${String(index)}`, value]),
    ),
  );
  if (!resolved.ok) throw resolved.error;
  return resolved.value;
};

const fragments = (output: string): string[] =>
  ["private", "token", "suffix"].filter((fragment) =>
    output.includes(fragment),
  );

describe("overlapping declared secrets", () => {
  it.each([
    { order: [SHORT, LONG], text: LONG },
    { order: [LONG, SHORT], text: LONG },
    { order: [SHORT, LONG], text: `a ${LONG} b ${SHORT} c` },
    { order: [LONG, SHORT], text: `${SHORT}${LONG}${SHORT}` },
    { order: [SHORT, LONG], text: `${LONG}${LONG}` },
  ])(
    "leaves no fragment of either secret in text or bytes: $order / $text",
    ({ order, text }) => {
      const secrets = secretsFor(order);
      // Leftmost-longest: each whole secret becomes its own marker and the
      // ordinary text around it survives.
      const expected = text.replace(
        new RegExp(`${LONG}|${SHORT}`, "gu"),
        (match) => `[REDACTED:secret_${String(order.indexOf(match))}]`,
      );
      const bytes = secrets.redactBytes(Buffer.from(text)).toString("utf8");
      expect(fragments(bytes)).toEqual([]);
      expect(bytes).toBe(expected);
      const redacted = secrets.redact(text);
      expect(fragments(redacted)).toEqual([]);
      expect(redacted).toBe(expected);
    },
  );
});

it("redacts a declared secret from a scenario failure before it reaches the caller", () => {
  const secrets = secretsFor([SHORT]);
  const failure = new BrowserObservationError(
    "capture_browser_scenario",
    "protocol_error",
    { detail: `The page rejected ${SHORT} during the step.` },
  );
  const redacted = secrets.redactFailure(failure);
  expect(redacted).toBeInstanceOf(BrowserObservationError);
  expect(redacted.userMessage).toContain("The page rejected");
  expect(redacted.userMessage).not.toContain(SHORT);
  expect((redacted as BrowserObservationError).detail).not.toContain(SHORT);
});

it("redacts a secret saved from a response in later response text and bytes", () => {
  const secrets = secretsFor([]);
  secrets.save("login", "token", LONG, true);
  expect(secrets.redact(`echo ${LONG}.`, "response")).not.toContain(LONG);
  expect(
    secrets
      .redactBytes(Buffer.from(`echo ${LONG}.`), "response")
      .includes(LONG),
  ).toBe(false);
});

it("preserves deadline guidance while redacting declared secrets", () => {
  const { limit, deadlineRecoveryContext } = cdpCommandDeadlineRecovery(
    1000,
    "command",
    "Page.enable",
  );
  if (limit === undefined || deadlineRecoveryContext === undefined)
    throw new Error("Expected selectable CDP deadline recovery");
  const context = `${deadlineRecoveryContext} Marker: ${SHORT}`;
  const failure = new BrowserObservationError(
    "capture_browser_scenario",
    "timeout",
    { limit, deadlineRecoveryContext: context },
  );
  expect(secretsFor([]).redactFailure(failure)).toBe(failure);

  const redacted = secretsFor([SHORT]).redactFailure(
    failure,
  ) as BrowserObservationError;
  const expectedContext = context.replace(SHORT, "[REDACTED:secret_0]");
  expect(redacted.deadlineRecoveryContext).toBe(expectedContext);
  const recovery = analysisErrorRemediationAction(redacted);
  expect(recovery).toContain("outer MCP client deadline");
  expect(recovery).toContain("cleanup");
  expect(recovery).toContain("does not raise the CDP discovery deadline");
  expect(recovery).not.toContain(SHORT);
  expect(
    redacted.forOperation("capture_electron_scenario").deadlineRecoveryContext,
  ).toBe(expectedContext);
});
