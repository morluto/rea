#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createVerifierCommands } from "../../lib/verify-commands.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../lib/verifier-fixture.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "../../lib/verifier-run.mjs";

import { copyFixtureInstallation } from "./fixture-installation.mjs";

const suppliedInstallation = process.env.GHIDRA_INSTALL_DIR;
assert.ok(
  suppliedInstallation && isAbsolute(suppliedInstallation),
  "Set GHIDRA_INSTALL_DIR to a Ghidra distribution with the hosted worker",
);
assert.ok(["darwin", "linux"].includes(process.platform));
const fixture = await VerifierFixture.open({ prefix: "rea-hb-" });
const run = createVerifierRun();
const commands = await createVerifierCommands();
fixture.releaseAfter(() => commands.close());

async function waitForFile(path, signal) {
  for (;;) {
    signal.throwIfAborted();
    try {
      await access(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(25, undefined, { signal });
    }
  }
}

async function connectToBridge(endpoint, signal) {
  for (;;) {
    signal.throwIfAborted();
    const socket = createConnection(endpoint);
    try {
      await once(socket, "connect", { signal });
      return socket;
    } catch (error) {
      socket.destroy();
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
      await delay(25, undefined, { signal });
    }
  }
}

await withVerifierFixture(fixture, async () => {
  const installation = await copyFixtureInstallation(
    suppliedInstallation,
    fixture.path,
  );
  const path = (name) => join(fixture.path, name);
  const source = path("fixture.c");
  const binary = path("fixture");
  const scripts = path("scripts");
  await mkdir(scripts);
  await writeFile(
    source,
    "__attribute__((noinline)) int first_probe(int x) { return x + 7; }\n" +
      "__attribute__((noinline)) int second_probe(int x) { return x * 3; }\n" +
      "__attribute__((noinline)) int inferred_probe(int x) { return x + 13; }\n" +
      "int main(int argc, char **argv) { return inferred_probe(second_probe(first_probe(argc))); }\n",
  );
  await commands.exec("cc", ["-g", "-O1", source, "-o", binary], {
    timeout: 30_000,
  });
  const inferredAddress = path("inferred-address.txt");
  await writeFile(
    join(scripts, "PrepareHostedBridgeFixture.java"),
    `
import java.nio.file.*;
import ghidra.app.script.GhidraScript;
public class PrepareHostedBridgeFixture extends GhidraScript {
    @Override
    public void run() throws Exception {
        for (var f : currentProgram.getFunctionManager().getFunctions(true)) {
            if (f.getName().replaceFirst("^_", "").equals("inferred_probe")) {
                var entry = f.getEntryPoint();
                if (!currentProgram.getFunctionManager().removeFunction(entry) ||
                    currentProgram.getListing().getInstructionAt(entry) == null) {
                    throw new IllegalStateException("Could not prepare undefined function");
                }
                Files.writeString(Path.of(getScriptArgs()[0]), "0x" + entry);
                return;
            }
        }
        throw new IllegalStateException("Fixture function was unavailable");
    }
}
`,
  );
  const projects = path("projects");
  await mkdir(projects);
  const jobs = path("jobs");
  await mkdir(jobs, { mode: 0o700 });
  const worker = join(installation, "support", "hosted-worker");
  const runner = path("runner.cjs");
  const hold = path("hold");
  const entered = path("worker-entered");
  // Slow a verifier-owned request before the ordinary worker consumes its
  // command so the cancellation can be delivered while the Java call is live.
  await writeFile(
    runner,
    `
const { existsSync, writeFileSync } = require("node:fs");
const hold = ${JSON.stringify(hold)};
const execute = () => require(${JSON.stringify(join(worker, "runner.cjs"))});
if (existsSync(hold)) {
  writeFileSync(${JSON.stringify(entered)}, "");
  const wait = setInterval(() => {
    if (!existsSync(hold)) {
      clearInterval(wait);
      execute();
    }
  }, 25);
} else { execute(); }
`,
  );
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const endpoint = path("bridge.sock");
  const token = randomUUID();
  const descriptor = path("descriptor.json");
  const properties = await readFile(
    join(installation, "Ghidra", "application.properties"),
    "utf8",
  );
  const version = properties.match(/^application\.version=(.+)$/m)?.[1].trim();
  assert.ok(version);
  await writeFile(
    descriptor,
    JSON.stringify({
      transport: "unix-socket",
      endpoint_path: endpoint,
      token,
      run_id: randomUUID(),
      target_sha256: digest(await readFile(binary)),
      provider_version: version,
      profile_digest: digest("hosted-bridge-verification"),
      hosted_function_worker: {
        root: jobs,
        identity: digest(await readFile(runner)),
        node: process.execPath,
        runner,
        module: join(worker, "decompile.wasm"),
        program_sha256: null,
      },
    }),
    { mode: 0o600 },
  );
  const bridgeScripts = fileURLToPath(
    new URL("../../../bridge/ghidra", import.meta.url),
  );
  const home = path("home");
  const temp = path("java-tmp");
  await Promise.all([
    mkdir(home, { mode: 0o700 }),
    mkdir(temp, { mode: 0o700 }),
  ]);
  const processResult = commands.exec(
    join(installation, "support", "analyzeHeadless"),
    [
      projects,
      "bridge",
      "-deleteProject",
      "-import",
      binary,
      "-scriptPath",
      `${scripts};${bridgeScripts}`,
      "-postScript",
      "PrepareHostedBridgeFixture.java",
      inferredAddress,
      "-postScript",
      "ReaGhidraBridge.java",
      descriptor,
    ],
    {
      // Ghidra must not reuse the caller's settings or script cache.
      env: {
        ...process.env,
        HOME: home,
        TMPDIR: temp,
        XDG_CONFIG_HOME: path("config"),
        XDG_CACHE_HOME: path("cache"),
        XDG_DATA_HOME: path("data"),
        JAVA_TOOL_OPTIONS: "",
        _JAVA_OPTIONS: "",
        GHIDRA_JAVA_OPTIONS: "",
        GHIDRA_HEADLESS_JAVA_OPTIONS: "",
        JDK_JAVA_OPTIONS: [`-Duser.home=${home}`, `-Djava.io.tmpdir=${temp}`]
          .map((arg) => JSON.stringify(arg))
          .join(" "),
      },
      timeout: 180_000,
    },
  );
  // Keep a rejected command observed even if setup times out before connect.
  processResult.catch(() => undefined);
  const socket = await Promise.race([
    connectToBridge(endpoint, AbortSignal.timeout(90_000)),
    processResult.then(({ stderr, stdout }) => {
      throw new Error(`Bridge exited before listening.\n${stderr}\n${stdout}`);
    }),
  ]);
  const lines = createInterface({ input: socket });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  const send = (method, params) => {
    const requestId = ++id;
    socket.write(
      JSON.stringify({ id: requestId, token, method, params }) + "\n",
    );
    return requestId;
  };
  const receive = async (requestId) => {
    const reply = await replies.next();
    assert.equal(reply.done, false);
    const result = JSON.parse(reply.value);
    assert.equal(result.id, requestId);
    return result;
  };
  const ask = (method, params) => receive(send(method, params));
  const decompile = (procedure) =>
    ask("procedure_pseudo_code", { document: null, procedure });
  const name = (symbol) =>
    process.platform === "darwin" ? `_${symbol}` : symbol;
  const inferred = (await readFile(inferredAddress, "utf8")).trim();
  try {
    const firstAddress = await ask("procedure_address", {
      document: null,
      procedure: name("first_probe"),
    });
    assert.equal(firstAddress.ok, true, JSON.stringify(firstAddress));
    const annotation = "annotated_first_probe";
    const edit = await ask("set_address_name", {
      document: null,
      address: firstAddress.result,
      name: annotation,
    });
    assert.equal(edit.ok, true, JSON.stringify(edit));
    const first = await decompile(annotation);
    assert.equal(first.ok, true, JSON.stringify(first));
    const inferredResult = await decompile(inferred);
    const priorListing = await ask("procedure_address", {
      document: null,
      procedure: inferred,
    });
    await writeFile(hold, "");
    const second = send("procedure_pseudo_code", {
      document: null,
      procedure: name("second_probe"),
    });
    await waitForFile(entered, AbortSignal.timeout(60_000));
    send("cancel", { request_id: second });
    const response = receive(second);
    // Bound the red control without closing the socket while work is active.
    const cancelled = await Promise.race([
      response,
      delay(5_000).then(() => undefined),
    ]).finally(() => rm(hold));
    // Let the red control finish after the test releases the sentinel so its
    // failure reports the missing cancellation instead of a forced shutdown.
    await response;
    const retry = await decompile(name("second_probe"));
    const readback = await ask("address_name", {
      document: null,
      address: firstAddress.result,
    });
    const hostedRevisions = (await readdir(jobs)).filter((entry) =>
      entry.startsWith("hosted-"),
    );
    const shutdown = await ask("shutdown", {});
    await processResult;
    assert.equal(shutdown.ok, true);
    const actual = {
      inferredNativeFallback:
        inferredResult.ok &&
        /\+ (?:0xd|13)\b/u.test(inferredResult.result.value),
      inferredBoundary: JSON.stringify(inferredResult.result ?? "").includes(
        "an entry inferred",
      ),
      inferredLocationStillUndefined:
        priorListing.error?.code === "procedure_not_found",
      cancelledLaterHostedCall:
        cancelled?.error?.code === "decompile_cancelled",
      sameSessionRetry:
        retry.ok && JSON.stringify(retry.result).includes("second_probe"),
      unsavedNameRetained: readback.result === annotation,
      sameFrozenRevision: hostedRevisions.length === 1,
    };
    assert.deepEqual(
      actual,
      {
        inferredNativeFallback: true,
        inferredBoundary: true,
        inferredLocationStillUndefined: true,
        cancelledLaterHostedCall: true,
        sameSessionRetry: true,
        unsavedNameRetained: true,
        sameFrozenRevision: true,
      },
      JSON.stringify({ inferredResult, priorListing, cancelled, retry }),
    );
    console.log(JSON.stringify(actual));
  } finally {
    lines.close();
    socket.destroy();
  }
});

assertVerifierCleanupComplete((await completeVerifierRun(run)).process_lineage);
