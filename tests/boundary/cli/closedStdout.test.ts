import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import type { TestProcesses } from "../../support/process/processFixture.js";

/**
 * Run the CLI, closing its stdout reader after `bytes` (0: before any write).
 * `nodeArguments` precede the entry script.
 */
const runWithClosedReader = async (
  processes: TestProcesses,
  arguments_: readonly string[],
  bytes: number,
  nodeArguments: readonly string[] = [],
) => {
  const child = processes.spawn(
    process.execPath,
    [...nodeArguments, resolve("scripts/rea.mjs"), ...arguments_],
    { env: { PATH: process.env.PATH ?? "", REA_LOG_LEVEL: "silent" } },
  );
  let received = 0;
  if (bytes === 0) child.stdout.destroy();
  else
    child.stdout.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received >= bytes) child.stdout.destroy();
    });
  child.stdin.end();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const code = await new Promise<number | null>((done) =>
    child.once("close", done),
  );
  return { code, stderr, received };
};

// Windows reports a closed pipe reader through a different error path.
describe.skipIf(process.platform === "win32")(
  "CLI with a closed stdout",
  () => {
    cliTest.for([
      ["toon", ["capabilities", "--format", "toon"]],
      ["json", ["capabilities", "--format", "json"]],
      ["mcp doctor", ["mcp", "doctor", "--json"]],
    ] as const)(
      "stops quietly with the SIGPIPE status when the reader closes first ($0)",
      async ([, arguments_], { processes }) => {
        const result = await runWithClosedReader(processes, arguments_, 0);
        expect(result).toMatchObject({ code: 141, stderr: "" });
      },
    );

    cliTest.for(["json", "toon"] as const)(
      "keeps the command status when the reader closes after the complete %s diagnostic",
      async (format, { processes }) => {
        const args = [
          resolve("scripts/rea.mjs"),
          "demangle-swift",
          "missing",
          ...Array<string>(2048).fill("bad\nsymbol"),
          "--format",
          format,
        ];
        const env = { PATH: process.env.PATH ?? "", REA_LOG_LEVEL: "silent" };
        const reference = await processes.run(process.execPath, args, { env });
        expect(reference).toMatchObject({ exitCode: 1, stderr: "" });
        expect(reference.stdout).toContain("symbols.2047");
        const document = Buffer.from(reference.stdout);

        const child = processes.spawn(
          process.execPath,
          [
            "--import",
            resolve("tests/fixtures/stdoutReadCompletion.mjs"),
            ...args,
          ],
          { env: { ...env, REA_TEST_DOCUMENT_BYTES: String(document.length) } },
        );
        const chunks: Buffer[] = [];
        let received = 0;
        let stderr = "";
        child.stderr
          .setEncoding("utf8")
          .on("data", (text: string) => (stderr += text));
        child.stdout.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          received += chunk.length;
          if (received === document.length) {
            child.stdout.once("close", () => child.stdin.end("received"));
            child.stdout.destroy();
          }
        });
        const code = await new Promise<number | null>((done) =>
          child.once("close", done),
        );
        expect(Buffer.concat(chunks).equals(document)).toBe(true);
        expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
      },
    );

    // macOS can fail a write to a socket-pair stdout whose reader closed with
    // ENOTCONN instead of EPIPE; both mean the reader has gone.
    cliTest(
      "stops quietly with the SIGPIPE status when stdout reports ENOTCONN",
      async ({ processes }) => {
        const directory = await createTestTempDirectory("rea-enotconn-");
        const preload = join(directory, "stdout-enotconn.mjs");
        await writeFile(
          preload,
          `const disconnected = () => Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN", errno: -57, syscall: "write" });
process.stdout._write = (_chunk, _encoding, callback) => callback(disconnected());
process.stdout._writev = (_chunks, callback) => callback(disconnected());
`,
        );
        const result = await runWithClosedReader(
          processes,
          ["capabilities", "--format", "json"],
          Number.POSITIVE_INFINITY,
          ["--import", preload],
        );
        expect(result).toMatchObject({ code: 141, stderr: "", received: 0 });
      },
    );

    cliTest(
      "stops quietly when the reader closes during streamed JSON",
      async ({ processes }) => {
        const directory = await createTestTempDirectory("rea-closed-stdout-");
        const database = join(directory, "rows.db");
        const writer = new DatabaseSync(database);
        writer.exec("CREATE TABLE t (v TEXT)");
        const insert = writer.prepare("INSERT INTO t VALUES (?)");
        // 4 MiB of rows outlasts any pipe buffer, so writes continue after close.
        for (let row = 0; row < 64; row += 1) insert.run("x".repeat(65_536));
        writer.close();
        const result = await runWithClosedReader(
          processes,
          [
            "inspect-sqlite-database",
            database,
            "--table",
            "t",
            "--row-limit",
            "64",
            // Complete delivery streams the whole document instead of a summary.
            "--detail",
            "complete",
            "--format",
            "json",
          ],
          1,
        );
        expect(result.received).toBeGreaterThan(0);
        expect(result).toMatchObject({ code: 141, stderr: "" });
      },
    );
  },
);
