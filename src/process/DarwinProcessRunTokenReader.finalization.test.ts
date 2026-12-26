import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { access } from "node:fs/promises";

import { beforeEach, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  findPackagedDarwinHelper,
  PackagedDarwinHelperError,
} from "./packagedDarwinHelper.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";

interface HelperRequest {
  readonly arguments: readonly string[];
  readonly executable?: string;
  readonly rows?: readonly unknown[];
  readonly failure?: Error;
}

const command = vi.hoisted(() => {
  const events: string[] = [];
  let helpers = new Map<
    string,
    HelperRequest & {
      gate: Promise<void>;
      release: () => void;
      finalized: Promise<void>;
      finalize: () => void;
    }
  >();
  let started: Promise<void>;
  let acknowledge: () => void;
  const startedRequests = new Set<string>();
  let failRootRemovals = 0;

  return {
    configure(requests: readonly HelperRequest[], failedRemovals = 0) {
      events.length = 0;
      startedRequests.clear();
      failRootRemovals = failedRemovals;
      started = new Promise((resolve) => {
        acknowledge = resolve;
      });
      helpers = new Map(
        requests.map((request) => {
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          let finalize!: () => void;
          const finalized = new Promise<void>((resolve) => {
            finalize = resolve;
          });
          return [
            JSON.stringify(request.arguments),
            {
              ...request,
              gate,
              release,
              finalized,
              finalize,
            },
          ];
        }),
      );
    },
    waitUntilStarted: () => started,
    release() {
      for (const helper of helpers.values()) helper.release();
    },
    releaseRequest(args: readonly string[]) {
      const key = JSON.stringify(args);
      const helper = helpers.get(key);
      if (helper === undefined)
        throw new Error(`Unexpected helper request ${key}`);
      helper.release();
      return helper.finalized;
    },
    remove(path: string) {
      if (path.includes("rea-process-token-")) {
        events.push(`remove:${path}`);
        if (failRootRemovals > 0) {
          failRootRemovals -= 1;
          throw new Error("fixture root removal failure");
        }
      }
    },
    get events() {
      return [...events];
    },
    async run(commandPath: string, args: readonly string[]) {
      if (basename(commandPath) === "fixture-swiftc" || args[0] === "swiftc") {
        const output = args[args.indexOf("-o") + 1];
        if (output === undefined) throw new Error("Missing helper output path");
        const fs = await import("node:fs/promises");
        await fs.writeFile(output, "fixture helper");
        return { stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0 };
      }
      const key = JSON.stringify(args);
      const helper = helpers.get(key);
      if (helper === undefined || startedRequests.has(key))
        throw new Error(`Unexpected helper request ${key}`);
      if (helper.executable !== undefined)
        expect(commandPath).toBe(helper.executable);
      startedRequests.add(key);
      const request = args.join(" ");
      events.push(`start:${request}`);
      if (startedRequests.size === helpers.size) acknowledge();
      try {
        await helper.gate;
        if (helper.failure !== undefined) throw helper.failure;
        const stdout = JSON.stringify({ results: helper.rows });
        return {
          stdout,
          stderr: "",
          stdoutBytes: Buffer.byteLength(stdout),
          stderrBytes: 0,
        };
      } finally {
        events.push(`finalized:${request}`);
        helper.finalize();
      }
    },
  };
});

vi.mock("./packagedDarwinHelper.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./packagedDarwinHelper.js")>()),
  findPackagedDarwinHelper: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(findPackagedDarwinHelper).mockReset();
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rm: async (...args: Parameters<typeof original.rm>) => {
      command.remove(String(args[0]));
      return original.rm(...args);
    },
  };
});

vi.mock("./ExecFileOutput.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ExecFileOutput.js")>()),
  execFileOutput: command.run,
}));

import { ProcessOwnershipInspectionCancelled } from "./ProcessInspectionCancellation.js";
import {
  createDarwinProcessRunTokenReader,
  DarwinProcessOwnershipInspectionError,
} from "./DarwinProcessRunTokenReader.js";

const createReader = () =>
  createDarwinProcessRunTokenReader({
    compiler: {
      kind: "swiftc",
      executable: join(tmpdir(), "fixture-swiftc"),
      sdkRoot: tmpdir(),
    },
    environment: {},
  });

it("checks the packaged reader again after a repair without invoking Swift", async () => {
  const unavailable = new PackagedDarwinHelperError(
    "rea-process-token-reader",
    new Error("missing execute permission"),
  );
  vi.mocked(findPackagedDarwinHelper)
    .mockImplementationOnce(() => {
      throw unavailable;
    })
    .mockImplementationOnce((path) => path);
  command.configure([]);
  const reader = closedAfterTest(
    createDarwinProcessRunTokenReader({ environment: {} }),
  );
  await expect(reader.checkPrerequisites()).rejects.toBe(unavailable);
  await reader.checkPrerequisites();
  expect(command.events).toEqual([]);
});

