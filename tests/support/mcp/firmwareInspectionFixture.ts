import { onTestFinished } from "vitest";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { connectFixtureClient } from "./mcpFixture.js";

/** Connect a fresh firmware inspection session with schema validation and ordered teardown. */
export const connectFirmwareInspectionClient = (
  name: string,
  environment: NodeJS.ProcessEnv = {},
) => {
  const session = createTestBinarySession(() => {
    throw new Error("No deep provider should start");
  });
  const server = createServer(
    { kind: "session", session },
    { environment, logger: silentLogger },
  );
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  return connectFixtureClient(server, { name, version: "1" }, resources);
};
