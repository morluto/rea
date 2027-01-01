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

const admissionProbe = () => {
  const received: unknown[] = [];
  const counted = { parses: 0 };
  const inputSchema = z
    .object({
      name: z.string(),
      limit: z.number().int().default(5),
    })
    .refine(
      ({ name }) => {
        counted.parses += 1;
        return name !== "blocked";
      },
      { message: "This name is reserved", path: ["name"] },
    );
  const read = async (
    _input: unknown,
    context: Parameters<
      typeof admittedContractInput<z.output<typeof inputSchema>>
    >[0],
  ) => {
    const admitted = admittedContractInput(context);
    expect(admittedContractInput(context)).toBe(admitted);
    received.push(admitted.ok ? admitted.value : "refused");
    return admitted.ok
      ? new CliOutcome({})
      : new CliOutcome(
          { refused: admitted.error.issues.length },
          { kind: "command" },
        );
  };
  const expectOneParsePerRead = async (
    run: (command: "read" | "unread", value: object) => Promise<unknown>,
  ) => {
    const exitCode = process.exitCode;
    try {
      process.exitCode = 0;
      await run("read", { name: "ok" });
      expect(process.exitCode).toBe(0);
      expect(counted.parses).toBe(1);
      await expect(run("read", { name: "blocked" })).resolves.toEqual({
        refused: 1,
      });
      expect(process.exitCode).toBe(1);
      expect(counted.parses).toBe(2);
      await run("unread", { name: "ok" });
      expect(counted.parses).toBe(2);
    } finally {
      process.exitCode = exitCode;
    }
    expect(received).toEqual([{ name: "ok", limit: 5 }, "refused"]);
  };
  return { inputSchema, read, expectOneParsePerRead };
};

const probeDefinition = (cli: CliInstance, name: string) => {
  const definition = cliCommand(cli, name)?.definition;
  if (definition === undefined) throw new Error(`${name} is missing`);
  return definition;
};

it("hands a whole-input handler the contract's parse, or its refusal, without parsing again", async () => {
  const cli = createCommandCli() as unknown as CliInstance;
  const { inputSchema, read, expectOneParsePerRead } = admissionProbe();
  for (const [name, handler] of [
    ["read", read],
    ["unread", async () => new CliOutcome({})],
  ] as const)
    registerContractCommand(
      cli,
      pino({ enabled: false }),
      { name: `${name}_probe`, inputSchema },
      { command: `${name}-probe`, description: "Admission probe" },
      handler,
    );
  await expectOneParsePerRead((name, value) => {
    const definition = probeDefinition(cli, `${name}-probe`);
    return commandPayload(definition)({
      args: {},
      options: definition.options!.parse(value),
    });
  });
});

it("hands a JSON-document handler the contract's parse of its document, once, only when read", async () => {
  const cli = createCommandCli() as unknown as CliInstance;
  const { inputSchema, read, expectOneParsePerRead } = admissionProbe();
  for (const [name, handler] of [
    ["read", read],
    ["unread", async () => new CliOutcome({})],
  ] as const)
    registerContractDocumentCommand(
      cli,
      pino({ enabled: false }),
      { name: `${name}_document_probe`, inputSchema },
      {
        result: "local",
        command: `${name}-document-probe`,
        description: "Admission document probe",
        document: "Probe",
      },
      handler,
    );
  await expectOneParsePerRead((name, value) => {
    const definition = probeDefinition(cli, `${name}-document-probe`);
    return commandPayload(definition)({
      args: definition.args!.parse({ inputJson: JSON.stringify(value) }),
      options: {},
    });
  });
});
