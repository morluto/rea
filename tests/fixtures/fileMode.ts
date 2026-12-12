import { chmod, writeFile } from "node:fs/promises";

/**
 * Write a fixture file whose permission bits are exactly `mode`.
 *
 * `writeFile`'s `mode` applies only when it creates the file, and the process
 * umask filters it: under a private umask such as `077`, common on hardened
 * hosts and in agent sandboxes, a requested `0o640` becomes `0o600`. A test
 * that then expects production to preserve the group bit would fail without
 * any production defect, so set the mode explicitly after writing.
 */
export const writeFileWithMode = async (
  path: string,
  data: string | Uint8Array,
  mode: number,
): Promise<void> => {
  await writeFile(path, data);
  await chmod(path, mode);
};
