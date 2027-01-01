import {
  browserVerifierMcpClient,
  browserVerifierMcpTransport,
} from "./browser-verifier-mcp.mjs";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { SCENARIO_PROFILE_PREFIX } from "../../dist/browser/PlaywrightScenarioBrowser.js";
import { browserScenarioSchema } from "../../dist/domain/browserScenario.js";
import { requireMcpToolError } from "./mcp-verifier-results.mjs";
import { completeEvidenceCliArguments } from "./complete-evidence.mjs";
import { openScenarioProfileFixture } from "./browser-scenario-profiles.mjs";
import { withVerifierFixture } from "./verifier-fixture.mjs";
import { registerVerifierMcpCleanup } from "./verifier-mcp-owner.mjs";

const duplicateOriginStorage = (origin) => ({
  local_storage: [
    {
      origin,
      entries: [
        {
          name: "rea-first-seed",
          value: {
            source: "literal",
            value: "first",
          },
        },
      ],
    },
    {
      origin,
      entries: [
        {
          name: "rea-second-seed",
          value: {
            source: "literal",
            value: "second",
          },
        },
        {
          name: "rea-secret-seed",
          value: { source: "secret", secret_id: "verifier_storage" },
        },
      ],
    },
  ],
});

export function browserScenarioInput(browser, origin) {
  return {
    browser,
    start_url: {
      url: `${origin}/app`,
      query: [
        {
          name: "scenario_token",
          value: { source: "secret", secret_id: "verifier_url" },
        },
      ],
    },
    environment: {
      viewport: { width: 1_280, height: 720, device_scale_factor: 1.25 },
      locale: "en-US",
      timezone: "UTC",
      color_scheme: "light",
      reduced_motion: "reduce",
    },
    actions: [
      {
        step_id: "ready",
        action: "wait_for",
        locator: {
          kind: "role",
          role: "button",
          name: "ax-private-label-value",
        },
        state: "visible",
      },
      {
        step_id: "verify",
        action: "click",
        locator: {
          kind: "role",
          role: "button",
          name: "ax-private-label-value",
        },
      },
    ],
    storage: duplicateOriginStorage(origin),
    secrets: [
      {
        secret_id: "verifier_url",
        environment_variable: "REA_BROWSER_VERIFIER_URL",
      },
      {
        secret_id: "verifier_storage",
        environment_variable: "REA_BROWSER_VERIFIER_SECRET",
      },
    ],
    capture: {
      after_each_step: [
        "screenshot",
        "dom",
        "accessibility",
        "url",
        "history",
        "storage",
      ],
      at_end: [
        "screenshot",
        "dom",
        "accessibility",
        "url",
        "history",
        "storage",
      ],
      events: [
        "console",
        "page-errors",
        "network",
        "websockets",
        "frames",
        "workers",
        "popups",
        "downloads",
      ],
    },
  };
}

export function browserScenario(browser, origin) {
  return browserScenarioSchema.parse(browserScenarioInput(browser, origin));
}

export async function runScenarioCli(
  scenario,
  createCommands,
  env = process.env,
) {
  const { fixture, temporary } = await openScenarioProfileFixture();
  return withVerifierFixture(fixture, async () => {
    const commands = await createCommands();
    fixture.releaseAfter(() => commands.close());
    const args = await completeEvidenceCliArguments([
      "capture-browser-scenario",
      JSON.stringify(scenario),
      "--json",
    ]);
    const { stdout } = await commands.exec(
      process.execPath,
      ["scripts/rea.mjs", ...args],
      {
        cwd: process.cwd(),
        env: { ...env, ...temporary },
        maxBuffer: 64 * 1_024 * 1_024,
      },
    );
    return JSON.parse(stdout);
  });
}

export async function withScenarioMcpClient(name, env, verify) {
  const { fixture, temporary } = await openScenarioProfileFixture();
  return withVerifierFixture(fixture, async () => {
    const transport = browserVerifierMcpTransport(
      fileURLToPath(new URL("../rea.mjs", import.meta.url)),
      { ...env, ...temporary },
    );
    const client = browserVerifierMcpClient(name);
    registerVerifierMcpCleanup(fixture, client, transport);
    await client.connect(transport);
    return verify(client);
  });
}

