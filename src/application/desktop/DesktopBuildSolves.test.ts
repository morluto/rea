import * as buildEnvironment from "../../desktop/BuildComputerEnvironment.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { renderSmokeTask } from "../../domain/desktop/appExport.js";
import { MEASURE_BUILD_TASK_CONTRACT } from "../../contracts/desktopBuildMeasureContract.js";
import { OwnedStagedOutput } from "../../filesystem/OwnedStagedOutput.js";
import { DesktopBuildOwnedWork } from "./DesktopBuildOwnedWork.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import * as hostFiles from "../../desktop/HostFileRead.js";
import { RegularFileCleanupFailure } from "../../filesystem/OwnedRegularFile.js";
import { RegularFileCapacityError } from "../../filesystem/readStableFileBytes.js";
import { analysisErrorProjectionSchema } from "../../domain/analysisErrorProjectionSchema.js";
import {
  SolveCancelledError,
  SolveCleanupError,
} from "../../desktop/AgentEnvSolveHelper.js";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import type { HostFileReader } from "../../ports/HostFileReader.js";
import type { ProgressReporter } from "../../ports/ProgressReporter.js";
import type { SolveReport } from "../../desktop/AgentEnvSolveHelper.js";
import {
  measureBuildTask as measureTaskWithReader,
  measureInFreshComputers,
  type MeasureRequest,
  type Solver,
} from "./DesktopBuildSolves.js";

const measureBuildTask = (
  req: MeasureRequest,
  solver: Solver,
  signal: AbortSignal,
  progress?: ProgressReporter,
  resources?: ArtifactResourceScope,
  reader: HostFileReader = hostFiles.readHostFile,
) => measureTaskWithReader(req, solver, signal, reader, progress, resources);

const bundleWith = async (...tasks: string[]) => {
  const bundle = await createTestTempDirectory("measured-");
  for (const task of tasks) {
    await mkdir(join(bundle, "tasks"), { recursive: true });
    await mkdir(join(bundle, "artifacts", `${task}-check`), {
      recursive: true,
    });
    await writeFile(join(bundle, "tasks", `${task}.json`), `["${task}"]\n`);
    await writeFile(
      join(bundle, "artifacts", `${task}-check`, "verify.py"),
      `# ${task}\n`,
    );
  }
  await writeFile(join(bundle, "README.md"), "# App\n");
  return bundle;
};

const passed: SolveReport = {
  outcome: "passed",
  instance_id: null,
  seconds: 1,
  checks: [{ id: "year", passed: true, description: "year" }],
  turns: 10,
  usd: 0.5,
  agentenv: "0.9.1431",
  error: null,
};

const counting = () => {
  const calls: string[] = [];
  const solver: Solver = async (request) => {
    calls.push(request.task);
    await new Promise((resolve) => setTimeout(resolve, 1));
    return passed;
  };
  return { calls, solver };
};

const request = (bundle: string, task: string) => ({
  bundle,
  task,
  model: "m",
  agent: "claude-code",
  budget_usd: 10,
});

