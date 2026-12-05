import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import type { ProgressUpdate } from "../ports/ProgressReporter.js";
import { ArtifactResourceScope } from "../resources/index.js";
import type { GhidraPackedProgram } from "./GhidraCheckpoint.js";
import { writeGhidraProfileArtifact } from "./GhidraFileArtifacts.js";
import { tailGhidraProgress } from "./GhidraProgress.js";

type TerminalStatus = "ready" | "failed" | "cancelled";
type Status = "starting" | "running" | TerminalStatus;

/** Owns one atomic, bounded status record for one admitted Ghidra attempt. */
export class GhidraRunStatus {
  readonly #startedAt = new Date().toISOString();
  readonly #resources = new ArtifactResourceScope();
  readonly #source: {
    kind: "fresh_analysis" | "completed_cache" | "pending_queue";
    packedSha256?: string;
    queueSha256?: string;
  };
  #timer: NodeJS.Timeout | undefined;
  #pending: Promise<void> | undefined;
  #progress: ProgressUpdate | undefined;
  #progressObservedAt: string | undefined;

  constructor(
    private readonly directory: string,
    private readonly runId: string,
    input: GhidraPackedProgram | undefined,
    private readonly onFailure: (cause: unknown) => void,
  ) {
    this.#source =
      input === undefined
        ? { kind: "fresh_analysis" }
        : input.queue === undefined
          ? { kind: "completed_cache", packedSha256: input.sha256 }
          : {
              kind: "pending_queue",
              packedSha256: input.sha256,
              queueSha256: input.queue.sha256,
            };
  }

  async start(): Promise<void> {
    await this.#publish("starting");
    this.#timer = setInterval(() => {
      if (this.#pending !== undefined) return;
      this.#pending = this.#observe(false)
        .then(() =>
          this.#publish(this.#progress === undefined ? "starting" : "running"),
        )
        .finally(() => {
          this.#pending = undefined;
        });
    }, 2_000);
    this.#timer.unref();
  }

  async finish(
    status: TerminalStatus,
    details: {
      readonly completedProgramSha256?: string;
      readonly failureKind?: string;
    } = {},
  ): Promise<void> {
    clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#pending;
    await this.#observe(true);
    await this.#publish(status, details);
    await this.#resources
      .close()
      .catch((cause: unknown) => this.#failed(cause));
  }

  async #observe(preferCounted: boolean): Promise<void> {
    const latest = await tailGhidraProgress(
      join(this.directory, "ghidra.log"),
      this.#resources,
      undefined,
      preferCounted ? { preferCounted: true } : {},
    ).catch(() => undefined);
    if (latest === undefined) return;
    const message = utf8HeadExcerpt(latest.message, 2048).text;
    if (
      this.#progress?.message === message &&
      this.#progress.phase === latest.phase
    )
      return;
    this.#progress = { ...latest, message };
    this.#progressObservedAt = new Date().toISOString();
  }

  async #publish(
    status: Status,
    details: {
      readonly completedProgramSha256?: string;
      readonly failureKind?: string;
    } = {},
  ): Promise<void> {
    const pending = join(this.directory, `.status-${randomUUID()}.tmp`);
    try {
      await writeGhidraProfileArtifact(
        pending,
        JSON.stringify({
          version: 1,
          runId: this.runId,
          startedAt: this.#startedAt,
          updatedAt: new Date().toISOString(),
          status,
          source: this.#source,
          ...(this.#progress === undefined
            ? {}
            : {
                progress: this.#progress,
                progressObservedAt: this.#progressObservedAt,
              }),
          ...details,
        }) + "\n",
        this.#resources,
      );
      await rename(pending, join(this.directory, "status.json"));
    } catch (cause: unknown) {
      this.#failed(cause);
      await rm(pending, { force: true }).catch((cleanup: unknown) =>
        this.#failed(cleanup),
      );
    }
  }

  #failed(cause: unknown): void {
    try {
      this.onFailure(cause);
    } catch {
      /* failure reporting is observational */
    }
  }
}
