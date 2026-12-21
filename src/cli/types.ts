import type { RecordedCommand } from "../recordedCliCommandRegistrations.js";

export type CliCompletionInput =
  | { readonly kind: "script" }
  | { readonly kind: "silent" }
  | {
      readonly kind: "words";
      readonly before: readonly string[];
      readonly current: string;
      readonly prefixLength: number;
    };

export interface CliServeOptions {
  readonly completion?: CliCompletionInput | undefined;
  readonly stdout?: ((text: string) => void) | undefined;
  readonly exit?: ((code: number) => void) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface CliInstance {
  readonly rootHelp?: readonly RecordedCommand[] | undefined;
  readonly name: string;
  serve(
    arguments_?: readonly string[],
    options?: CliServeOptions,
  ): Promise<void>;
}
