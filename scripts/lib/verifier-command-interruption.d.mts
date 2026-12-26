import type { VerifierCommandOptions } from "./verify-commands.mjs";
import type { VerifierFixture } from "./verifier-fixture.mjs";

type Exec<Result> = (
  command: string,
  args: readonly string[],
  options?: VerifierCommandOptions,
) => Promise<Result>;

export function bindVerifierCommandInterruption<Result>(commands: {
  exec: Exec<Result>;
}): {
  signal: AbortSignal;
  exec: Exec<Result>;
  throwIfInterrupted: () => void;
  reason: () => unknown;
  finish: () => unknown;
  retainWorkspaceIfInterrupted: (fixture: VerifierFixture) => void;
  untilInterrupted: <Value>(promise: PromiseLike<Value>) => Promise<Value>;
};
