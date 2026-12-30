import { CliOutcome } from "../../../src/cliLogging.js";
import { registerContractDocumentCommand } from "../../../src/cli/contractDocumentCommand.js";
import { cliCommand } from "../../../src/cli/commandRegistry.js";
import {
  createCommandCli,
  commandPayload,
} from "../../support/cli/commandCli.js";
import { z } from "zod";
import pino from "pino";
import { expect, it } from "vitest";

import {
  admittedContractInput,
  registerContractCommand,
} from "../../../src/cli/contractCommand.js";
import type { CliInstance } from "../../../src/cli/types.js";

it("keeps a branch-only default out of the branch the caller selects", async () => {
  const cli = createCommandCli();
  const received: unknown[] = [];
  registerContractCommand(
    cli as unknown as CliInstance,
    pino({ enabled: false }),
    {
      name: "branch_probe",
      inputSchema: z.discriminatedUnion("action", [
        z.strictObject({ action: z.literal("list") }),
        z.strictObject({
          action: z.literal("render"),
          limit: z.number().int().default(10),
        }),
      ]),
    },
    {
      command: "branch-probe",
      description: "Branch probe",
      fields: { action: { default: "list" } },
    },
    async (input) => {
      received.push(input);
      return new CliOutcome({});
    },
  );
  const registered = cliCommand(cli, "branch-probe")?.definition;
  if (registered === undefined) throw new Error("branch-probe is missing");
  const parse = (value: unknown) => registered.options!.parse(value);
  const execute = commandPayload(registered);
  for (const options of [{}, { action: "render" }])
    await execute({ args: {}, options: parse(options) });
  expect(received).toEqual([{ action: "list" }, { action: "render" }]);
});

it("hands a whole-input handler the contract's parse, or its refusal, without parsing again", async () => {
  const cli = createCommandCli();
  const received: unknown[] = [];
  let wholeParses = 0;
  const inputSchema = z
    .object({
      name: z.string(),
      limit: z.number().int().default(5),
    })
    .refine(
      ({ name }) => {
        wholeParses += 1;
        return name !== "blocked";
      },
      { message: "This name is reserved", path: ["name"] },
    );
  registerContractCommand(
    cli as unknown as CliInstance,
    pino({ enabled: false }),
    { name: "admitted_probe", inputSchema },
    { command: "admitted-probe", description: "Admitted probe" },
    async (_input, context) => {
      const admitted = admittedContractInput(context);
      expect(admittedContractInput(context)).toBe(admitted);
      received.push(admitted.ok ? admitted.value : "refused");
      return admitted.ok
        ? new CliOutcome({})
        : new CliOutcome(
            { refused: admitted.error.issues.length },
            { kind: "command" },
          );
    },
  );
  registerContractCommand(
    cli as unknown as CliInstance,
    pino({ enabled: false }),
    { name: "unread_probe", inputSchema },
    { command: "unread-probe", description: "Unread probe" },
    async () => new CliOutcome({}),
  );
  const command = (name: string) => {
    const registered = cliCommand(cli, name)?.definition;
    if (registered === undefined) throw new Error(`${name} is missing`);
    const options = (value: unknown) => registered.options!.parse(value);
    const run = commandPayload(registered);
    return (value: unknown) => run({ args: {}, options: options(value) });
  };
  const admittedProbe = command("admitted-probe");
  const unreadProbe = command("unread-probe");
  const exitCode = process.exitCode;
  try {
    process.exitCode = 0;
    await admittedProbe({ name: "ok" });
    expect(process.exitCode).toBe(0);
    expect(wholeParses).toBe(1);
    await expect(admittedProbe({ name: "blocked" })).resolves.toEqual({
      refused: 1,
    });
    expect(process.exitCode).toBe(1);
    expect(wholeParses).toBe(2);
    await unreadProbe({ name: "ok" });
    expect(wholeParses).toBe(2);
  } finally {
    process.exitCode = exitCode;
  }
  expect(received).toEqual([{ name: "ok", limit: 5 }, "refused"]);
});

it("hands a JSON-document handler the contract's parse of its document, once, only when read", async () => {
  const cli = createCommandCli();
  const received: unknown[] = [];
  let wholeParses = 0;
  const inputSchema = z
    .object({
      name: z.string(),
      limit: z.number().int().default(5),
    })
    .refine(
      ({ name }) => {
        wholeParses += 1;
        return name !== "blocked";
      },
      { message: "This name is reserved", path: ["name"] },
    );
  registerContractDocumentCommand(
    cli as unknown as CliInstance,
    pino({ enabled: false }),
    { name: "document_probe", inputSchema },
    {
      result: "local",
      command: "document-probe",
      description: "Document probe",
      document: "Probe",
    },
    async (_document, context) => {
      const admitted = admittedContractInput(context);
      expect(admittedContractInput(context)).toBe(admitted);
      received.push(admitted.ok ? admitted.value : "refused");
      return admitted.ok
        ? new CliOutcome({})
        : new CliOutcome(
            { refused: admitted.error.issues.length },
            { kind: "command" },
          );
    },
  );
  registerContractDocumentCommand(
    cli as unknown as CliInstance,
    pino({ enabled: false }),
    { name: "unread_document_probe", inputSchema },
    {
      result: "local",
      command: "unread-document-probe",
      description: "Unread document probe",
      document: "Probe",
    },
    async () => new CliOutcome({}),
  );
  const command = (name: string) => {
    const registered = cliCommand(cli, name)?.definition;
    if (registered === undefined) throw new Error(`${name} is missing`);
    const args = (value: unknown) => registered.args!.parse(value);
    const run = commandPayload(registered);
    return (document: unknown) =>
      run({
        args: args({ inputJson: JSON.stringify(document) }),
        options: {},
      });
  };
  const documentProbe = command("document-probe");
  const unreadProbe = command("unread-document-probe");
  const exitCode = process.exitCode;
  try {
    process.exitCode = 0;
    await documentProbe({ name: "ok" });
    expect(process.exitCode).toBe(0);
    expect(wholeParses).toBe(1);
    await expect(documentProbe({ name: "blocked" })).resolves.toEqual({
      refused: 1,
    });
    expect(process.exitCode).toBe(1);
    expect(wholeParses).toBe(2);
    await unreadProbe({ name: "ok" });
    expect(wholeParses).toBe(2);
  } finally {
    process.exitCode = exitCode;
  }
  expect(received).toEqual([{ name: "ok", limit: 5 }, "refused"]);
});
