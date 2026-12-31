import type { Evidence } from "../../src/domain/evidence.js";

export function completeDetailCommands(): Promise<readonly string[]>;

export function completeEvidenceCliArguments(
  arguments_: readonly string[],
  cwd?: string,
  detailCommands?: readonly string[],
): Promise<readonly string[]>;

export function requireCliEvidence(stdout: string): Promise<Evidence>;

export function completeEvidenceToolArguments(
  name: string,
  arguments_: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | undefined>;

export function completeEvidenceToolInput<Input>(
  contract: {
    readonly name: string;
    readonly inputSchema: { parse(value: unknown): Input };
  },
  arguments_: Record<string, unknown> | undefined,
): Promise<Input>;

export function completeEvidenceClient<Client extends { callTool: unknown }>(
  client: Client,
): Client;
