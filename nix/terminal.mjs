import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(
  join(process.argv[2], "lib/node_modules/rea-agents/package.json"),
);
assert.throws(() => require.resolve("frida"), { code: "MODULE_NOT_FOUND" });
const { spawn } = require("@lydell/node-pty");
const terminal = spawn(process.execPath, ["--version"], {
  name: "xterm",
  cwd: process.env.HOME,
  env: process.env,
});
await new Promise((resolve, reject) => {
  let output = "";
  const timer = setTimeout(() => {
    terminal.kill();
    reject(new Error("Native terminal did not exit"));
  }, 10_000);
  terminal.onData((data) => {
    output += data;
  });
  terminal.onExit(({ exitCode }) => {
    clearTimeout(timer);
    try {
      assert.equal(exitCode, 0);
      assert.equal(output.trim(), process.version);
      resolve();
    } catch (error) {
      reject(error);
    }
  });
});
