import { createInterface } from "node:readline";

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
      const { addonPath, addonIdentity, request } = payload;
      if (addon === undefined) {
        const module = { exports: {} };
        process.dlopen(module, addonPath);
        const image = await module.exports.call("loaded_image_verify", [
          addonPath,
        ]);
        if (
          image.volumeSerial !== addonIdentity.volumeSerial ||
          image.fileId !== addonIdentity.fileId
        )
          throw new Error(
            "Worker loaded a native image other than the verified one",
          );
        addon = module.exports;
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
