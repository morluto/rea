import { rizinDebugMcpServer } from "../../fixtures/debuggerMcp.js";
import { expect, it, onTestFinished } from "vitest";
import {
  expectResultError,
  expectResultValue,
} from "../../support/expectResultValue.js";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createInjectedProcess } from "../providers/RizinDebugSessionCoverage.fixtures.js";
import {
  createRizinTestManager,
  rizinTestInferiorTty,
} from "../providers/RizinTestInferiorTty.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const test = it.skipIf(process.platform === "win32");

test.each([
  "exit",
  "deadline",
  "framed-exit",
  "drained-exit",
  "drained-framed-exit",
] as const)(
  "retains received command bytes through MCP after %s",
  async (mode) => {
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        if (!text.includes("!echo __REA_COMMAND_COMPLETE_")) return;
        setImmediate(() => {
          control.output("complete prefix\0");
          if (mode.startsWith("drained-")) {
            control.exitLeader();
            setImmediate(() => {
              control.output("unfinished diagnostic Ω");
              if (mode === "drained-framed-exit") control.output("\0");
              control.closeOutput();
            });
            return;
          }
          control.output("unfinished diagnostic Ω");
          if (mode === "framed-exit") control.output("\0");
          if (mode !== "deadline") control.exit();
        });
      },
    });
    const manager = createRizinTestManager(
      {
        REA_DEBUGGER_COMMAND_DEADLINE_MS: mode === "deadline" ? "100" : "2000",
      },
      {
        spawnProcess: injected.spawnProcess,
      },
    );
    const server = rizinDebugMcpServer("rizin-partial-test", manager);
    const client = await linkFixtureClient(server, {
      name: "rizin-partial-test",
      version: "1",
    });
    try {
      const startReply = await client.callTool({
        name: "start_rizin_debug_session",
        arguments: {
          path: "/tmp/fixture.bin",
          inferior_tty: await rizinTestInferiorTty(),
        },
      });
      expect(startReply.isError).not.toBe(true);
      const started = toolContract(
        "start_rizin_debug_session",
      ).outputSchema.parse(startReply.structuredContent);
      const reply = await client.callTool({
        name: "rizin_debug_command",
        arguments: { session_id: started.session_id, command: "dr" },
      });
      expect(reply.isError).not.toBe(true);
      const expected = {
        output: "complete prefix\nunfinished diagnostic Ω",
        completion_status: "unknown",
        output_truncated: mode === "deadline",
      };
      expect(reply.structuredContent).toMatchObject({
        normalized_result: expected,
        raw_result: null,
      });
    } finally {
      injected.control.exit();
      await client.close();
      await server.close();
      await manager.closeAll();
    }
  },
);

type InjectedControl = ReturnType<typeof createInjectedProcess>["control"];

const executeCommand = async (
  onCommand: (control: InjectedControl, marker: string) => void,
  options: {
    readonly environment?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly beforeCommand?: (control: InjectedControl) => void;
  } = {},
) => {
  const { control, spawnProcess } = createInjectedProcess({
    onWrite: (text, control) => {
      const marker = /!echo (__REA_COMMAND_COMPLETE_\w+)/u.exec(text)?.[1];
      if (marker !== undefined) onCommand(control, marker);
    },
  });
  const manager = createRizinTestManager(options.environment ?? {}, {
    spawnProcess,
  });
  onTestFinished(async () => {
    control.exit();
    await manager.closeAll();
  });
  const { session_id } = expectResultValue(
    await manager.start({
      path: "/tmp/fixture.bin",
      inferior_tty: await rizinTestInferiorTty(),
    }),
  );
  options.beforeCommand?.(control);
  const result = await manager.execute(session_id, "dr", options.signal);
  return { result, status: () => manager.status(session_id) };
};

test.each([
  ["exit", 10, true, null, "first\n�A"],
  ["cancel", 9, true, null, "first\n�"],
  ["exit", 9, false, null, "first\n�"],
  ["cancel", 8, true, null, "first"],
  ["exit", 3, false, "🚀🚀X", ""],
  ["exit", 4, false, "🚀🚀X", "🚀"],
  ["exit", 7, false, "🚀🚀X", "🚀"],
  ["exit", 8, false, "🚀🚀X", "🚀🚀"],
  ["exit", 5, false, "中文X", "中"],
  ["exit", 6, false, "中文X", "中文"],
  ["exit", 3, false, "hello", "hel"],
] as const)(
  "bounds pending UTF-8 after %s (budget: %s, invalid: %s, payload: %s)",
  async (mode, maximum, invalid, payload, expected) => {
    const controller = new AbortController();
    const { result, status } = await executeCommand(
      (control) => {
        control.output(
          payload === null
            ? Buffer.concat([
                Buffer.from("first\0"),
                invalid ? Buffer.from([0xff]) : Buffer.from("�"),
                Buffer.from("ABCDEFGHIJKLM"),
              ])
            : Buffer.from(payload),
        );
        if (mode === "exit") control.exit();
        else controller.abort();
      },
      {
        environment: { REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: String(maximum) },
        signal: controller.signal,
      },
    );
    const evidence = result.ok
      ? result.value.evidence
      : result.error.partialObservation;
    expect(evidence).toMatchObject({
      normalized_result: {
        output: expected,
        output_truncated: true,
        completion_status: "unknown",
      },
      raw_result: null,
    });
    if (invalid)
      expect(evidence).toMatchObject({
        normalized_result: { output_invalid_utf8: true },
      });
    else
      expect(evidence).not.toHaveProperty(
        "normalized_result.output_invalid_utf8",
      );
    if (!result.ok) expect(result.error.capturedOutput?.truncated).toBe(true);
    expect(status()?.output_invalid_utf8).toBe(invalid);
  },
);

