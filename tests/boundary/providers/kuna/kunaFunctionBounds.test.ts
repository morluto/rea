import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect } from "vitest";

import { AnalysisProviderRegistry } from "../../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../../src/application/binary/BinarySessionComposition.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { KunaProvider } from "../../../../src/kuna/KunaProvider.js";
import { createServer } from "../../../../src/server/createServer.js";
import { parseMcpToolError } from "../../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../../support/mcp/mcpFixture.js";
import { fakeKunaCalls, writeFakeKuna } from "./fakeKuna.js";
import { FUNCTIONS, writeKunaTarget } from "./kunaSessionFixture.js";

const MAP = "# from .pdata\n0x1000-0x1080=merged\n0x3000-0x3010\n";

const boundsTest = mcpTest.extend<{
  bounds: {
    readonly target: string;
    readonly map: string;
    readonly kuna: string;
    readonly call: (
      name: string,
      input?: Readonly<Record<string, unknown>>,
    ) => Promise<CallToolResult>;
  };
  version: string;
}>({
  version: "kuna 1.1021\n",
  bounds: async ({ mcp, version }, use) => {
    const root = await createTestTempDirectory("rea-kuna-map-");
    const kuna = await writeFakeKuna(root, {
      functions: FUNCTIONS,
      version: { stdout: version },
    });
    const target = await writeKunaTarget(root);
    const map = join(root, "map.txt");
    await writeFile(map, MAP);
    const session = composeBinarySession(
      new AnalysisProviderRegistry(
        [
          new KunaProvider(
            { REA_KUNA_COMMAND: kuna, REA_KUNA_CACHE_DIR: join(root, "cache") },
            { platform: process.platform },
          ),
        ],
        "kuna",
      ),
    );
    try {
      const client = await mcp.connect(
        createServer(
          { kind: "session", session },
          { environment: { REA_MCP_TOOL_FAMILIES: "session,direct" } },
        ),
      );
      await use({
        target,
        map,
        kuna,
        call: (name, input = {}) =>
          client.callTool({ name, arguments: { ...input } }),
      });
    } finally {
      await mcp.close();
      expect(await session.close()).toEqual({ ok: true, value: null });
    }
  },
});

const test = boundsTest.skipIf(process.platform === "win32");

const evidence = (reply: CallToolResult) => {
  expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
  return parseEvidence(reply.structuredContent);
};

test("lists the caller's functions and counts what Kuna found itself", async ({
  bounds: { call, kuna, map, target },
}) => {
  const opened = await call("open_binary", {
    path: target,
    function_bounds_path: map,
  });
  expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
  const listed = evidence(await call("list_procedures"));
  expect(listed.normalized_result).toEqual(
    expect.arrayContaining([
      { address: "0x1000", value: "merged" },
      { address: "0x3000", value: "sub_3000" },
      { address: "0x1080", value: "broken" },
    ]),
  );
  expect(JSON.stringify(listed.normalized_result)).not.toContain('"parse"');
  expect(listed.raw_result).toMatchObject({
    function_bounds: {
      path: map,
      only: false,
      listed: 2,
      discovered_outside: 2,
      discovered_inside_dropped: 1,
    },
  });
  expect(listed.limitations.join("\n")).toContain("which are included");

  const calls = await fakeKunaCalls(kuna);
  const inventory = calls.find(({ argv }) => argv[0] === "functions");
  const copy = inventory?.argv.at(-1);
  expect(inventory?.argv.slice(-2)).toEqual([
    "--boundaries",
    expect.stringMatching(/^@.*function-bounds$/u),
  ]);
  expect(copy).not.toBe(`@${map}`);
});

