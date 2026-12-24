import { expect, it } from "vitest";

import { AnalysisCleanupRelease } from "../../../src/domain/analysisCleanupRelease.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisTimeoutError,
} from "../../../src/domain/analysisErrorCore.js";
import type { AnalysisViewRetention } from "../../../src/application/analysisView/AnalysisViewRetention.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { err, ok } from "../../../src/domain/result.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { serviceToolBindings } from "../../../src/server/serviceToolBindings.js";
import type { Radare2SessionManager } from "../../../src/radare2/Radare2SessionManager.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import type { Result } from "../../../src/domain/result.js";

interface BindingMutation {
  readonly run: (
    input: unknown,
    signal: AbortSignal,
  ) => Promise<
    Result<
      {
        readonly value: unknown;
        readonly retained?: Readonly<Record<string, string>>;
      },
      AnalysisError
    >
  >;
}
const retainedCloseFailure = (release: AnalysisCleanupRelease) => {
  const failure = new AnalysisCapabilityUnavailableError(
    "radare2",
    "close_radare2_session",
    "The owned Radare2 process could not be confirmed stopped: injected uncertainty",
    {
      cleanup: {
        reason: "injected uncertainty",
        resources: ["session-1"],
      },
    },
  );
  return release.bind(failure);
};

const failingEvidence = () =>
  createEvidence(
    unknownTarget("not-observed"),
    {
      id: "radare2.session",
      name: "Radare2 session",
      version: null,
    },
    {
      predicateType: "rea.reverse-engineering.command-observation",
      operation: "radare2_command",
      parameters: { session_id: "session-1", command: "__fail__" },
      result: {
        completion_status: "complete",
        output_truncated: false,
        command_error: true,
      },
      rawResult: { command: "__fail__", output: "" },
    },
  );

const startBinding = (
  manager: Record<string, unknown>,
  retention: AnalysisViewRetention = {
    recordEvidence: undefined,
    evidenceById: undefined,
  },
): BindingMutation => {
  const bindings = serviceToolBindings(
    {
      radare2: {
        manager: manager as unknown as Radare2SessionManager,
        session: undefined,
        retention,
      },
    },
    retention,
  ) as unknown as Record<string, { mutation: BindingMutation }>;
  return bindings["start_radare2_session"]!.mutation;
};

