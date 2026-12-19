import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { visualBasicSchema } from "../../src/domain/native/visualBasic.js";
import {
  DEFAULT_VB_FIXTURE_OBJECTS,
  visualBasicFixture,
} from "../../src/native/pe/VisualBasic.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeEvidence = toolContract(
  "inspect_visual_basic",
).outputSchema.safeExtend({ normalized_result: visualBasicSchema });

cliTest(
  "reads a Visual Basic 6 executable through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-visual-basic-cli-");
    const path = join(root, "legacy.exe");
    const fixture = visualBasicFixture({ pcode: true });
    await writeFile(path, fixture.bytes);
    const result = await cli.run({
      arguments: ["inspect-visual-basic", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeEvidence.parse(result.json);
    expect(evidence.normalized_result).toMatchObject({
      verdict: { status: "identified" },
      runtime: { dll: "MSVBVM60.DLL", function: "ThunRTMain" },
      compilation: "p-code",
      coverage: { status: "complete", declared_objects: 3 },
    });
    expect(
      evidence.normalized_result.objects.map(({ name, kind }) => [
        name?.text,
        kind,
      ]),
    ).toEqual([
      ["frmMain", "form"],
      ["modMain", "module"],
      ["clsThing", "interface-object"],
    ]);
    expect(evidence.parameters).toEqual({ path });
    expect(evidence.subject?.identity).toMatchObject({ format: "pe" });
  },
);

cliTest(
  "summarizes a large form over the agent budget and pages the saved Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-visual-basic-cli-budget-");
    const path = join(root, "large.exe");
    const [form, ...rest] = DEFAULT_VB_FIXTURE_OBJECTS;
    const controls = Array.from({ length: 1500 }, (_, index) => ({
      name: `txtField${index}`,
      guid: 0x33ad4ee2,
      id: index + 1,
    }));
    await writeFile(
      path,
      visualBasicFixture({
        objects: [{ ...form!, controls }, ...rest],
      }).bytes,
    );
    const reply = await cli.run({
      delivery: "budgeted",
      arguments: ["inspect-visual-basic", path, "--json"],
    });
    expect(reply.exitCode, reply.stderr).toBe(0);
    const budgeted = z
      .object({
        summary: z.object({
          normalized_result: z.object({
            kind: z.literal("summary"),
            parent_operation: z.literal("inspect_visual_basic"),
            summary: z.record(z.string(), z.unknown()),
          }),
        }),
        delivery: z.object({
          kind: z.literal("agent-budget-summary"),
          evidence_id: z.string(),
          next: z.object({ arguments: z.record(z.string(), z.unknown()) }),
        }),
      })
      .parse(reply.json);
    expect(budgeted.summary.normalized_result.summary).toMatchObject({
      verdict: { status: "identified" },
      compilation: "native",
      project_name: { text: "DemoProject" },
      objects: {
        items: expect.arrayContaining([
          expect.objectContaining({
            name: { text: "frmMain", hex: null },
            kind: "form",
            control_count: 1500,
          }),
        ]),
      },
    });
    expect(reply.stdout).not.toContain("txtField1499");

    const request = join(root, "next.json");
    await writeFile(request, JSON.stringify(budgeted.delivery.next.arguments));
    const page = await cli.run({
      arguments: ["inspect-analysis-view", request, "--json"],
    });
    expect(page.exitCode, page.stderr).toBe(0);
    expect(page.json).toMatchObject({
      normalized_result: {
        kind: "evidence-json",
        parent_evidence_id: budgeted.delivery.evidence_id,
      },
    });
  },
);
