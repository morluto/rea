import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { build, buildBinary } from "plist";
import { expect } from "vitest";

import { keyedArchiveResultSchema } from "../../../src/domain/apple/keyedArchive.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";

const readKeyedArchiveCli = async (
  cli: TestCli,
  path: string,
  arguments_: readonly string[] = [],
) => {
  const output = await cli.run({
    arguments: ["inspect-keyed-archive", path, ...arguments_, "--json"],
    environment: {
      REA_LOG_LEVEL: "silent",
      REA_ANALYSIS_PROVIDER: "auto",
    },
  });
  expect(output.exitCode, output.stderr).toBe(0);
  return keyedArchiveResultSchema.parse(
    parseEvidence(output.json).normalized_result,
  );
};

const readKeyedArchiveOnBothSurfaces = async (cli: TestCli, path: string) => {
  const result = await readKeyedArchiveCli(cli, path);
  const call = await cli.sharedMcpCall?.();
  if (call === undefined) throw new Error("Expected a stdio MCP session");
  const opened = await call("open_binary", { path });
  expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
  const mcp = await call("inspect_keyed_archive", {});
  expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
  expect(
    keyedArchiveResultSchema.parse(
      parseEvidence(mcp.structuredContent).normalized_result,
    ),
  ).toEqual(result);
  return result;
};

cliTest.for(["xml", "binary"] as const)(
  "distinguishes serialized scalar objects from lookalike dictionaries in a %s keyed archive",
  async (format, { cli }) => {
    const root = await createTestTempDirectory("rea-keyed-scalar-kinds-");
    const uid = (value: number) =>
      format === "binary" ? { UID: value } : { CF$UID: value };
    const archive = {
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $top: { root: uid(12), data: uid(1) },
      $objects: [
        "$null",
        Buffer.from("deadbeef", "hex"),
        new Date("2001-01-01T00:00:00.000Z"),
        9007199254740992,
        "hello",
        42,
        1.5,
        Number.POSITIVE_INFINITY,
        { $plist_type: "data", base64: "3q2+7w==" },
        { $plist_type: "date", iso8601: "2001-01-01T00:00:00.000Z" },
        { $plist_type: "real", value: 0 },
        [uid(1)],
        { $class: uid(13), payload: uid(1) },
        { $classname: "ScalarHolder", $classes: ["ScalarHolder", "NSObject"] },
      ],
    };
    const bytes = Buffer.from(
      format === "binary" ? buildBinary(archive) : build(archive),
    );
    const path = join(root, "archive.plist");
    await writeFile(path, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const result = await readKeyedArchiveOnBothSurfaces(cli, path);
    expect(result.archive_sha256).toBe(digest);
    expect(result.archive_format).toBe(
      format === "binary" ? "binary-plist" : "xml-plist",
    );
    expect(result.objects.map(({ kind }) => kind)).toEqual([
      "nil",
      "scalar",
      "scalar",
      "scalar",
      "scalar",
      "scalar",
      "scalar",
      "scalar",
      "dictionary",
      "dictionary",
      "dictionary",
      "array",
      "archived-object",
      "class-descriptor",
    ]);
    for (const [scalar, dictionary] of [
      [1, 8],
      [2, 9],
    ] as const) {
      expect(result.objects[scalar]?.value).toEqual(
        result.objects[dictionary]?.value,
      );
      expect(result.objects[scalar]?.status).toBe("observed");
    }
    expect(result.objects[1]?.value).toEqual({
      $plist_type: "data",
      base64: "3q2+7w==",
    });
    expect(result.objects[2]?.value).toEqual({
      $plist_type: "date",
      iso8601: "2001-01-01T00:00:00.000Z",
    });
    expect(result.objects[7]?.value).toEqual({
      $plist_type: "real",
      value: "+infinity",
    });
    expect(result.objects[10]?.value).toEqual({
      $plist_type: "real",
      value: 0,
    });
    expect(result.objects[12]).toMatchObject({
      class_id: 13,
      class_name: "ScalarHolder",
      status: "unknown-class",
    });
    expect(result.references).toContainEqual(
      expect.objectContaining({
        source: 12,
        path: ["payload"],
        target: 1,
        status: "resolved",
      }),
    );
    expect(result.limitations).toContainEqual(
      expect.stringMatching(/\b1 non-finite real value.*JSON number/iu),
    );

    const page = await readKeyedArchiveCli(cli, path, [
      "--root",
      "data",
      "--offset",
      "1",
      "--limit",
      "2",
    ]);
    expect(page.objects).toEqual(result.objects.slice(1, 3));
    expect(page).toMatchObject({
      archive_sha256: digest,
      total_objects: 14,
      offset: 1,
      next_offset: 3,
      truncated: true,
    });
    expect(Object.keys(page.roots)).toEqual(["data"]);
    expect(page.references).toEqual([
      expect.objectContaining({
        source: null,
        path: ["data"],
        target: 1,
        status: "resolved",
      }),
    ]);
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  },
);

cliTest(
  "reports a keyed archive without roots through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-keyed-no-roots-");
    const path = join(root, "archive.plist");
    await writeFile(
      path,
      build({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $objects: ["$null"],
        $top: new Uint8Array([0]),
      }),
    );
    const refusal = {
      code: "unsupported_target",
      details: {
        failure_kind: "malformed",
        reason: expect.stringContaining("Keyed archive has no $top roots"),
      },
    };
    const output = await cli.run({
      arguments: ["inspect-keyed-archive", path, "--json"],
    });
    expect(output.exitCode).toBe(1);
    expect(output.json).toMatchObject(refusal);
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path });
    const reply = await call("inspect_keyed_archive", {});
    expect(parseMcpToolError(reply).error).toMatchObject(refusal);
  },
);
