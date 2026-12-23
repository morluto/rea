import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { createTestProcessRegistry } from "../../tests/support/process/processFixture.js";

const worker = fileURLToPath(
  new URL("./SqliteDatabaseWorker.ts", import.meta.url),
);

const inspect = async (bytes: Buffer): Promise<unknown> => {
  const dir = await createTestTempDirectory("rea-sqlite-short-");
  const db = join(dir, "input.db");
  const request = join(dir, "request.json");
  const reply = join(dir, "reply.json");
  await writeFile(db, bytes);
  await writeFile(
    request,
    JSON.stringify({
      snapshot_path: db,
      reply_path: reply,
      input: { path: db },
    }),
  );
  const processes = createTestProcessRegistry();
  onTestFinished(() => processes.shutdown());
  const child = await processes.run(process.execPath, [
    "--import",
    import.meta.resolve("tsx"),
    worker,
    request,
  ]);
  expect(child.exitCode, child.stderr).toBe(0);
  return JSON.parse(await readFile(reply, "utf8")) as unknown;
};

it("reports a SQLite header cut before 100 bytes as truncated", async () => {
  const header = Buffer.from("SQLite format 3\0", "latin1");
  expect(await inspect(header)).toMatchObject({
    ok: false,
    reason: "truncated",
  });
  expect(
    await inspect(Buffer.concat([header, Buffer.alloc(84)])),
  ).toMatchObject({
    ok: false,
    reason: "malformed",
  });
});
