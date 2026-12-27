export interface OwnershipTraceExecution {
  readonly pid: number;
  readonly path: string;
  readonly line: string;
  readonly succeeded: boolean;
  readonly ownershipInventory: boolean;
}
export function collectOwnershipTraceFacts(options: {
  readonly traces: readonly { readonly pid: number; readonly text: string }[];
  readonly nodeExecutable: string;
}): {
  readonly ownershipThreads: ReadonlySet<number>;
  readonly psProcesses: ReadonlySet<number>;
  readonly executions: readonly OwnershipTraceExecution[];
};
