import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";

import { elf } from "../../../src/domain/binaryTarget.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { nativeFunctionMatchingSchema } from "../../../src/domain/native/functionMatching.js";
import { elfExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { writeFakeKuna } from "../providers/kuna/fakeKuna.js";

/** Two fake-Kuna targets whose inventories share `main` and differ otherwise. */
const createSides = async () => {
  const root = await createTestTempDirectory("rea-list-procedures-cli-");
  const side = async (
    name: string,
    functions: { name: string; addr: string }[],
  ) => {
    const directory = join(root, name);
    await mkdir(directory);
    const kuna = await writeFakeKuna(directory, { functions });
    const target = join(directory, "target.elf");
    // Distinct bytes give the two sides distinct target identities.
    await writeFile(target, Buffer.concat([elf(2, 1, 62), Buffer.from(name)]));
    return { directory, kuna, target };
  };
  return {
    root,
    left: await side("left", [
      { name: "main", addr: "0x1000" },
      { name: "old_name", addr: "0x1100" },
    ]),
    right: await side("right", [
      { name: "main", addr: "0x2000" },
      { name: "new_name", addr: "0x2100" },
    ]),
  };
};

const kunaEnvironment = (side: { directory: string; kuna: string }) => ({
  REA_LOG_LEVEL: "silent",
  REA_KUNA_COMMAND: side.kuna,
  REA_KUNA_CACHE_DIR: join(side.directory, "cache"),
});

describe("list-procedures feeds match-native-functions", () => {
  cliTest(
    "produces the inventory the matcher accepts, inline and through a bundle",
    async ({ cli }) => {
      const { root, left, right } = await createSides();
      const list = async (
        side: typeof left,
        ...extra: string[]
      ): Promise<unknown> => {
        const result = await cli.run({
          arguments: [
            "list-procedures",
            side.target,
            "--provider",
            "kuna",
            "--json",
            ...extra,
          ],
          cwd: root,
          environment: kunaEnvironment(side),
        });
        expect(result.exitCode, result.stderr).toBe(0);
        return result.json;
      };

      // Complete delivery: stdout is the list_procedures Evidence itself.
      const leftEvidence = parseEvidence(await list(left));
      expect(leftEvidence).toMatchObject({
        operation: "list_procedures",
        normalized_result: expect.arrayContaining([
          expect.objectContaining({ address: "0x1000", value: "main" }),
          expect.objectContaining({ address: "0x1100", value: "old_name" }),
        ]),
      });

      // Summary delivery retains the complete inventory in a bundle.
      const bundlePath = join(root, "right-bundle.json");
      const delivered = (await list(
        right,
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
      )) as { summary: unknown };
      const summary = parseEvidence(delivered.summary);
      const parentId = (
        summary.normalized_result as { parent_evidence_id: string }
      ).parent_evidence_id;
      const bundle = parseEvidenceBundle(
        JSON.parse(await readFile(bundlePath, "utf8")),
      );
      expect(
        bundle.records.find((record) => record.evidence_id === parentId),
      ).toMatchObject({ operation: "list_procedures" });

      const request = join(root, "request.json");
      await writeFile(
        request,
        JSON.stringify({
          left: leftEvidence,
          right: { kind: "retained-evidence", evidence_id: parentId },
          detail: "complete",
        }),
      );
      const matched = await cli.run({
        arguments: [
          "match-native-functions",
          request,
          "--source_bundle",
          bundlePath,
          "--evidence_output",
          join(root, "matching.json"),
          "--json",
        ],
        cwd: root,
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(matched.exitCode, matched.stderr).toBe(0);
      const report = nativeFunctionMatchingSchema.parse(
        parseEvidence(matched.json).normalized_result,
      );
      // Every row of both selected inventories is accounted for.
      const rows = (evidence: { normalized_result: unknown }) =>
        (evidence.normalized_result as unknown[]).length;
      const rightComplete = parseEvidence(
        bundle.records.find((record) => record.evidence_id === parentId),
      );
      // Independently of matching: the bundled inventory kept the fixture rows.
      expect(rightComplete.normalized_result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ address: "0x2000", value: "main" }),
          expect.objectContaining({ address: "0x2100", value: "new_name" }),
        ]),
      );
      const {
        matched: pairs,
        only_left,
        only_right,
        unresolved,
      } = report.summary;
      expect(unresolved).toBe(0);
      expect(pairs + only_left).toBe(rows(leftEvidence));
      expect(pairs + only_right).toBe(rows(rightComplete));
    },
  );
});

