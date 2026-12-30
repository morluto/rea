import { providerlessMcp } from "../../support/mcp/providerlessMcp.js";
import { execFile, spawn } from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";

import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { parseProcessCapture } from "../../../src/domain/process/processCaptureParsing.js";
import { processCaptureComparisonSchema } from "../../../src/domain/process/processComparison.js";
import { processScenarioSchema } from "../../../src/domain/process/processScenario.js";
import {
  LinuxProcessObserver,
  type ProcessObserverAttachment,
} from "../../../src/process/LinuxProcessObserver.js";
import { ProcessCaptureResourceScope } from "../../../src/process/capture/ProcessCaptureLifecycle.js";
import { captureProcessScenario } from "../../../src/process/capture/ProcessHarness.js";
import type { StartProcessObserver } from "../../../src/process/capture/ProcessTreeCapture.js";
import { CAPTURE_CAPABILITY } from "./processCaptureCapability.js";
import { waitFor } from "../../support/testWait.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const exec = promisify(execFile);
const source = fileURLToPath(
  new URL("../../fixtures/processTreeFixture.c", import.meta.url),
);

const probe = await LinuxProcessObserver.start({
  socketPath: join(tmpdir(), `rea-observer-probe-${String(process.pid)}.sock`),
});
await probe.observer?.close();
await rm(join(tmpdir(), `rea-observer-probe-${String(process.pid)}.sock`), {
  force: true,
});
const sampledIt = it.runIf(
  process.platform === "linux" && CAPTURE_CAPABILITY.available,
);
const observedIt = it.skipIf(probe.state !== "listening");

type AdoptionMode = "direct" | "via" | "stay";
type Mode = AdoptionMode | "tree" | "extra" | "empty" | "burst" | "hold";
interface Fact {
  readonly name: string;
  readonly pid: number;
  readonly parent: number;
}

const createFixture = async () => {
  const root = await createTestTempDirectory("rea-process-tree-");
  const executable = join(root, "tree-fixture");
  const image = join(root, "second-image");
  await exec("cc", ["-O1", "-pthread", "-o", executable, source]);
  await copyFile(executable, image);
  await mkdir(join(root, "observed"));
  await mkdir(join(root, "tmp"));
  vi.stubEnv("TMPDIR", join(root, "tmp"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const oracle = join(root, "oracle");
  const scenario = (mode: Mode, pids = true) => ({
    executable,
    arguments: [mode, oracle, image],
    working_directory: root,
    filesystem_observation_paths: [join(root, "observed")],
    timeout_ms: 20_000,
    settle_ms: 300,
    events: [{ at_ms: 400, type: "input" as const, data: "hello\n" }],
    normalization: { pids, time_bucket_ms: 10 },
  });
  return {
    root,
    scenario,
    reset: async () => {
      await rm(oracle, { force: true });
      await rm(join(root, "observed", "result.txt"), { force: true });
    },
    started: () =>
      access(oracle).then(
        () => true,
        () => false,
      ),
    facts: async (): Promise<readonly Fact[]> =>
      (await readFile(oracle, "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
          const [name = "", pid, parent] = line.split(" ");
          return { name, pid: Number(pid), parent: Number(parent) };
        }),
    leftovers: () => readdir(join(root, "tmp")),
  };
};

const connect = async () => {
  const { client } = await providerlessMcp({
    environment: { REA_MCP_MAX_INPUT_ELEMENTS: "4096" },
  });
  return async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    return parseEvidence(response.structuredContent);
  };
};

const cli = async (...args: readonly string[]): Promise<Evidence> => {
  const { stdout } = await exec(
    process.execPath,
    ["scripts/rea.mjs", ...args, "--json"],
    { timeout: 30_000, maxBuffer: 32 * 1_024 * 1_024 },
  );
  return parseEvidence(JSON.parse(stdout));
};

const captureWithTree = (evidence: Evidence) => {
  const capture = parseProcessCapture(evidence.normalized_result);
  const tree = capture.process_tree;
  if (tree === undefined) throw new Error("Expected process-tree events");
  return { capture, tree };
};

const comparisonOf = (evidence: Evidence) =>
  processCaptureComparisonSchema.parse(evidence.normalized_result);

const alive = async (pid: number | undefined): Promise<boolean> => {
  const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8").catch(
    () => undefined,
  );
  return stat !== undefined && !/\) [ZX] /u.test(stat);
};

