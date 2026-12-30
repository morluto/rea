import { primaryAnalysisError } from "../domain/analysisErrorBase.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { failedInspectionDescriptor } from "../../tests/fixtures/processInspectionCleanup.js";
import { ownedOutput } from "../../tests/support/reverseEngineeringCompositionFixtures.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { createDeferred } from "../../tests/fixtures/deferred.js";
import { afterEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import * as runner from "../process/OwnedCommand.js";
import { ZwordProvider } from "./ZwordProvider.js";

const target = {
  path: "/sample",
  format: "elf",
  kind: "executable",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  sha256: "a".repeat(64),
} as const;
const provider = new ZwordProvider(process.execPath);
const sweep_id = "b".repeat(64);
const binary_id = target.sha256;
function mockEngine(
  change: Record<string, unknown> = {},
  secondPage?: () => string,
) {
  const calls: string[] = [];
  let store = "";
  vi.spyOn(runner, "runOwnedCommand").mockImplementation(
    async ({ arguments: args }) => {
      const op = args[0] ?? "";
      calls.push(op);
      if (args.includes("--store")) store = args.at(-1) ?? "";
      const offset = Number(args[args.indexOf("--offset") + 1]);
      const output: Record<string, unknown> = {
        import: { binary_id },
        "sweep-prepare": {
          binary_id,
          sweep_id,
          discovery_status: "partial",
          candidate_count: 2,
        },
        "sweep-page": {
          binary_id,
          sweep_id,
          offset,
          entries: [
            {
              candidate: {
                address: 16 + offset,
                name: offset === 0 ? "first" : "last",
              },
            },
          ],
          next_offset: offset === 0 ? 1 : null,
        },
        decompile: {
          binary_id,
          address: "0x11",
          complete_text: true,
          status: "complete",
          analysis_status: "complete",
          pseudocode: "return 3;",
          decompilation: { status: "complete", artifact_id: sweep_id },
        },
        ...change,
      };
      const stdout =
        op === "--version" ? "zword 0.2.4" : JSON.stringify(output[op]);
      if (op === "sweep-page" && offset === 1 && secondPage)
        return ownedOutput(secondPage(), "page diagnostics");
      return ownedOutput(stdout);
    },
  );
  return { calls, store: () => store };
}
afterEach(() => {
  vi.restoreAllMocks();
});
async function open() {
  const resolution = await provider.resolveAnalysisProfile(target);
  if (!resolution.ok) throw resolution.error;
  return provider.createClient(target, resolution.value.profile);
}
it("reports partial discovery, reuses the pinned inventory and removes the private store", async () => {
  const mock = mockEngine();
  const client = await open();
  try {
    const result = await client.execute("list_procedures", {});
    expect(result).toMatchObject({
      ok: true,
      value: {
        result: [
          { address: "0x10", value: "first" },
          { address: "0x11", value: "last" },
        ],
        limitations: expect.arrayContaining([
          expect.stringContaining("partial"),
        ]),
      },
    });
    expect(
      await client.execute("procedure_address", { procedure: "last" }),
    ).toMatchObject({ ok: true, value: { result: "0x11" } });
    expect(
      await client.execute("procedure_pseudo_code", { procedure: "0x0011" }),
    ).toMatchObject({
      ok: true,
      value: { result: "return 3;", provider: { id: "zword" } },
    });
    expect(mock.calls).toEqual([
      "--version",
      "import",
      "sweep-prepare",
      "sweep-page",
      "sweep-page",
      "decompile",
    ]);
    for (const [, limits] of vi.mocked(runner.runOwnedCommand).mock.calls) {
      expect(limits.diagnosticBytes).toEqual({
        stdout: 8 * 1024 * 1024,
        stderr: 8 * 1024 * 1024,
      });
    }
    expect(existsSync(mock.store())).toBe(true);
  } finally {
    await client.close();
  }
  expect(existsSync(mock.store())).toBe(false);
  expect((await client.execute("list_documents", {})).ok).toBe(false);
});
it.each([
  { import: { binary_id: "f".repeat(64) } },
  {
    "sweep-page": {
      binary_id,
      sweep_id,
      offset: 0,
      entries: [],
      next_offset: 0,
    },
  },
  { decompile: { binary_id, status: "partial", complete_text: false } },
])("rejects unverified engine output %o", async (change) => {
  mockEngine(change);
  const client = await open();
  try {
    expect(
      (await client.execute("procedure_pseudo_code", { procedure: "last" })).ok,
    ).toBe(false);
  } finally {
    await client.close();
  }
});
it("does not run an unavailable command or a cancelled lookup", async () => {
  const mock = mockEngine();
  expect(new ZwordProvider("").inspectAvailability().status).toBe(
    "unavailable",
  );
  const client = await open();
  try {
    expect(
      (
        await client.execute(
          "list_procedures",
          {},
          { signal: AbortSignal.abort() },
        )
      ).ok,
    ).toBe(false);
    expect(mock.calls).toEqual(["--version"]);
  } finally {
    await client.close();
  }
});
it("cancels queued work without releasing the active command", async () => {
  const mock = mockEngine();
  const client = await open();
  const gate = createDeferred<never>();
  const started = createDeferred<void>();
  vi.mocked(runner.runOwnedCommand).mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  const active = client.execute("list_procedures", {});
  try {
    await awaitAcknowledgement(started.promise, active, "Zword import");
    const controller = new AbortController();
    const waiting = client.execute(
      "list_procedures",
      {},
      { signal: controller.signal },
    );
    controller.abort();
    expect(await waiting).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const expired = client.execute("list_procedures", {});
    deadline.abort();
    expect(await expired).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisTimeoutError", timeoutMs: 120000 },
    });
    const retry = client.execute("list_procedures", {});
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mock.calls).toEqual(["--version"]);
    gate.reject(new Error("import failed"));
    expect((await active).ok).toBe(false);
    expect((await retry).ok).toBe(true);
  } finally {
    gate.reject(new Error("closed"));
    await client.close();
  }
});
it("retries discovery after output overflow without caching a failed inventory", async () => {
  mockEngine();
  const client = await open();
  try {
    vi.mocked(runner.runOwnedCommand).mockRejectedValueOnce(
      new runner.OwnedCommandFailure(
        "output-limit",
        "limit",
        ownedOutput("partial", "", { diagnosticTruncated: true }),
      ),
    );
    expect(await client.execute("list_procedures", {})).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        capturedOutput: { stdout: "partial" },
      },
    });
    expect((await client.execute("list_procedures", {})).ok).toBe(true);
  } finally {
    await client.close();
  }
});
it("preserves version probe timeouts and diagnostics", async () => {
  mockEngine();
  vi.mocked(runner.runOwnedCommand).mockRejectedValueOnce(
    new runner.OwnedCommandFailure(
      "timeout",
      "timeout",
      ownedOutput("", "busy"),
    ),
  );
  expect(await provider.resolveAnalysisProfile(target)).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisTimeoutError",
      timeoutMs: 30000,
      capturedOutput: { stderr: "busy" },
    },
  });
});