it("uses the packaged reader without compiling or cleaning up the package file", async () => {
  const executable = fileURLToPath(
    new URL("../../bridge/process/rea-process-token-reader", import.meta.url),
  );
  vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
  command.configure([
    {
      executable,
      arguments: ["123"],
      rows: [{ pid: 123, state: "readable", run_id: "run" }],
    },
  ]);
  const reader = createDarwinProcessRunTokenReader({ environment: {} });
  const reading = reader.read([{ pid: 123 }]);
  try {
    await awaitAcknowledgement(
      command.waitUntilStarted(),
      reading,
      "packaged helper",
    );
    command.release();
    await expect(reading).resolves.toEqual(
      new Map([[123, { state: "readable", runId: "run" }]]),
    );
    await reader.close();
    expect(command.events).toEqual(["start:123", "finalized:123"]);
  } finally {
    command.release();
    await Promise.allSettled([reading, reader.close()]);
  }
});

it.each(["Swift compiler", "macOS SDK"] as const)(
  "keeps the %s lookup failure when cancellation stops the other lookup",
  async (failedLookup) => {
    const compilerArgs = ["--find", "swiftc"];
    const sdkArgs = ["--show-sdk-path"];
    const [failedArgs, cancelledArgs] =
      failedLookup === "Swift compiler"
        ? [compilerArgs, sdkArgs]
        : [sdkArgs, compilerArgs];
    const diagnostic = `fixture ${failedLookup} lookup failed`;
    const failure = Object.assign(new Error("xcrun exited"), {
      stdout: "",
      stderr: diagnostic,
      code: 1,
    });
    const reason = { source: "caller" };
    const controller = new AbortController();
    command.configure([
      { arguments: failedArgs, failure },
      {
        arguments: cancelledArgs,
        failure: new ProcessOwnershipInspectionCancelled(reason),
      },
    ]);
    const reader = createDarwinProcessRunTokenReader({
      compiler: { kind: "xcrun", executable: "/usr/bin/xcrun" },
      environment: {},
    });
    const discovery = reader.checkPrerequisites(controller.signal);
    try {
      await awaitAcknowledgement(
        command.waitUntilStarted(),
        discovery,
        "both toolchain lookups",
      );
      await awaitAcknowledgement(
        command.releaseRequest(failedArgs),
        discovery,
        "failed lookup finalization",
      );
      controller.abort(reason);
      await command.releaseRequest(cancelledArgs);
      await expect(discovery).rejects.toBeInstanceOf(
        DarwinProcessOwnershipInspectionError,
      );
      await expect(discovery).rejects.toMatchObject({
        origin: "physical",
        cause: failure,
        capturedOutput: { stderr: diagnostic, exit_code: 1 },
        cancellation: { reason },
      });
    } finally {
      command.release();
      await Promise.allSettled([discovery, reader.close()]);
    }
  },
);

it.each(["queued", "prepared"])(
  "cancels a %s packaged read before launch during close",
  async (state) => {
    const executable = fileURLToPath(
      new URL("../../bridge/process/rea-process-token-reader", import.meta.url),
    );
    vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
    command.configure([
      {
        executable,
        arguments: ["123"],
        rows: [{ pid: 123, state: "readable", run_id: "run" }],
      },
    ]);
    command.release();
    const reader = createDarwinProcessRunTokenReader({ environment: {} });
    if (state === "prepared") await reader.prepare();
    const reading = reader.read([{ pid: 123 }]);
    const closing = reader.close();
    try {
      await expect(reading).rejects.toBeInstanceOf(
        ProcessOwnershipInspectionCancelled,
      );
      await closing;
      expect(command.events).toEqual([]);
    } finally {
      await Promise.allSettled([reading, closing, reader.close()]);
    }
  },
);

it.each(["compiler", "module cache"])(
  "honors the explicit %s selection when a packaged reader is available",
  async (selection) => {
    vi.mocked(findPackagedDarwinHelper).mockImplementation((path) => path);
    const reader =
      selection === "compiler"
        ? createReader()
        : createDarwinProcessRunTokenReader({
            environment: {},
            moduleCachePath: await createTestTempDirectory(
              "reader-module-cache-",
            ),
          });
    try {
      await expect(reader.prepare()).resolves.toContain("rea-process-token-");
      expect(findPackagedDarwinHelper).not.toHaveBeenCalled();
    } finally {
      await reader.close();
    }
  },
);

