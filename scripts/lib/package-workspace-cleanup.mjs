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
  const batches = [[], []];
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    batches[count % 2].push(join(root, entry.name));
    count++;
  }
  if (count < 2) return;
  const results = await Promise.allSettled(batches.map(removeBatch));
  for (const result of results)
    if (result.status === "rejected") warnBeforeRetry(result.reason);
}