it("preserves typed failures from the command boundary", async () => {
  mockEngine();
  const failure = new AnalysisInputError("list_procedures", {
    userMessage: "Invalid document.",
  });
  const client = await open();
  try {
    vi.mocked(runner.runOwnedCommand).mockRejectedValueOnce(failure);
    const result = await client.execute("list_procedures", {});
    if (result.ok) throw new Error("Expected a failed import");
    expect(result.error).toBe(failure);
  } finally {
    await client.close();
  }
});

it("retains failed probe cleanup until retry and accepts a later probe", async () => {
  const local = new ZwordProvider(process.execPath);
  const file = await failedInspectionDescriptor();
  mockEngine();
  vi.mocked(runner.runOwnedCommand).mockRejectedValueOnce(
    new runner.OwnedCommandFailure("process", "probe failed", null, null, {
      preparationFailure: file.failure,
    }),
  );
  expect(await local.resolveAnalysisProfile(target)).toMatchObject({
    ok: false,
    error: { cleanupIncomplete: true },
  });
  expect(local.hasPendingOwnedResources()).toBe(true);
  expect((await local.closeOwnedResources()).ok).toBe(false);
  expect(local.hasPendingOwnedResources()).toBe(true);
  file.allow();
  expect((await local.closeOwnedResources()).ok).toBe(true);
  expect(local.hasPendingOwnedResources()).toBe(false);
  expect((await local.resolveAnalysisProfile(target)).ok).toBe(true);
});

