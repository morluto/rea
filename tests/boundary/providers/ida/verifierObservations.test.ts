import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  jsonValueSchema,
  type JsonValue,
} from "../../../../src/domain/jsonValue.js";
import { nativeTools } from "../../../../src/ida/IdaNativeProtocol.js";
import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../../../../src/process/OwnedCommand.js";
import type { ProviderProcessSupervisor } from "../../../../src/process/ProviderProcess.js";
import { createIdaTarget } from "../../../fixtures/idaMcp.js";

let sharedTargetRoot = "";
let sharedCompileCache = "";
let sharedTarget: Awaited<ReturnType<typeof createIdaTarget>>["target"];
const unresolvedCleanupOwners: ProviderProcessSupervisor[] = [];
let unownedUnconfirmedCleanups = 0;

beforeAll(async () => {
  const created = await createIdaTarget();
  sharedTargetRoot = created.root;
  sharedTarget = created.target;
  sharedCompileCache = join(sharedTargetRoot, "node-compile");
});

afterAll(async () => {
  const remainingFailures: string[] = [];
  for (const owner of unresolvedCleanupOwners.splice(0)) {
    const result = await owner.stop();
    if (result.status === "incomplete" || result.status === "not-owned") {
      remainingFailures.push(result.status);
    } else {
      owner.dispose();
    }
  }
  if (
    sharedTargetRoot !== "" &&
    unownedUnconfirmedCleanups === 0 &&
    remainingFailures.length === 0
  ) {
    await rm(sharedTargetRoot, { recursive: true, force: true });
  }
  if (remainingFailures.length > 0) {
    throw new Error(
      `Retained IDA verifier shared root (${sharedTargetRoot}); unresolved process cleanup: ${remainingFailures.join(", ")}`,
    );
  }
});

const requestSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({
      protocolVersion: z.string().optional(),
      name: z.string().optional(),
      arguments: z.record(z.string(), jsonValueSchema).optional(),
    })
    .passthrough()
    .optional(),
});

const fn = (address: string) => ({
  addr: address,
  name: address === "0x1000" ? "main" : "helper",
  size: "0x20",
});
/**
 * Decompiling can update the live database (IDA 9.5 merges stack slots), so
 * `main`'s assembly text changes once it has been decompiled `shiftsAt` times.
 * Its pseudocode differs only on decompilation number `pseudocodeAt`.
 */
type AssemblyState = {
  decompiled: number;
  readonly shiftsAt: number | null;
  readonly pseudocodeAt: number | null;
};
const observation = (
  name: string,
  args: Readonly<Record<string, JsonValue>>,
  scenario: { readonly empty: readonly string[]; readonly omitMore: boolean },
  assembly: AssemblyState,
): JsonValue => {
  switch (name) {
    case "lookup_funcs":
      return (
        z
          .array(z.string())
          .parse(args.queries)
          // IDA answers "Not found" for a name it does not know; REA's shared
          // selector owner asks for unknown xrefs names through this lookup.
          .map((query) => {
            const address =
              query === "helper" || query === "0x2000"
                ? "0x2000"
                : query === "main" || query === "0x1000"
                  ? "0x1000"
                  : undefined;
            return address === undefined
              ? { query, fn: null, error: "Not found" }
              : { query, fn: fn(address), error: null };
          })
      );
    case "list_funcs":
      return [
        {
          data: scenario.empty.includes(name) ? [] : [fn("0x1000")],
          next_offset: null,
        },
      ];
    case "find_regex":
      return {
        matches: scenario.empty.includes(name)
          ? []
          : [{ addr: "0x3000", string: "a.b" }],
        cursor: { done: true },
      };
    case "decompile": {
      const addr = z.string().parse(args.addr);
      if (addr === "0x1000") assembly.decompiled += 1;
      return {
        addr,
        ok: true,
        pseudocode:
          addr !== "0x1000"
            ? "int helper(void) { return 55; }"
            : assembly.decompiled === assembly.pseudocodeAt
              ? "int main(void) { return 43; }"
              : "int main(void) { return 42; }",
        lines: 1,
      };
    }
    case "disasm":
      return {
        asm: {
          name: "main",
          start_ea: "0x1000",
          lines: `main (.text @ 0x1000):\n1000  ${
            assembly.shiftsAt !== null &&
            assembly.decompiled >= assembly.shiftsAt
              ? "retn"
              : "ret"
          }`,
        },
        cursor: { done: true },
      };
    case "callees":
      return [
        {
          callees: [],
          error: null,
          ...(scenario.omitMore ? {} : { more: false }),
        },
      ];
    case "xrefs_to":
      return [
        {
          xrefs: scenario.empty.includes(name)
            ? []
            : [{ addr: "0x1004", type: "code", fn: null }],
          more: false,
          error: null,
        },
      ];
    default:
      throw new Error(`Unexpected fixture operation ${name}`);
  }
};