const expectLineage = (
  { coverage, events }: ReturnType<typeof captureWithTree>["tree"],
  recorded: readonly Fact[],
) => {
  const facts = new Map(recorded.map((fact) => [fact.name, fact]));
  expect(coverage).toMatchObject({
    state: "observed",
    completeness: "complete",
    lost_records: 0,
  });
  const instance = (name: string): number => {
    const spawned = events.find(
      (event) => event.kind === "spawn" && event.pid === facts.get(name)?.pid,
    );
    if (spawned === undefined) throw new Error(`${name} was not observed`);
    return spawned.process;
  };
  const [first, second, worker, grandchild] = [
    "first",
    "second",
    "worker",
    "grandchild-first",
  ].map(instance);
  expect(events[0]).toMatchObject({ kind: "spawn", process: first });
  expect(events.filter(({ kind }) => kind === "spawn")).toMatchObject([
    { process: first, creator: 1 },
    { process: second, creator: 1 },
    { process: worker, creator: 1 },
    { process: grandchild, creator: worker },
  ]);
  expect(facts.get("grandchild-first")?.parent).toBe(facts.get("worker")?.pid);
  expect(facts.get("grandchild-adopted")?.parent).not.toBe(
    facts.get("worker")?.pid,
  );
  expect(events.filter(({ process }) => process === grandchild)).toMatchObject([
    { kind: "spawn" },
    { kind: "exec", image: "second-image" },
    { kind: "exec", image: "second-image" },
    {
      kind: "exit",
      parent: "external",
      parent_endpoint_difference: { basis: "derived", creator: worker },
    },
  ]);
  expect(events.filter(({ kind }) => kind === "exit")).toHaveLength(4);
};

sampledIt.each(["cli", "mcp"] as const)(
  "matches the fixture's own account of its process tree through %s",
  { timeout: 90_000 },
  async (adapter) => {
    const fixture = await createFixture();
    const call = await connect();
    const save = async (name: string, value: unknown) => {
      const path = join(fixture.root, name);
      await writeFile(path, JSON.stringify(value));
      return path;
    };
    const capture = async (mode: Mode, pids = true) => {
      await fixture.reset();
      const scenario = fixture.scenario(mode, pids);
      return adapter === "mcp"
        ? call("capture_process_scenario", scenario)
        : cli("capture-process", await save("scenario.json", scenario));
    };

    const evidence = await capture("tree", false);
    const recorded = await fixture.facts();
    expect(recorded.filter(({ name }) => name === "root")).toHaveLength(1);
    const { capture: live, tree: observed } = captureWithTree(evidence);
    if (probe.state === "listening") {
      expectLineage(observed, recorded);
    } else {
      expect(["observer_missing", "observation_denied"]).toContain(
        probe.reason,
      );
      expect(observed).toMatchObject({
        coverage: { state: "unavailable", reason: probe.reason },
        events: [],
      });
    }
    expect(live.frames.map(({ data }) => data).join("")).toContain(
      "tree-marker",
    );
    expect(live.interaction_events).toMatchObject([{ outcome: "dispatched" }]);
    expect(live.filesystem_effects).toContainEqual(
      expect.objectContaining({
        path: "root_0:result.txt",
        status: "created",
      }),
    );
    expect(live.process_samples.length).toBeGreaterThan(0);
    expect(live.exit).toMatchObject({ code: 0, reason: "exited" });

    const tree = await capture("tree");
    const normalizedFacts = await fixture.facts();
    const repeated = await capture("tree");
    const extra = await capture("extra");
    const empty = await capture("empty");
    const normalizedTree = JSON.stringify(captureWithTree(tree).tree);
    for (const { pid } of normalizedFacts)
      expect(normalizedTree).not.toContain(String(pid));
    expect(captureWithTree(empty).tree).toMatchObject({
      coverage:
        probe.state === "listening"
          ? { completeness: "complete" }
          : { state: "unavailable", reason: probe.reason },
      events: [],
    });
    const paths = {
      tree: await save("tree.json", tree),
      repeated: await save("repeated.json", repeated),
      extra: await save("extra.json", extra),
      empty: await save("empty.json", empty),
    };
    const saved = { tree, repeated, extra, empty };
    for (const [left, right, verdict] of [
      ["tree", "repeated", "unchanged"],
      ["tree", "extra", "changed"],
      ["empty", "tree", "added"],
      ["tree", "empty", "removed"],
    ] as const) {
      const fromCli = await cli(
        "compare-process-captures",
        paths[left],
        paths[right],
      );
      const fromMcp = await call("compare_process_captures", {
        left: saved[left],
        right: saved[right],
      });
      expect(fromMcp.normalized_result).toEqual(fromCli.normalized_result);
      expect(fromCli.evidence_links).toEqual([
        saved[left].evidence_id,
        saved[right].evidence_id,
      ]);
      const comparison = comparisonOf(fromCli);
      expect(comparison).toMatchObject({
        terminal: "unchanged",
        interaction: "unchanged",
        exit: "unchanged",
        filesystem: "unchanged",
      });
      if (probe.state === "listening") {
        expect(comparison.process_events).toBe(verdict);
        if (verdict !== "unchanged")
          expect(comparison.first_divergence).toMatchObject({
            dimension: "process_events",
          });
      } else {
        expect(comparison).not.toHaveProperty("process_events");
        expect(comparison.first_divergence).not.toMatchObject({
          dimension: "process_events",
        });
      }
      if (adapter === "mcp")
        expect(
          (
            await call("compare_process_captures", {
              left: {
                kind: "retained-evidence",
                evidence_id: saved[left].evidence_id,
              },
              right: {
                kind: "retained-evidence",
                evidence_id: saved[right].evidence_id,
              },
            })
          ).normalized_result,
        ).toEqual(fromCli.normalized_result);
    }
  },
);

