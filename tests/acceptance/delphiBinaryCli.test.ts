import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { delphiBinarySchema } from "../../src/domain/native/delphiBinary.js";
import {
  delphiPeFixture,
  dfmStream,
  packageInfoPayload,
  PF_DELPHI_EXE,
} from "../../src/domain/native/delphiBinary.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeEvidence = toolContract(
  "inspect_delphi_binary",
).outputSchema.safeExtend({ normalized_result: delphiBinarySchema });

const application = (buttons = 1, requires: readonly string[] = []) =>
  delphiPeFixture({
    classes: [
      { name: "TObject", unit: "System" },
      {
        name: "TForm1",
        parent: "TObject",
        unit: "Unit1",
        methods: ["Button1Click"],
        fields: [{ name: "Button1", offset: 0x3a0 }],
      },
    ],
    resources: [
      {
        name: "PACKAGEINFO",
        payload: packageInfoPayload(PF_DELPHI_EXE, requires, [
          "System",
          "Unit1",
        ]),
      },
      {
        name: "TFORM1",
        payload: dfmStream({
          className: "TForm1",
          name: "Form1",
          properties: [["Caption", "Demo"]],
          children: Array.from({ length: buttons }, (_, index) => ({
            className: "TButton",
            name: `Button${String(index + 1)}`,
            properties: [
              ["Caption", `Press ${String(index)}`],
              ["OnClick", { ident: "Button1Click" }],
            ],
          })),
        }),
      },
    ],
  }).bytes;

cliTest(
  "reads Delphi classes and forms through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-delphi-cli-");
    await writeFile(join(root, "app.exe"), application());
    const result = await cli.run({
      arguments: ["inspect-delphi-binary", "app.exe", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeEvidence.parse(result.json);
    expect(evidence.normalized_result.verdict).toMatchObject({
      status: "identified",
      producer: "delphi",
    });
    expect(evidence.normalized_result.vmt.classes[1]).toMatchObject({
      name: "TForm1",
      unit_name: "Unit1",
      published_methods: [{ name: "Button1Click" }],
      published_fields: [{ name: "Button1", offset: 0x3a0 }],
    });
    expect(evidence.normalized_result.forms.items[0]).toMatchObject({
      status: "decoded",
      root_name: "Form1",
      event_handlers: [{ property: "OnClick", method: "Button1Click" }],
    });
    expect(evidence.parameters).toEqual({ path: join(root, "app.exe") });
    expect(evidence.subject?.identity).toMatchObject({ format: "pe" });
  },
);

cliTest(
  "summarizes a result over the agent budget and pages the saved Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-delphi-cli-budget-");
    const path = join(root, "large.exe");
    // Enough required packages to fill the summary on their own.
    const requires = Array.from(
      { length: 400 },
      (_, index) => `RuntimePackage${String(index).padStart(4, "0")}`,
    );
    await writeFile(path, application(600, requires));
    const reply = await cli.run({
      delivery: "budgeted",
      arguments: ["inspect-delphi-binary", path, "--json"],
    });
    expect(reply.exitCode, reply.stderr).toBe(0);
    const budgeted = z
      .object({
        summary: z.object({
          normalized_result: z.object({
            kind: z.literal("summary"),
            parent_operation: z.literal("inspect_delphi_binary"),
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
    const { summary } = budgeted.summary.normalized_result;
    const packages = z
      .object({
        package_info: z.object({
          requires: z.object({ items: z.array(z.string()), omitted: z.int() }),
        }),
      })
      .parse(summary).package_info.requires;
    expect(packages.items[0]).toBe("RuntimePackage0000");
    expect(packages.omitted).toBeGreaterThan(0);
    expect(packages.items.length + packages.omitted).toBe(400);
    expect(reply.stdout).not.toContain("RuntimePackage0399");
    expect(summary).toMatchObject({
      verdict: { status: "identified" },
      vmt: {
        class_count: 2,
        units: {
          items: [{ name: "System", class_count: 1 }, { name: "Unit1" }],
        },
      },
      forms: {
        items: {
          items: [{ root_class: "TForm1", object_count: 601 }],
          omitted: 0,
        },
      },
    });
    expect(reply.stdout).not.toContain("Press 599");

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
