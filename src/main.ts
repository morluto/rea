#!/usr/bin/env node

import { snapshotEnvironment } from "./process/snapshotEnvironment.js";
import { HOST_PLATFORM } from "./platform/HostPlatform.js";
import {
  CURRENT_ENTRYPOINT_PATH,
  isDirectEntrypoint,
} from "./process/CurrentEntrypointPath.js";

import { createDrainingStdioServe } from "./main/DrainingStdioTransport.js";

import { parseConfig } from "./config/parseConfig.js";
import type { McpHttpCommand } from "./cliBuiltinArguments.js";
import { projectAnalysisError } from "./domain/analysisErrorProjection.js";
import type { RuntimeDependencies } from "./main/types.js";
import { runDeferred } from "./main/deferredRuntime.js";
import { RECORDED_MCP_CATALOG_SHA256 } from "./recordedMcpCatalog.js";
import { SERVER_START_FAILED } from "./server/serverStartFailure.js";

import {
  createExitStatus,
  latchSignalShutdown,
  registerSignalShutdown,
  type ExitStatus,
  type SignalLatch,
} from "./main/processShutdown.js";
import {
  parseMcpHttpEndpoint,
  type McpHttpEndpoint,
} from "./config/mcpHttpEndpoint.js";

const runtimeDependencies = (
  exit: ExitStatus = createExitStatus((code) => {
    process.exitCode = code;
  }),
): RuntimeDependencies => ({
  env: process.env,
  stdin: process.stdin,
  serve: createDrainingStdioServe(
    (remaining) => {
      exit.signal(1);
      process.stderr.write(
        `MCP stdio drain timed out with ${remaining} unanswered request(s).\n`,
      );
    },
    () => exit.signal(1),
  ),
  writeStderr: (text) => process.stderr.write(text),
  setExitCode: exit.set,
  registerShutdown: (handler) => registerSignalShutdown(() => handler()),
});

const httpRuntimeDependencies = (
  endpoint: McpHttpEndpoint,
  latch: SignalLatch,
  exit: ExitStatus,
): RuntimeDependencies => {
  const base = runtimeDependencies();
  return {
    ...base,
    transport: "http",
    setExitCode: exit.set,
    serve: async (factory, options) => {
      const { serveStreamableHttp } =
        await import("./server/http/serveStreamableHttp.js");
      const { RequestTrackingMcpServer } =
        await import("./server/RequestTrackingMcpServer.js");
      // The transport's factory owner closes every instance it created; the listener must not race it.
      return serveStreamableHttp({
        ...endpoint,
        createMcpServer: async (context) => {
          const server = await factory(context);
          if (!(server instanceof RequestTrackingMcpServer))
            throw new TypeError("HTTP MCP servers must track tool completion");
          return server;
        },
        closeInstance: false,
        ...options,
      });
    },
    registerShutdown: (request) => {
      const unregister = registerSignalShutdown((exitStatus) => {
        exit.signal(exitStatus);
        request();
      });
      const pending = latch.release();
      if (pending !== undefined) {
        exit.signal(pending);
        request();
      }
      return unregister;
    },
  };
};

export const run = async (
  dependencies: RuntimeDependencies = runtimeDependencies(),
): Promise<number> => {
  const environment = snapshotEnvironment(
    dependencies.env,
    HOST_PLATFORM.platform,
  );
  const config = parseConfig(environment);
  if (!config.ok) {
    dependencies.writeStderr(`${projectAnalysisError(config.error).message}\n`);
    return 1;
  }
  for (const [provider, failure] of [
    ["Ghidra", config.value.ghidraConfigurationFailure],
    ["IDA", config.value.idaConfigurationFailure],
    ["Binary Ninja", config.value.binaryNinjaConfigurationFailure],
  ] as const)
    if (failure !== undefined)
      dependencies.writeStderr(
        `${provider} is unavailable until its settings are corrected; other REA tools still work. ${projectAnalysisError(failure).message}\n`,
      );
  if (
    RECORDED_MCP_CATALOG_SHA256 !== undefined &&
    dependencies.transport !== "http" &&
    config.value.hopperTargetPath === undefined &&
    dependencies.createServer === undefined &&
    dependencies.loadOptionalProviders === undefined
  ) {
    return runDeferred({ ...dependencies, env: environment }, config.value);
  }
  return (await import("./main/eagerRuntime.js")).runEager(
    { ...dependencies, env: environment },
    config.value,
  );
};

