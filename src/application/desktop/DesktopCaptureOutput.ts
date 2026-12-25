import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";

import { ArtifactResourceScope } from "../../resources/index.js";
import type { Evidence } from "../../domain/evidence.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";

export type OutputRefusal = "not_a_directory" | "foreign_owner" | "not_empty";

export const prepareOutputDirectory = async (
  output: string,
): Promise<{ readonly path: string } | { readonly refusal: OutputRefusal }> => {
  try {
    await mkdir(output, { recursive: true, mode: 0o700 });
  } catch (cause: unknown) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTDIR")
      return { refusal: "not_a_directory" };
    throw cause;
  }
  const stats = await lstat(output);
  if (!stats.isDirectory()) return { refusal: "not_a_directory" };
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid)
    return { refusal: "foreign_owner" };
  if ((await readdir(output)).length > 0) return { refusal: "not_empty" };
  if ((stats.mode & 0o077) !== 0) await chmod(output, 0o700);
  return { path: await realpath(output) };
};

export class CaptureFile {
  readonly partial: string;
  readonly #target: string;
  #created = false;
  readonly #unclosed = new ArtifactResourceScope();

  constructor(output: string) {
    this.partial = join(output, "capture.json.partial");
    this.#target = join(output, "capture.json");
  }

  async publish(evidence: Evidence): Promise<string> {
    const text = `${JSON.stringify(evidence, null, 2)}\n`;
    const handle = new OwnedFileHandle(await open(this.partial, "wx", 0o600));
    this.#created = true;
    const written = await handle.handle.writeFile(text).then(
      () => undefined,
      (cause: unknown) => ({ cause }),
    );
    const closed = await this.#unclosed.release({
      kind: "file-handle",
      resource: this.partial,
      handle,
    });
    if (written !== undefined) throw written.cause;
    if (closed.kind === "failed") throw closed.cause;
    await rename(this.partial, this.#target);
    this.#created = false;
    return this.#target;
  }

  close(): Promise<void> {
    return this.#unclosed.retryCleanup();
  }

  async discard(): Promise<void> {
    if (!this.#created) return;
    await rm(this.partial, { force: true });
    this.#created = false;
  }
}
