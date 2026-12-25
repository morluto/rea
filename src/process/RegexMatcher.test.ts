import { getEventListeners } from "node:events";
import { AnalysisSettings } from "../application/AnalysisSettings.js";
import { parseConfig } from "../config/parseConfig.js";
import { runtimeAnalysisConfig } from "../config/runtimeAnalysisSettings.js";
import { expect, it, vi } from "vitest";

import {
  DEFAULT_REGEX_MATCHING_DEADLINE,
  regexMatchingDeadlineRecovery,
} from "../config/regexMatchingDeadline.js";
import {
  regexWorkerHeapRequestContinuingRecovery,
  regexWorkerHeapRequestRecovery,
  DEFAULT_REGEX_WORKER_HEAP_REQUEST,
} from "../config/regexWorkerHeapRequest.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  invalidRegexPatternError,
  matchRegexValues,
  execArgvFromCommandLine,
  readLaunchExecArgv,
  readLaunchNodeOptions,
  regexMatchingLimitation,
  regexWorkerHeapError,
  resolveLaunchRegexWorkerHeap,
  resolveRegexWorkerHeap,
  type RegexWorkerHeapLimit,
} from "./RegexMatcher.js";

const effective = (mib: number, overridden: boolean): RegexWorkerHeapLimit => ({
  kind: "effective",
  mib,
  overridden,
});