describe("measureBuildTask's record of a bundle", () => {
  it("keeps a verifier size beyond the safe integer range exact", async () => {
    const bundle = await bundleWith("large");
    const verifier = join(bundle, "artifacts", "large-check", "verify.py");
    const size = 9_007_199_254_740_993n;
    const reader: HostFileReader = async (path, maximum, signal, preserve) => {
      if (path === verifier)
        throw new RegularFileCapacityError(path, maximum, size);
      return hostFiles.readHostFile(path, maximum, signal, preserve);
    };
    const { calls, solver } = counting();
    const result = await measureTaskWithReader(
      request(bundle, "large"),
      solver,
      new AbortController().signal,
      reader,
    );
    if (result.ok) throw new Error("Expected verifier capacity refusal");
    const failure = projectAnalysisError(result.error);
    expect(analysisErrorProjectionSchema.parse(failure)).toMatchObject({
      details: {
        reported_limits: { path: verifier },
        refusal: { representation: "file", required_value: "9007199254740993" },
      },
    });
    expect(failure.remediation.action).toContain("9007199254740993 file bytes");
    expect(
      projectAnalysisError(result.error, "invocation").remediation.action,
    ).toContain("Start the next REA invocation");
    expect(calls).toEqual([]);
  });

  it("measures an exported task larger than 4 MiB", async () => {
    const bundle = await bundleWith("large");
    await writeFile(
      join(bundle, "tasks", "large.json"),
      JSON.stringify(["x".repeat(4 * 1024 * 1024)]),
    );
    const { calls, solver } = counting();
    const result = await measureBuildTask(
      request(bundle, "large"),
      solver,
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("records an unknown total cost and still measures the bundle's next task", async () => {
    const bundle = await bundleWith("add-eggs", "add-bread");
    const signal = new AbortController().signal;
    const unpriced: Solver = async () => ({ ...passed, usd: null });
    const first = await measureBuildTask(
      request(bundle, "add-eggs"),
      unpriced,
      signal,
    );
    expect(first).toMatchObject({
      ok: true,
      value: { usd: null, stopped: "cost_unknown" },
    });
    const recorded = JSON.parse(
      await readFile(join(bundle, "difficulty.json"), "utf8"),
    ) as { tasks: Record<string, { usd: unknown }> };
    expect(recorded.tasks["add-eggs"]?.usd).toBeNull();

    const second = await measureBuildTask(
      request(bundle, "add-bread"),
      counting().solver,
      signal,
    );
    expect(second.ok).toBe(true);
    const readme = await readFile(join(bundle, "README.md"), "utf8");
    expect(readme).toContain("cost unknown.");
    expect(readme).toContain("$1.50 in all.");
  });

  it("keeps both records when two tasks of one bundle are measured at once", async () => {
    const bundle = await bundleWith("add-eggs", "add-bread");
    const { solver } = counting();
    const signal = new AbortController().signal;

    const results = await Promise.all([
      measureBuildTask(request(bundle, "add-eggs"), solver, signal),
      measureBuildTask(request(bundle, "add-bread"), solver, signal),
    ]);

    for (const result of results) expect(result.ok).toBe(true);
    const recorded = JSON.parse(
      await readFile(join(bundle, "difficulty.json"), "utf8"),
    ) as { tasks: Record<string, unknown> };
    expect(Object.keys(recorded.tasks).sort()).toEqual([
      "add-bread",
      "add-eggs",
    ]);
    const readme = await readFile(join(bundle, "README.md"), "utf8");
    expect(readme).toContain("`add-eggs`");
    expect(readme).toContain("`add-bread`");
  });

  it.each([
    ["not JSON", "{not json"],
    ["records it cannot read", '{"tasks": {"add-bread": {"model": 1}}}'],
  ])(
    "refuses a difficulty file holding %s before any solve, and leaves it as it was",
    async (_label, content) => {
      const bundle = await bundleWith("add-eggs");
      await writeFile(join(bundle, "difficulty.json"), content);
      const { calls, solver } = counting();

      const result = await measureBuildTask(
        request(bundle, "add-eggs"),
        solver,
        new AbortController().signal,
      );

      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error.userMessage).toContain("difficulty.json");
      expect(calls).toEqual([]);
      expect(await readFile(join(bundle, "difficulty.json"), "utf8")).toBe(
        content,
      );
      expect(await readFile(join(bundle, "README.md"), "utf8")).toBe("# App\n");
    },
  );
});

it("retains a failed staged write and retries its cleanup on build shutdown", async () => {
  const bundle = await bundleWith("add-eggs");
  const work = new DesktopBuildOwnedWork();
  const primary = new Error("publication failed");
  const cleanup = new Error("cleanup failed");
  const close = OwnedStagedOutput.prototype.close;
  let owner: OwnedStagedOutput | undefined;
  let attempts = 0;
  const publication = vi
    .spyOn(OwnedStagedOutput.prototype, "assertReadyForPublication")
    .mockRejectedValueOnce(primary);
  const release = vi
    .spyOn(OwnedStagedOutput.prototype, "close")
    .mockImplementation(async function (this: OwnedStagedOutput) {
      owner = this;
      if (++attempts === 1) throw cleanup;
      await close.call(this);
    });
  try {
    const result = await measureBuildTask(
      request(bundle, "add-eggs"),
      counting().solver,
      new AbortController().signal,
      undefined,
      work.resources,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanup?.reason).toContain("cleanup failed");
    expect(result.error.cause).toMatchObject({
      outcome: { ok: false, error: primary },
    });
    expect(result.error.partialObservation).toMatchObject({
      solves: [{}, {}, {}],
    });
    expect(await work.close()).toEqual([]);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(attempts).toBe(2);
  } finally {
    publication.mockRestore();
    release.mockRestore();
    await owner?.close();
  }
});

it("retains completed paid solves when a later helper cannot be cleaned up", async () => {
  const bundle = await bundleWith("add-eggs");
  let calls = 0;
  const solver: Solver = async () => {
    calls += 1;
    if (calls === 1) return passed;
    throw new SolveCleanupError(
      passed,
      ["process group 123"],
      { reason: "cleanup incomplete" },
      "measure_build_task",
    );
  };
  const result = await measureBuildTask(
    request(bundle, "add-eggs"),
    solver,
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected cleanup failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(projectAnalysisError(result.error)).toMatchObject({
    details: {
      partial_observation: {
        kind: "partial-task-measurement",
        solves: [{ usd: 0.5 }, { usd: 0.5 }],
      },
    },
  });
  expect(result.error.partialObservation).toMatchObject({
    kind: "partial-task-measurement",
    bundle,
    task: "add-eggs",
    solves: [
      { outcome: "passed", turns: 10, usd: 0.5 },
      { outcome: "passed", turns: 10, usd: 0.5 },
    ],
  });
});

it("returns a typed failure if difficulty preflight encounters an I/O error", async () => {
  const bundle = await bundleWith("add-eggs");
  const reader: HostFileReader = async (path, ...rest) => {
    if (path.endsWith("difficulty.json"))
      throw Object.assign(new Error("disk failure"), { code: "EIO" });
    return hostFiles.readHostFile(path, ...rest);
  };
  const { calls, solver } = counting();
  const result = await measureBuildTask(
    request(bundle, "add-eggs"),
    solver,
    new AbortController().signal,
    undefined,
    undefined,
    reader,
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected I/O failure");
  expect(result.error).toMatchObject({
    _tag: "ProviderAdapterError",
    cause: expect.objectContaining({ code: "EIO" }),
  });
  expect(calls).toEqual([]);
});

it.each([
  ["tasks/add-eggs.json", 1, false],
  ["difficulty.json", 1, false],
  ["README.md", 2, true],
] as const)(
  "retains the failed close of %s, including cancellation during finalization",
  async (suffix, occurrence, cancel) => {
    const bundle = await bundleWith("add-eggs");
    const work = new DesktopBuildOwnedWork();
    const controller = new AbortController();
    const reason = new Error("cancel during close");
    let reads = 0;
    let closes = 0;
    const reader: HostFileReader = async (path, ...rest) => {
      if (path.endsWith(suffix) && ++reads === occurrence) {
        if (cancel) controller.abort(reason);
        throw hostFiles.hostReadFailure(
          new RegularFileCleanupFailure({
            path,
            owner: {
              close: async () => {
                if (++closes === 1) throw new Error("still busy");
              },
            } as never,
            outcome: { kind: "completed", value: Buffer.from("read") },
            cleanupCause: new Error("close failed"),
            ...(cancel ? { completionCancellation: { reason } } : {}),
          }),
        );
      }
      return hostFiles.readHostFile(path, ...rest);
    };
    try {
      const result = await measureBuildTask(
        request(bundle, "add-eggs"),
        counting().solver,
        controller.signal,
        undefined,
        work.resources,
        reader,
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected cleanup failure");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain(join(bundle, suffix));
      if (cancel) {
        expect(result.error._tag).toBe("AnalysisCancelledError");
        expect(result.error.cause).toBe(reason);
        expect(result.error.partialObservation).toMatchObject({
          kind: "partial-task-measurement",
          solves: [{}, {}, {}],
        });
      }
      expect(await work.close()).toHaveLength(1);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(await work.close()).toEqual([]);
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      await work.close();
    }
  },
);

it("keeps an input read failure primary when cancellation also arrives during close", async () => {
  const bundle = await bundleWith("add-eggs");
  const work = new DesktopBuildOwnedWork();
  const controller = new AbortController();
  const reader: HostFileReader = async (path, ...rest) => {
    if (!path.endsWith("tasks/add-eggs.json"))
      return hostFiles.readHostFile(path, ...rest);
    controller.abort(new Error("cancel"));
    throw hostFiles.hostReadFailure(
      new RegularFileCleanupFailure({
        path,
        owner: { close: async () => {} } as never,
        outcome: { kind: "failed", cause: new Error("read failed") },
        cleanupCause: new Error("close failed"),
      }),
    );
  };
  try {
    const result = await measureBuildTask(
      request(bundle, "add-eggs"),
      counting().solver,
      controller.signal,
      undefined,
      work.resources,
      reader,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected failure");
    expect(result.error._tag).toBe("ProviderAdapterError");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(await work.close()).toEqual([]);
    expect(result.error.cleanupIncomplete).toBe(false);
  } finally {
    await work.close();
  }
});

it("retains a solve when cancellation arrives after the helper report", async () => {
  const bundle = await bundleWith("add-eggs");
  const reason = { stage: "final cleanup" };
  const result = await measureBuildTask(
    request(bundle, "add-eggs"),
    async () => {
      throw new SolveCancelledError(passed, "measure_build_task", reason);
    },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error).toMatchObject({
    _tag: "AnalysisCancelledError",
    cause: reason,
    partialObservation: {
      kind: "partial-task-measurement",
      solves: [{ turns: 10, usd: 0.5 }],
    },
  });
});

it("retains completed solves when the destination becomes unreadable before publication", async () => {
  const bundle = await bundleWith("add-eggs");
  let calls = 0;
  const result = await measureBuildTask(
    request(bundle, "add-eggs"),
    async () => {
      calls += 1;
      if (calls === 3)
        await writeFile(join(bundle, "difficulty.json"), "invalid");
      return passed;
    },
    new AbortController().signal,
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected refusal");
  expect(result.error.partialObservation).toMatchObject({
    kind: "partial-task-measurement",
    solves: [{ usd: 0.5 }, { usd: 0.5 }, { usd: 0.5 }],
  });
  expect(await readFile(join(bundle, "difficulty.json"), "utf8")).toBe(
    "invalid",
  );
});

it.each(["../../outside", "nested/task", "nested\\task", ".", ".."])(
  "refuses invalid selected task names before any file read or solve: %s",
  async (task) => {
    const read = vi
      .fn<HostFileReader>()
      .mockRejectedValue(new Error("invalid task must not reach filesystem"));
    const solve = vi.fn<Solver>();
    const result = await measureBuildTask(
      request("/unused-bundle", task),
      solve,
      new AbortController().signal,
      undefined,
      undefined,
      read,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError", issues: [{ path: ["task"] }] },
    });
    expect(read).not.toHaveBeenCalled();
    expect(solve).not.toHaveBeenCalled();
  },
);

it("keeps the portable smoke name selectable independently of authoring reservations", async () => {
  const bundle = await bundleWith("smoke");
  const { solver, calls } = counting();
  const result = await measureBuildTask(
    request(bundle, "smoke"),
    solver,
    new AbortController().signal,
  );
  expect(result.ok).toBe(true);
  expect(calls).toEqual(["smoke", "smoke", "smoke"]);
});

it("refuses invalid measurement identity before resolving the fresh-computer environment", async () => {
  const environment = vi
    .spyOn(buildEnvironment, "resolveBuildComputerEnvironment")
    .mockRejectedValue(
      new Error("invalid task must not resolve an environment"),
    );
  const read = vi.fn<HostFileReader>();
  const resources = new ArtifactResourceScope();
  try {
    const result = await measureInFreshComputers(
      request("/unused-bundle", "../../outside"),
      {
        environment: {},
        defaults: {},
        retainCleanup: () => undefined,
        resources,
        readHostFile: read,
      },
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError", issues: [{ path: ["task"] }] },
    });
    expect(environment).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  } finally {
    environment.mockRestore();
    await resources.close();
  }
});

it("advertises the same portable lookup names without changing their spelling", () => {
  for (const task of ["add-eggs", "123-task", "a".repeat(63), "smoke"])
    expect(
      MEASURE_BUILD_TASK_CONTRACT.inputSchema.parse(
        request("/unused-bundle", task),
      ).task,
    ).toBe(task);
  for (const task of [
    "../../outside",
    "nested/task",
    "nested\\task",
    ".",
    "..",
    "con",
    "123",
    "a".repeat(64),
  ])
    expect(
      MEASURE_BUILD_TASK_CONTRACT.inputSchema.safeParse(
        request("/unused-bundle", task),
      ).success,
    ).toBe(false);
});

it("keeps a generated deploy-only smoke task inapplicable without its measurement verifier", async () => {
  const bundle = await createTestTempDirectory("measured-smoke-");
  await mkdir(join(bundle, "tasks"));
  await mkdir(join(bundle, "artifacts", "check_app"), { recursive: true });
  await writeFile(
    join(bundle, "tasks", "smoke.json"),
    renderSmokeTask({ name: "app" }),
  );
  await writeFile(
    join(bundle, "artifacts", "check_app", "verify.py"),
    "# generated deployment check\n",
  );
  const solve = vi.fn<Solver>();
  const result = await measureBuildTask(
    request(bundle, "smoke"),
    solve,
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      userMessage: expect.stringContaining("artifacts/smoke-check/verify.py"),
    },
  });
  expect(solve).not.toHaveBeenCalled();
});