const fixture = async (
  empty: readonly string[],
  omitMore: boolean,
  assemblyShiftsAt: number | null,
  pseudocodeAt: number | null,
) => {
  const root = await mkdtemp(join(tmpdir(), "rea-ida-verifier-"));
  const target = sharedTarget;
  const assembly: AssemblyState = {
    decompiled: 0,
    shiftsAt: assemblyShiftsAt,
    pseudocodeAt,
  };
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const input = requestSchema.parse(JSON.parse(body));
      if (input.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        input.method === "initialize"
          ? {
              protocolVersion: input.params?.protocolVersion,
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: "native-verifier-fixture", version: "1" },
            }
          : input.method === "tools/list"
            ? {
                tools: nativeTools.map((name) => ({
                  name,
                  inputSchema: { type: "object" },
                })),
              }
            : input.method === "resources/read"
              ? {
                  contents: [
                    {
                      uri: "ida://idb/metadata",
                      mimeType: "application/json",
                      text: JSON.stringify({
                        path: `${target.path}.i64`,
                        sha256: target.sha256,
                        base: "0x1000",
                        module: "target.elf",
                      }),
                    },
                  ],
                }
              : {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify(
                        observation(
                          z.string().parse(input.params?.name),
                          input.params?.arguments ?? {},
                          { empty, omitMore },
                          assembly,
                        ),
                      ),
                    },
                  ],
                };
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }));
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("No fixture address");
  const config = join(root, "native.json");
  await writeFile(
    config,
    JSON.stringify({
      url: `http://127.0.0.1:${address.port}/mcp`,
      protocol: "native",
      timeoutMs: 30000,
    }),
  );
  return {
    root,
    target,
    config,
    close: async (removeWorkspace: boolean) => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      );
      if (removeWorkspace) await rm(root, { recursive: true, force: true });
    },
  };
};

