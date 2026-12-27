import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { expect } from "vitest";
import { agentBudgetDeliverySchema } from "../../src/domain/agentResultBudget.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { wasmComponentSchema } from "../../src/domain/wasm/wasmComponent.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  componentWithLargeRetainedName,
  gatedFeatureComponent,
  nestedComponent,
  representativeComponent,
  withPreamble,
} from "../../src/wasm/WasmComponentBinary.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
// distinct-adapter: CLI checks the named bundle on disk and pages it through a new process. MCP checks session retention and pages the report after refusing complete delivery at the receive-buffer limit.

cliTest(
  "decodes a component's interface and canonical relationships through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wasm-component-cli-");
    const path = join(root, "component.wasm");
    const bytes = representativeComponent();
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-wasm-component", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_wasm_component").outputSchema.parse(
      result.json,
    );
    const report = wasmComponentSchema.parse(evidence.normalized_result);
    expect(report.artifact).toEqual({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
    expect(report.decoder).toMatchObject({
      id: "wasm-component-binary",
      admitted_version: 13,
      admitted_layer: 1,
    });
    expect(report.components[0]?.imports.map(({ name }) => name)).toEqual([
      "log",
      "wasi:fs/types@0.2.0",
    ]);
    expect(report.components[0]?.lifts[0]?.exported_as).toEqual(["run"]);
    expect(report.components[0]?.lowers[0]?.satisfies).toEqual([
      expect.objectContaining({ import_module: "host", import_name: "log" }),
    ]);
  },
);

cliTest(
  "reports gated features and nested components through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wasm-component-cli-nest-");
    const path = join(root, "nested.wasm");
    await writeFile(path, nestedComponent(1, gatedFeatureComponent()));
    const result = await cli.run({
      arguments: ["inspect-wasm-component", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = wasmComponentSchema.parse(
      toolContract("inspect_wasm_component").outputSchema.parse(result.json)
        .normalized_result,
    );
    expect(report.components.map(({ id, parent }) => ({ id, parent }))).toEqual(
      [
        { id: 0, parent: null },
        { id: 1, parent: 0 },
      ],
    );
    expect(report.gated_features).toContain("async");
  },
);

cliTest(
  "rejects an unadmitted component version as an unsupported target",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wasm-component-cli-ver-");
    const path = join(root, "old.wasm");
    await writeFile(path, withPreamble(representativeComponent(), 0x0c, 0x01));
    const result = await cli.run({
      arguments: ["inspect-wasm-component", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: { operation: "inspect_wasm_component", path },
    });
  },
);

cliTest(
  "retains and pages a typed component report above the old producer output ceiling",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-wasm-component-cli-retained-",
    );
    const path = join(root, "component.wasm");
    const bundlePath = join(root, "evidence.json");
    const nameBytes = 1_400_000;
    const source = componentWithLargeRetainedName(nameBytes);
    await writeFile(path, source);
    const result = await cli.run({
      delivery: "budgeted",
      arguments: [
        "inspect-wasm-component",
        path,
        "--evidence_output",
        bundlePath,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = z
      .object({
        summary: toolContract("inspect_wasm_component").outputSchema,
        delivery: agentBudgetDeliverySchema,
        evidence_bundle: z.object({ path: z.string() }),
      })
      .parse(result.json);
    expect(reply.delivery.complete_bytes).toBeGreaterThan(8 * 1024 * 1024);
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(
      reply.delivery.budget_bytes,
    );
    expect(reply.evidence_bundle.path).toBe(bundlePath);
    expect(reply.summary.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: "inspect_wasm_component",
      parent_evidence_id: reply.delivery.evidence_id,
      summary: { component_count: 1, coverage_status: "complete" },
    });
    const bundle = parseEvidenceBundle(
      JSON.parse(await readFile(bundlePath, "utf8")),
    );
    const evidence = bundle.records.find(
      ({ evidence_id }) => evidence_id === reply.delivery.evidence_id,
    );
    const report = wasmComponentSchema.parse(evidence?.normalized_result);
    expect(report.artifact).toEqual({
      path,
      bytes: source.length,
      sha256: createHash("sha256").update(source).digest("hex"),
    });
    expect(report.components[0]?.custom_sections[0]?.name.length).toBe(
      nameBytes,
    );
    const next = reply.delivery.next;
    if (next === undefined)
      throw new Error("Expected a retained component continuation");
    const request = join(root, "page.json");
    await writeFile(request, JSON.stringify(next.arguments));
    const page = await cli.run({
      arguments: ["inspect-analysis-view", request, "--json"],
    });
    expect(page.exitCode, page.stderr).toBe(0);
    expect(page.json).toMatchObject({
      normalized_result: {
        kind: "evidence-json",
        parent_evidence_id: evidence?.evidence_id,
        text: expect.stringContaining("inspect_wasm_component"),
      },
    });
  },
);
