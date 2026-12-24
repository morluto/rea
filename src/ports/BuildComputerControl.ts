import type { Buffer } from "node:buffer";

export interface ComputerCommandResult {
  readonly exit_code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timed_out: boolean;
}

export interface ControlledComputer {
  exec(
    argv: readonly string[],
    timeoutS: number,
    signal?: AbortSignal,
    requestId?: string,
  ): Promise<ComputerCommandResult>;
  homeFiles(
    paths: readonly string[],
    bytes: number,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, Buffer>>;
  redacted(text: string): string;
}

export interface BuildControllerAnswer {
  readonly error?: string | undefined;
  readonly refused?: string | undefined;
  readonly absent?: boolean | undefined;
  readonly started?: boolean | undefined;
  readonly pending?: boolean | undefined;
  readonly finished?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly line?: string | undefined;
  readonly exited?: number | undefined;
  readonly timed_out?: boolean | undefined;
  readonly progress?: string | undefined;
  readonly output?: string | undefined;
  readonly exit_code?: number | null | undefined;
  readonly output_bytes?: number | undefined;
  readonly stdout_bytes?: number | undefined;
  readonly stderr?: string | undefined;
  readonly settled?: boolean | undefined;
  readonly apt?:
    | {
        readonly lists: number;
        readonly error?: string | undefined;
        readonly [key: string]: unknown;
      }
    | undefined;
  readonly [key: string]: unknown;
}
