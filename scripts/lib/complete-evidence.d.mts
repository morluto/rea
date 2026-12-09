export function completeEvidenceCliArguments(
  arguments_: readonly string[],
  cwd?: string,
): Promise<readonly string[]>;

export function completeEvidenceToolArguments(
  name: string,
  arguments_: Record<string, unknown> | undefined,
  isBudgetedOperation?: (name: string) => boolean,
): Promise<Record<string, unknown> | undefined>;

export function completeEvidenceToolInput<Input>(
  contract: {
    readonly name: string;
    readonly inputSchema: { parse(value: unknown): Input };
  },
  arguments_: Record<string, unknown> | undefined,
  isBudgetedOperation?: (name: string) => boolean,
): Promise<Input>;

export function completeEvidenceClient<Client extends { callTool: unknown }>(
  client: Client,
): Client;
