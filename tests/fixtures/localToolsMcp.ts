import {
  Client,
  type CallToolRequestOptions,
  type ClientOptions,
} from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  type StdioServerParameters,
} from "@modelcontextprotocol/client/stdio";
import { closeVerifierResources } from "../../scripts/lib/verifier-cleanup.mjs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, onTestFinished } from "vitest";
import { createMcpSchemaValidation } from "./mcpSchemaValidation.js";
import { actionsCompileCache } from "../support/actionsCompileCache.js";
import { createSharedMcpSession } from "../support/mcp/sharedMcpSession.js";
import {
  applyCompleteEvidenceByDefault,
  type TestDelivery,
} from "../support/completeEvidenceByDefault.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../support/workspace/workspaceFixture.js";
import {
  childHomeEnvironment,
  selectsChildHome,
} from "../support/cli/childHome.js";

export const localToolsMcpEnvironment = (
  environment: Readonly<Record<string, string>> = {},
): Record<string, string> => {
  const cache = actionsCompileCache(process.env, environment);
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    REA_LOG_LEVEL: "silent",
    HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
    GHIDRA_INSTALL_DIR: process.execPath,
    ...(cache === undefined ? {} : { NODE_COMPILE_CACHE: cache }),
    ...environment,
  };
};

export async function connectLocalToolsMcp(
  environment: Readonly<Record<string, string>> = {},
  registerCleanup: (cleanup: () => Promise<void>) => void = onTestFinished,
  transportOptions: Readonly<Pick<StdioServerParameters, "maxBufferSize">> = {},
  jsonSchemaValidator?: NonNullable<ClientOptions["jsonSchemaValidator"]>,
  delivery: TestDelivery = "completeEvidenceByDefault",
) {
  const ownedHome = selectsChildHome(environment)
    ? undefined
    : await createTestWorkspace("rea-mcp-home-");
  const transport = new StdioClientTransport({
    ...transportOptions,
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../../scripts/rea.mjs", import.meta.url)),
      "mcp",
    ],
    env: localToolsMcpEnvironment({
      ...(ownedHome === undefined ? {} : childHomeEnvironment(ownedHome.root)),
      ...environment,
    }),
    stderr: "pipe",
  });
  const validation = createMcpSchemaValidation();
  const client = applyCompleteEvidenceByDefault(
    new Client(
      { name: "local-tools-e2e", version: "1" },
      { jsonSchemaValidator: jsonSchemaValidator ?? validation },
    ),
    delivery,
  );
  registerCleanup(async () => {
    await closeVerifierResources([
      () => client.close(),
      () => transport.close(),
      () => validation.clear(),
    ]);
    if (ownedHome !== undefined) await removeTestWorkspace(ownedHome.root);
  });
  const [discovery, schemas] = await Promise.allSettled([
    client.connect(transport).then(() => client.listTools()),
    import("./canonicalOutputSchema.js"),
  ]);
  if (discovery.status === "rejected") throw discovery.reason;
  if (schemas.status === "rejected") throw schemas.reason;
  const { lazyCanonicalToolDefinition } = schemas.value;
  const definitions = new Map(
    discovery.value.tools.map((tool) => [
      tool.name,
      lazyCanonicalToolDefinition(tool),
    ]),
  );
  const call = async (
    name: string,
    arguments_: Record<string, unknown>,
    options?: Pick<CallToolRequestOptions, "signal" | "onprogress">,
  ) => {
    const definition = definitions.get(name)?.();
    const response = await client.callTool(
      { name, arguments: arguments_ },
      {
        ...options,
        ...(definition === undefined ? {} : { toolDefinition: definition }),
      },
    );
    if (
      (response.isError === true || jsonSchemaValidator !== undefined) &&
      response.structuredContent !== undefined &&
      definition !== undefined
    ) {
      expect(
        validation.assertions.validate(
          definition.outputSchema,
          response.structuredContent,
        ),
        JSON.stringify(validation.assertions.errors),
      ).toBe(true);
    }
    return response;
  };
  return { client, call };
}

export const lazyLocalToolsMcp = (
  environment: Readonly<Record<string, string>> = {},
): (() => Promise<Awaited<ReturnType<typeof connectLocalToolsMcp>>>) => {
  const { session, close } = createSharedMcpSession(
    async (registerCleanup, isClosed) => {
      if (isClosed()) throw new Error("Shared MCP session is closed");
      return connectLocalToolsMcp(environment, registerCleanup);
    },
  );
  afterAll(() => close());
  return () => session.call();
};

export const fileLocalToolsMcp = (
  environment: Readonly<Record<string, string>> = {},
) => {
  let connected: Awaited<ReturnType<typeof connectLocalToolsMcp>> | undefined;
  const cleanups: Array<() => Promise<void>> = [];
  beforeAll(async () => {
    connected = await connectLocalToolsMcp(environment, (cleanup) => {
      cleanups.push(cleanup);
    });
  });
  afterAll(async () => {
    for (let cleanup = cleanups.at(-1); cleanup; cleanup = cleanups.at(-1)) {
      await cleanup();
      cleanups.pop();
    }
  });
  return {
    get client() {
      if (connected === undefined)
        throw new Error("The file's MCP client is not connected");
      return connected.client;
    },
    get call() {
      if (connected === undefined)
        throw new Error("The file's MCP client is not connected");
      return connected.call;
    },
  };
};
