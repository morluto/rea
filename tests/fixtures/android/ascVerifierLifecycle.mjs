// Exercise the real ASC verifier lifecycle with controlled CLI/MCP failures.
// The command owner and verifier lineage helpers remain real.
import { registerHooks } from "node:module";

import fixture from "../../../scripts/fixtures/android/apidemos.json" with { type: "json" };

const scenario = process.argv[2];
const events = [];
const passMessages = [];
let transportOptions;

const fakeEvidence = {
  provider: { id: "asc" },
  subject: { identity: { sha256: fixture.sha256 } },
  normalized_result: {
    inventory_kind: "dex_definitions",
    matches: [fixture.class_name],
  },
  raw_result: { dexes: [{ sha256: "a".repeat(64) }] },
  parameters: { backend: "asc" },
};
const failed = (name) => scenario === name;

const commands = {
  async exec(command, args, options) {
    events.push({
      type: "commands.exec",
      command,
      args: [...args],
      timeout: options?.timeout,
      cwd: options?.cwd,
      envKeys: Object.keys(options?.env ?? {}).sort(),
    });
    if (failed("cli-failure")) throw new Error("ASC CLI timeout");
    return { stdout: JSON.stringify(fakeEvidence), stderr: "" };
  },
  adopt(owner, label) {
    events.push({
      type: "commands.adopt",
      label,
      hasClose: typeof owner?.close === "function",
    });
  },
  async close() {
    events.push({ type: "commands.close" });
    if (failed("commands-close-failure"))
      throw new Error("commands close failure");
  },
};

class Client {
  constructor(options) {
    events.push({ type: "client.constructor", options });
  }

  async connect(transport, options) {
    events.push({ type: "client.connect", timeout: options?.timeout });
  }

  async listTools() {
    events.push({ type: "client.listTools" });
    return {
      tools: [
        {
          name: "search_android_classes",
          inputSchema: { properties: { backend: {} } },
        },
      ],
    };
  }

  async callTool(request, options) {
    events.push({
      type: "client.callTool",
      name: request.name,
      arguments: request.arguments,
      timeout: options?.timeout,
    });
    if (request.name === "search_android_classes") {
      if (failed("mcp-timeout") && request.arguments.query === "ApiDemos")
        throw new Error("ASC MCP timeout");
      return {
        isError: false,
        structuredContent:
          request.arguments.query === "REA_ASC_ABSENT_CLASS_2fca9"
            ? {
                ...fakeEvidence,
                normalized_result: {
                  ...fakeEvidence.normalized_result,
                  matches: [],
                },
              }
            : fakeEvidence,
      };
    }
    if (request.name === "inspect_android_class")
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "DroidASC currently supports only search_android_classes",
          },
        ],
      };
    throw new Error(`Unexpected MCP tool ${request.name}`);
  }

  async close() {
    events.push({ type: "client.close" });
    if (failed("client-close-failure")) throw new Error("client close failure");
  }
}

const state = {
  Client,
  async createVerifierCommands() {
    events.push({ type: "createVerifierCommands" });
    return commands;
  },
  async createOwnedMcpStdioTransport(options) {
    transportOptions = {
      command: options.command,
      arguments: options.arguments,
      cwd: options.cwd,
      expectedCommand: options.expectedCommand,
      sweepTokenOwnedProcesses: options.sweepTokenOwnedProcesses,
      envKeys: Object.keys(options.hostEnvironment ?? {}).sort(),
      javaHome: options.hostEnvironment?.JAVA_HOME,
      hasJadxJar: Object.hasOwn(
        options.hostEnvironment ?? {},
        "REA_JADX_MCP_JAR",
      ),
    };
    events.push({ type: "createOwnedMcpStdioTransport" });
    return {
      async close() {
        events.push({ type: "transport.close" });
        if (failed("transport-close-failure"))
          throw new Error("transport close failure");
      },
    };
  },
};
globalThis.ascVerifierLifecycle = state;

const entrypoint = new URL(
  "../../../scripts/verify/android/asc.mjs",
  import.meta.url,
).href;
const moduleSources = new Map([
  [
    "@modelcontextprotocol/client",
    "export const Client = globalThis.ascVerifierLifecycle.Client;",
  ],
  [
    "../../../dist/domain/evidence.js",
    "export const parseEvidence = (input) => input;",
  ],
  [
    "../../lib/verifier-file-sha256.mjs",
    `export const sha256File = async () => ${JSON.stringify(fixture.sha256)};`,
  ],
  [
    "../../lib/verify-commands.mjs",
    "export const createVerifierCommands = () => globalThis.ascVerifierLifecycle.createVerifierCommands();",
  ],
  [
    "../../lib/owned-mcp-stdio.mjs",
    "export const createOwnedMcpStdioTransport = (options) => globalThis.ascVerifierLifecycle.createOwnedMcpStdioTransport(options);",
  ],
  [
    "../../lib/complete-evidence.mjs",
    "export const completeEvidenceClient = (client) => client;",
  ],
  [
    "../../lib/mcp-verifier-results.mjs",
    "export const requireMcpOutput = (response) => response.structuredContent;",
  ],
]);
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source =
      context.parentURL === entrypoint
        ? moduleSources.get(specifier)
        : undefined;
    return source === undefined
      ? nextResolve(specifier, context)
      : {
          shortCircuit: true,
          url: `data:text/javascript,${encodeURIComponent(source)}`,
        };
  },
});
process.env.REA_ANDROID_TEST_APK = "/fixture/ApiDemos-debug.apk";
process.env.REA_ASC_PYTHON = "/fixture/venv/bin/python";
process.env.REA_JADX_MCP_JAR = "/fixture/should-not-be-visible.jar";
process.env.JAVA_HOME = "/fixture/visible-java-home";
const originalLog = console.log;
console.log = (...values) => {
  passMessages.push(values.join(" "));
};
let failure;
try {
  await import(entrypoint);
} catch (cause) {
  failure = cause;
} finally {
  console.log = originalLog;
  hook.deregister();
}
const messages = (cause) =>
  cause instanceof AggregateError
    ? cause.errors.flatMap(messages)
    : [cause instanceof Error ? cause.message : String(cause)];
console.log(
  JSON.stringify({
    events,
    passMessages,
    transportOptions: transportOptions ?? null,
    failure: failure === undefined ? null : messages(failure),
  }),
);
process.exitCode = failure === undefined ? 0 : 1;
