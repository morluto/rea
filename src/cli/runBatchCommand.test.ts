import {
  lstat,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import pino from "pino";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import type { BatchOptions } from "./batchCommands.js";
import type { BatchRecord } from "./batchCalls.js";
import { runBatchCommand } from "./runBatchCommand.js";

const list = { id: "list", tool: "list_unknowns", arguments: {} };

const refusedBatch = async (
  calls: unknown,
  options: Partial<BatchOptions> = {},
): Promise<unknown> => {
  const path = join(await createTestTempDirectory("rea-batch-calls-"), "calls");
  await writeFile(
    path,
    typeof calls === "string" ? calls : JSON.stringify(calls),
  );
  const records: BatchRecord[] = [];
  let failure: unknown;
  try {
    const outcome = await runBatchCommand({
      path,
      options: {
        jsonl: false,
        continue: false,
        stopOnError: false,
        ...options,
      },
      environment: {},
      logger: pino({ enabled: false }),
      signal: new AbortController().signal,
      emit: async (record) => {
        records.push(record);
      },
    });
    failure = outcome.failure;
  } catch (cause: unknown) {
    failure = cause;
  }
  expect(records).toEqual([]);
  expect(failure).toBeDefined();
  return failure;
};

const invalidCall = (...path: (string | number)[]) => ({
  issues: expect.arrayContaining([expect.objectContaining({ path })]),
});

it.each([
  [
    "text that is not JSON",
    "[",
    { projection: { details: { input_reason: "invalid-json" } } },
  ],
  ["duplicate IDs", [list, list], { userMessage: /IDs must be unique/u }],
  [
    "the target's ID",
    [{ ...list, id: "batch-open" }],
    { userMessage: /batch-open/u },
  ],
  ["extra fields", [{ ...list, extra: true }], invalidCall(0, "extra")],
  ["an unsafe numeric ID", [{ ...list, id: 2 ** 53 }], invalidCall(0, "id")],
  [
    "array arguments",
    [{ ...list, arguments: [] }],
    invalidCall(0, "arguments"),
  ],
])("refuses a call list with %s", async (_name, calls, expected) => {
  const failure = await refusedBatch(calls, { target: "/absent.exe" });
  if ("userMessage" in expected)
    expect(failure).toHaveProperty(
      "userMessage",
      expect.stringMatching(expected.userMessage),
    );
  else expect(failure).toMatchObject(expected);
});

it.each([
  [["../escape"]],
  [["CON"]],
  [["COM0"]],
  [["lpt0.review"]],
  [["x."]],
  [["A/a"]],
  [["A", "a"]],
  [[1, "1"]],
])("refuses result files for the IDs %j", async (ids) => {
  const root = await createTestTempDirectory("rea-batch-id-");
  expect(
    await refusedBatch(
      ids.map((id) => ({ ...list, id })),
      {
        out: join(root, "out"),
      },
    ),
  ).toMatchObject({
    userMessage: expect.stringContaining("unique portable basenames"),
  });
  expect(await readdir(root)).toEqual([]);
});

it.each([
  [undefined, ["existing.json"], { reason: "exists" }],
  [["out"], ["out", "list.json"], /distinct/u],
  [["out"], ["out", "list.json", "snapshot"], { reason: "missing" }],
  [["out", "nested"], ["out"], /distinct/u],
  [["existing.json"], undefined, { reason: "io" }],
  [["existing.json", "nested"], undefined, { reason: "io" }],
  [undefined, ["missing", "snapshot.json"], { reason: "missing" }],
] as const)(
  "refuses output %j with snapshot %j before writing",
  async (out, snapshot, expected) => {
    const root = await createTestTempDirectory("rea-batch-destinations-");
    const existing = join(root, "existing.json");
    await writeFile(existing, "caller owned");
    const failure = await refusedBatch([list], {
      ...(out === undefined ? {} : { out: join(root, ...out) }),
      ...(snapshot === undefined ? {} : { snapshot: join(root, ...snapshot) }),
    });
    if (expected instanceof RegExp)
      expect(failure).toMatchObject({
        userMessage: expect.stringMatching(expected),
      });
    else expect(failure).toMatchObject(expected);
    expect(await readdir(root)).toEqual(["existing.json"]);
    expect(await readFile(existing, "utf8")).toBe("caller owned");
  },
);

it.each(
  process.platform === "win32" ? ["/", "\\", "/.", "\\.."] : ["/", "/.", "/.."],
)("refuses a snapshot path that ends in %s", async (ending) => {
  const root = await createTestTempDirectory("rea-batch-snapshot-directory-");
  const path = join(root, "missing") + ending;
  expect(
    await refusedBatch([list], {
      out: join(root, "results"),
      snapshot: path,
    }),
  ).toMatchObject({ reason: "not-file", path });
  expect(await readdir(root)).toEqual([]);
});

it.runIf(process.platform !== "win32").each(["out", "snapshot"] as const)(
  "refuses a dangling link named by --%s",
  async (option) => {
    const root = await createTestTempDirectory("rea-batch-links-");
    const path = join(root, "list.json");
    await symlink("absent", path);
    expect(
      await refusedBatch([{ ...list, id: "first" }, list], {
        [option]: option === "out" ? root : path,
      }),
    ).toMatchObject({ reason: "exists", path });
    expect(await readdir(root)).toEqual(["list.json"]);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
  },
);

it.runIf(process.platform !== "win32")(
  "refuses a snapshot that aliases a result through a linked parent",
  async () => {
    const root = await createTestTempDirectory("rea-batch-parents-");
    const target = join(root, "selected");
    await mkdir(join(target, "child"), { recursive: true });
    const link = join(root, "link");
    await symlink(join(target, "child"), link);
    expect(
      await refusedBatch([list], {
        out: `${link}/../results`,
        snapshot: join(target, "results", "LIST.json"),
      }),
    ).toMatchObject({ userMessage: expect.stringContaining("distinct") });
    expect(await readdir(target)).toEqual(["child"]);
  },
);
