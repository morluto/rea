import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  AU3_CONTAINER_MAGIC,
  autoitAutohotkeySchema,
} from "../../src/domain/native/autoitAutohotkey.js";
import { peResourceFixture } from "../../src/domain/pe/peResources.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
  (item) => item.name === "inspect_autoit_autohotkey",
);
if (contract === undefined)
  throw new Error("Missing inspect_autoit_autohotkey contract");
const completeEvidence = contract.outputSchema.safeExtend({
  normalized_result: autoitAutohotkeySchema,
});

const ahkImage = (text: string) =>
  peResourceFixture(
    false,
    [
      {
        type: 10,
        name: ">AUTOHOTKEY SCRIPT<",
        language: 1033,
        payload: Buffer.from(text),
      },
    ],
    Math.max(65536, text.length + 4096),
  ).bytes;

cliTest(
  "reads a compiled AutoHotkey script through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-autoit-ahk-cli-");
    const path = join(root, "tool.exe");
    const text = "; <COMPILER: v2.0.18>\nMsgBox 'Hello'\n";
    await writeFile(path, ahkImage(text));
    const result = await cli.run({
      arguments: ["inspect-autoit-autohotkey", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeEvidence.parse(result.json);
    expect(evidence.normalized_result.verdict).toMatchObject({
      status: "identified",
      compiler: "autohotkey",
    });
    expect(evidence.normalized_result.autohotkey_scripts).toMatchObject([
      { compiler_version: "2.0.18", text },
    ]);
    expect(evidence.parameters).toEqual({ path });
    expect(evidence.normalized_result.architecture).toBe("x86");
    expect(evidence.subject?.identity).toMatchObject({
      format: "pe",
      architecture: "x86",
    });
  },
);

cliTest("identifies an AutoIt .a3x file", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-autoit-ahk-cli-a3x-");
  await writeFile(
    join(root, "script.a3x"),
    Buffer.concat([AU3_CONTAINER_MAGIC, Buffer.from("EA06encrypted")]),
  );
  const result = await cli.run({
    arguments: ["inspect-autoit-autohotkey", "script.a3x", "--json"],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = completeEvidence.parse(result.json);
  expect(evidence.normalized_result).toMatchObject({
    format: "a3x",
    verdict: { status: "identified", compiler: "autoit" },
    autoit_containers: [{ location: "file-start", subtype: "EA06" }],
  });
  expect(evidence.subject?.local_path).toBe(join(root, "script.a3x"));
});

cliTest(
  "summarizes a script over the agent budget without its text and pages the saved Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-autoit-ahk-cli-budget-");
    const path = join(root, "large.exe");
    const text = `; <COMPILER: v1.1.37.01>\n${"MsgBox, line\n".repeat(4000)}`;
    await writeFile(path, ahkImage(text));
    const reply = await cli.run({
      delivery: "budgeted",
      arguments: ["inspect-autoit-autohotkey", path, "--json"],
    });
    expect(reply.exitCode, reply.stderr).toBe(0);
    const budgeted = z
      .object({
        summary: z.object({
          normalized_result: z.object({
            kind: z.literal("summary"),
            parent_operation: z.literal("inspect_autoit_autohotkey"),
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
      verdict: { compiler: "autohotkey" },
      autohotkey_scripts: {
        items: [
          {
            compiler_version: "1.1.37.01",
            encoding: "utf-8",
            lines: 4001,
            bytes: Buffer.byteLength(text),
          },
        ],
        omitted: 0,
      },
      limitation_count: 3,
    });
    expect(reply.stdout).not.toContain("MsgBox, line");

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

cliTest(
  "keeps the summary within the agent budget for an image with many scripts",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-autoit-ahk-cli-many-");
    const path = join(root, "many.exe");
    const scripts = 400;
    await writeFile(
      path,
      peResourceFixture(
        false,
        Array.from({ length: scripts }, (_unused, language) => ({
          type: 10,
          name: ">AUTOHOTKEY SCRIPT<",
          language,
          payload: Buffer.from(`MsgBox ${String(language)}`),
        })),
        131_072,
      ).bytes,
    );
    const reply = await cli.run({
      delivery: "budgeted",
      arguments: ["inspect-autoit-autohotkey", path, "--json"],
    });
    expect(reply.exitCode, reply.stderr).toBe(0);
    expect(Buffer.byteLength(reply.stdout)).toBeLessThan(32 * 1024);
    const { autohotkey_scripts: listed } = z
      .object({
        summary: z.object({
          normalized_result: z.object({
            summary: z.object({
              autohotkey_scripts: z.object({
                items: z.array(z.unknown()),
                omitted: z.number(),
              }),
            }),
          }),
        }),
      })
      .parse(reply.json).summary.normalized_result.summary;
    expect(listed.items.length).toBeGreaterThan(0);
    expect(listed.omitted).toBe(scripts - listed.items.length);
  },
);
