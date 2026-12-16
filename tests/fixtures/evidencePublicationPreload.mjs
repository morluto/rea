import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Drives one real staged Evidence publication at an exact lifecycle point.
// "cleanup" queues the signal after the committed output's staging directory
// is removed; "staging" delivers it once the staging directory exists, before
// any byte can be committed. cleanup_failures rejects that many removals of
// the staging directory first, without removing it.
const input = JSON.parse(process.env.REA_TEST_EVIDENCE_PUBLICATION ?? "null");
assert.ok(
  input && typeof input.prefix === "string" && typeof input.marker === "string",
);
const phase = input.phase ?? "cleanup";
assert.ok(["staging", "cleanup"].includes(phase));
if (input.signal !== undefined) {
  assert.ok(["SIGINT", "SIGTERM"].includes(input.signal));
  assert.ok(["event", "os"].includes(input.delivery));
}
let cleanupFailures = input.cleanup_failures ?? 0;
assert.ok(Number.isSafeInteger(cleanupFailures) && cleanupFailures >= 0);
let rmFailures = input.rm_failures ?? 0;
assert.ok(Number.isSafeInteger(rmFailures) && rmFailures >= 0);
// Holds each mkdtemp under a named prefix for `ms`, so a shorter deadline
// armed before it always fires first.
const mkdtempDelay = input.mkdtemp_delay;
if (mkdtempDelay !== undefined)
  assert.ok(
    typeof mkdtempDelay.prefix === "string" &&
      Number.isSafeInteger(mkdtempDelay.ms) &&
      mkdtempDelay.ms > 0,
  );

const require = createRequire(import.meta.url);
const fs = require("node:fs/promises");
const owned = (path) => String(path).startsWith(input.prefix);
let signalled = input.signal === undefined;
const recordDelivery = () => {
  writeFileSync(
    input.marker,
    JSON.stringify({
      phase,
      signal: input.signal,
      delivery: input.delivery,
      listeners: process.listenerCount(input.signal),
    }),
  );
};
const emitSignal = () => {
  if (input.delivery === "os") process.kill(process.pid, input.signal);
  else process.emit(input.signal);
};
const deliver = () => {
  recordDelivery();
  emitSignal();
};
const deliverAndObserve = async () => {
  recordDelivery();
  // Registered after the marker so it never stands in for the CLI handler.
  // Signal watchers do not keep the event loop alive; the timer does, and
  // reports a signal that was never observed. It never selects the phase.
  const observed = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`${input.signal} was not observed`)),
      5_000,
    );
    process.once(input.signal, () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  emitSignal();
  await observed;
};

const publish = fs.link;
fs.link = async (...arguments_) => {
  if (input.hardlink_failure !== undefined && owned(arguments_[0])) {
    assert.ok(
      ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(
        input.hardlink_failure,
      ),
    );
    writeFileSync(
      input.marker,
      JSON.stringify({ hardlink_failure: input.hardlink_failure }),
    );
    throw Object.assign(new Error("injected hard-link refusal"), {
      code: input.hardlink_failure,
    });
  }
  return publish(...arguments_);
};

const remove = fs.rmdir;
fs.rmdir = async (...arguments_) => {
  if (cleanupFailures > 0 && owned(arguments_[0])) {
    if (
      cleanupFailures === input.cleanup_failures &&
      input.signal === undefined
    )
      writeFileSync(input.marker, JSON.stringify({ cleanup_failure: "EBUSY" }));
    cleanupFailures -= 1;
    throw Object.assign(new Error("injected staging cleanup failure"), {
      code: "EBUSY",
    });
  }
  const result = await remove(...arguments_);
  if (phase === "cleanup" && !signalled && owned(arguments_[0])) {
    signalled = true;
    setImmediate(deliver);
  }
  return result;
};

const removeFile = fs.rm;
fs.rm = async (...arguments_) => {
  if (rmFailures > 0 && owned(arguments_[0])) {
    if (rmFailures === input.rm_failures && input.signal === undefined)
      writeFileSync(input.marker, JSON.stringify({ rm_failure: "EBUSY" }));
    rmFailures -= 1;
    throw Object.assign(new Error("injected removal failure"), {
      code: "EBUSY",
    });
  }
  return removeFile(...arguments_);
};

const stage = fs.mkdtemp;
fs.mkdtemp = async (...arguments_) => {
  if (
    mkdtempDelay !== undefined &&
    basename(String(arguments_[0])).startsWith(mkdtempDelay.prefix)
  )
    await delay(mkdtempDelay.ms);
  const directory = await stage(...arguments_);
  if (phase === "staging" && !signalled && owned(directory)) {
    signalled = true;
    await deliverAndObserve();
  }
  return directory;
};
syncBuiltinESMExports();
