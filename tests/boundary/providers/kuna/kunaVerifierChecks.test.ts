import { join } from "node:path";
import { expect, it } from "vitest";

import { verifyKunaReferences } from "../../../../scripts/lib/kuna-reference-verifier.mjs";
import { verifyKunaStrings } from "../../../../scripts/lib/kuna-string-verifier.mjs";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const sha256 = "a".repeat(64);
const answer = (value: unknown, raw_result: object) => ({
  value,
  ms: 1,
  bytes: 1,
  structured: { provider: { id: "kuna" }, evidence_id: "evidence", raw_result },
});

const rows = [
  { address: "0x3000", value: "REA fixture prompt" },
  { address: "0x3020", value: "REA wide marker" },
];

const checkStrings = async (served: typeof rows) =>
  verifyKunaStrings({
    cacheRoot: join(await createTestTempDirectory("rea-kuna-strings-"), "none"),
    nativeStrings: async () => rows,
    call: async (_tool: string, { pattern, mode, address }: any = {}) => {
      const value = served.filter(
        (row) =>
          (address === undefined || row.address === address) &&
          (pattern === undefined ||
            (mode === "regex"
              ? new RegExp(pattern, "u").test(row.value)
              : row.value.includes(pattern))),
      );
      return answer(value, {
        strings: {
          sha256,
          bytes: 1,
          xrefs: false,
          inventory_count: served.length,
          selected_count: value.length,
        },
      });
    },
  });

it("accepts a string search only when it matches the native scan", async () => {
  await expect(checkStrings(rows)).resolves.toMatchObject({
    inventory_count: 2,
    selected_count: 1,
  });
  await expect(
    checkStrings(
      rows.map((row) => ({ ...row, value: `${row.value} [wrong string]` })),
    ),
  ).rejects.toThrow("String search differs from native scan");
});

const checkReferences = async (served: readonly string[]) =>
  verifyKunaReferences({
    cacheRoot: join(await createTestTempDirectory("rea-kuna-xrefs-"), "none"),
    name: "rea_checksum",
    address: "0x1040",
    expectedCaller: "0x1000",
    nativeIncoming: async () => ["0x1004", "0x1008"],
    call: async (tool: string) =>
      answer(
        {
          procedure_callers: ["0x1000"],
          procedure_callees: [],
          xrefs: served,
          get_call_graph: { graph: { 0: [{ calls: ["0x1040"] }] } },
          trace_call_path: { goal_status: "reached" },
        }[tool],
        { references: { sha256, bytes: 1 } },
      ),
  });

it("accepts incoming references only when they match the native sites", async () => {
  await expect(checkReferences(["0x1008", "0x1004"])).resolves.toBeDefined();
  await expect(checkReferences(["0xdeadbeef"])).rejects.toThrow(
    "rea_checksum incoming references differ from exact-target native sites",
  );
});
