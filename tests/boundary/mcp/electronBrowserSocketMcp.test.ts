import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, expect, it, onTestFinished } from "vitest";

import { CdpElectronProvider } from "../../../src/browser/CdpElectronProvider.js";
import { JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE } from "../../../src/contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { partialElectronScriptOptions } from "../../fixtures/webRuntime.js";
import { waitFor } from "../../support/testWait.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const startElectronMcp = async () => {
  const provider = new CdpElectronProvider();
  const session = createTestBinarySession(() => {
    throw new Error("Binary provider must not start");
  });
  const server = createServer(
    { kind: "session", session },
    { electronObservation: provider },
  );
  const client = new Client(
    { name: "electron-browser-socket", version: "1" },
    { jsonSchemaValidator: schemaValidation },
  );
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await provider.close();
    await session.close();
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, session };
};

const startElectronBrowser = async () => {
  const root = await createTestTempDirectory("rea-electron-socket-");
  await writeFile(join(root, "index.html"), "<script src='app.js'></script>");
  await writeFile(join(root, "app.js"), "export const app = true;");
  const browser = await startFakeCdpBrowser(partialElectronScriptOptions(root));
  onTestFinished(() => browser.close());
  return browser;
};

it("lists and inspects Electron pages through a browser socket and records the endpoint redacted", async () => {
  const browser = await startElectronBrowser();
  const { client, session } = await startElectronMcp();
  const redacted = browser.browserWebSocketUrl.replace(
    /\/devtools\/browser\/[^/]+$/u,
    "/devtools/browser/[REDACTED]",
  );
  const calls = {
    list_electron_targets: {},
    inspect_electron_page: { target_id: "electron-page", observation_ms: 0 },
  } as const;
  let inspected: unknown;
  for (const name of [
    "list_electron_targets",
    "inspect_electron_page",
  ] as const) {
    const args = calls[name];
    const commandsBefore = browser.commands.length;
    const response = await client.callTool({
      name,
      arguments: { cdp_endpoint: browser.browserWebSocketUrl, ...args },
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const evidence = parseEvidence(
      toolContract(name).outputSchema.parse(response.structuredContent),
    );
    expect(JSON.stringify(evidence.normalized_result)).toContain(
      '"target_id":"electron-page"',
    );
    expect(evidence.parameters).toMatchObject({ cdp_endpoint: redacted });
    expect(
      JSON.stringify(session.evidenceById(evidence.evidence_id)),
    ).not.toContain(browser.browserWebSocketUrl);
    // The socket that answered discovery carries the inspected page.
    expect(
      browser.commands
        .slice(commandsBefore)
        .map(({ method }) => method)
        .slice(0, 3),
    ).toEqual(
      name === "inspect_electron_page"
        ? ["Browser.getVersion", "Target.getTargets", "Target.attachToTarget"]
        : ["Browser.getVersion", "Target.getTargets"],
    );
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
    inspected = evidence;
  }
  expect(browser.openedConnectionCount()).toBe(2);
  expect(browser.httpRequests).toEqual([]);
  // Reconciliation admits the redacted endpoint the Evidence recorded.
  const reconciled = await client.callTool({
    name: "reconcile_javascript_runtime",
    arguments: {
      static_layers: JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE.static_layers,
      runtime_observations: [inspected],
    },
  });
  expect(reconciled.isError, JSON.stringify(reconciled)).not.toBe(true);
});

it("closes the browser socket when Electron inspection names an unknown target", async () => {
  const browser = await startElectronBrowser();
  const { client } = await startElectronMcp();
  const response = await client.callTool({
    name: "inspect_electron_page",
    arguments: {
      cdp_endpoint: browser.browserWebSocketUrl,
      target_id: "missing-page",
      observation_ms: 0,
    },
  });
  expect(parseMcpToolError(response).error).toMatchObject({
    details: { operation: "inspect_electron_page", reason: "target_not_found" },
  });
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  expect(browser.openedConnectionCount()).toBe(1);
});
