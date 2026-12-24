import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { createDarwinProcessRunTokenReader } from "../../dist/process/DarwinProcessRunTokenReader.js";
import { withVerifierCleanup } from "../lib/verifier-cleanup.mjs";

const dest = fileURLToPath(
  new URL("../../bridge/process/rea-process-token-reader", import.meta.url),
);
const reader = createDarwinProcessRunTokenReader();
await withVerifierCleanup(
  async () => copyFile(await reader.prepare(), dest, constants.COPYFILE_EXCL),
  [() => reader.close()],
);
