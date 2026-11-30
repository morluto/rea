import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it as test, onTestFinished, vi } from "vitest";

import { Deadline } from "../../../../src/domain/deadline.js";
import { parseKunaFunctionFlow } from "../../../../src/kuna/KunaFlowFiles.js";
import { KunaQueryWork } from "../../../../src/kuna/KunaQueryWork.js";
import { KunaRunSlots } from "../../../../src/kuna/KunaRunSlots.js";
import { KunaTargetCommands } from "../../../../src/kuna/KunaTargetCommands.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import {
  fakeKunaCalls,
  writeFakeKuna,
  type FakeKunaBehavior,
} from "./fakeKuna.js";
import { inspectKunaInstallationOwned } from "./kunaResourceScope.js";
import {
  awaitKunaCommand,
  unprovenCleanupLauncher,
} from "./kunaSessionFixture.js";

const input = "/private/input";
const entry = { address: "0x1000", size: 8 };
const instruction = (address: number, size: number) => ({
  address,
  address_hex: `0x${address.toString(16)}`,
  size,
});
const edge = (kind: string, target: number | null) => ({
  kind,
  target,
  target_hex: target === null ? null : `0x${target.toString(16)}`,
});
const flow = () => ({
  binary: input,
  kind: "flow",
  start: 4096,
  start_hex: "0x1000",
  range_end: 4104,
  range_end_hex: "0x1008",
  target: { name: "fixture", address: 4096, address_hex: "0x1000" },
  complete: true,
  instruction_count: 2,
  notes: [] as string[],
  issues: [] as Record<string, unknown>[],
  blocks: [
    {
      start: 4096,
      start_hex: "0x1000",
      successors: [edge("branch", 4100), edge("fallthrough", 4100)],
      instructions: [instruction(4096, 4)],
    },
    {
      start: 4100,
      start_hex: "0x1004",
      successors: [],
      instructions: [instruction(4100, 4)],
    },
  ],
});

test("retains both typed edges to an exact upper-u64 target and bounds the coverage to the window", () => {
  const wire = JSON.stringify(flow())
    .replaceAll("4096", "18446744073709551600")
    .replaceAll("4100", "18446744073709551604")
    .replaceAll("4104", "18446744073709551608")
    .replaceAll("0x1000", "0xfffffffffffffff0")
    .replaceAll("0x1004", "0xfffffffffffffff4")
    .replaceAll("0x1008", "0xfffffffffffffff8");
  expect(
    parseKunaFunctionFlow(
      wire,
      input,
      { ...entry, address: "0xfffffffffffffff0" },
      0,
    ),
  ).toEqual({
    ok: true,
    value: {
      sha256: createHash("sha256").update(wire).digest("hex"),
      bytes: Buffer.byteLength(wire),
      start: "0xfffffffffffffff0",
      end: "0xfffffffffffffff8",
      scope: "bounded-reachability",
      coverage: "complete-within-window",
      instructionCount: 2,
      notes: [],
      issues: [],
      blocks: [
        {
          start: "0xfffffffffffffff0",
          end: "0xfffffffffffffff4",
          successors: [
            { kind: "branch", target: "0xfffffffffffffff4" },
            { kind: "fallthrough", target: "0xfffffffffffffff4" },
          ],
        },
        {
          start: "0xfffffffffffffff4",
          end: "0xfffffffffffffff8",
          successors: [],
        },
      ],
    },
  });
});

