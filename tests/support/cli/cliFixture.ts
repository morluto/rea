import { isAbsolute, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  classifyCliEntrypoint,
  parseCliGlobalArguments,
} from "../../../src/cliBuiltinArguments.js";
import { DEFAULT_INFO_LOGGING_COMMANDS } from "../../../src/contracts/cliCommandNames.js";
import { parseLogLevel } from "../../../src/config/processStart.js";
import { INLINE_EVIDENCE_MCP_ENVIRONMENT } from "../../../scripts/lib/mcp-verification-environment.mjs";

import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../workspace/workspaceFixture.js";
import { processTest, type TestProcesses } from "../process/processFixture.js";
import {
  createCliCommandSession,
  type CliCommandSession,
} from "./cliCommandSession.js";
import { withParsedStdout, type CliResult } from "./cliResult.js";
import {
  createSharedMcpSession,
  type SharedMcpSession as GenericSharedMcpSession,
} from "../mcp/sharedMcpSession.js";
import { REGISTRATION_GUARD_NODE_OPTIONS_ENV } from "./registrationEnvironment.js";
import { terminalStdoutInvocation } from "./terminalStdout.js";
import { childHomeEnvironment, selectsChildHome } from "./childHome.js";
import type { TestDelivery } from "../completeEvidenceByDefault.js";
import { completeEvidenceCliArguments } from "./completeEvidenceCliArguments.js";

export interface CliInvocation {
  readonly arguments: readonly string[];
  readonly delivery?: TestDelivery;
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly input?: string | Uint8Array;
  readonly timeoutMs?: number;
  readonly freshProcess?: boolean;
  readonly terminal?: boolean;
}

export type SharedMcpCall = Awaited<
  ReturnType<
    typeof import("../../fixtures/localToolsMcp.js").connectLocalToolsMcp
  >
>["call"];

export interface TestCli {
  run(invocation: CliInvocation): Promise<CliResult>;
  sharedMcpCall?(): Promise<SharedMcpCall>;
}

export type SharedMcpSession<T = SharedMcpCall> = GenericSharedMcpSession<T>;

export { createSharedMcpSession };
export type { CliResult } from "./cliResult.js";

const sharedMcpSessionClosed = (): Error =>
  new Error("Shared MCP session is closed");

const createFileMcpSession = (
  compileCache: string,
  home: string,
): { session: SharedMcpSession; close(): Promise<void> } =>
  createSharedMcpSession(async (registerCleanup, isClosed) => {
    const { connectLocalToolsMcp } =
      await import("../../fixtures/localToolsMcp.js");
    if (isClosed()) throw sharedMcpSessionClosed();
    const mcp = await connectLocalToolsMcp(
      {
        ...INLINE_EVIDENCE_MCP_ENVIRONMENT,
        ...childHomeEnvironment(home),
        NODE_COMPILE_CACHE: compileCache,
      },
      registerCleanup,
    );
    return mcp.call;
  });

export const cliProcessEnvironment = (
  environment: NodeJS.ProcessEnv | undefined,
  compileCache?: string,
  home?: string,
): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  ...(home === undefined || selectsChildHome(environment)
    ? {}
    : childHomeEnvironment(home)),
  ...(process.platform === "win32"
    ? {
        SystemRoot: process.env.SystemRoot,
        TEMP: tmpdir(),
        TMP: tmpdir(),
      }
    : {}),
  ...cliCompileCacheEnvironment(environment, compileCache),
});

export const definedCliEnvironment = (
  environment: NodeJS.ProcessEnv,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value] as const] : [],
    ),
  );

export const createSharedCliRunner = (
  registerCleanup: (cleanup: () => Promise<void>) => void,
) => {
  const session = createCliCommandSession();
  registerCleanup(() => session.close());
  const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
  return (arguments_: readonly string[]) =>
    session.run({ arguments: arguments_, cwd: process.cwd(), environment });
};

export const cliCompileCacheEnvironment = (
  environment: NodeJS.ProcessEnv | undefined,
  compileCache?: string,
): NodeJS.ProcessEnv => ({
  ...(compileCache === undefined || environment?.NODE_V8_COVERAGE !== undefined
    ? {}
    : { NODE_COMPILE_CACHE: compileCache }),
  ...environment,
});

const sharedProcessCanServe = ({
  arguments: arguments_,
  environment,
  input,
  timeoutMs,
  freshProcess,
  terminal,
}: CliInvocation): boolean =>
  freshProcess !== true &&
  terminal !== true &&
  input === undefined &&
  timeoutMs === undefined &&
  classifyCliEntrypoint(arguments_, environment ?? {}).kind === "cli" &&
  (environment?.NODE_OPTIONS === undefined ||
    environment.NODE_OPTIONS ===
      environment[REGISTRATION_GUARD_NODE_OPTIONS_ENV]) &&
  !enablesLogging(environment?.REA_LOG_LEVEL) &&
  !logsByDefault(arguments_, environment?.REA_LOG_LEVEL);

