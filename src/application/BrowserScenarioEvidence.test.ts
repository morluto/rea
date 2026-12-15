import { describe, expect, it } from "vitest";

import { scenarioCaptureFixture } from "../../tests/fixtures/browserScenarioCapture.js";
import { browserScenarioSchema } from "../domain/browserScenario.js";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import { createBrowserScenarioEvidence } from "./BrowserScenarioEvidence.js";

import { jsonValueSchema } from "../domain/jsonValue.js";

const capture = scenarioCaptureFixture();
const ORIGIN = "http://127.0.0.1:3101";

const parameters = (actions: readonly unknown[]) =>
  createBrowserScenarioEvidence(
    browserScenarioSchema.parse({
      browser: { mode: "launch", executable_path: "/opt/chromium/chrome" },
      start_url: { url: `${ORIGIN}/` },
      actions,
    }),
    { source: jsonValueSchema.parse(capture), facts: capture },
    { id: "fixture", name: "fixture", version: "1" },
  ).parameters;

const open = (fields: Record<string, unknown> = {}) => ({
  step_id: "open",
  action: "goto",
  destination: { url: `${ORIGIN}/items` },
  wait_until: "load",
  ...fields,
});

const create = (fields: Record<string, unknown> = {}) => ({
  step_id: "create",
  action: "request",
  method: "POST",
  path: "/api/items",
  json: { title: "Item 1" },
  ...fields,
});

const withCredentials = (retain: boolean) =>
  createBrowserScenarioEvidence(
    browserScenarioSchema.parse({
      browser: { mode: "launch", executable_path: "/opt/chromium/chrome" },
      start_url: { url: `${ORIGIN}/` },
      retain_literal_credentials: retain,
      actions: [
        create({
          headers: [
            {
              name: "Authorization",
              prefix: "Bearer ",
              value: { source: "literal", value: "fixture-bearer-token" },
            },
            { name: "X-Trace", value: { source: "literal", value: "visible" } },
          ],
        }),
      ],
      storage: {
        cookies: [
          {
            name: "session",
            value: { source: "literal", value: "fixture-session-value" },
            destination: { url: `${ORIGIN}/` },
            http_only: true,
            secure: false,
            same_site: "Lax",
          },
        ],
      },
    }),
    { source: jsonValueSchema.parse(capture), facts: capture },
    { id: "fixture", name: "fixture", version: "1" },
  ).parameters;

describe("browser scenario literal credentials", () => {
  it("records redaction markers, digested as recorded, unless retained", () => {
    const recorded = withCredentials(false);
    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain("fixture-bearer-token");
    expect(serialized).not.toContain("fixture-session-value");
    expect(serialized).not.toContain('"prefix":"Bearer "');
    expect(recorded).toMatchObject({
      actions: [
        {
          headers: [
            {
              // The marker stands for the sent text, so no prefix remains.
              name: "Authorization",
              value: {
                source: "literal",
                value: "[REDACTED:literal:create.authorization]",
              },
            },
            { name: "X-Trace", value: { source: "literal", value: "visible" } },
          ],
        },
      ],
      storage: {
        cookies: [
          {
            value: {
              source: "literal",
              value: "[REDACTED:literal:storage.cookies.0]",
            },
          },
        ],
      },
    });
    const { scenario_sha256, ...scenario } = recorded;
    expect(scenario_sha256).toBe(
      digestCanonicalValue(scenario, "Browser scenario"),
    );
    const retained = JSON.stringify(withCredentials(true));
    expect(retained).toContain("fixture-bearer-token");
    expect(retained).toContain("fixture-session-value");
  });
});

describe("browser scenario evidence parameters", () => {
  it("records the current parsed request action, including an empty saved-value list", () => {
    const recorded = parameters([open(), create()]);
    const actions = recorded["actions"] as Record<string, unknown>[];
    expect(actions[1]).toHaveProperty("save", []);
    expect(parameters([open(), create({ save: [] })])).toEqual(recorded);
    const { scenario_sha256, ...scenario } = recorded;
    expect(scenario_sha256).toBe(
      digestCanonicalValue(scenario, "Browser scenario"),
    );
  });

  it("records the values a step saves and the placeholders that send them", () => {
    const recorded = parameters([
      create({ save: [{ name: "item", json_pointer: "/id" }] }),
      open({ destination: { url: `${ORIGIN}/items/{saved:item}` } }),
    ]);
    expect(recorded["actions"]).toMatchObject([
      { save: [{ name: "item", json_pointer: "/id", secret: false }] },
      { destination: { url: `${ORIGIN}/items/%7Bsaved:item%7D` } },
    ]);
    expect(recorded["scenario_sha256"]).not.toBe(
      parameters([create(), open()])["scenario_sha256"],
    );
  });
});
