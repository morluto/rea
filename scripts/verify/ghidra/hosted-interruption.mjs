import assert from "node:assert/strict";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// The worker must exit after the host acknowledges a delta, before the
// verifier's small function can finish. The same runner bytes must be used
// by the control, interrupted request and recovery to preserve job identity.
const acknowledgement = [
  "      throw new Error('Host did not commit the incremental checkpoint');",
  "    }",
].join("\n");

async function linkInstallationEntries(source, destination, excluded) {
  await mkdir(destination);
  for (const name of await readdir(source)) {
    if (name !== excluded)
      await symlink(join(source, name), join(destination, name));
  }
}

async function stageInterruptibleWorker(installation, workspace) {
  const staged = join(workspace, "ghidra");
  const support = join(installation, "support");
  const worker = join(support, "hosted-worker");
  const stagedSupport = join(staged, "support");
  const stagedWorker = join(stagedSupport, "hosted-worker");
  await linkInstallationEntries(installation, staged, "support");
  await linkInstallationEntries(support, stagedSupport, "hosted-worker");
  // REA admits the worker module as a regular file and rejects symlinks.
  await mkdir(stagedWorker);
  await copyFile(
    join(worker, "decompile.wasm"),
    join(stagedWorker, "decompile.wasm"),
  );
  const armed = join(workspace, "interrupt-after-commit");
  const interrupted = join(workspace, "interruption-receipt.json");
  const recordNext = join(workspace, "record-next-commit");
  const nextCommit = join(workspace, "first-recovered-commit.json");
  const runner = await readFile(join(worker, "runner.cjs"), "utf8");
  assert.equal(
    runner.split(acknowledgement).length,
    2,
    "The installed runner must expose the supported post-acknowledgment boundary",
  );
  // This code runs only in the fixture's worker. It signals itself, so no
  // external PID lookup, signaling race or access to unrelated jobs is needed.
  const fault = `    if (fs.existsSync(${JSON.stringify(armed)})) {
      fs.unlinkSync(${JSON.stringify(armed)});
      fs.writeFileSync(${JSON.stringify(interrupted)},
        JSON.stringify({ work, attempt: this.directory }), { flag: "wx" });
      process.kill(process.pid, "SIGKILL");
    }
    if (fs.existsSync(${JSON.stringify(recordNext)})) {
      fs.unlinkSync(${JSON.stringify(recordNext)});
      fs.writeFileSync(${JSON.stringify(nextCommit)}, JSON.stringify(work), { flag: "wx" });
    }
`;
  await writeFile(
    join(stagedWorker, "runner.cjs"),
    runner.replace(
      acknowledgement,
      () => acknowledgement + "\n" + fault.trimEnd(),
    ),
  );
  return { staged, armed, interrupted, recordNext, nextCommit };
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

export async function verifyHostedInterruption({
  installation,
  workspace,
  decompile,
  completedJobs,
  hostedStatus,
}) {
  const { staged, armed, interrupted, recordNext, nextCommit } =
    await stageInterruptibleWorker(installation, workspace);
  const env = {
    GHIDRA_INSTALL_DIR: staged,
    XDG_STATE_HOME: join(workspace, "state"),
  };
  const run = () => decompile("accountable", "checkpoint_probe", env);
  const control = await run();
  const [completed, ...otherJobs] = await completedJobs(env.XDG_STATE_HOME);
  assert.ok(completed);
  assert.deepEqual(otherJobs, []);
  const job = dirname(completed);
  const controlReceipt = await readJson(completed);
  const parked = join(workspace, "uninterrupted-job");
  await rename(job, parked);

  await writeFile(armed, "", { flag: "wx" });
  let invocationFailure;
  await assert.rejects(run, (error) => {
    invocationFailure = error;
    return error.name === "VerifierCommandExitError";
  });
  let fault;
  try {
    fault = await readJson(interrupted);
  } catch (cause) {
    throw new AggregateError(
      [invocationFailure, cause],
      "The hosted request failed before the verifier recorded the interruption",
    );
  }
  assert.equal(dirname(fault.attempt), job);
  assert.ok(Number.isSafeInteger(fault.work));
  const interruptedStatus = await hostedStatus(job, env);
  assert.equal(interruptedStatus.state, "recoverable");
  assert.equal(interruptedStatus.lastObservedExecutedThrough, fault.work);
  assert.equal(interruptedStatus.recoverableThrough, fault.work);
  assert.equal(interruptedStatus.observedRedoUnits, 0);
  assert.ok(fault.work > 1 && fault.work < controlReceipt.progress.workUnits);
  await assert.rejects(access(completed), { code: "ENOENT" });

  await writeFile(recordNext, "", { flag: "wx" });
  const recovered = await run();
  const firstRecoveredCommit = await readJson(nextCommit);
  assert.equal(firstRecoveredCommit, fault.work + 1);
  assert.equal(recovered, control);
  assert.deepEqual(await completedJobs(env.XDG_STATE_HOME), [completed]);
  const receipt = await readJson(completed);
  assert.equal(receipt.entry, controlReceipt.entry);
  assert.equal(receipt.frozenProgram, controlReceipt.frozenProgram);
  assert.equal(receipt.progress.preservedWorkUnits, fault.work);
  assert.equal(
    receipt.progress.executedWorkUnits,
    receipt.progress.workUnits - fault.work,
  );
  assert.equal(receipt.progress.workUnits, controlReceipt.progress.workUnits);
  assert.equal(receipt.documentSha256, controlReceipt.documentSha256);
  assert.equal(receipt.callbacksSha256, controlReceipt.callbacksSha256);
  for (const name of ["result.packed", "result.callbacks"]) {
    assert.deepEqual(
      await readFile(join(job, name)),
      await readFile(join(parked, name)),
    );
  }
  const finalStatus = await hostedStatus(job, env);
  assert.equal(finalStatus.state, "completed");
  assert.equal(finalStatus.recoverableThrough, receipt.progress.workUnits);
  assert.ok((await readdir(job)).every((name) => !/^(?:i-)?g-/u.test(name)));
  return {
    job: basename(job),
    preservedWorkUnits: fault.work,
    firstRecoveredCommit,
    totalWorkUnits: receipt.progress.workUnits,
  };
}