it("keeps exit status and diagnostics on a failed import", async () => {
  mockEngine();
  const client = await open();
  try {
    vi.mocked(runner.runOwnedCommand).mockRejectedValueOnce(
      new runner.OwnedCommandFailure(
        "process",
        "failed",
        ownedOutput("", "invalid image", { exitCode: 7 }),
      ),
    );
    expect(await client.execute("list_procedures", {})).toMatchObject({
      ok: false,
      error: { capturedOutput: { exit_code: 7, stderr: "invalid image" } },
    });
  } finally {
    await client.close();
  }
});

it.each(["malformed", "identity", "cursor", "overflow", "deadline"])(
  "retains only validated pages after a %s failure and retries",
  async (kind) => {
    let retry = false;
    const deadline = new AbortController();
    const page = {
      binary_id,
      sweep_id,
      offset: 1,
      entries: [{ candidate: { address: 17, name: "last" } }],
      next_offset: null,
    };
    const mock = mockEngine({}, () => {
      if (retry) return JSON.stringify(page);
      if (kind === "malformed") return "{";
      if (kind === "identity")
        return JSON.stringify({ ...page, binary_id: "c".repeat(64) });
      if (kind === "cursor") return JSON.stringify({ ...page, next_offset: 3 });
      if (kind === "deadline") {
        deadline.abort();
        throw new runner.OwnedCommandFailure(
          "cancelled",
          "expired",
          ownedOutput("partial"),
          null,
          { cancellation: { reason: deadline.signal.reason } },
        );
      }
      throw new runner.OwnedCommandFailure(
        "output-limit",
        "limit",
        ownedOutput("partial"),
      );
    });
    const client = await open();
    try {
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
      const failed = await client.execute("list_procedures", {});
      expect(failed).toMatchObject({
        ok: false,
        error: {
          _tag:
            kind === "deadline"
              ? "AnalysisTimeoutError"
              : kind === "overflow"
                ? "AnalysisResourceConstraintError"
                : "AnalysisOutputError",
          partialObservation: {
            procedures: [{ address: "0x10", value: "first" }],
            coverage: { examined: 1, total: 2, status: "partial" },
          },
          capturedOutput:
            kind === "deadline" || kind === "overflow"
              ? { stdout: "partial" }
              : { stdout: expect.any(String), stderr: "page diagnostics" },
        },
      });
      retry = true;
      expect(
        await client.execute("procedure_address", { procedure: "last" }),
      ).toMatchObject({ ok: true, value: { result: "0x11" } });
      expect(mock.calls).toEqual([
        "--version",
        "import",
        "sweep-prepare",
        "sweep-page",
        "sweep-page",
        "sweep-page",
      ]);
    } finally {
      await client.close();
    }
  },
);

it("reports version timeouts with the original recovery and diagnostics in doctor", async () => {
  mockEngine();
  vi.mocked(runner.runOwnedCommand).mockRejectedValueOnce(
    new runner.OwnedCommandFailure(
      "timeout",
      "timeout",
      ownedOutput("", "busy"),
    ),
  );
  const inspection = await provider.inspectDoctor({});
  expect(inspection).toMatchObject({
    available: false,
    registrationEnvironment: {},
    checks: [
      {
        code: "provider_timeout",
        details: {
          probe_failure: {
            details: { captured_output: { stderr: "busy" } },
            recovery: { timeout_ms: 30000 },
          },
        },
      },
    ],
  });
  const check = inspection.checks[0]!;
  expect(check.remediation).toEqual(expect.stringContaining("Retry"));
});

