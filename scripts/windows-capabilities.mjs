#!/usr/bin/env node

import { importVerifierSource } from "./lib/verifier-source-loader.mjs";
const { probeWindowsCapabilities } = await importVerifierSource(
  new URL("./lib/windows-capabilities.mts", import.meta.url).href,
  import.meta.url,
);

const report = await probeWindowsCapabilities();
await new Promise((resolveOutput) =>
  process.stdout.write(`${JSON.stringify(report)}\n`, resolveOutput),
);

process.exit(0);
