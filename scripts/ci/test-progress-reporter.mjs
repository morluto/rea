import { closeSync, openSync, writeFileSync } from "node:fs";

/** @typedef {import("vitest/node").Reporter} Reporter */
/** @typedef {import("vitest/node").TestModule} TestModule */

const REPORT_INTERVAL_MS = 30_000;
const ACTIVE_SAMPLE_SIZE = 5;

/** @implements {Reporter} */
export default class TestProgressReporter {
  /** @type {Map<string, { file: string, since: number }>} */
  #active = new Map();
  /** @type {string | undefined} */
  #journal;
  /** @type {number | undefined} */
  #journalFd;
  #total = 0;
  #completed = 0;
  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  /** @param {import("vitest/node").Vitest} context */
  onInit(context) {
    // Nested Vitest runs must not write to the parent shard's journal.
    this.#journal = process.env.REA_SHARD_JOURNAL;
    delete process.env.REA_SHARD_JOURNAL;
    context.onClose(() => {
      this.#stop();
      this.#closeJournal();
    });
  }

  /** @param {ReadonlyArray<unknown>} specifications */
  onTestRunStart(specifications) {
    this.#stop();
    this.#active.clear();
    this.#completed = 0;
    this.#total = specifications.length;
    this.#timer = setInterval(() => this.#logProgress(), REPORT_INTERVAL_MS);
    this.#timer.unref();
  }

  /** @param {Pick<TestModule, "id" | "relativeModuleId">} module */
  onTestModuleQueued(module) {
    const first = this.#active.size === 0 && this.#completed === 0;
    this.#active.set(module.id, {
      file: module.relativeModuleId,
      since: performance.now(),
    });
    this.#record("queued", module.relativeModuleId);
    if (first) this.#logProgress();
  }

  /** @param {Pick<TestModule, "id">} module */
  onTestModuleEnd(module) {
    const active = this.#active.get(module.id);
    if (!active) return;
    this.#active.delete(module.id);
    this.#completed += 1;
    this.#record("ended", active.file);
  }

  /** @param {"queued" | "ended"} event @param {string} file */
  #record(event, file) {
    if (!this.#journal) return;
    try {
      this.#journalFd ??= openSync(this.#journal, "a");
      writeFileSync(
        this.#journalFd,
        JSON.stringify({ event, file, ms: Math.floor(performance.now()) }) +
          "\n",
      );
    } catch (error) {
      this.#journal = undefined;
      this.#closeJournal();
      console.warn("[test-shard] Progress journal disabled", error);
    }
  }

  #closeJournal() {
    const journalFd = this.#journalFd;
    this.#journalFd = undefined;
    if (journalFd !== undefined) closeSync(journalFd);
  }

  onTestRunEnd() {
    this.#stop();
    this.#closeJournal();
  }

  #stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #logProgress() {
    const now = performance.now();
    const oldestActive = [
      ...this.#active.values().take(ACTIVE_SAMPLE_SIZE),
    ].map(({ file, since }) => ({
      file,
      seconds: Math.floor((now - since) / 1_000),
    }));
    console.log(
      `[test-shard] ${this.#completed}/${this.#total} modules completed, ${this.#active.size} active. Oldest active: ${JSON.stringify(oldestActive)}`,
    );
  }
}