test.each([
  [
    "wrong binary",
    (doc: ReturnType<typeof flow>) => {
      doc.binary = "/other";
    },
  ],
  [
    "wrong target",
    (doc: ReturnType<typeof flow>) => {
      doc.target.address = 4100;
    },
  ],
  [
    "wrong count",
    (doc: ReturnType<typeof flow>) => {
      doc.instruction_count = 1;
    },
  ],
  [
    "outside requested window",
    (doc: ReturnType<typeof flow>) => {
      doc.range_end = 4105;
      doc.range_end_hex = "0x1009";
    },
  ],
  [
    "instruction crosses window",
    (doc: ReturnType<typeof flow>) => {
      doc.blocks[1]!.instructions[0]!.size = 5;
    },
  ],
  [
    "overlap without diagnosis",
    (doc: ReturnType<typeof flow>) => {
      doc.blocks[0]!.instructions[0]!.size = 5;
    },
  ],
  [
    "target inside a block",
    (doc: ReturnType<typeof flow>) => {
      doc.blocks[0]!.successors[0] = edge("branch", 4097);
    },
  ],
  [
    "misreported completeness",
    (doc: ReturnType<typeof flow>) => {
      doc.complete = false;
    },
  ],
  [
    "unresolved edge with target",
    (doc: ReturnType<typeof flow>) => {
      doc.blocks[0]!.successors[0] = edge("indirect", 4100);
    },
  ],
] as const)("rejects %s", (_label, mutate) => {
  const doc = flow();
  mutate(doc);
  expect(
    parseKunaFunctionFlow(JSON.stringify(doc), input, entry, 0),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError" },
  });
});

test("keeps a reported out-of-window successor without inventing a destination block", () => {
  const doc = flow();
  doc.complete = false;
  doc.blocks[1]!.successors.push(edge("branch", 8192));
  doc.issues.push({
    reason: "out_of_range",
    address: 4100,
    address_hex: "0x1004",
    target: 8192,
    target_hex: "0x2000",
  });
  expect(
    parseKunaFunctionFlow(JSON.stringify(doc), input, entry, 0),
  ).toMatchObject({
    ok: true,
    value: {
      coverage: "partial",
      blocks: [
        expect.anything(),
        { successors: [{ kind: "branch", target: "0x2000" }] },
      ],
    },
  });
  doc.issues[0]!.target = 8193;
  doc.issues[0]!.target_hex = "0x2001";
  expect(
    parseKunaFunctionFlow(JSON.stringify(doc), input, entry, 0),
  ).toMatchObject({ ok: false });
});

test("rejects exit 1 when the decode issue is unrelated to the graph", () => {
  const doc = flow();
  doc.complete = false;
  doc.issues.push({
    reason: "decode_error",
    address: 4097,
    address_hex: "0x1001",
    message: "could not lift",
  });
  expect(
    parseKunaFunctionFlow(JSON.stringify(doc), input, entry, 1),
  ).toMatchObject({ ok: false });
});

test("keeps producer-reported overlapping ranges with partial coverage", () => {
  const doc = flow();
  doc.complete = false;
  doc.blocks[0]!.successors.pop();
  doc.blocks[0]!.instructions[0]!.size = 5;
  doc.issues.push({
    reason: "overlapping_instruction",
    ...instruction(4100, 4),
    target: null,
    target_hex: null,
  });
  expect(
    parseKunaFunctionFlow(JSON.stringify(doc), input, entry, 0),
  ).toMatchObject({
    ok: true,
    value: {
      coverage: "partial",
      issues: [{ reason: "overlapping_instruction", address: "0x1004" }],
      blocks: [
        { start: "0x1000", end: "0x1005" },
        { start: "0x1004", end: "0x1008" },
      ],
    },
  });
});

const it = test.skipIf(process.platform === "win32");

const fixture = async (
  flowBehavior: NonNullable<FakeKunaBehavior["flow"]>,
  timeout = 5_000,
  cleanup?: ReturnType<typeof unprovenCleanupLauncher>,
) => {
  const root = await createTestTempDirectory("rea-kuna-function-flow-");
  const executable = await writeFakeKuna(root, { flow: flowBehavior });
  const targetPath = join(root, "fixture");
  const bytes = "test image bytes";
  await writeFile(targetPath, bytes);
  const installation = await inspectKunaInstallationOwned({
    REA_KUNA_COMMAND: executable,
    REA_KUNA_CACHE_DIR: join(root, "cache"),
    REA_KUNA_TIMEOUT_MS: String(timeout),
  });
  if (!installation.ok) throw new Error(installation.error.reason);
  const lifetime = new AbortController();
  const commands = new KunaTargetCommands(
    {
      path: targetPath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      kind: "executable",
      format: "elf",
      architecture: "x86_64",
      availableArchitectures: ["x86_64"],
    },
    {
      signal: lifetime.signal,
      ...(cleanup === undefined ? {} : { launcher: cleanup.launcher }),
    },
  );
  const work = new KunaQueryWork(commands, {
    signal: lifetime.signal,
    own: (promise) => promise,
    runSlots: new KunaRunSlots(1),
  });
  onTestFinished(async () => {
    lifetime.abort();
    cleanup?.release();
    expect(await commands.close()).toEqual({ ok: true, value: null });
  });
  return {
    executable,
    targetPath,
    commands,
    acquire: (signal?: AbortSignal) =>
      work.functionFlow(installation.value, entry, signal),
  };
};