it.each(["complete", "separator", "changed", "gap", "timeout", "cancelled"])(
  "resumes preparation and validates %s pseudocode pages",
  async (kind) => {
    mockEngine();
    const client = await open();
    try {
      expect((await client.execute("list_procedures", {})).ok).toBe(true);
      const page = {
        binary_id,
        address: "0x11",
        status: "complete",
        analysis_status: "partial",
        complete_text: false,
        decompilation: {
          status: "complete",
          artifact_id: sweep_id,
          line_count: 2,
        },
      };
      const controller = new AbortController();
      const run = vi.mocked(runner.runOwnedCommand);
      run
        .mockResolvedValueOnce(
          ownedOutput(JSON.stringify({ binary_id, status: "preparing" })),
        )
        .mockResolvedValueOnce(
          ownedOutput(
            JSON.stringify({
              ...page,
              pseudocode: kind === "complete" ? "a\n" : "a",
              next_offset: 1,
            }),
          ),
        )
        .mockImplementationOnce(async () => {
          if (kind === "cancelled") {
            controller.abort();
            throw new runner.OwnedCommandFailure(
              "cancelled",
              "cancelled",
              ownedOutput("unfinished"),
              null,
              { cancellation: { reason: controller.signal.reason } },
            );
          }
          if (kind === "timeout")
            throw new runner.OwnedCommandFailure(
              "timeout",
              "timeout",
              ownedOutput("unfinished"),
            );
          return ownedOutput(
            JSON.stringify({
              ...page,
              offset: kind === "gap" ? 2 : 1,
              pseudocode: " b\n",
              decompilation: {
                ...page.decompilation,
                artifact_id: kind === "changed" ? binary_id : sweep_id,
              },
            }),
          );
        });
      const result = await client.execute(
        "procedure_pseudo_code",
        {
          procedure: "last",
        },
        { signal: controller.signal },
      );
      expect(result).toMatchObject(
        kind === "complete" || kind === "separator"
          ? {
              ok: true,
              value: {
                result: "a\n b\n",
                limitations: expect.arrayContaining([
                  expect.stringContaining("partial analysis"),
                ]),
              },
            }
          : {
              ok: false,
              error: {
                _tag:
                  kind === "cancelled"
                    ? "AnalysisCancelledError"
                    : kind === "timeout"
                      ? "AnalysisTimeoutError"
                      : "AnalysisOutputError",
                partialObservation: {
                  binary_id,
                  address: "0x11",
                  artifact_id: sweep_id,
                  pseudocode: "a\n",
                  complete_text: false,
                  coverage: { status: "partial", examined: 1, total: 2 },
                },
              },
            },
      );
      expect(run.mock.calls.at(-1)?.[0].arguments).toContain("1");
    } finally {
      await client.close();
    }
  },
);

it("bounds cumulative inventory bytes across individually valid pages", async () => {
  const name = "x".repeat(4 * 1024 * 1024);
  const page = (offset: number) => ({
    binary_id,
    sweep_id,
    offset,
    entries: [{ candidate: { address: 16 + offset, name } }],
    next_offset: offset === 0 ? 1 : null,
  });
  mockEngine({ "sweep-page": page(0) }, () => JSON.stringify(page(1)));
  const client = await open();
  try {
    expect(await client.execute("list_procedures", {})).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        partialObservation: { coverage: { examined: 1 } },
      },
    });
  } finally {
    await client.close();
  }
});

it("rejects a replaced executable before using the previous profile", async () => {
  const root = await createTestTempDirectory("rea-zword-replaced-");
  const command = join(root, "zword");
  await writeFile(command, "original", { mode: 0o700 });
  const mock = mockEngine();
  const local = new ZwordProvider(command);
  const resolution = await local.resolveAnalysisProfile(target);
  if (!resolution.ok) throw resolution.error;
  const client = local.createClient(target, resolution.value.profile);
  try {
    await writeFile(command, "replacement");
    expect(await client.execute("list_procedures", {})).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        reason: "Zword executable changed.",
      },
    });
    expect(mock.calls).toEqual(["--version"]);
  } finally {
    await client.close();
  }
});

