import { createRequire } from "node:module";

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const run = async () => {
  const raw = await readStdin();
  const payload = JSON.parse(raw);
  const { addonPath, request } = payload;
  const require = createRequire(import.meta.url);
  const addon = require(addonPath);
  const session = addon.call("ui_session_create", []);
  try {
    const result = await addon.call("ui_observe", [session, request]);
    process.stdout.write(JSON.stringify(result));
  } finally {
    try {
      addon.call("ui_session_close", [session]);
    } catch {
      // Process exit reclaims session resources if close throws.
    }
  }
};

run().catch((cause) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