const expectAdoption = (recorded: readonly Fact[], mode: AdoptionMode) => {
  expect(recorded.map((f) => f.name)).toEqual([
    "root",
    "middle",
    "worker",
    "born",
    "adopted",
    "final",
  ]);
  const [root, middle, worker, born, adopted, final] = recorded;
  expect(recorded.slice(1).map((f) => f.parent)).toEqual([
    root?.pid,
    middle?.pid,
    worker?.pid,
    mode === "direct" ? root?.pid : middle?.pid,
    mode === "stay" ? middle?.pid : root?.pid,
  ]);
  expect([adopted?.pid, final?.pid]).toEqual([born?.pid, born?.pid]);
  return { middle, worker, born };
};

observedIt(
  "compares parent endpoints without claiming an intermediate adoption history",
  async () => {
    const fixture = await createFixture();
    const call = await connect();
    const capture = async (mode: AdoptionMode) => {
      await fixture.reset();
      const evidence = await call(
        "capture_process_scenario",
        fixture.scenario(mode, false),
      );
      const { capture: result, tree } = captureWithTree(evidence);
      expect(result.exit).toMatchObject({ code: 0, reason: "exited" });
      const { middle, worker, born } = expectAdoption(
        await fixture.facts(),
        mode,
      );
      expect(tree.coverage).toMatchObject({
        state: "observed",
        completeness: "complete",
        lost_records: 0,
        omitted_records: 0,
        parent_history: {
          scope: "endpoints_only",
          unresolved_endpoints: mode === "stay",
        },
      });
      const spawns = tree.events.filter((event) => event.kind === "spawn");
      expect(spawns).toMatchObject([
        { pid: middle?.pid, creator: 1 },
        { pid: worker?.pid, creator: spawns[0]?.process },
        { pid: born?.pid, creator: spawns[1]?.process },
      ]);
      expect(tree.events.filter((e) => e.kind === "exit")).toHaveLength(3);
      const exit = tree.events.find(
        (row) => row.kind === "exit" && row.process === spawns[2]?.process,
      );
      expect(exit).toMatchObject({
        basis: "reported",
        parent: mode === "stay" ? spawns[0]?.process : 1,
      });
      if (mode === "stay")
        expect(exit).not.toHaveProperty("parent_endpoint_difference");
      else
        expect(exit).toMatchObject({
          parent_endpoint_difference: {
            basis: "derived",
            creator: spawns[1]?.process,
          },
        });
      return evidence;
    };
    const direct = await capture("direct");
    const via = await capture("via");
    const stay = await capture("stay");
    for (const [right, verdict] of [
      [via, "unchanged"],
      [stay, "changed"],
    ] as const) {
      const comparison = await call("compare_process_captures", {
        left: direct,
        right,
      });
      expect(comparison.evidence_links).toEqual([
        direct.evidence_id,
        right.evidence_id,
      ]);
      expect(comparisonOf(comparison)).toMatchObject({
        process_events: verdict,
        limitations: expect.arrayContaining([
          expect.stringContaining("Intermediate adoptions are unknown"),
        ]),
      });
    }
  },
  60_000,
);