const runWithUserConfiguration = async (
  dependencies: RuntimeDependencies,
): Promise<number> => {
  const { loadUserConfiguration } =
    await import("./application/UserConfigurationStore.js");
  const configuration = await loadUserConfiguration(
    snapshotEnvironment(dependencies.env, HOST_PLATFORM.platform),
  );
  if (!configuration.ok) {
    dependencies.writeStderr(`${configuration.error.message}\n`);
    return 1;
  }
  return run({ ...dependencies, env: configuration.value.environment });
};

export const runEntrypoint = async (
  start?: () => Promise<number>,
  writeStderr: (text: string) => void = (text) => process.stderr.write(text),
  setExitCode?: (code: number) => void,
): Promise<void> => {
  const exit = createExitStatus(
    setExitCode ??
      ((code) => {
        process.exitCode = code;
      }),
  );
  const runStart =
    start ?? (() => runWithUserConfiguration(runtimeDependencies(exit)));
  try {
    exit.set(await runStart());
  } catch (cause: unknown) {
    // Intentionally redact the startup cause from caller-visible output;
    // unexpected failures must not leak internal details.
    void cause;
    writeStderr(`${SERVER_START_FAILED}\n`);
    exit.set(1);
  }
};

export interface EntrypointIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly setExitCode: (code: number) => void;
}

const processIo: EntrypointIo = {
  writeStdout: (text) => void process.stdout.write(text),
  writeStderr: (text) => void process.stderr.write(text),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

export const runMcpHttpEntrypoint = async (
  command: McpHttpCommand,
  io: EntrypointIo = processIo,
): Promise<void> => {
  const { validateMcpHttpCommand, renderMcpHttpHelp } =
    await import("./main/mcpHttpArguments.js");
  const parsed = validateMcpHttpCommand(command);
  if (!parsed.ok) {
    if (parsed.help) {
      io.writeStdout(`${renderMcpHttpHelp()}\n`);
      io.setExitCode(0);
      return;
    }
    io.writeStderr(`${parsed.message}\n`);
    io.setExitCode(1);
    return;
  }
  const { loadUserConfiguration } =
    await import("./application/UserConfigurationStore.js");
  const configuration = await loadUserConfiguration(
    snapshotEnvironment(process.env, HOST_PLATFORM.platform),
  );
  if (!configuration.ok) {
    io.writeStderr(`${configuration.error.message}\n`);
    io.setExitCode(1);
    return;
  }
  const endpoint = parseMcpHttpEndpoint(configuration.value.environment, {
    ...(parsed.host === undefined ? {} : { host: parsed.host }),
    ...(parsed.port === undefined ? {} : { port: parsed.port }),
    ...(parsed.allowedHosts === undefined
      ? {}
      : { allowedHosts: [...parsed.allowedHosts] }),
  });
  if (!endpoint.ok) {
    io.writeStderr(`${projectAnalysisError(endpoint.error).message}\n`);
    io.setExitCode(1);
    return;
  }
  const latch = latchSignalShutdown();
  const exit = createExitStatus(io.setExitCode);
  try {
    await runEntrypoint(
      () =>
        run({
          ...httpRuntimeDependencies(endpoint.value, latch, exit),
          env: configuration.value.environment,
        }),
      io.writeStderr,
      exit.set,
    );
  } finally {
    latch.release();
  }
};

if (isDirectEntrypoint(CURRENT_ENTRYPOINT_PATH, import.meta.url)) {
  void runEntrypoint();
}
