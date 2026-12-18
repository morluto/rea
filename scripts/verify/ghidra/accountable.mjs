#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  glob,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createVerifierCommands } from "../../lib/verify-commands.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../lib/verifier-fixture.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "../../lib/verifier-run.mjs";

import { verifyHostedInterruption } from "./hosted-interruption.mjs";

import { copyFixtureInstallation } from "./fixture-installation.mjs";

const suppliedInstallation = process.env.GHIDRA_INSTALL_DIR;
assert.ok(
  suppliedInstallation && isAbsolute(suppliedInstallation),
  "Set GHIDRA_INSTALL_DIR to a Ghidra installation with the hosted worker",
);
assert.ok(["darwin", "linux"].includes(process.platform));

const fixture = await VerifierFixture.open({
  prefix: "rea-hosted-ghidra-verification-",
});
const run = createVerifierRun();
const commands = await createVerifierCommands();
fixture.releaseAfter(async () => {
  await commands.close();
  const completedRun = await completeVerifierRun(run);
  assertVerifierCleanupComplete(completedRun.process_lineage);
});

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

const verification = await withVerifierFixture(fixture, async () => {
  const installation = await copyFixtureInstallation(
    suppliedInstallation,
    fixture.path,
  );
  const source = join(fixture.path, "fixture.c");
  const target = join(fixture.path, "fixture");
  await writeFile(
    source,
    "__attribute__((noinline)) int checkpoint_probe(int x) { return x + 7; }\n" +
      "__attribute__((noinline)) int checkpoint_secondary(int x) { return x * 3; }\n" +
      "int main(int argc, char **argv) { return checkpoint_secondary(checkpoint_probe(argc)); }\n",
  );
  await commands.exec("cc", ["-g", "-O1", source, "-o", target], {
    timeout: 30_000,
  });
  const state = join(fixture.path, "state");
  const env = {
    ...process.env,
    GHIDRA_INSTALL_DIR: installation,
    REA_GHIDRA_CHECKPOINT_DIR: undefined,
    REA_GHIDRA_CHECKPOINT_MODE: undefined,
    REA_GHIDRA_EXECUTION_MODE: undefined,
    REA_GHIDRA_PROJECT_PATH: undefined,
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: join(fixture.path, "config"),
    XDG_CACHE_HOME: join(fixture.path, "cache"),
  };
  const rea = fileURLToPath(new URL("../../rea.mjs", import.meta.url));
  async function decompile(mode, name = "checkpoint_probe", overrides = {}) {
    const symbol = process.platform === "darwin" ? `_${name}` : name;
    const result = await commands.exec(
      process.execPath,
      [rea, "decompile", target, symbol, "--provider", "ghidra", "--json"],
      {
        env: { ...env, REA_GHIDRA_EXECUTION_MODE: mode, ...overrides },
        timeout: 360_000,
      },
    );
    const evidence = JSON.parse(result.stdout);
    assert.equal(evidence.provider.id, "ghidra");
    assert.ok(evidence.normalized_result.includes(name));
    return evidence.normalized_result;
  }
  const completedJobs = async (root = state) =>
    (
      await Array.fromAsync(
        glob("rea/ghidra-checkpoints/*/hosted-*/function-*/completed.json", {
          cwd: root,
        }),
      )
    ).map((path) => join(root, path));
  async function hostedStatus(jobPath, overrides = {}) {
    const response = await commands.exec(
      join(installation, "support/hostedStatus"),
      [jobPath],
      {
        env: {
          ...env,
          ...overrides,
          HOME: fixture.path,
          JDK_JAVA_OPTIONS: JSON.stringify(`-Duser.home=${fixture.path}`),
          JAVA_TOOL_OPTIONS: "",
          _JAVA_OPTIONS: "",
          GHIDRA_JAVA_OPTIONS: "",
        },
        timeout: 30_000,
      },
    );
    return JSON.parse(response.stdout);
  }
  const { job, initial, status } = await verifyCompletedResult({
    decompile,
    completedJobs,
    hostedStatus,
  });
  await verifyPublicationLock({
    commands,
    workspace: fixture.path,
    env,
    job,
    digest,
    decompile,
    completedJobs,
  });
  const interruptionWorkspace = join(fixture.path, "interruption");
  await mkdir(interruptionWorkspace);
  const interruptedJob = await verifyHostedInterruption({
    installation,
    workspace: interruptionWorkspace,
    decompile,
    completedJobs,
    hostedStatus,
  });
  return {
    result: "pass",
    pseudocodeSha256: digest(initial),
    recoverableThrough: status.recoverableThrough,
    interruptedJob,
    concurrentOpen: "refused safely, then recovered on retry",
  };
});