it("joins native identity observation before close and distinguishes absence from a live generation", async () => {
  command.configure([
    {
      arguments: ["--identities", "123", "124"],
      rows: [
        {
          pid: 123,
          state: "readable",
          identity: "start:456",
          lifecycle: "non-zombie",
          relation: { state: "observed", parent_pid: 1, process_group_id: 123 },
        },
        {
          pid: 124,
          state: "absent",
          identity: null,
          reason: "not-in-snapshot",
        },
      ],
    },
  ]);
  const reader = createReader();
  const processes = [{ pid: 123 }, { pid: 124 }];
  const observing = reader.identities(processes);
  let closing: Promise<void> | undefined;
  try {
    await awaitAcknowledgement(
      command.waitUntilStarted(),
      observing,
      "identity helper",
    );
    const closed = vi.fn<() => void>();
    closing = reader.close().then(closed);
    void closing.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();

    command.release();
    await expect(observing).resolves.toEqual(
      new Map<number, unknown>([
        [
          123,
          {
            state: "readable",
            identity: "start:456",
            lifecycle: { state: "observed", lifecycle: "non-zombie" },
            relation: { state: "observed", parentPid: 1, processGroupId: 123 },
          },
        ],
        [124, { state: "absent", reason: "not-in-snapshot" }],
      ]),
    );
    await closing;
    expect(command.events).toEqual([
      "start:--identities 123 124",
      "finalized:--identities 123 124",
      expect.stringMatching(/^remove:/u),
    ]);
    await expect(reader.identities(processes)).rejects.toThrow("closed");
  } finally {
    command.release();
    await Promise.allSettled([observing, closing, reader.close()]);
  }
});

it("drains mixed token read outcomes and retries only the failed root removal", async () => {
  const helperFailure = new Error("fixture helper failure");
  command.configure(
    [
      {
        arguments: ["123"],
        rows: [{ pid: 123, state: "readable", run_id: "run" }],
      },
      { arguments: ["124"], failure: helperFailure },
    ],
    1,
  );
  const reader = createReader();
  const failed = reader.read([{ pid: 124 }]);
  const successful = reader.read([{ pid: 123 }]);
  let closing: Promise<void> | undefined;
  try {
    await awaitAcknowledgement(
      command.waitUntilStarted(),
      Promise.race([failed, successful]),
      "both token helpers",
    );
    closing = reader.close();
    void closing.catch(() => undefined);
    await command.releaseRequest(["124"]);
    await expect(failed).rejects.toBe(helperFailure);
    expect(command.events).not.toContainEqual(
      expect.stringMatching(/^remove:/u),
    );

    await command.releaseRequest(["123"]);
    await expect(successful).resolves.toEqual(
      new Map([[123, { state: "readable", runId: "run" }]]),
    );
    const closeFailure = await closing.catch((cause: unknown) => cause);
    if (!(closeFailure instanceof ProviderCleanupError))
      throw new Error("Expected retained helper-root cleanup failure");
    expect(closeFailure.cleanupIncomplete).toBe(true);
    expect(closeFailure.cleanupResources).toHaveLength(1);
    const [root] = closeFailure.cleanupResources;
    if (root === undefined) throw new Error("Expected retained helper root");
    await access(root);
    expect(command.events.slice(-3)).toEqual([
      "finalized:124",
      "finalized:123",
      `remove:${root}`,
    ]);

    const before = command.events;
    await reader.close();
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(closeFailure.cleanupIncomplete).toBe(false);
    expect(command.events).toEqual([...before, `remove:${root}`]);
    await expect(reader.read([{ pid: 123 }])).rejects.toThrow("closed");
  } finally {
    command.release();
    await Promise.allSettled([failed, successful, closing, reader.close()]);
  }
});

it("keeps the packaged helper path and repair advice when launch fails after preparation", async () => {
  const executable = fileURLToPath(
    new URL("../../bridge/process/rea-process-token-reader", import.meta.url),
  );
  vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
  const failure = Object.assign(new Error("launch blocked"), { code: "EPERM" });
  command.configure([{ executable, arguments: ["123"], failure }]);
  const reader = createDarwinProcessRunTokenReader({ environment: {} });
  await reader.prepare();
  const reading = reader.read([{ pid: 123 }]);
  try {
    await awaitAcknowledgement(
      command.waitUntilStarted(),
      reading,
      "packaged launch failure",
    );
    command.release();
    const result = await reading.catch((cause: unknown) => cause);
    expect(result).toBeInstanceOf(PackagedDarwinHelperError);
    expect(result).toMatchObject({ path: executable, cause: failure });
    expect((result as Error).message).toContain("Reinstall REA");
    expect(command.events).toEqual(["start:123", "finalized:123"]);
  } finally {
    command.release();
    await Promise.allSettled([reading, reader.close()]);
  }
});