export async function verifyScenarioFailureEvidence(
  executable,
  origin,
  captureCli,
) {
  const scenario = browserScenarioSchema.parse({
    browser: { mode: "launch", executable_path: executable },
    start_url: { url: `${origin}/failed-navigation` },
    actions: [
      { step_id: "unused", action: "wait_for_timeout", duration_ms: 1 },
    ],
    capture: { events: ["network"] },
  });
  let cliFailure;
  try {
    await captureCli(scenario);
    assert.fail("The fixture must fail before initial navigation completes");
  } catch (cause) {
    if (cause?.name !== "VerifierCommandExitError") throw cause;
    cliFailure = JSON.parse(cause.snapshot.stdout.text);
  }
  assertFailedNavigation(cliFailure, scenario.start_url.url);
  await withScenarioMcpClient(
    "browser-scenario-failure-e2e",
    process.env,
    async (client) => {
      const result = await client.callTool({
        name: "capture_browser_scenario",
        arguments: { ...scenario, detail: "complete" },
      });
      assert.equal(result.isError, true);
      assertFailedNavigation(
        requireMcpToolError(result),
        scenario.start_url.url,
      );
    },
  );
  return {
    mocked: false,
    cli: true,
    stdio_mcp: true,
    failed_navigation_events_retained: true,
    profile_cleanup: true,
  };
}

const assertFailedNavigation = (error, requestedUrl) => {
  assert.equal(error?.code, "execution_failure");
  const observation = error.details?.partial_observation;
  assert.equal(observation?.kind, "browser-scenario-observation");
  assert.equal(observation.capture.browser.cleanup, "terminated-owned-process");
  assert.deepEqual(observation.capture.steps, []);
  assert.ok(
    observation.capture.events.items.some(
      (event) =>
        event.kind === "request-failed" && event.url.url === requestedUrl,
    ),
  );
};

export async function localScenarioProfiles() {
  return new Set(
    (await readdir(tmpdir())).filter((entry) =>
      entry.startsWith(SCENARIO_PROFILE_PREFIX),
    ),
  );
}

export function assertScenarioCapture(capture) {
  if (
    capture.steps.length !== 3 ||
    capture.steps.some(({ status }) => status !== "completed")
  )
    throw new Error("Scenario launch did not complete every declared step");
  const final = capture.steps.at(-1);
  if (
    final === undefined ||
    Object.entries(final.artifacts).some(
      ([kind, { state }]) => kind !== "screenshot" && state !== "captured",
    )
  )
    throw new Error(
      `Scenario launch did not capture every requested artifact: ${JSON.stringify(final?.artifacts ?? null)}`,
    );
  for (const step of capture.steps)
    assert.ok(
      step.artifacts.screenshot.state === "missing" &&
        step.artifacts.screenshot.reason.includes("sensitive"),
      "Sensitive scenario screenshots must be withheld from its first step",
    );
  const storageNames =
    final.artifacts.storage.state === "captured"
      ? final.artifacts.storage.value.local_storage.map(({ name }) => name)
      : [];
  if (
    !storageNames.includes("rea-first-seed") ||
    !storageNames.includes("rea-second-seed")
  )
    throw new Error("Scenario launch did not retain duplicate-origin seeds");
  const secretSeed =
    final.artifacts.storage.state === "captured"
      ? final.artifacts.storage.value.local_storage.find(
          ({ name }) => name === "rea-secret-seed",
        )
      : undefined;
  if (secretSeed?.value_state !== "redacted-secret")
    throw new Error("Scenario launch did not redact its declared secret seed");
  const finalUrl =
    final.artifacts.url.state === "captured"
      ? final.artifacts.url.value.url
      : "";
  if (!finalUrl.includes("[REDACTED:verifier_url]"))
    throw new Error("Scenario launch did not redact its declared URL secret");
  const stepUrl = capture.steps
    .map(({ after_url }) => after_url)
    .find(({ url }) => url.includes("[REDACTED:verifier_url]"));
  if (stepUrl?.redacted !== true)
    throw new Error(
      "Scenario step URL did not report declared-secret redaction",
    );
  const eventUrl = capture.events.items
    .filter((event) => "url" in event && event.url !== null)
    .map((event) => event.url)
    .find(({ url }) => url.includes("[REDACTED:verifier_url]"));
  if (eventUrl?.redacted !== true)
    throw new Error(
      "Scenario event URL did not report declared-secret redaction",
    );
  const unfinished = capture.events.items.filter(
    ({ kind }) => kind === "request-unfinished",
  );
  const expectedMissing = [
    ...(unfinished.length === 0 ? [] : ["events"]),
    "screenshot",
  ].sort();
  if (
    capture.events.items.length === 0 ||
    capture.completeness.equality_eligible !== false ||
    JSON.stringify(capture.completeness.missing_sections) !==
      JSON.stringify(expectedMissing) ||
    capture.completeness.truncated_sections.length !== 0
  )
    throw new Error(
      `Scenario launch completeness disagrees with its capture cutoff: ${JSON.stringify({ completeness: capture.completeness, unfinished })}`,
    );
}