const run = (
  fixture: Awaited<ReturnType<typeof createFixture>>,
  mode: Mode,
  options: {
    readonly signal?: AbortSignal;
    readonly resources?: ProcessCaptureResourceScope;
    readonly adjust?: (observer: LinuxProcessObserver) => void;
    readonly start?: StartProcessObserver;
    readonly recordLimit?: number;
    readonly environment?: Readonly<Record<string, string>>;
  } = {},
) =>
  captureProcessScenario(
    processScenarioSchema.parse({
      ...fixture.scenario(mode, false),
      environment: options.environment ?? {},
    }),
    options.signal,
    "linux",
    process.env,
    undefined,
    undefined,
    undefined,
    options.resources,
    undefined,
    options.start ??
      (async (input) => {
        const started = await LinuxProcessObserver.start({
          ...input,
          ...(options.recordLimit === undefined
            ? {}
            : { recordLimit: options.recordLimit }),
        });
        if (started.state === "listening") options.adjust?.(started.observer);
        return started;
      }),
  );

observedIt(
  "holds the target until a slow observer is ready",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    let startedEarly: boolean | undefined;
    const result = await run(fixture, "tree", {
      adjust: (observer) => {
        const attach = observer.attach.bind(observer);
        vi.spyOn(observer, "attach").mockImplementation(async (pid) => {
          const attached = await attach(pid);
          await delay(500);
          startedEarly = await fixture.started();
          return attached;
        });
      },
    });
    if (!result.ok) throw result.error;
    expect(startedEarly).toBe(false);
    expect(result.value.process_tree?.coverage).toMatchObject({
      completeness: "complete",
    });
    const facts = await fixture.facts();
    expect(facts.filter(({ name }) => name === "root")).toHaveLength(1);
    expect(result.value.process_tree?.events[0]).toMatchObject({
      kind: "spawn",
      pid: facts.find(({ name }) => name === "first")?.pid,
    });
    expect(await fixture.leftovers()).toEqual([]);
  },
);

sampledIt(
  "keeps the sampled capture when no observer is available",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    const result = await run(fixture, "tree", {
      start: async () => ({
        state: "unavailable",
        reason: "observation_denied",
        detail: "refused by the test.",
      }),
    });
    if (!result.ok) throw result.error;
    expect(
      (await fixture.facts()).filter(({ name }) => name === "root"),
    ).toHaveLength(1);
    expect(result.value.process_tree).toEqual({
      coverage: {
        state: "unavailable",
        reason: "observation_denied",
        detail: "refused by the test.",
      },
      events: [],
    });
    expect(result.value.process_samples.length).toBeGreaterThan(0);
  },
);

observedIt(
  "runs the target once, unobserved, when the kernel refuses its task",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    const result = await run(fixture, "tree", {
      adjust: (observer) => {
        const attach = observer.attach.bind(observer);
        vi.spyOn(observer, "attach").mockImplementation(
          async (pid): Promise<ProcessObserverAttachment> => {
            await attach(pid);
            return {
              state: "unavailable",
              reason: "observation_denied",
              detail: "refused by the test.",
            };
          },
        );
      },
    });
    if (!result.ok) throw result.error;
    expect(result.value.process_tree).toMatchObject({
      coverage: { reason: "observation_denied" },
      events: [],
    });
    expect(
      (await fixture.facts()).filter(({ name }) => name === "root"),
    ).toHaveLength(1);
  },
);

