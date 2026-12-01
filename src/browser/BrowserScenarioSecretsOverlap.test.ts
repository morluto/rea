import { describe, expect, it } from "vitest";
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
      expect(
        fragments(secrets.redactBytes(Buffer.from(text)).toString("utf8")),
      ).toEqual([]);
      expect(fragments(secrets.redact(text))).toEqual([]);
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
