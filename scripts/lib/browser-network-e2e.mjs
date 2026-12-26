import {
  browserVerifierMcpClient,
  browserVerifierMcpTransport,
} from "./browser-verifier-mcp.mjs";
import { requireMcpOutput } from "./mcp-verifier-results.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { browserScenarioCaptureSchema } from "../../dist/domain/browserScenarioCapture.js";
import { parseEvidence } from "../../dist/domain/evidence.js";
import {
  startBrowserNetworkSite,
  networkFixtureSecret,
} from "../fixtures/browser-network-site.mjs";
import { assertBrowserNetworkEvidence } from "./browser-network-assertions.mjs";
import { scenarioProfiles } from "./browser-scenario-verifier.mjs";
import { withVerifierCleanup } from "./verifier-cleanup.mjs";

export async function verifyBrowserNetworkEvidence(
  executable,
  entrypoint = fileURLToPath(new URL("../rea.mjs", import.meta.url)),
  attachment,
) {
  let site;
  let profilesBefore;
  let transport;
  let client;
  return withVerifierCleanup(async () => {
    site = await startBrowserNetworkSite();
    profilesBefore = await scenarioProfiles();
    const scenario = {
      browser: { mode: "launch", executable_path: executable },
      start_url: { url: site.origin },
      actions: [
        {
          step_id: "run",
          action: "click",
          locator: { kind: "css", selector: "#start" },
          timeout_ms: 10_000,
        },
        {
          step_id: "ready",
          action: "wait_for",
          locator: { kind: "css", selector: "#done" },
          state: "visible",
          timeout_ms: 10_000,
        },
      ],
      secrets: [
        {
          secret_id: "network_secret",
          environment_variable: "REA_NETWORK_FIXTURE_SECRET",
        },
      ],
      capture: {
        at_end: ["url"],
        network: {
          request_body: true,
          response_body: true,
          header_values: true,
        },
      },
    };
    const env = {
      ...process.env,
      REA_LOG_LEVEL: "silent",
      REA_NETWORK_FIXTURE_SECRET: networkFixtureSecret,
      HOPPER_LAUNCHER_PATH: "/rea-unconfigured-provider/hopper",
    };
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        entrypoint,
        "capture-browser-scenario",
        "--detail",
        "complete",
        JSON.stringify(scenario),
        "--json",
      ],
      { env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const cli = browserScenarioCaptureSchema.parse(
      parseEvidence(JSON.parse(stdout)).normalized_result,
    );
    const cliProof = assertBrowserNetworkEvidence(cli, site.origin);
    const swapped = structuredClone(cli);
    const responses = swapped.events.items.filter(
      (event) =>
        event.kind === "network-content" &&
        event.phase === "response" &&
        event.body.state === "captured" &&
        Buffer.from(event.body.content, "base64")
          .toString()
          .includes('"marker":'),
    );
    assert.equal(responses.length, 2);
    [responses[0].transaction_id, responses[1].transaction_id] = [
      responses[1].transaction_id,
      responses[0].transaction_id,
    ];
    assert.throws(
      () => assertBrowserNetworkEvidence(swapped, site.origin),
      /associated with a different same-URL request/,
    );
    const timing = structuredClone(cli);
    const request = timing.events.items.find(
      (event) => event.kind === "request",
    );
    const finished = timing.events.items.find(
      (event) => event.kind === "request-finished",
    );
    assert.ok(request && finished);
    const verifyTiming = () =>
      assertBrowserNetworkEvidence(timing, site.origin);
    const observed = request.observed_at;
    request.observed_at = 0;
    assert.throws(verifyTiming, /has no observation time/);
    request.observed_at = observed;
    const started = finished.started_at;
    finished.started_at = 0;
    assert.throws(verifyTiming, /has no browser start or duration/);
    finished.started_at = started;
    for (const duration of [NaN, Infinity, -1]) {
      finished.elapsed_ms = duration;
      assert.throws(verifyTiming, /has no browser start or duration/);
    }
    finished.elapsed_ms = 0;
    verifyTiming();
    transport = browserVerifierMcpTransport(entrypoint, env);
    client = browserVerifierMcpClient("network-real-e2e");
    let mcpProof;
    await client.connect(transport);
    const result = await client.callTool(
      {
        name: "capture_browser_scenario",
        arguments: { ...scenario, detail: "complete" },
      },
      { timeout: 60_000 },
    );
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.notEqual(result.structuredContent, undefined);
    await client.ping();
    const evidence = parseEvidence(
      requireMcpOutput(result, "capture_browser_scenario"),
    );
    mcpProof = assertBrowserNetworkEvidence(
      evidence.normalized_result,
      site.origin,
    );
    const summary = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: { kind: "summary" },
      },
    });
    assert.notEqual(summary.isError, true, JSON.stringify(summary));
    assert.ok(
      parseEvidence(
        requireMcpOutput(summary, "inspect_analysis_view"),
      ).normalized_result.summary.network.by_status_class.some(
        (group) => group.status_class === "9xx" && group.transactions === 1,
      ),
      "The captured nonstandard response must remain available in summaries",
    );
    if (attachment !== undefined) {
      const connectedScenario = {
        ...scenario,
        browser: { mode: "connect", ...attachment },
      };
      const connected = await client.callTool(
        {
          name: "capture_browser_scenario",
          arguments: { ...connectedScenario, detail: "complete" },
        },
        { timeout: 60_000 },
      );
      assert.notEqual(connected.isError, true, JSON.stringify(connected));
      assert.notEqual(connected.structuredContent, undefined);
      const connectedEvidence = parseEvidence(
        requireMcpOutput(connected, "capture_browser_scenario"),
      );
      assert.deepEqual(
        assertBrowserNetworkEvidence(
          connectedEvidence.normalized_result,
          site.origin,
          "disconnected-external",
        ),
        cliProof,
      );
      assert.ok(
        (await fetch(`${attachment.cdp_endpoint}/json/version`)).ok,
        "Network capture closed the external browser",
      );
    }
    assert.deepEqual(mcpProof, cliProof);
    for (const path of [
      "/redirect",
      "/landing",
      "/binary",
      "/compressed",
      "/stream",
      "/empty",
      "/nonstandard-status",
      "/form",
    ])
      assert.equal(
        site.counts.get(path),
        attachment === undefined ? 2 : 3,
        `Unexpected implicit refetch of ${path}`,
      );
    assert.equal(site.counts.get("/same"), attachment === undefined ? 4 : 6);
    const profilesAfter = await scenarioProfiles();
    assert.ok(
      [...profilesAfter].every((profile) => profilesBefore.has(profile)),
      "A scenario profile survived cleanup",
    );
    return {
      ...cliProof,
      cli: true,
      mcp: true,
      association_fault_rejected: true,
      implicit_refetches: 0,
      profile_cleanup: true,
      connected_network_verified: attachment !== undefined,
    };
  }, [() => client?.close(), () => transport?.close(), () => site?.close()]);
}