it.each([
  ["full", "complete-within-window", []],
  [
    "instruction-limit",
    "partial",
    [{ reason: "instruction_limit", address: "0x1001", target: null }],
  ],
  [
    "decode-failure",
    "partial",
    [{ reason: "decode_error", address: "0x1001", message: "could not lift" }],
  ],
  [
    "unresolved",
    "partial",
    [{ reason: "indirect_branch", address: "0x1000", target: null }],
  ],
] as const)(
  "acquires %s through the owned command",
  async (mode, coverage, issues) => {
    const { executable, targetPath, acquire } = await fixture(mode);
    const result = await acquire();
    expect(result).toMatchObject({
      ok: true,
      value: { coverage, scope: "bounded-reachability", issues },
    });
    const call = (await fakeKunaCalls(executable)).find(
      ({ argv }) => argv[0] === "raw-pcode",
    );
    expect(call?.argv[1]).not.toBe(targetPath);
    expect(call?.argv).toEqual([
      "raw-pcode",
      expect.stringMatching(/\/fixture$/u),
      "0x1000",
      "--addr",
      "--follow",
      "--json",
      "--bytes",
      "8",
    ]);
  },
);

it.each([
  ["malformed", "AnalysisOutputError"],
  ["false-decode-failure", "AnalysisOutputError"],
  ["noisy", "AnalysisResourceConstraintError"],
  ["unexpected-exit", "ProviderAdapterError"],
] as const)("does not publish %s output", async (mode, tag) => {
  const { acquire } = await fixture(mode);
  expect(await acquire()).toMatchObject({ ok: false, error: { _tag: tag } });
});

it("keeps the function deadline typed when flow times out", async () => {
  const { acquire } = await fixture("hang", 100);
  expect(await acquire()).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTimeoutError" },
  });
});

it("keeps exit-one output when the flow deadline expires during finalization", async () => {
  const timeout = 12_345;
  const { acquire } = await fixture("decode-failure", timeout);
  const budget = Deadline.after(timeout);
  // Let the owned command finish, then expire the outer budget at exit-one admission.
  vi.spyOn(budget, "remainingMs")
    .mockReturnValueOnce(timeout)
    .mockReturnValueOnce(timeout)
    .mockReturnValueOnce(timeout)
    .mockReturnValue(0);
  const after = Deadline.after;
  const clock = vi
    .spyOn(Deadline, "after")
    .mockImplementation((ms, options) =>
      ms === timeout ? budget : after(ms, options),
    );
  try {
    expect(await acquire()).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTimeoutError",
        timeoutMs: timeout,
        capturedOutput: {
          exit_code: 1,
          signal: null,
          stdout: expect.stringContaining('"reason":"decode_error"'),
          truncated: false,
        },
      },
    });
  } finally {
    clock.mockRestore();
  }
});

it("cancels a running flow query through the existing command owner", async () => {
  const { acquire, executable } = await fixture("hang");
  const controller = new AbortController();
  const pending = acquire(controller.signal);
  try {
    await awaitKunaCommand(executable, "raw-pcode", pending);
  } finally {
    controller.abort();
  }
  expect(await pending).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
});

it("withholds partial output when cleanup is unproven and retries cleanup through the owner", async () => {
  const cleanup = unprovenCleanupLauncher("raw-pcode");
  const { acquire, commands } = await fixture("decode-failure", 5_000, cleanup);
  expect(await acquire()).toMatchObject({
    ok: false,
    error: { cleanupIncomplete: true },
  });
  cleanup.release();
  expect(await commands.close()).toEqual({ ok: true, value: null });
});
