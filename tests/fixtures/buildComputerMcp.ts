import type { BuildComputerDefaults } from "../../src/desktop/BuildComputerEnvironment.js";
import type { ComputerStartTiming } from "../../src/desktop/AgentEnvComputer.js";
import { closeVerifierResources } from "../../scripts/lib/verifier-cleanup.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { callOk } from "../support/mcp/toolResult.js";
import { expect, onTestFinished } from "vitest";

import type { BuildSettle } from "../../src/application/desktop/DesktopBuildSettle.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import type { SettleTiming } from "../../src/domain/desktop/appSettle.js";
import { createServer } from "../../src/server/createServer.js";
import { createTestBinarySession } from "./binarySession.js";
import {
  fakeAgentEnvRunner,
  isolatedBuildDefaults,
  startFakeComputer,
  type FakeAgentEnvRunner,
  type FakeComputer,
  type FakeComputerOptions,
} from "./fakeAgentEnvComputer.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";
import { createMcpSchemaValidation } from "./mcpSchemaValidation.js";

const hostEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      ![
        "REA_AGENT_ENV_COMMAND",
        "REA_DOCKER_COMMAND",
        "REA_BUILD_COMPUTER_REA_ARCHIVE",
      ].includes(name),
  ),
);

const FIRST_READ: SettleTiming = {
  intervalMs: 0,
  windowMs: 0,
  boundMs: 0,
};

export const connectBuildServer = async (
  environment: Readonly<Record<string, string>>,
  settle: BuildSettle = FIRST_READ,
  defaults?: BuildComputerDefaults,
  startTiming?: ComputerStartTiming,
): Promise<Client> => {
  const session = createTestBinarySession(() => {
    throw new Error("build computers must not start a deep provider");
  });
  const server = createServer(
    { kind: "session", session },
    {
      environment: {
        ...hostEnvironment,
        ...environment,
      },
      desktopBuildSettle: settle,
      desktopBuildDefaults: defaults ?? (await isolatedBuildDefaults()),
      ...(startTiming === undefined
        ? {}
        : { desktopBuildStartTiming: startTiming }),
    },
  );
  const client = new Client(
    { name: "build-computer-mcp", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    await closeVerifierResources([
      () => client.close(),
      () => server.close(),
      async () => {
        const closed = await session.close();
        if (!closed.ok) throw closed.error;
      },
    ]);
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
};

export const buildComputerFakes = async (
  options: FakeComputerOptions = {},
): Promise<{ computer: FakeComputer; runner: FakeAgentEnvRunner }> => {
  const computer = await startFakeComputer(options);
  onTestFinished(() => computer.close());
  const runner = await fakeAgentEnvRunner(computer);
  return { computer, runner };
};

export const bundleFolder = async (
  computer?: Pick<FakeComputer, "url">,
): Promise<string> => {
  const bundle = await createTestTempDirectory("exported-bundle-");
  await mkdir(join(bundle, "tasks"));
  await writeFile(join(bundle, "tasks", "smoke.json"), "[]\n");
  if (computer !== undefined)
    await writeFile(join(bundle, "fake-computer-url"), computer.url);
  return bundle;
};

export const startBuildComputer = async (
  client: Client,
  source: Record<string, unknown>,
): Promise<string> =>
  toolContract("start_build_computer").outputSchema.parse(
    (await callOk(client, "start_build_computer", { source }))
      .structuredContent,
  ).computer_id;

export const expectNoToken = (computer: FakeComputer, result: unknown) =>
  expect(JSON.stringify(result)).not.toContain(computer.token);
