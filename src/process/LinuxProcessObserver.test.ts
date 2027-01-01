import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { PACKAGE_METADATA } from "../generatedPackageMetadata.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { LinuxProcessObserver } from "./LinuxProcessObserver.js";

const posixIt = it.skipIf(process.platform === "win32");

const start = async (
  script: string,
  manifest: Record<string, unknown> = {},
) => {
  const directory = await createTestTempDirectory("rea-observer-protocol-");
  const artifact = "rea-process-observer-fixture";
  const bytes = `#!${process.execPath}\n${script}`;
  await writeFile(join(directory, artifact), bytes);
  await chmod(join(directory, artifact), 0o755);
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      protocolVersion: 2,
      packageVersion: PACKAGE_METADATA.version,
      architecture: process.arch,
      artifact,
      artifactSha256: sha256Hex(Buffer.from(bytes)),
      ...manifest,
    }),
  );
  const started = await LinuxProcessObserver.start({
    socketPath: join(directory, "socket"),
    directory,
    graceMs: 1_000,
  });
  onTestFinished(async () => started.observer?.close());
  return started;
};
const say = (...messages: readonly unknown[]): string =>
  messages
    .map(
      (message) => `console.log(${JSON.stringify(JSON.stringify(message))});`,
    )
    .join("");
const hold = "setInterval(()=>{},1000);";
const listening = { type: "listening" };
const record = {
  type: "record",
  kind: "f",
  time_ns: "1",
  pid: 2,
  parent_pid: 1,
  tid: 2,
  name_hex: "",
};
const end = {
  type: "end",
  end_ns: "2",
  lost_records: 0,
  omitted_records: 0,
  cpu_set_stable: true,
};

it("reports an installation without the observer", async () => {
  const directory = await createTestTempDirectory("rea-observer-missing-");
  await expect(
    LinuxProcessObserver.start({ socketPath: "/unused", directory }),
  ).resolves.toMatchObject({ reason: "observer_missing" });
});

posixIt.each([
  ["a changed binary", { artifactSha256: "0".repeat(64) }],
  ["another version", { packageVersion: "0.0.0" }],
  ["another protocol", { protocolVersion: 1 }],
  ["another architecture", { architecture: "other" }],
  ["a path outside its directory", { artifact: "../observer" }],
])("refuses to run %s", async (_name, manifest) => {
  const started = await start("process.exit(1)", manifest);
  expect(started).toMatchObject({ reason: "observer_invalid" });
  expect(started.observer).toBeUndefined();
});

posixIt.each([
  [
    "a kernel refusal",
    say({ type: "unavailable", stage: "perf_event_open", system_error: 13 }),
    "observation_denied",
  ],
  ["an early exit", "", "observer_failed"],
  ["malformed output", "console.log('{');" + hold, "observer_failed"],
  ["silence", hold, "observer_failed"],
])("reports %s before any launch", async (_name, script, reason) => {
  expect(await start(script)).toMatchObject({ state: "unavailable", reason });
});

posixIt("refuses a peer that is not the spawned target", async () => {
  const started = await start(
    say(listening, { type: "ready", pid: 4_321 }) + hold,
  );
  await expect(started.observer?.attach(1_234)).rejects.toThrow(
    "other than the capture target",
  );
});

posixIt.each([
  ["a truncated stream", [record], "exited early"],
  ["an unknown record", [{ ...record, kind: "z" }, end], "broke its protocol"],
  [
    "a negative loss count",
    [{ ...end, lost_records: -1 }],
    "broke its protocol",
  ],
])("rejects %s", async (_name, messages, reason) => {
  const started = await start(say(listening, ...messages));
  await expect(started.observer?.stop()).rejects.toThrow(reason);
});

posixIt(
  "returns one recording to repeated stops and closes twice",
  async () => {
    const { observer } = await start(say(listening, record, end) + hold);
    if (observer === undefined) throw new Error("Expected an observer");
    const first = observer.stop();
    expect(observer.stop()).toBe(first);
    await expect(first).resolves.toMatchObject({
      records: [{ kind: "f", pid: 2, time_ns: 1n }],
      end_ns: 2n,
    });
    await observer.close();
    await observer.close();
    expect(observer.closed).toBe(true);
  },
);
