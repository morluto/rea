import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const require = createRequire(import.meta.url);
let loadedPath;
let addon;

const run = async () => {
  const lines = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      if (line.length === 0) continue;
      const payload = JSON.parse(line);
      const { addonPath, request } = payload;
      if (addon === undefined) {
        addon = require(addonPath);
        loadedPath = addonPath;
      } else if (loadedPath !== addonPath) {
        throw new Error("Worker received a mismatched native addon path");
      }
      const result = await addon.call("process_sample_snapshot", [request]);
      await new Promise((resolve, reject) => {
        process.stdout.write(`${JSON.stringify(result)}\n`, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  } finally {
    lines.close();
    process.stdin.destroy();
  }
};

run().catch((cause) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(`${message}\n`, () => {
    process.exit(1);
  });
});