const base = {
  empty: [] as string[],
  omitMore: false,
  oracles: true,
  shiftsAt: null as number | null,
  pseudocodeAt: null as number | null,
};
it.each([
  { ...base, passed: true },
  { ...base, empty: ["list_funcs"], passed: false },
  { ...base, empty: ["find_regex"], passed: false },
  { ...base, empty: ["xrefs_to"], passed: false },
  { ...base, omitMore: true, passed: false },
  { ...base, empty: ["find_regex", "xrefs_to"], oracles: false, passed: true },
  // The CLI's decompilation is the first; the MCP dossier's is the second, so
  // every later MCP read sees the changed assembly.
  { ...base, shiftsAt: 2, passed: true },
  // The assembly changes again after the post-decompilation dossier.
  { ...base, shiftsAt: 3, passed: false },
  // Only the instruction window, read after procedure_pseudo_code, changes.
  { ...base, shiftsAt: 4, passed: false },
  // Only the post-decompilation dossier's pseudocode differs.
  { ...base, pseudocodeAt: 3, passed: false },
])(
  "checks real-verifier values for $empty / omitted more=$omitMore / oracles=$oracles / assembly shifts at $shiftsAt / pseudocode differs at $pseudocodeAt",
  async ({ empty, omitMore, oracles, shiftsAt, pseudocodeAt, passed }) => {
    const upstream = await fixture(empty, omitMore, shiftsAt, pseudocodeAt);
    let cleanupConfirmed = false;
    try {
      const reportPath = join(upstream.root, "report.json");
      const result = await runOwnedCommand(
        {
          command: process.execPath,
          arguments: [
            "scripts/verify-real-ida.mjs",
            "--target",
            upstream.target.path,
            "--procedure",
            "main",
            "--second-procedure",
            "helper",
            "--second-marker",
            "55",
            "--report",
            reportPath,
            ...(oracles
              ? ["--expected-string", "a.b", "--expected-xref", "0x1004"]
              : []),
          ],
          runId: `rea-ida-verifier-${randomUUID()}`,
          cwd: process.cwd(),
          env: {
            REA_IDA_MCP_CONFIG: upstream.config,
            NODE_OPTIONS: "--max-old-space-size=1024",
            ...(process.env.NODE_V8_COVERAGE === undefined &&
            sharedCompileCache !== ""
              ? { NODE_COMPILE_CACHE: sharedCompileCache }
              : {}),
          },
        },
        { timeoutMs: 90000, diagnosticBytes: 16384, acceptNonZeroExit: true },
      );
      cleanupConfirmed = true;
      const report = z
        .object({
          passed: z.boolean(),
          unverified: z.array(z.string()),
          failure: z
            .object({ phase: z.string(), message: z.string() })
            .optional(),
          failed_cli: z.object({ stdout: z.string() }).optional(),
        })
        .parse(JSON.parse(await readFile(reportPath, "utf8")));
      expect(report.passed, result.stdout.text + result.stderr.text).toBe(
        passed,
      );
      expect(result.exitCode).toBe(passed ? 0 : 1);
      if (empty.includes("list_funcs"))
        expect(report.failure).toEqual({
          phase: "production MCP list_procedures",
          message: "list_procedures omitted the resolved procedure.",
        });
      else if (oracles && empty.includes("find_regex"))
        expect(report.failure).toEqual({
          phase: "production MCP list_strings",
          message: "list_strings omitted the expected literal.",
        });
      else if (oracles && empty.includes("xrefs_to"))
        expect(report.failure).toEqual({
          phase: "production MCP xrefs",
          message: "xrefs omitted the expected source address.",
        });
      else if (shiftsAt === 3)
        expect(report.failure?.phase).toBe("production MCP procedure_assembly");
      else if (shiftsAt === 4)
        expect(report.failure?.phase).toBe(
          "production MCP read_function_instructions",
        );
      else if (pseudocodeAt === 3)
        expect(report.failure?.phase).toBe("production MCP analyze_function");
      else if (omitMore) {
        expect(report.failure?.phase).toBe("production CLI function analysis");
        expect(JSON.parse(report.failed_cli!.stdout)).toMatchObject({
          code: "unreadable_output",
          details: {
            partial_observation: {
              normalized_result: {
                target_binding: {
                  reason:
                    "Native IDA callees omitted an explicit truncation marker.",
                },
              },
            },
          },
        });
      } else expect(report.failure).toBeUndefined();
      if (!oracles)
        expect(report.unverified).toEqual([
          "String inventory/search correctness: no independent expected literal supplied.",
          "Xref correctness: no independent expected source address supplied.",
        ]);
      else expect(report.unverified).toEqual([]);
    } catch (cause) {
      if (cause instanceof OwnedCommandFailure) {
        if (cause.cleanupFailure === null) {
          cleanupConfirmed = true;
        } else if (cause.cleanupOwner !== undefined) {
          unresolvedCleanupOwners.push(cause.cleanupOwner);
        } else {
          unownedUnconfirmedCleanups += 1;
        }
      } else if (!cleanupConfirmed) {
        unownedUnconfirmedCleanups += 1;
      }
      throw cause;
    } finally {
      await upstream.close(cleanupConfirmed);
    }
  },
);