it.each(["deadline", "caller"])(
  "keeps the %s cause through cleanup failure and retry",
  async (kind) => {
    const file = await failedInspectionDescriptor();
    const deadline = new AbortController();
    const caller = new AbortController();
    mockEngine();
    const client = await open();
    try {
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
      vi.mocked(runner.runOwnedCommand).mockImplementationOnce(async () => {
        const controller = kind === "deadline" ? deadline : caller;
        controller.abort();
        throw new runner.OwnedCommandFailure(
          "cancelled",
          "interrupted",
          ownedOutput("partial"),
          null,
          {
            cancellation: { reason: controller.signal.reason },
            preparationFailure: file.failure,
          },
        );
      });
      const result = await client.execute(
        "list_procedures",
        {},
        { signal: caller.signal },
      );
      if (result.ok) throw new Error("Expected interruption");
      expect(result.error.cleanupIncomplete).toBe(true);
      const expected =
        kind === "deadline"
          ? { _tag: "AnalysisTimeoutError", timeoutMs: 120000 }
          : { _tag: "AnalysisCancelledError" };
      expect(primaryAnalysisError(result.error)).toMatchObject(expected);
      file.allow();
      expect((await client.execute("list_procedures", {})).ok).toBe(true);
      expect(primaryAnalysisError(result.error)).toMatchObject(expected);
    } finally {
      file.allow();
      await client.close();
    }
  },
);

it.each([1, 2, 100])(
  "checks complete text against %i declared lines",
  async (line_count) => {
    mockEngine({
      decompile: {
        binary_id,
        address: "0x11",
        status: "complete",
        analysis_status: "complete",
        complete_text: true,
        pseudocode: "// note\nreturn 3;\n",
        decompilation: {
          status: "complete",
          artifact_id: sweep_id,
          line_count,
        },
      },
    });
    const client = await open();
    try {
      const result = await client.execute("procedure_pseudo_code", {
        procedure: "last",
      });
      expect(result).toMatchObject(
        line_count === 2
          ? { ok: true }
          : {
              ok: false,
              error: {
                _tag: "AnalysisOutputError",
                capturedOutput: {
                  stdout: expect.stringContaining("line_count"),
                },
              },
            },
      );
    } finally {
      await client.close();
    }
  },
);

it("preserves the selector and distinguishes missing and ambiguous procedures", async () => {
  mockEngine({}, () =>
    JSON.stringify({
      binary_id,
      sweep_id,
      offset: 1,
      entries: [{ candidate: { address: 17, name: "first" } }],
      next_offset: null,
    }),
  );
  const client = await open();
  try {
    for (const procedure of ["missing", "first"]) {
      const result = await client.execute("procedure_address", { procedure });
      expect(result).toMatchObject({
        ok: false,
        error: {
          issues: [{ observed: { procedure } }],
          userMessage: expect.stringContaining(
            procedure === "missing" ? "No discovered" : "Multiple",
          ),
          ambiguousSelector:
            procedure === "missing"
              ? undefined
              : { field: ["procedure"], candidates: ["0x10", "0x11"] },
        },
      });
    }
    expect(
      await client.execute("procedure_address", { procedure: "0x11" }),
    ).toMatchObject({ ok: true, value: { result: "0x11" } });
  } finally {
    await client.close();
  }
});

it("counts inserted line separators in the byte limit and keeps only accepted pages", async () => {
  mockEngine();
  const client = await open();
  try {
    expect((await client.execute("list_procedures", {})).ok).toBe(true);
    const page = {
      binary_id,
      address: "0x11",
      status: "complete",
      analysis_status: "complete",
      complete_text: false,
      decompilation: {
        status: "complete",
        artifact_id: sweep_id,
        line_count: 3,
      },
    };
    const block = "b".repeat(4 * 1024 * 1024 - 1);
    const run = vi.mocked(runner.runOwnedCommand);
    for (const [offset, pseudocode] of ["ab", block, block].entries()) {
      run.mockResolvedValueOnce(
        ownedOutput(
          JSON.stringify({
            ...page,
            offset,
            pseudocode,
            next_offset: offset < 2 ? offset + 1 : null,
          }),
        ),
      );
    }
    const result = await client.execute("procedure_pseudo_code", {
      procedure: "last",
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        partialObservation: {
          coverage: { status: "partial", examined: 2, total: 3 },
          pseudocode: "ab\n" + block + "\n",
        },
      },
    });
  } finally {
    await client.close();
  }
});