observedIt.each([
  ["cancelled", /cancel/iu],
  ["observer lost", /the target (?:did not run|may not have run)/u],
  ["ready observer lost", /the target may not have run/u],
] as const)(
  "never starts the target when %s before release",
  { timeout: 30_000 },
  async (cause, reason) => {
    const fixture = await createFixture();
    const controller = new AbortController();
    let launcher: number | undefined;
    const result = await run(fixture, "tree", {
      signal: controller.signal,
      adjust: (observer) => {
        const attach = observer.attach.bind(observer);
        vi.spyOn(observer, "attach").mockImplementation(async (pid) => {
          launcher = pid;
          if (cause === "cancelled")
            controller.abort(new Error("caller stopped"));
          else if (cause === "observer lost") await observer.close();
          const attached = await attach(pid);
          if (cause === "ready observer lost") await observer.close();
          return attached;
        });
      },
    });
    if (result.ok) throw new Error("Expected the capture to stop");
    expect(result.error.message).toMatch(reason);
    await delay(200);
    expect(await fixture.started()).toBe(false);
    expect(launcher).toBeDefined();
    expect(await alive(launcher)).toBe(false);
    expect(await fixture.leftovers()).toEqual([]);
  },
);

observedIt(
  "keeps the capture and does not rerun the target when the observer dies",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    const result = await run(fixture, "tree", {
      adjust: (observer) => {
        const release = observer.release.bind(observer);
        vi.spyOn(observer, "release").mockImplementation(async () => {
          await release();
          await observer.close();
        });
      },
    });
    if (!result.ok) throw result.error;
    expect(result.value.process_tree).toMatchObject({
      coverage: { state: "unavailable", reason: "observer_failed" },
      events: [],
    });
    expect(
      (await fixture.facts()).filter(({ name }) => name === "root"),
    ).toHaveLength(1);
  },
);

observedIt(
  "releases its own descendants on cancellation and spares a sentinel",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    const sentinel = spawn(
      join(fixture.root, "tree-fixture"),
      ["hold", join(fixture.root, "sentinel-oracle"), "unused"],
      { stdio: "ignore", detached: true },
    );
    try {
      const controller = new AbortController();
      const capture = run(fixture, "hold", { signal: controller.signal });
      await waitFor(async () => {
        expect(
          (await fixture.facts()).some(({ name }) => name === "held"),
        ).toBe(true);
      });
      controller.abort(new Error("caller stopped"));
      const result = await capture;
      if (result.ok) throw new Error("Expected cancellation");
      const held = (await fixture.facts()).find(({ name }) => name === "held");
      expect(result.error.partialObservation).toMatchObject({
        observations: {
          process_tree: {
            state: "available",
            value: {
              coverage: {
                completeness: "partial",
                gaps: ["capture_interrupted"],
              },
              events: expect.arrayContaining([
                expect.objectContaining({ kind: "spawn", pid: held?.pid }),
              ]),
            },
          },
        },
      });
      expect(await alive(held?.pid)).toBe(false);
      expect(await alive(held?.parent)).toBe(false);
      expect(sentinel.exitCode).toBeNull();
      expect(await alive(sentinel.pid)).toBe(true);
      expect(await fixture.leftovers()).toEqual([]);
    } finally {
      if (sentinel.pid !== undefined) process.kill(-sentinel.pid, "SIGKILL");
    }
  },
);

observedIt(
  "accounts for every child of a burst or reports the omission",
  { timeout: 60_000 },
  async () => {
    const fixture = await createFixture();
    const full = await run(fixture, "burst");
    if (!full.ok) throw full.error;
    const children = (await fixture.facts()).filter(
      ({ name }) => name !== "root",
    );
    expect(children).toHaveLength(502);
    expect(full.value.process_tree?.coverage).toMatchObject({
      completeness: "complete",
    });
    expect(
      full.value.process_tree?.events.flatMap((event) =>
        event.kind === "spawn" ? [event.pid] : [],
      ),
    ).toEqual(children.map(({ pid }) => pid));

    await fixture.reset();
    const bounded = await run(fixture, "burst", { recordLimit: 100 });
    if (!bounded.ok) throw bounded.error;
    expect(bounded.value.process_tree?.coverage).toMatchObject({
      completeness: "partial",
      omitted_records: expect.any(Number),
      gaps: expect.arrayContaining(["record_limit"]),
    });
    expect(bounded.value.truncated).toBe(false);
  },
);