const logsByDefault = (
  arguments_: readonly string[],
  level: string | undefined,
): boolean =>
  level === undefined &&
  DEFAULT_INFO_LOGGING_COMMANDS.has(
    parseCliGlobalArguments(arguments_).command[0] ?? "",
  );

const enablesLogging = (level: string | undefined): boolean => {
  if (level === undefined) return false;
  const parsed = parseLogLevel(level);
  return parsed.ok && parsed.value !== "silent";
};

export const createTestCli = (
  processes: TestProcesses,
  compileCache?: string,
  home?: string,
): TestCli => ({
  run: async ({
    arguments: written,
    delivery,
    cwd,
    environment,
    input,
    timeoutMs,
    terminal,
  }) => {
    if (terminal === true && input !== undefined)
      throw new Error("A terminal run has an empty stdin.");
    const arguments_ =
      delivery === "budgeted"
        ? written
        : await completeEvidenceCliArguments(written, cwd);
    const rea = [resolve("scripts/rea.mjs"), ...arguments_];
    const { command, arguments: commandArguments } =
      terminal === true
        ? terminalStdoutInvocation(process.execPath, rea)
        : { command: process.execPath, arguments: rea };
    const result = await processes.run(command, commandArguments, {
      cwd: cwd ?? process.cwd(),
      env: cliProcessEnvironment(environment, compileCache, home),
      ...(input === undefined ? {} : { input }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return withParsedStdout(result);
  },
});

export const actionsCompileCache = (
  environment: NodeJS.ProcessEnv,
): string | undefined => {
  const cache = environment.NODE_COMPILE_CACHE;
  if (
    environment.GITHUB_ACTIONS === "true" &&
    cache !== undefined &&
    isAbsolute(cache) &&
    environment.NODE_V8_COVERAGE === undefined &&
    environment.NODE_DISABLE_COMPILE_CACHE !== "1"
  )
    return cache;
  return undefined;
};

export const withCliCompileCache = async (
  environment: NodeJS.ProcessEnv,
  use: (cache: string) => Promise<void>,
): Promise<void> => {
  const cache = actionsCompileCache(environment);
  if (cache !== undefined) return use(cache);

  const workspace = await createTestWorkspace("rea-cli-compile-cache-");
  try {
    await use(workspace.path("node-compile"));
  } finally {
    await removeTestWorkspace(workspace.root);
  }
};

export const cliTest = processTest.extend<{
  $test: { cli: TestCli };
  $file: {
    cliHome: string;
    mcpSession: SharedMcpSession;
    cliCommandSession: CliCommandSession;
  };
  $worker: { cliCompileCache: string };
}>({
  cliCompileCache: [
    // oxlint-disable-next-line no-empty-pattern -- Vitest parses fixture dependencies from object destructuring.
    async ({}, use) => withCliCompileCache(process.env, use),
    { scope: "worker" },
  ],
  cliHome: [
    // oxlint-disable-next-line no-empty-pattern -- Vitest parses fixture dependencies from object destructuring.
    async ({}, use) => {
      const workspace = await createTestWorkspace("rea-cli-home-");
      try {
        await use(await workspace.mkdir("home"));
      } finally {
        await removeTestWorkspace(workspace.root);
      }
    },
    { scope: "file" },
  ],
  mcpSession: [
    async ({ cliCompileCache, cliHome }, use) => {
      const opened = createFileMcpSession(cliCompileCache, cliHome);
      try {
        await use(opened.session);
      } finally {
        await opened.close();
      }
    },
    { scope: "file" },
  ],
  cliCommandSession: [
    async ({ cliHome: _home }, use) => {
      const session = createCliCommandSession();
      try {
        await use(session);
      } finally {
        await session.close();
      }
    },
    { scope: "file" },
  ],
  cli: async (
    { processes, cliCompileCache, cliHome, mcpSession, cliCommandSession },
    use,
  ) => {
    const cli = createTestCli(processes, cliCompileCache, cliHome);
    await use({
      run: (invocation) =>
        sharedProcessCanServe(invocation)
          ? cliCommandSession.run({
              arguments: invocation.arguments,
              ...(invocation.delivery === undefined
                ? {}
                : { delivery: invocation.delivery }),
              cwd: invocation.cwd ?? process.cwd(),
              environment: definedCliEnvironment(
                cliProcessEnvironment(
                  invocation.environment,
                  cliCompileCache,
                  cliHome,
                ),
              ),
            })
          : cli.run(invocation),
      sharedMcpCall: () => mcpSession.call(),
    });
  },
});