async function verifyCompletedResult({
  decompile,
  completedJobs,
  hostedStatus,
}) {
  const direct = await decompile("direct");
  assert.deepEqual(await completedJobs(), []);
  const initial = await decompile(undefined);
  const entries = await completedJobs();
  assert.equal(entries.length, 1);
  const receiptPath = entries[0];
  const job = dirname(receiptPath);
  const member = (name) => join(job, name);
  const resultNames = [
    "completed.json",
    "result.c",
    "result.callbacks",
    "result.packed",
  ];
  const mtimes = () =>
    Promise.all(
      resultNames.map(
        async (name) => (await stat(member(name), { bigint: true })).mtimeNs,
      ),
    );
  const writtenAt = await mtimes();
  const completed = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(
    completed.documentSha256,
    digest(await readFile(member("result.packed"))),
  );
  assert.equal(
    completed.callbacksSha256,
    digest(await readFile(member("result.callbacks"))),
  );
  const status = await hostedStatus(job);
  assert.equal(status.state, "completed");
  assert.ok(status.recoverableThrough > 0);
  assert.deepEqual(await Array.fromAsync(glob("g-*", { cwd: job })), []);
  assert.deepEqual(await Array.fromAsync(glob("i-g-*", { cwd: job })), []);
  assert.equal(await decompile("accountable"), initial);
  assert.equal(initial, direct);
  assert.deepEqual(await mtimes(), writtenAt);

  return { job, initial, status };
}

async function verifyPublicationLock({
  commands,
  workspace,
  env,
  job,
  digest,
  decompile,
  completedJobs,
}) {
  const root = dirname(job);
  const program = join(root, "program.gzf");
  const snapshotHash = digest(await readFile(program));
  const identity = join(root, "frozen-program.json");
  const pending = join(root, "test-unpublished-identity.json");
  const ready = join(workspace, "holder-ready");
  const release = join(workspace, "holder-release");
  const holderSource = join(workspace, "HoldPublication.java");
  await writeFile(
    holderSource,
    `import java.nio.channels.FileChannel;
import java.nio.file.*;
class HoldPublication {
  public static void main(String[] args) throws Exception {
    try (var channel = FileChannel.open(Path.of(args[0]), StandardOpenOption.CREATE, StandardOpenOption.WRITE);
         var lock = channel.lock()) {
      Files.createFile(Path.of(args[1]));
      while (Files.notExists(Path.of(args[2]))) Thread.sleep(20);
    }
  }
}`,
  );
  const holder = commands.exec(
    env.JAVA_HOME === undefined ? "java" : join(env.JAVA_HOME, "bin/java"),
    [holderSource, join(root, "rea-open.lock"), ready, release],
    { env, timeout: 380_000 },
  );
  // Observe errors immediately even while waiting for the holder's ready file.
  void holder.catch(() => {});
  let unpublished = false;
  try {
    await Promise.race([
      waitForFile(ready),
      holder.then(() =>
        assert.fail("publication lock released before the test"),
      ),
    ]);
    await rename(identity, pending);
    unpublished = true;
    await assert.rejects(
      decompile("accountable", "checkpoint_secondary"),
      (error) =>
        [error.message, error.snapshot?.stdout.text].some((text) =>
          text?.includes(
            "Another REA session is opening this analysis revision",
          ),
        ),
    );
    assert.equal(digest(await readFile(program)), snapshotHash);
    await assert.rejects(access(identity), { code: "ENOENT" });
  } finally {
    try {
      if (unpublished) await rename(pending, identity);
    } finally {
      await writeFile(release, "");
      await holder;
    }
  }
  await decompile("accountable", "checkpoint_secondary");
  const retried = await completedJobs();
  assert.equal(retried.length, 2);
  assert.ok(retried.every((path) => dirname(dirname(path)) === root));
  assert.equal(digest(await readFile(program)), snapshotHash);
}

async function waitForFile(path) {
  const expires = performance.now() + 30_000;
  do {
    try {
      await access(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(20);
  } while (performance.now() < expires);
  assert.fail("publication lock holder did not become ready");
}

console.log(JSON.stringify(verification));