observedIt(
  "keeps an observer whose close failed until a retry releases it",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    const resources = new ProcessCaptureResourceScope();
    let owned: LinuxProcessObserver | undefined;
    const result = await run(fixture, "empty", {
      resources,
      adjust: (observer) => {
        owned = observer;
        vi.spyOn(observer, "close").mockRejectedValueOnce(
          new Error("controlled close failure"),
        );
      },
    });
    if (result.ok) throw new Error("Expected incomplete cleanup");
    expect(result.error.cleanupResources).toEqual(["process_tree_observer"]);
    expect(result.error.message).toContain("controlled close failure");
    await resources.close();
    expect(owned?.closed).toBe(true);
    expect(result.error.cleanupIncomplete).toBe(false);
  },
);

observedIt(
  "loads the caller's preload library only into the target",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture();
    const library = join(fixture.root, "preload.so");
    const loaded = join(fixture.root, "observed", "loaded");
    const code = join(fixture.root, "preload.c");
    await writeFile(
      code,
      `#include <fcntl.h>
#include <unistd.h>
__attribute__((constructor)) static void loaded(void) {
  int file = open(${JSON.stringify(loaded)}, O_CREAT | O_APPEND | O_WRONLY, 0600);
  if (file < 0 || write(file, "x", 1) != 1) _exit(9);
  close(file);
}
`,
    );
    await exec("cc", ["-shared", "-fPIC", "-o", library, code]);
    const result = await run(fixture, "empty", {
      environment: { LD_PRELOAD: library },
    });
    if (!result.ok) throw result.error;
    expect(result.value.process_tree?.coverage.state).toBe("observed");
    expect(await readFile(loaded, "utf8")).toBe("x");
  },
);

observedIt.each(["stop", "close"] as const)(
  "releases everything when cancelled while the observer handles %s",
  { timeout: 30_000 },
  async (stage) => {
    const fixture = await createFixture();
    const controller = new AbortController();
    let owned: LinuxProcessObserver | undefined;
    const result = await run(fixture, "tree", {
      signal: controller.signal,
      adjust: (observer) => {
        owned = observer;
        const cancel = () => controller.abort(new Error("caller stopped"));
        if (stage === "stop") {
          const stop = observer.stop.bind(observer);
          vi.spyOn(observer, "stop").mockImplementation(() => {
            cancel();
            return stop();
          });
        } else {
          const close = observer.close.bind(observer);
          vi.spyOn(observer, "close").mockImplementation(() => {
            cancel();
            return close();
          });
        }
      },
    });
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error.message).toMatch(/cancel/iu);
    const value = {
      events: expect.arrayContaining([
        expect.objectContaining({ kind: "spawn" }),
      ]),
    };
    expect(result.error.partialObservation).toMatchObject(
      stage === "stop"
        ? { observations: { process_tree: { state: "available", value } } }
        : { capture: { process_tree: value } },
    );
    expect(owned?.closed).toBe(true);
    expect(
      (await fixture.facts()).filter(({ name }) => name === "root"),
    ).toHaveLength(1);
    expect(await fixture.leftovers()).toEqual([]);
  },
);

observedIt(
  "opens no events for a peer that is not the spawned target",
  { timeout: 30_000 },
  async () => {
    const root = await createTestTempDirectory("rea-observer-peer-");
    const socketPath = join(root, "observer.sock");
    const { executable } = probe.observer?.launch("unused", []) ?? {};
    if (executable === undefined) throw new Error("Expected an observer");
    const helper = spawn(executable, ["observe", socketPath, "16"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    onTestFinished(() => {
      helper.kill("SIGKILL");
    });
    const messages = createInterface({ input: helper.stdout })[
      Symbol.asyncIterator
    ]();
    const next = async (): Promise<unknown> => {
      const line = await messages.next();
      return line.done === true ? undefined : JSON.parse(line.value);
    };
    expect(await next()).toEqual({ type: "listening" });
    const peer = connectSocket(socketPath);
    onTestFinished(() => {
      peer.destroy();
    });
    helper.stdin.write(`attach ${String(helper.pid)}\n`);
    expect(await next()).toMatchObject({
      type: "refused",
      pid: process.pid,
      stage: "peer_pid",
    });
    expect(await next()).toBeUndefined();
  },
);