test("gives every Kuna command the same map", async ({
  bounds: { call, kuna, map, target },
}) => {
  await call("open_binary", {
    path: target,
    function_bounds_path: map,
    function_bounds_only: true,
  });
  const listed = evidence(await call("list_procedures"));
  expect(listed.normalized_result).toEqual([
    { address: "0x1000", value: "merged" },
    { address: "0x3000", value: "sub_3000" },
  ]);
  expect(listed.limitations.join("\n")).toContain("which are left out");
  const refused = parseMcpToolError(
    await call("procedure_pseudo_code", { procedure: "0x1080" }),
  );
  expect(refused.error.code).toBe("invalid_request");
  const assembly = evidence(
    await call("procedure_assembly", { procedure: "merged" }),
  );
  expect(JSON.stringify(assembly.normalized_result)).toContain("RET");
  const callees = evidence(
    await call("procedure_callees", { procedure: "0x1000" }),
  );
  expect(JSON.stringify(callees.normalized_result)).toContain("0x3000");
  expect(JSON.stringify(callees.normalized_result)).not.toContain("0x1040");
  const body = evidence(
    await call("procedure_pseudo_code", {
      procedure: "merged",
      analysis: "independent_fresh",
    }),
  );
  expect(JSON.stringify(body.normalized_result)).toContain("int merged(void)");
  const references = evidence(await call("xrefs", { address: "0x1000" }));
  expect(references.limitations.join("\n")).toContain(
    "does not take the caller's function map",
  );

  const used = new Map(
    (await fakeKunaCalls(kuna)).map(({ argv }) => [
      argv[0],
      argv.filter((argument) => /bound|define-function/u.test(argument)),
    ]),
  );
  const strict = [
    "--boundaries",
    expect.stringMatching(/^@/u),
    "--strict-boundaries",
  ];
  expect(used.get("functions")).toEqual(strict);
  expect(used.get("decompile-project")).toEqual(strict);
  expect(used.get("decompile-graph")).toEqual(strict);
  expect(used.get("decompile")).toEqual([
    "--define-function",
    expect.stringMatching(/^@/u),
  ]);
  expect(used.get("xrefs")).toEqual([]);
});

test("reopens with a changed map as a different analysis", async ({
  bounds: { call, map, target },
}) => {
  const open = () =>
    call("open_binary", { path: target, function_bounds_path: map });
  await open();
  const first = evidence(await call("list_procedures"));
  await writeFile(map, "0x1040-0x1050=second\n");
  await open();
  const second = evidence(await call("list_procedures"));
  expect(JSON.stringify(second.normalized_result)).toContain('"second"');
  expect(second.analysis_profile?.digest).not.toBe(
    first.analysis_profile?.digest,
  );
  await call("open_binary", { path: target });
  const plain = evidence(await call("list_procedures"));
  expect(plain.raw_result ?? null).toBeNull();
  expect(JSON.stringify(plain.normalized_result)).toContain('"parse"');
});

test("refuses a map that changed after the target was opened", async ({
  bounds: { call, kuna, map, target },
}) => {
  await call("open_binary", { path: target, function_bounds_path: map });
  await writeFile(map, "0x1040-0x1050=second\n");
  const { error } = parseMcpToolError(await call("list_procedures"));
  expect(error).toMatchObject({ code: "artifact_changed" });
  expect(JSON.stringify(error)).toContain(map);
  expect(
    (await fakeKunaCalls(kuna)).filter(({ argv }) => argv[0] === "functions"),
  ).toEqual([]);
});

test("reports Kuna's reason for a map it cannot parse", async ({
  bounds: { call, map, target },
}) => {
  await writeFile(map, "0x1000 0x80\n");
  await call("open_binary", { path: target, function_bounds_path: map });
  const { error } = parseMcpToolError(await call("list_procedures"));
  expect(error.message).toMatch(
    /exit code 2: error: --boundaries .*does not parse, so none was applied$/u,
  );
});

test("refuses a missing map and a stray function_bounds_only", async ({
  bounds: { call, map, target },
}) => {
  const missing = parseMcpToolError(
    await call("open_binary", {
      path: target,
      function_bounds_path: `${map}.missing`,
    }),
  );
  expect(missing.error).toMatchObject({
    details: { path: `${map}.missing`, field: "function_bounds_path" },
  });
  const stray = await call("open_binary", {
    path: target,
    function_bounds_only: true,
  });
  expect(stray.isError).toBe(true);
  expect(JSON.stringify(stray)).toContain(
    "function_bounds_only requires function_bounds_path",
  );
});

describe("an older Kuna release", () => {
  boundsTest.override({ version: "kuna 1.1020\n" });
  test("refuses a map for a Kuna release that cannot take one", async ({
    bounds: { call, kuna, map, target },
  }) => {
    const { error } = parseMcpToolError(
      await call("open_binary", { path: target, function_bounds_path: map }),
    );
    expect(error.message).toContain("needs Kuna 1.1021 or later");
    expect(error.remediation.action).toContain("REA_KUNA_COMMAND");
    expect((await call("open_binary", { path: target })).isError).not.toBe(
      true,
    );
    expect(await readFile(map, "utf8")).toBe(MAP);
    expect(
      (await fakeKunaCalls(kuna)).every(({ argv }) => argv[0] === "--version"),
    ).toBe(true);
  });
});
