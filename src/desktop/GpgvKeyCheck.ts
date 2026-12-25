import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ArtifactResourceScope,
  assertArtifactReadActive,
} from "../resources/index.js";
import {
  dearmorPublicKeys,
  isArmoredKey,
  validSignature,
  type ValidSignature,
} from "../domain/desktop/aptRepositories.js";
import { verifyingKey } from "../domain/desktop/openPgpKeys.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { readHostFile } from "./HostFileRead.js";
import type { QueryRunner } from "./HostQuery.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const FILE_MAX_BYTES = 1024 * 1024;

const released = (release: readonly string[]): string =>
  release[0] ?? "its release file";

export interface VerifiedKey {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly format: "armored" | "binary";
  readonly fingerprint: string;
}

export interface HeldKey {
  readonly path: string;
  readonly bytes: Buffer;
}

class GpgvKeyCheck {
  #root: PrivateRuntimeRoot | undefined;
  #keyrings = 0;
  readonly #reads = new Map<string, Buffer | "missing" | "unreadable">();

  constructor(
    private readonly runQuery: QueryRunner,
    private readonly signal: AbortSignal | undefined,
  ) {}

  get root(): PrivateRuntimeRoot | undefined {
    return this.#root;
  }

  async #read(path: string): Promise<Buffer | "missing" | "unreadable"> {
    const read =
      this.#reads.get(path) ??
      (await readHostFile(path, FILE_MAX_BYTES, this.signal));
    this.#reads.set(path, read);
    return read;
  }

  async firstVerifying(
    candidates: readonly string[],
    release: readonly string[],
  ): Promise<VerifiedKey | { readonly reason: string }> {
    const unreadable: string[] = [];
    for (const path of candidates) {
      const bytes = await this.#read(path);
      if (bytes === "unreadable") unreadable.push(path);
      if (typeof bytes === "string") continue;
      const verified = await this.#verifying({ path, bytes }, release);
      if (verified !== undefined) return verified;
    }
    return {
      reason: `no candidate key (${candidates.join(", ")}) verifies ${released(release)}${unreadable.length === 0 ? "" : `; unreadable: ${unreadable.join(", ")}`}`,
    };
  }

  async heldVerifying(
    key: HeldKey,
    release: readonly string[],
  ): Promise<VerifiedKey | { readonly reason: string }> {
    return (
      (await this.#verifying(key, release)) ?? {
        reason: `the key the Signed-By field of ${key.path} holds does not verify ${released(release)}`,
      }
    );
  }

  async #verifying(
    key: { readonly path: string; readonly bytes: Buffer },
    release: readonly string[],
  ): Promise<VerifiedKey | { readonly reason: string } | undefined> {
    const signature = await this.#verify(key.bytes, release);
    if (signature === "missing")
      return {
        reason:
          "gpgv is not installed, so no key could be checked against the repository's signature",
      };
    if (signature === undefined) return undefined;
    const kept = verifyingKey(key.bytes, signature.primary);
    if (!kept.ok)
      return {
        reason: `${key.path} verifies ${released(release)}, but ${kept.error}`,
      };
    return {
      path: key.path,
      ...kept.value,
      sha256: sha256Hex(kept.value.bytes),
      fingerprint: signature.primary,
    };
  }

  async #verify(
    key: Buffer,
    release: readonly string[],
  ): Promise<ValidSignature | "missing" | undefined> {
    const keyring = isArmoredKey(key) ? dearmorPublicKeys(key) : key;
    if (keyring === undefined) return undefined;
    this.#root ??= await PrivateRuntimeRoot.create({ prefix: "rea-apt-keys-" });
    const path = join(this.#root.path, `keyring-${String(this.#keyrings)}.gpg`);
    this.#keyrings += 1;
    await writeFile(path, keyring, { mode: 0o600, flag: "wx" });
    const outcome = await this.runQuery(
      "gpgv",
      [
        "--homedir",
        this.#root.path,
        "--status-fd",
        "1",
        "--keyring",
        path,
        ...release,
      ],
      this.signal,
    );
    if (outcome === "missing") return "missing";
    return typeof outcome === "object"
      ? validSignature(outcome.stdout)
      : undefined;
  }
}

export const withGpgvKeyCheck = async <Value>(
  runQuery: QueryRunner,
  signal: AbortSignal | undefined,
  use: (
    check: Pick<GpgvKeyCheck, "firstVerifying" | "heldVerifying">,
  ) => Promise<Value>,
): Promise<Value> => {
  const check = new GpgvKeyCheck(runQuery, signal);
  let outcome:
    | { readonly kind: "completed"; readonly value: Value }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    outcome = { kind: "completed", value: await use(check) };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  const root = check.root;
  if (root !== undefined) {
    const resources = new ArtifactResourceScope();
    const removed = await resources.release({
      kind: "private-runtime-root",
      resource: root.path,
      root,
    });
    if (removed.kind === "failed")
      throw resources.cleanupFailure(outcome, [removed]);
  }
  if (outcome.kind === "failed") throw outcome.cause;
  assertArtifactReadActive(signal);
  return outcome.value;
};