test("rejects an unfinished unsolicited frame before command dispatch", async () => {
  let dispatched = false;
  const { result } = await executeCommand(
    (control, marker) => {
      dispatched = true;
      setImmediate(() => control.output(`new command\0${marker}\n\0`));
    },
    { beforeCommand: (control) => control.output("unclaimed old output") },
  );
  expect(result.ok).toBe(false);
  expect(dispatched).toBe(false);
});

test.each(["_", "__REA_", "marker-prefix"])(
  "preserves ambiguous diagnostic suffix %s on interruption",
  async (suffix) => {
    let expected = "";
    const { result } = await executeCommand((control, marker) => {
      expected = `literal diagnostic ${suffix === "marker-prefix" ? marker.slice(0, -5) : suffix}`;
      control.output(expected);
      control.exit();
    });
    const { evidence } = expectResultValue(result);
    expect(evidence).toMatchObject({
      normalized_result: { output: expected, completion_status: "unknown" },
      raw_result: null,
    });
    expect(evidence.limitations).toContainEqual(
      expect.stringMatching(
        /incomplete completion.marker prefix.*diagnostics/iu,
      ),
    );
  },
);

test("retains partial bytes and uncertainty when exited output never closes", async () => {
  const { result, status } = await executeCommand((control) => {
    control.output("retained before exit");
    control.exitLeader();
  });
  expect(expectResultError(result).partialObservation).toMatchObject({
    normalized_result: {
      output: "retained before exit",
      output_truncated: true,
      completion_status: "unknown",
    },
  });
  expect(status()?.state).toBe("closed");
});

test.each(["cancel", "overflow", "cancel-overflow"] as const)(
  "preserves exit-drain evidence across %s",
  async (mode) => {
    const controller = new AbortController();
    const { result, status } = await executeCommand(
      (control) =>
        setImmediate(() => {
          control.output("before exit\0");
          control.exitLeader();
          setImmediate(() => {
            control.output("after exit\0");
            if (mode.includes("overflow"))
              control.output("late\0".repeat(4096));
            if (mode.includes("cancel")) controller.abort();
            control.closeOutput();
          });
        }),
      { signal: controller.signal },
    );
    const late = mode.includes("overflow")
      ? Array<string>(4094).fill("late")
      : [];
    expect(expectResultError(result).partialObservation).toMatchObject({
      normalized_result: {
        output: ["before exit", "after exit", ...late].join("\n"),
        output_truncated: mode.includes("overflow"),
        completion_status: "unknown",
      },
      raw_result: null,
    });
    expect(status()?.state).toBe("closed");
  },
);

test.each(["before-wait", "during-wait"])(
  "preserves accepted bytes on stdin failure %s",
  async (mode) => {
    const { result } = await executeCommand((control) => {
      const fail = () => {
        control.output("accepted diagnostic Ω");
        control.stdinError();
      };
      if (mode === "before-wait") fail();
      else setImmediate(fail);
    });
    expect(expectResultError(result).partialObservation).toMatchObject({
      normalized_result: {
        output: "accepted diagnostic Ω",
        output_truncated: false,
        completion_status: "unknown",
      },
    });
  },
);

test("marks output discarded by the byte queue limit during exit drainage", async () => {
  const size = 1024 * 1024;
  const { result } = await executeCommand((control) =>
    setImmediate(() => {
      control.output("before exit\0");
      control.exitLeader();
      setImmediate(() => {
        const frame = Buffer.alloc(size + 1, "x");
        frame[size] = 0;
        for (let index = 0; index < 5; index += 1) control.output(frame);
        control.closeOutput();
      });
    }),
  );
  const observation = expectResultError(result).partialObservation;
  expect(observation).toMatchObject({
    normalized_result: {
      output_truncated: true,
      completion_status: "unknown",
    },
  });
  const output = toolContract("rizin_debug_command").outputSchema.parse(
    observation,
  ).normalized_result.output;
  const frames = output.split("\n");
  expect(frames.map((frame) => frame.length)).toEqual([
    "before exit".length,
    size,
    size,
    size,
    size,
  ]);
  expect(frames.shift()).toBe("before exit");
  expect(frames.every((frame) => /^x+$/u.test(frame))).toBe(true);
});

test("publishes the bounded prefix when an oversized frame has no terminator", async () => {
  const { result } = await executeCommand(
    (control) =>
      setImmediate(() =>
        control.output(Buffer.alloc(16 * 1024 * 1024 + 1, "x")),
      ),
    {
      environment: {
        REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: "20",
        REA_DEBUGGER_COMMAND_DEADLINE_MS: "100",
      },
    },
  );
  expect(expectResultValue(result).evidence).toMatchObject({
    normalized_result: {
      output: "x".repeat(20),
      output_truncated: true,
      completion_status: "unknown",
    },
  });
});
