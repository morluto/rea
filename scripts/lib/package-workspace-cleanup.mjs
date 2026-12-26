import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const warnBeforeRetry = (cause) => {
  process.emitWarning(
    `Package directory cleanup deferred to fixture release: ${String(cause)}`,
  );
};

async function removeBatch(paths) {
  const worker = new Worker(
    new URL("./remove-package-directories.mjs", import.meta.url),
    {
      workerData: paths,
      execArgv: [],
    },
  );
  worker.once("error", warnBeforeRetry);
  await new Promise((resolve) => worker.once("exit", resolve));
}

export async function removePackageSubdirectories(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (cause) => {
      warnBeforeRetry(cause);
      return [];
    },
  );
  const paths = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name));
  if (paths.length < 2) return;
  const split = Math.ceil(paths.length / 2);
  const results = await Promise.allSettled([
    removeBatch(paths.slice(0, split)),
    removeBatch(paths.slice(split)),
  ]);
  for (const result of results)
    if (result.status === "rejected") warnBeforeRetry(result.reason);
}
