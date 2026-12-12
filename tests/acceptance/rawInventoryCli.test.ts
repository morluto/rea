import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { basename, dirname, join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

/** One zlib stream embedded in noise at offset 64, so the file has no recognized root format. */
const fixture = async (): Promise<{ path: string; decodedLength: number }> => {
  const root = await createTestTempDirectory("rea-raw-inventory-cli-");
  const path = join(root, "pack.bin");
  const decoded = Buffer.from("payload ".repeat(256));
  const stream = deflateSync(decoded, { level: 9 });
  await writeFile(
    path,
    Buffer.concat([Buffer.alloc(64, 0xaa), stream, Buffer.alloc(64, 0xaa)]),
  );
  return { path, decodedLength: decoded.length };
};

cliTest(
  "inventories an unrecognized file through the public CLI",
  async ({ cli }) => {
    const { path, decodedLength } = await fixture();
    const result = await cli.run({
      arguments: ["inspect-raw-inventory", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_raw_inventory").outputSchema.parse(
      result.json,
    );
    const report = evidence.normalized_result;
    expect(report.verdict).toBe("unrecognised");
    const candidate = report.candidates.find(
      (entry) => entry.kind === "zlib-stream",
    );
    expect(candidate).toMatchObject({ offset: 64 });
    expect(candidate?.probe).toMatchObject({
      decoded_bytes: decodedLength,
      clean_end: true,
    });
  },
);

cliTest("reads a raw file slice through the public CLI", async ({ cli }) => {
  const { path } = await fixture();
  const result = await cli.run({
    arguments: [
      "read-file-bytes",
      path,
      "--offset",
      "64",
      "--length",
      "4",
      "--json",
    ],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = toolContract("read_file_bytes").outputSchema.parse(
    result.json,
  );
  expect(evidence.normalized_result.window).toEqual({ offset: 64, length: 4 });
});

cliTest(
  "resolves relative paths for both raw inventory commands",
  async ({ cli }) => {
    const { path } = await fixture();
    for (const [command, options, contract] of [
      ["inspect-raw-inventory", [], "inspect_raw_inventory"],
      ["read-file-bytes", ["--length", "4"], "read_file_bytes"],
    ] as const) {
      const result = await cli.run({
        arguments: [command, basename(path), ...options, "--json"],
        cwd: dirname(path),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const evidence = toolContract(contract).outputSchema.parse(result.json);
      expect(evidence.normalized_result.artifact.path).toBe(path);
    }
  },
);

cliTest("refuses a read longer than the ceiling", async ({ cli }) => {
  const { path } = await fixture();
  const result = await cli.run({
    arguments: ["read-file-bytes", path, "--length", "4097", "--json"],
  });
  expect(result.exitCode).not.toBe(0);
});

cliTest("forwards paging and probe limits from the CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-raw-inventory-cli-page-");
  const path = join(root, "two.bin");
  const first = deflateSync(Buffer.from("one ".repeat(128)), { level: 9 });
  const second = deflateSync(Buffer.from("two ".repeat(128)), { level: 9 });
  await writeFile(path, Buffer.concat([first, Buffer.alloc(16), second]));
  const result = await cli.run({
    arguments: [
      "inspect-raw-inventory",
      path,
      "--max-candidates",
      "1",
      "--no-probe-streams",
      "--json",
    ],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const report = toolContract("inspect_raw_inventory").outputSchema.parse(
    result.json,
  ).normalized_result;
  expect(report.candidates).toHaveLength(1);
  expect(report.candidates[0]).toMatchObject({
    kind: "zlib-stream",
    offset: 0,
    probe: null,
  });
  expect(report.complete).toBe(false);
  expect(report.next_offset).not.toBeNull();
});