it.each([
  {
    name: "uses the 128 MiB request when no flag is set",
    execArgv: [],
    nodeOptions: undefined,
    heap: effective(128, false),
  },
  {
    name: "lets a smaller execArgv flag override the request",
    execArgv: ["--max-old-space-size=64"],
    nodeOptions: undefined,
    heap: effective(64, true),
  },
  {
    name: "lets a larger execArgv flag override the request",
    execArgv: ["--require", "./preload.js", "--max_old_space_size=256"],
    nodeOptions: undefined,
    heap: effective(256, true),
  },
  {
    name: "reads a positive NODE_OPTIONS flag that is absent from execArgv",
    execArgv: [],
    nodeOptions: "--no-warnings --max-old-space-size=192",
    heap: effective(192, true),
  },
  {
    name: "lets the last execArgv flag win over NODE_OPTIONS",
    execArgv: ["--max-old-space-size=256"],
    nodeOptions: "--max-old-space-size=96",
    heap: effective(256, true),
  },
  {
    name: "treats a final zero flag as leaving the 128 MiB request in effect",
    execArgv: ["--max-old-space-size=0"],
    nodeOptions: "--max-old-space-size=256",
    heap: effective(128, false),
  },
  {
    name: "accepts quoted NODE_OPTIONS and a leading plus or zeros",
    execArgv: [],
    nodeOptions: '"--max-old-space-size=+0144"',
    heap: effective(144, true),
  },
  {
    name: "uses the last positive flag",
    execArgv: ["--max-old-space-size=256", "--max-old-space-size=96"],
    nodeOptions: undefined,
    heap: effective(96, true),
  },
  {
    name: "leaves the effective heap unknown for an unparsed flag",
    execArgv: ["--max-old-space-size=256.5"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "keeps a later positive flag after an unparsed one",
    execArgv: ["--max-old-space-size=256.5", "--max-old-space-size=80"],
    nodeOptions: undefined,
    heap: effective(80, true),
  },
  {
    name: "leaves an untokenizable NODE_OPTIONS value unknown until execArgv decides",
    execArgv: [],
    nodeOptions: '"--max-old-space-size=256',
    heap: { kind: "unknown" } as const,
  },
  {
    name: "lets execArgv decide when NODE_OPTIONS cannot be tokenized",
    execArgv: ["--max-old-space-size=80"],
    nodeOptions: '"--max-old-space-size=256',
    heap: effective(80, true),
  },
  {
    name: "lets a NODE_OPTIONS percentage win over an execArgv absolute flag",
    execArgv: ["--max-old-space-size=64"],
    nodeOptions: "--max-old-space-size-percentage=50",
    heap: { kind: "unknown" } as const,
  },
  {
    name: "lets an execArgv percentage win over a NODE_OPTIONS absolute flag",
    execArgv: ["--max-old-space-size-percentage=50"],
    nodeOptions: "--max-old-space-size=64",
    heap: { kind: "unknown" } as const,
  },
  {
    name: "recognizes an underscore percentage flag",
    execArgv: ["--max_old_space_size_percentage=50"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "recognizes a percentage flag split from its value",
    execArgv: [
      "--max-old-space-size=64",
      "--max-old-space-size-percentage",
      "50",
    ],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "does not let a later absolute flag replace an invalid percentage",
    execArgv: ["--max-old-space-size-percentage=0", "--max-old-space-size=64"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "leaves a fractional percentage unestablished",
    execArgv: ["--max-old-space-size-percentage=50.5"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "does not treat a final zero absolute flag as 128 MiB after a percentage",
    execArgv: ["--max-old-space-size-percentage=50", "--max-old-space-size=0"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "recognizes an env-file flag split from its path",
    execArgv: ["--env-file", "rea.env"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "lets a later absolute flag win when an inherited NODE_OPTIONS blocks the env file",
    execArgv: ["--max-old-space-size=32", "--env-file-if-exists=rea.env"],
    nodeOptions: "--max-old-space-size=64",
    heap: effective(32, true),
  },
  {
    name: "keeps the 128 MiB request when an empty NODE_OPTIONS blocks the env file",
    execArgv: ["--env-file=rea.env"],
    nodeOptions: "",
    heap: effective(128, false),
  },
  {
    name: "does not let a recovered NODE_OPTIONS hide a config-file heap option",
    execArgv: ["--experimental-default-config-file"],
    nodeOptions: "--max-old-space-size=64",
    heap: { kind: "unknown" } as const,
  },
  {
    name: "leaves a config-file flag in recovered NODE_OPTIONS unestablished",
    execArgv: ["--max-old-space-size=256"],
    nodeOptions: "--experimental-config-file=node.config.json",
    heap: { kind: "unknown" } as const,
  },
  {
    name: "recognizes an underscore --max-heap-size",
    execArgv: ["--max_heap_size=+064"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "does not let a later --max-heap-size hide an old-space flag",
    execArgv: ["--max-old-space-size=64"],
    nodeOptions: "--max_heap_size=256",
    heap: { kind: "unknown" } as const,
  },
  {
    name: "lets a final zero --max-heap-size clear the total-heap cap",
    execArgv: ["--max-heap-size=64", "--max-heap-size=0"],
    nodeOptions: undefined,
    heap: effective(128, false),
  },
  {
    name: "keeps an old-space flag when a final --max-heap-size is zero",
    execArgv: ["--max-old-space-size=256", "--max-heap-size="],
    nodeOptions: undefined,
    heap: effective(256, true),
  },
  {
    name: "leaves an unparsed --max-heap-size unestablished",
    execArgv: ["--max-heap-size=64.5", "--max-old-space-size=80"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
  {
    name: "does not let a later zero clear an unparsed --max-heap-size",
    execArgv: ["--max-heap-size=64.5", "--max-heap-size=0"],
    nodeOptions: undefined,
    heap: { kind: "unknown" } as const,
  },
] as const)(
  "resolveRegexWorkerHeap $name",
  ({ execArgv, nodeOptions, heap }) => {
    expect(resolveRegexWorkerHeap(execArgv, nodeOptions)).toEqual(heap);
  },
);

it("leaves launch flags unrecoverable on platforms without /proc/self", () => {
  for (const platform of ["darwin", "win32"] as const) {
    expect(readLaunchNodeOptions(platform)).toEqual({ kind: "unrecoverable" });
    expect(readLaunchExecArgv(platform)).toEqual({ kind: "unrecoverable" });
  }
});

it("does not treat a rewritten NODE_OPTIONS value as the launch heap", () => {
  const previous = process.env.NODE_OPTIONS;
  const rewritten = "--max-old-space-size=61-rewritten";
  process.env.NODE_OPTIONS = rewritten;
  try {
    const launch = readLaunchNodeOptions(process.platform);
    if (process.platform === "linux") {
      expect(launch.kind).toBe("recovered");
      if (launch.kind === "recovered")
        expect(launch.value ?? "").not.toContain("61-rewritten");
    } else {
      expect(launch).toEqual({ kind: "unrecoverable" });
    }
    expect(
      resolveLaunchRegexWorkerHeap(
        { kind: "recovered", value: ["--max-old-space-size=256"] },
        { kind: "unrecoverable" },
      ),
    ).toEqual({ kind: "unknown" });
    expect(
      resolveLaunchRegexWorkerHeap(
        { kind: "recovered", value: [] },
        { kind: "recovered", value: "--max_heap_size=64" },
      ),
    ).toEqual({ kind: "unknown" });
    expect(
      resolveLaunchRegexWorkerHeap(
        { kind: "unrecoverable" },
        { kind: "recovered", value: "--max-old-space-size=64" },
      ),
    ).toEqual({ kind: "unknown" });
    if (launch.kind === "recovered") {
      expect(launch.value).not.toBe(rewritten);
      expect(
        resolveLaunchRegexWorkerHeap(
          { kind: "recovered", value: ["--max-old-space-size=32"] },
          launch,
        ),
      ).toEqual(
        resolveRegexWorkerHeap(["--max-old-space-size=32"], launch.value),
      );
    }
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});

const commandLine = (...tokens: readonly string[]): Buffer =>
  Buffer.from(`${tokens.join("\0")}\0`);

it("recovers launch exec argv from the command line, not process.execArgv", () => {
  expect(
    execArgvFromCommandLine(
      commandLine(
        "node",
        "--max-old-space-size=64",
        "script.js",
        "--max-old-space-size=256",
      ),
    ),
  ).toEqual({ kind: "recovered", value: ["--max-old-space-size=64"] });
  expect(
    resolveLaunchRegexWorkerHeap(
      execArgvFromCommandLine(
        commandLine("node", "--max-old-space-size=64", "script.js"),
      ),
      { kind: "recovered", value: undefined },
    ),
  ).toEqual({ kind: "effective", mib: 64, overridden: true });
  expect(resolveRegexWorkerHeap([], undefined)).toEqual({
    kind: "effective",
    mib: 128,
    overridden: false,
  });
  expect(
    execArgvFromCommandLine(
      commandLine(
        "node",
        "--require",
        "preload.cjs",
        "--max_old_space_size=64",
        "script.js",
      ),
    ),
  ).toEqual({
    kind: "recovered",
    value: ["--require", "preload.cjs", "--max_old_space_size=64"],
  });
  expect(
    execArgvFromCommandLine(
      commandLine("node", "-e", "code", "--max-old-space-size=80"),
    ),
  ).toEqual({
    kind: "recovered",
    value: ["-e", "code", "--max-old-space-size=80"],
  });
  expect(
    execArgvFromCommandLine(
      commandLine("node", "--", "--max-old-space-size=64", "script.js"),
    ),
  ).toEqual({ kind: "recovered", value: [] });
  expect(
    execArgvFromCommandLine(
      commandLine("node", "--not-a-real-node-option", "script.js"),
    ),
  ).toEqual({ kind: "unrecoverable" });
  expect(execArgvFromCommandLine(Buffer.alloc(0))).toEqual({
    kind: "unrecoverable",
  });
  expect(execArgvFromCommandLine(Buffer.from([0xff, 0]))).toEqual({
    kind: "unrecoverable",
  });
  expect(execArgvFromCommandLine(commandLine("rea"))).toEqual({
    kind: "unrecoverable",
  });
  expect(
    execArgvFromCommandLine(
      Buffer.concat([Buffer.from("rea\0"), Buffer.alloc(32)]),
    ),
  ).toEqual({ kind: "unrecoverable" });
  expect(
    resolveLaunchRegexWorkerHeap(
      execArgvFromCommandLine(
        Buffer.concat([Buffer.from("rea\0"), Buffer.alloc(32)]),
      ),
      { kind: "recovered", value: undefined },
    ),
  ).toEqual({ kind: "unknown" });
  expect(execArgvFromCommandLine(commandLine("node", "script.js"))).toEqual({
    kind: "recovered",
    value: [],
  });
  const before = readLaunchExecArgv(process.platform);
  const snapshot = [...process.execArgv];
  process.execArgv.length = 0;
  try {
    expect(process.execArgv).toEqual([]);
    expect(readLaunchExecArgv(process.platform)).toEqual(before);
    if (before.kind === "recovered") expect(before.value).toEqual(snapshot);
    else expect(before).toEqual({ kind: "unrecoverable" });
  } finally {
    process.execArgv.push(...snapshot);
  }
});

it("describes the effective heap and the configurable matching deadline", () => {
  for (const heap of [
    effective(128, false),
    effective(256, true),
    { kind: "unknown" } as const,
  ]) {
    const limitation = regexMatchingLimitation(heap);
    for (const fact of [
      "5000 ms",
      "128 MiB",
      "source default",
      "regex.matching_deadline_ms",
      "regex.worker_heap_request_mib",
      "REA_REGEX_MATCHING_DEADLINE_MS",
      "REA_REGEX_WORKER_HEAP_REQUEST_MIB",
      "update_analysis_settings",
    ])
      expect(limitation).toContain(fact);
    expect(limitation).not.toContain(
      regexMatchingDeadlineRecovery(DEFAULT_REGEX_MATCHING_DEADLINE),
    );
    expect(limitation).not.toContain(
      regexWorkerHeapRequestRecovery(DEFAULT_REGEX_WORKER_HEAP_REQUEST),
    );
    expect(limitation.length).toBeLessThan(700);
    if (heap.kind === "effective")
      expect(limitation).toContain(`${String(heap.mib)} MiB`);
    const projected = projectAnalysisError(
      regexWorkerHeapError("search_procedures", new Error("heap"), heap),
    );
    if (heap.kind === "effective" && !heap.overridden)
      expect(projected.details?.limit).toMatchObject({
        setting: "regex.worker_heap_request_mib",
        effective_value: 128,
        source: "default",
      });
    else expect(projected.details?.limit).toBeUndefined();
    expect(projected.remediation.action).toContain("--max-old-space-size");
    expect(projected.remediation.action).toContain(
      "--max-old-space-size-percentage",
    );
    if (heap.kind === "unknown") {
      expect(projected.remediation.action).toContain(
        "--experimental-config-file",
      );
      expect(projected.remediation.action).toContain("--max-heap-size");
      expect(projected.remediation.action).toContain(
        "--experimental-default-config-file",
      );
      expect(projected.details?.reported_limits).toEqual({
        requested_worker_heap_mib: 128,
        requested_worker_heap_source: "default",
      });
    } else {
      expect(projected.details).toMatchObject({
        reported_limits: {
          worker_heap_mib: heap.mib,
          requested_worker_heap_mib: 128,
          requested_worker_heap_source: "default",
        },
      });
    }
  }
});

it("keeps a selected heap request unless a positive Node flag overrides it", () => {
  const request = { heapMiB: 256, source: "setting" as const };
  expect(resolveRegexWorkerHeap([], undefined, request)).toEqual(
    effective(256, false),
  );
  expect(
    resolveRegexWorkerHeap(["--max-old-space-size=64"], undefined, request),
  ).toEqual(effective(64, true));
  const selected = regexMatchingLimitation(
    effective(256, false),
    DEFAULT_REGEX_MATCHING_DEADLINE,
    request,
  );
  for (const fact of ["256 MiB", "source setting"])
    expect(selected).toContain(fact);
  expect(selected).not.toContain("--max-old-space-size");
  const overridden = regexMatchingLimitation(
    effective(64, true),
    DEFAULT_REGEX_MATCHING_DEADLINE,
    request,
  );
  for (const fact of [
    "64 MiB",
    "256 MiB",
    "source setting",
    "--max-old-space-size",
  ])
    expect(overridden).toContain(fact);
  const projected = projectAnalysisError(
    regexWorkerHeapError(
      "search_procedures",
      new Error("heap"),
      effective(64, true),
      request,
    ),
  );
  expect(projected.details).toMatchObject({
    reported_limits: {
      worker_heap_mib: 64,
      requested_worker_heap_mib: 256,
      requested_worker_heap_source: "setting",
    },
  });
  expect(projected.remediation.action).toContain(
    regexWorkerHeapRequestContinuingRecovery(request),
  );
  expect(projected.details?.limit).toBeUndefined();
});

it.each([
  ["regex.matching_deadline_ms", "REA_REGEX_MATCHING_DEADLINE_MS", 3000],
  ["regex.worker_heap_request_mib", "REA_REGEX_WORKER_HEAP_REQUEST_MIB", 128],
] as const)(
  "preserves pre-aborted cancellation before invalid %s and rejects the invalid seed until overridden",
  async (setting, environmentName, value) => {
    const environment = { [environmentName]: "invalid" };
    const parsed = parseConfig(environment);
    if (!parsed.ok) throw parsed.error;
    const settings = new AnalysisSettings(environment);
    const config = runtimeAnalysisConfig(parsed.value, settings.read);
    const input = {
      operation: "search_strings",
      pattern: "x",
      caseSensitive: true,
      values: ["x"],
      deadline: config.regexMatchingDeadline,
      heapRequest: config.regexWorkerHeapRequest,
    };
    const controller = new AbortController();
    const reason = { stopped: true };
    controller.abort(reason);
    const cancelled = await settings.run(() =>
      matchRegexValues({ ...input, signal: controller.signal }),
    );
    expect(cancelled).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    if (!cancelled.ok) expect(cancelled.error.cause).toBe(reason);
    const rejected = await settings.run(() => matchRegexValues(input));
    expect(rejected).toMatchObject({
      ok: false,
      error: {
        _tag: "ConfigurationError",
        settings: [expect.objectContaining({ setting: environmentName })],
      },
    });
    expect(
      settings.update({ changes: [{ setting, action: "set", value }] }).ok,
    ).toBe(true);
    expect(await settings.run(() => matchRegexValues(input))).toEqual({
      ok: true,
      value: [0],
    });
    expect(
      settings.update({ changes: [{ setting, action: "reset" }] }).ok,
    ).toBe(true);
    expect(await settings.run(() => matchRegexValues(input))).toMatchObject({
      ok: false,
      error: { _tag: "ConfigurationError" },
    });
  },
);

it("returns the structured deadline when a real worker pattern does not finish, then matches again", async () => {
  const first = await matchRegexValues({
    operation: "search_strings",
    pattern: "storage",
    caseSensitive: true,
    values: ["storage/read", "other"],
  });
  expect(first).toEqual({ ok: true, value: [0] });
  const stuck = await matchRegexValues({
    operation: "search_strings",
    pattern: "^(a+)+$",
    caseSensitive: true,
    values: [`${"a".repeat(40)}b`],
    deadline: { deadlineMs: 50, source: "runtime" },
  });
  if (stuck.ok) throw new Error("expected the real worker to hit its deadline");
  expect(projectAnalysisError(stuck.error)).toMatchObject({
    code: "resource_constraint",
    details: {
      operation: "search_strings",
      resource: "cpu",
      reported_limits: {
        matching_deadline_ms: 50,
        matching_deadline_source: "runtime",
      },
      limit: {
        setting: "regex.matching_deadline_ms",
        effective_value: 50,
        source: "runtime",
        unit: "ms",
      },
    },
  });
  const after = await matchRegexValues({
    operation: "search_strings",
    pattern: "storage",
    caseSensitive: true,
    values: ["storage/read"],
  });
  expect(after).toEqual({ ok: true, value: [0] });
});

it("validates patterns even when the worker has no candidate values", async () => {
  const invalid = await matchRegexValues({
    operation: "search_procedures",
    pattern: "[",
    caseSensitive: false,
    values: [],
  });
  expect(invalid).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError", operation: "search_procedures" },
  });
  const empty = await matchRegexValues({
    operation: "search_procedures",
    pattern: "^main$",
    caseSensitive: false,
    values: [],
  });
  expect(empty).toEqual({ ok: true, value: [] });
});

it("preserves Unicode case folding, astral and lone surrogates, and empty values", async () => {
  expect(
    await matchRegexValues({
      operation: "search_strings",
      pattern: "^(?:$|\\u{1F600}_|δ|[\\uD800])",
      caseSensitive: false,
      values: [
        "",
        "delta",
        "Δelta",
        "😀_emoji",
        "\uD800",
        "middle",
        "",
        "😀_end",
        "δίκη",
      ],
    }),
  ).toEqual({ ok: true, value: [0, 2, 3, 4, 6, 7, 8] });
});

it("matches across mixed ASCII, Unicode, and oversized single-item chunk boundaries", async () => {
  const hugeString = `${"a".repeat(300_000)}NEEDLE_${"b".repeat(100)}`;
  const values = Array.from({ length: 5_000 }, (_, i) => `item_${i}`);
  values[12] = "Δ_chunk0";
  values[4095] = "edge_chunk0_NEEDLE";
  values[4096] = "start_chunk1_ascii";
  values[4500] = hugeString;
  values[4501] = "😀_post_huge_NEEDLE";
  values[4999] = "\uD800_tail_NEEDLE";

  expect(
    await matchRegexValues({
      operation: "search_strings",
      pattern: "NEEDLE|Δ_chunk0",
      caseSensitive: true,
      values,
    }),
  ).toEqual({ ok: true, value: [12, 4095, 4500, 4501, 4999] });

  const allEmpty = Array.from({ length: 4_200 }, () => "");
  expect(
    await matchRegexValues({
      operation: "search_strings",
      pattern: "^$",
      caseSensitive: true,
      values: allEmpty,
    }),
  ).toEqual({
    ok: true,
    value: Array.from({ length: 4_200 }, (_, i) => i),
  });
});

it("defaults invalidRegexPatternError issue path to pattern and accepts a custom path", () => {
  const defaultIssue = invalidRegexPatternError(
    "search_strings",
    "Unterminated character class",
  );
  expect(defaultIssue.issues).toEqual([
    {
      path: ["pattern"],
      reason: "invalid_format",
      message: "Unterminated character class",
    },
  ]);

  const customIssue = invalidRegexPatternError(
    "search_instructions",
    "Unclosed character class at index 0",
    { path: ["mnemonic"] },
  );
  expect(customIssue.issues).toEqual([
    {
      path: ["mnemonic"],
      reason: "invalid_format",
      message: "Unclosed character class at index 0",
    },
  ]);
});

it("disposes queued regex worker abort listeners on cancellation and on worker grant", async () => {
  const realAny = AbortSignal.any.bind(AbortSignal);
  let cancelledQueueSignal: AbortSignal | undefined;
  let grantedQueueSignal: AbortSignal | undefined;
  const anySpy = vi.spyOn(AbortSignal, "any").mockImplementation((signals) => {
    const composite = realAny(signals);
    if (cancelledQueueSignal === undefined) cancelledQueueSignal = composite;
    else if (grantedQueueSignal === undefined) grantedQueueSignal = composite;
    return composite;
  });
  const activeRuns = Array.from({ length: 4 }, () =>
    matchRegexValues({
      operation: "search_strings",
      pattern: "^(a+)+$",
      caseSensitive: true,
      values: [`${"a".repeat(40)}b`],
      deadline: { deadlineMs: 400, source: "runtime" },
    }).then(() => "active-settled" as const),
  );
  const cancelController = new AbortController();
  const grantController = new AbortController();
  const reason = { caller: "cancelled while queued" };
  const queuedRuns: Promise<unknown>[] = [];
  try {
    const queuedCancelled = matchRegexValues({
      operation: "search_strings",
      pattern: "storage",
      caseSensitive: true,
      values: ["storage/read"],
      signal: cancelController.signal,
    });
    queuedRuns.push(queuedCancelled);
    const queuedGranted = matchRegexValues({
      operation: "search_strings",
      pattern: "storage",
      caseSensitive: true,
      values: ["storage/read"],
      signal: grantController.signal,
    });
    queuedRuns.push(queuedGranted);
    anySpy.mockRestore();
    expect(cancelledQueueSignal).toBeDefined();
    expect(grantedQueueSignal).toBeDefined();
    expect(getEventListeners(cancelledQueueSignal!, "abort")).toHaveLength(1);
    expect(getEventListeners(grantedQueueSignal!, "abort")).toHaveLength(1);

    cancelController.abort(reason);
    const settled = await Promise.race([queuedCancelled, ...activeRuns]);
    expect(settled).not.toBe("active-settled");
    const cancelResult = await queuedCancelled;
    expect(cancelResult.ok).toBe(false);
    if (!cancelResult.ok) {
      expect(cancelResult.error).toBeInstanceOf(AnalysisCancelledError);
      expect(cancelResult.error.cause).toBe(reason);
    }
    expect(getEventListeners(cancelledQueueSignal!, "abort")).toEqual([]);

    const grantResult = await queuedGranted;
    expect(grantResult).toEqual({ ok: true, value: [0] });
    expect(getEventListeners(grantedQueueSignal!, "abort")).toEqual([]);
  } finally {
    anySpy.mockRestore();
    cancelController.abort(reason);
    grantController.abort();
    await Promise.allSettled([...activeRuns, ...queuedRuns]);
  }
});