it("releases the failed-start wrapper's cleanup once the failed close is released (command error path)", async () => {
  const release = new AnalysisCleanupRelease();
  const closeFailure = retainedCloseFailure(release);
  const binding = startBinding({
    start: async () => ok({ session_id: "session-1" }),
    execute: async () =>
      ok({
        result: {
          command: "__fail__",
          output: "",
          output_truncated: false,
          completion_status: "complete" as const,
          command_error: true,
          command_code: 1,
          command_logs: [],
        },
        evidence: failingEvidence(),
      }),
    status: () => undefined,
    close: async () => err(closeFailure),
    retryCleanupFailures: async () => ok(null),
  });

  const result = await binding.run(
    { path: "/tmp/f", initial_commands: ["__fail__"] },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).not.toBe(closeFailure);
  const aggregate = result.error.cause as AggregateError;
  expect(aggregate).toBeInstanceOf(AggregateError);
  expect((aggregate.cause as Error).message).toContain("__fail__");
  expect(result.error.cleanupIncomplete).toBe(true);
  release.confirm();
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("keeps an earlier initial command's observation when a later one fails", async () => {
  const completedEvidence = createEvidence(
    unknownTarget("not-observed"),
    {
      id: "radare2.session",
      name: "Radare2 session",
      version: null,
    },
    {
      predicateType: "rea.reverse-engineering.command-observation",
      operation: "radare2_command",
      parameters: { session_id: "session-1", command: "ij" },
      result: {
        completion_status: "complete",
        output_truncated: false,
        command_error: false,
      },
      rawResult: { command: "ij", output: "{}" },
    },
  );
  const binding = startBinding({
    start: async () => ok({ session_id: "session-1" }),
    execute: async (_sessionId: string, command: string) =>
      command === "ij"
        ? ok({
            result: {
              command: "ij",
              output: "{}",
              output_truncated: false,
              completion_status: "complete" as const,
              command_error: false,
              command_code: 0,
              command_logs: [],
            },
            evidence: completedEvidence,
          })
        : ok({
            result: {
              command: "__fail__",
              output: "",
              output_truncated: false,
              completion_status: "complete" as const,
              command_error: true,
              command_code: 1,
              command_logs: [],
            },
            evidence: failingEvidence(),
          }),
    status: () => undefined,
    close: async () => ok({ closed: true }),
    retryCleanupFailures: async () => ok(null),
  });

  const result = await binding.run(
    { path: "/tmp/f", initial_commands: ["ij", "__fail__"] },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.argumentObservations).toEqual([
    { argument: "initial_commands[0]", observation: completedEvidence },
  ]);
});

it("releases the failed-start wrapper's cleanup once the failed close is released (execution failure path)", async () => {
  const release = new AnalysisCleanupRelease();
  const closeFailure = retainedCloseFailure(release);
  const binding = startBinding({
    start: async () => ok({ session_id: "session-1" }),
    execute: async (
      _sessionId: string,
      _command: string,
      _signal: AbortSignal | undefined,
      options: { readonly operation?: string } = {},
    ) =>
      err(
        new AnalysisCapabilityUnavailableError(
          "radare2",
          options?.operation ?? "radare2_command",
          "injected execution failure",
        ),
      ),
    status: () => undefined,
    close: async () => err(closeFailure),
    retryCleanupFailures: async () => ok(null),
  });

  const result = await binding.run(
    { path: "/tmp/f", initial_commands: ["__fail__"] },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).not.toBe(closeFailure);
  const aggregate = result.error.cause as AggregateError;
  expect(aggregate).toBeInstanceOf(AggregateError);
  expect((aggregate.cause as Error).message).toContain(
    "injected execution failure",
  );
  expect(aggregate.cause).toMatchObject({
    operation: "start_radare2_session",
  });
  expect(result.error.cleanupIncomplete).toBe(true);
  release.confirm();
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("names an initial command's manager failure after the start tool", async () => {
  const binding = startBinding({
    start: async () => ok({ session_id: "session-1" }),
    execute: async (
      _sessionId: string,
      _command: string,
      _signal: AbortSignal | undefined,
      options: { readonly operation?: string } = {},
    ) =>
      err(
        new AnalysisTimeoutError(options?.operation ?? "radare2_command", 250),
      ),
    status: () => undefined,
    close: async () => ok({ closed: true }),
    retryCleanupFailures: async () => ok(null),
  });

  const result = await binding.run(
    { path: "/tmp/f", initial_commands: ["aaa"] },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    _tag: "AnalysisTimeoutError",
    operation: "start_radare2_session",
  });
});

it("closes the started session when an initial observation cannot be recorded", async () => {
  const completedEvidence = createEvidence(
    unknownTarget("not-observed"),
    {
      id: "radare2.session",
      name: "Radare2 session",
      version: null,
    },
    {
      predicateType: "rea.reverse-engineering.command-observation",
      operation: "radare2_command",
      parameters: { session_id: "session-1", command: "ij" },
      result: {
        completion_status: "complete",
        output_truncated: false,
        command_error: false,
      },
      rawResult: { command: "ij", output: "{}" },
    },
  );
  const closed: string[] = [];
  const binding = startBinding(
    {
      start: async () => ok({ session_id: "session-1" }),
      execute: async () =>
        ok({
          result: {
            command: "ij",
            output: "{}",
            output_truncated: false,
            completion_status: "complete" as const,
            command_error: false,
            command_code: 0,
            command_logs: [],
          },
          evidence: completedEvidence,
        }),
      status: () => undefined,
      close: async (sessionId: string) => {
        closed.push(sessionId);
        return ok({ closed: true });
      },
      retryCleanupFailures: async () => ok(null),
    },
    {
      recordEvidence: () =>
        err(
          new AnalysisCapabilityUnavailableError(
            "analysis-view",
            "start_radare2_session",
            "injected retention refusal",
          ),
        ),
      evidenceById: undefined,
    },
  );

  const result = await binding.run(
    { path: "/tmp/f", initial_commands: ["ij"] },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  expect(closed).toEqual(["session-1"]);
  if (result.ok) return;
  expect(result.error.argumentObservations).toEqual([
    { argument: "initial_commands[0]", observation: completedEvidence },
  ]);
});
