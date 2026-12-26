import { rmSync } from "node:fs";
import { workerData } from "node:worker_threads";

for (const directory of workerData)
  rmSync(directory, { recursive: true, force: true });