describe("match-native-functions inventory refusal", () => {
  cliTest(
    "names the inventory producer when a search result is selected",
    async ({ cli }) => {
      const { root, left } = await createSides();
      const search = await cli.run({
        arguments: [
          "search",
          left.target,
          "--pattern=.",
          "--mode",
          "regex",
          "--kind",
          "procedures",
          "--provider",
          "kuna",
          "--json",
        ],
        cwd: root,
        environment: kunaEnvironment(left),
      });
      expect(search.exitCode, search.stderr).toBe(0);
      const searched = parseEvidence(search.json);
      expect(searched.operation).toBe("search_procedures");

      const request = join(root, "request.json");
      await writeFile(
        request,
        JSON.stringify({ left: searched, right: searched, detail: "complete" }),
      );
      const refused = await cli.run({
        arguments: ["match-native-functions", request, "--json"],
        cwd: root,
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(refused.exitCode).not.toBe(0);
      expect(refused.json).toMatchObject({
        code: "invalid_request",
        details: { issues: [{ path: ["left"], reason: "invalid_value" }] },
        remediation: {
          action: expect.stringContaining("rea list-procedures"),
        },
      });

      const { call } = await connectLocalToolsMcp();
      const mcp = await call("match_native_functions", {
        left: searched,
        right: searched,
      });
      expect(mcp.isError).toBe(true);
      expect(parseMcpToolError(mcp)).toMatchObject({
        error: {
          code: "invalid_request",
          remediation: {
            action: expect.stringContaining("MCP list_procedures"),
          },
        },
      });
    },
  );
});

describe("match-native-functions independent format symbol evidence", () => {
  cliTest(
    "corroborates ELF function exports from inspect-native-exports through CLI source bundles and MCP retained evidence while rejecting data exports",
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-format-symbols-cli-");
      const buildSide = async (
        name: string,
        adjustAddress: bigint,
        dataAddress: bigint,
      ) => {
        const directory = join(root, name);
        await mkdir(directory);
        const kuna = await writeFakeKuna(directory, {
          inventoryImports: false,
          functions: [
            { name: "adjust", addr: `0x${adjustAddress.toString(16)}` },
            { name: "global_count", addr: `0x${dataAddress.toString(16)}` },
          ],
        });
        const target = join(directory, `${name}.elf`);
        const binary = elfExportImage({
          symbols: [
            { name: "adjust", type: 2, value: adjustAddress, size: 16n },
            { name: "global_count", type: 1, value: dataAddress, size: 4n },
          ],
        });
        await writeFile(target, Buffer.concat([binary, Buffer.from(name)]));
        const inventoryBundle = join(directory, "inventory.json");
        const listed = await cli.run({
          arguments: [
            "list-procedures",
            target,
            "--provider",
            "kuna",
            "--detail",
            "summary",
            "--evidence_output",
            inventoryBundle,
            "--json",
          ],
          cwd: root,
          environment: kunaEnvironment({ directory, kuna }),
        });
        expect(listed.exitCode, listed.stderr).toBe(0);
        const inventoryId = (
          parseEvidence((listed.json as { summary: unknown }).summary)
            .normalized_result as { parent_evidence_id: string }
        ).parent_evidence_id;

        const exportsBundle = join(directory, "exports.json");
        const inspected = await cli.run({
          arguments: [
            "inspect-native-exports",
            target,
            "--evidence_output",
            exportsBundle,
            "--json",
          ],
          cwd: root,
          environment: { REA_LOG_LEVEL: "silent" },
        });
        expect(inspected.exitCode, inspected.stderr).toBe(0);
        const exportsId = parseEvidence(inspected.json).evidence_id;
        return { inventoryBundle, inventoryId, exportsBundle, exportsId };
      };

      const left = await buildSide("left", 0x1000n, 0x3000n);
      const right = await buildSide("right", 0x2000n, 0x4000n);

      const requestPath = join(root, "request.json");
      const matchingBundlePath = join(root, "matching-bundle.json");
      await writeFile(
        requestPath,
        JSON.stringify({
          left: { kind: "retained-evidence", evidence_id: left.inventoryId },
          right: { kind: "retained-evidence", evidence_id: right.inventoryId },
          left_observations: [
            { kind: "retained-evidence", evidence_id: left.exportsId },
          ],
          right_observations: [
            { kind: "retained-evidence", evidence_id: right.exportsId },
          ],
          detail: "complete",
        }),
      );

      const matched = await cli.run({
        arguments: [
          "match-native-functions",
          requestPath,
          "--source_bundle",
          left.inventoryBundle,
          "--source_bundle",
          left.exportsBundle,
          "--source_bundle",
          right.inventoryBundle,
          "--source_bundle",
          right.exportsBundle,
          "--evidence_output",
          matchingBundlePath,
          "--json",
        ],
        cwd: root,
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(matched.exitCode, matched.stderr).toBe(0);
      const cliReport = nativeFunctionMatchingSchema.parse(
        parseEvidence(matched.json).normalized_result,
      );
      expect(cliReport.summary).toEqual({
        matched: 1,
        only_left: 1,
        only_right: 1,
        unresolved: 0,
      });
      expect(
        cliReport.matches.find((row) => row.state === "matched"),
      ).toMatchObject({
        basis: "exact-symbol",
        left: [
          {
            name: "adjust",
            evidence_links: expect.arrayContaining([
              left.inventoryId,
              left.exportsId,
            ]),
          },
        ],
        right: [
          {
            name: "adjust",
            evidence_links: expect.arrayContaining([
              right.inventoryId,
              right.exportsId,
            ]),
          },
        ],
      });
      expect(
        cliReport.matches
          .flatMap((row) => row.left)
          .find((member) => member.name === "global_count")?.limitations,
      ).toContainEqual(
        expect.stringMatching(/non-function or outside pure-instruction code/u),
      );
      const retainedBundle = parseEvidenceBundle(
        JSON.parse(await readFile(matchingBundlePath, "utf8")),
      );
      expect(
        new Set(retainedBundle.records.map((record) => record.evidence_id)),
      ).toEqual(
        new Set([
          parseEvidence(matched.json).evidence_id,
          left.inventoryId,
          left.exportsId,
          right.inventoryId,
          right.exportsId,
        ]),
      );

      // Replay the retained bundle through MCP with retained-evidence references.
      const { call } = await connectLocalToolsMcp();
      const imported = await call("import_evidence_bundle", {
        path: matchingBundlePath,
      });
      expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
      const mcpMatched = await call("match_native_functions", {
        left: { kind: "retained-evidence", evidence_id: left.inventoryId },
        right: { kind: "retained-evidence", evidence_id: right.inventoryId },
        left_observations: [
          { kind: "retained-evidence", evidence_id: left.exportsId },
        ],
        right_observations: [
          { kind: "retained-evidence", evidence_id: right.exportsId },
        ],
        detail: "complete",
      });
      expect(mcpMatched.isError, JSON.stringify(mcpMatched)).not.toBe(true);
      const mcpReport = nativeFunctionMatchingSchema.parse(
        parseEvidence(mcpMatched.structuredContent).normalized_result,
      );
      expect(mcpReport.summary).toEqual(cliReport.summary);
    },
  );
});
