#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseLinuxProcessStat } from "../../../dist/process/LinuxProcessStat.js";
import { parseLinuxProcessIds } from "../../../dist/process/LinuxProcessStatus.js";
import { completeEvidenceCliArguments } from "../../lib/complete-evidence.mjs";

const errno = (cause) =>
  typeof cause?.code === "string" && /^[A-Z0-9_]+$/u.test(cause.code)
    ? cause.code
    : "unavailable";

const observe = async (read, matches) => {
  try {
    return matches(await read()) ? "matched" : "mismatch";
  } catch (cause) {
    return errno(cause);
  }
};

// Inspect only this verifier and the child it starts under the Termux app UID.
const probeProcessOwnership = async () => {
  const token = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "-e",
      "process.stdin.resume(); setTimeout(() => process.exit(0), 10_000).unref();",
    ],
    {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, REA_TERMUX_PROCFS_PROBE: token },
    },
  );
  const closed = new Promise((resolve) =>
    child.once("close", (code) =>
      resolve(code === 0 ? "exited" : "abnormal-exit"),
    ),
  );
  child.stdin.on("error", () => {
    // The direct child may exit before the verifier closes its input.
  });
  let evidence;
  let childExit;
  try {
    await once(child, "spawn");
    assert.ok(Number.isSafeInteger(child.pid));
    const base = `/proc/${child.pid}`;
    const read = (path) =>
      readFile(path, { encoding: "utf8", signal: AbortSignal.timeout(2_000) });
    const observations = {
      visible_child: observe(
        () => readdir("/proc"),
        (entries) => entries.includes(String(child.pid)),
      ),
      self_identity: observe(
        () => read("/proc/self/stat"),
        (value) => parseLinuxProcessStat(value)?.pid === process.pid,
      ),
      child_identity: observe(
        () => read(`${base}/stat`),
        (value) => {
          const stat = parseLinuxProcessStat(value);
          return (
            stat?.pid === child.pid &&
            stat.parentPid === process.pid &&
            stat.processGroupId === child.pid
          );
        },
      ),
      child_credentials: observe(
        () => read(`${base}/status`),
        (value) =>
          parseLinuxProcessIds(value, "Uid")?.every(
            (uid) => uid === process.getuid(),
          ) === true,
      ),
      child_token: observe(
        () => read(`${base}/environ`),
        (value) =>
          value.split("\0").includes(`REA_TERMUX_PROCFS_PROBE=${token}`),
      ),
      termux_ps: observe(
        () => access(join(dirname(process.execPath), "ps"), constants.X_OK),
        () => true,
      ),
    };
    evidence = Object.fromEntries(
      await Promise.all(
        Object.entries(observations).map(async ([name, result]) => [
          name,
          await result,
        ]),
      ),
    );
  } finally {
    child.stdin.end();
    childExit = await closed;
  }
  return { ...evidence, probe_child_exit: childExit };
};

const execute = promisify(execFile);
assert.equal(process.platform, "android", "Run this verifier inside Termux");
assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, undefined);
// Import no browser provider here: the public dispatcher must establish its
// Android cache fallback before Playwright initializes in each subprocess.
const mcpDoctor = await execute(
  process.execPath,
  ["scripts/rea.mjs", "mcp", "doctor", "--format", "json"],
  { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
)
  .then(({ stdout }) => {
    assert.equal(JSON.parse(stdout).healthy, true, stdout);
    return "healthy";
  })
  .catch((cause) => {
    // Collect the independent Chromium result even when stdio startup fails.
    console.error("MCP doctor failed", cause);
    return "failed";
  });
if (mcpDoctor === "failed") {
  const ownershipInputs = await probeProcessOwnership().catch((cause) => ({
    unavailable: errno(cause),
  }));
  console.error(JSON.stringify({ process_ownership_inputs: ownershipInputs }));
}
const executable = `${process.env.PREFIX}/bin/chromium-browser`;
const { stdout: chromiumVersion } = await execute(executable, ["--version"], {
  timeout: 30_000,
});
const marker = "rea-termux-browser-smoke";
const server = createServer((_request, response) => {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html><body><h1>${marker}</h1></body></html>`);
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
try {
  const url = `http://127.0.0.1:${server.address().port}/smoke`;
  const scenario = {
    browser: { mode: "launch", executable_path: executable },
    start_url: { url },
    actions: [
      {
        step_id: "ready",
        action: "wait_for",
        locator: { kind: "css", selector: "h1" },
        state: "visible",
      },
    ],
    capture: { at_end: ["url", "dom"] },
  };
  const { stdout } = await execute(
    process.execPath,
    [
      "scripts/rea.mjs",
      ...(await completeEvidenceCliArguments([
        "capture-browser-scenario",
        JSON.stringify(scenario),
        "--json",
      ])),
    ],
    { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const evidence = JSON.parse(stdout);
  assert.equal(evidence.error, undefined, stdout);
  const capture = evidence.normalized_result;
  assert.ok(
    capture.steps.every((step) => step.status === "completed"),
    stdout,
  );
  const artifacts = capture.steps.at(-1).artifacts;
  assert.equal(artifacts.url.state, "captured", stdout);
  assert.equal(artifacts.url.value.url, url);
  assert.equal(artifacts.dom.state, "captured", stdout);
  assert.ok(artifacts.dom.value.text.includes(`<h1>${marker}</h1>`), stdout);
  assert.equal(capture.browser.cleanup, "terminated-owned-process");
  console.log(
    JSON.stringify({
      platform: process.platform,
      architecture: process.arch,
      node: process.version,
      chromium: chromiumVersion.trim(),
      mcp_doctor: mcpDoctor,
      url_capture: "passed",
      dom_capture: "passed",
      cleanup: capture.browser.cleanup,
    }),
  );
  if (mcpDoctor === "failed") process.exitCode = 1;
} finally {
  await new Promise((resolve, reject) =>
    server.close((cause) => (cause ? reject(cause) : resolve())),
  );
}
