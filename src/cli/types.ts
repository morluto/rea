export interface CliServeOptions {
  readonly stdout?: ((text: string) => void) | undefined;
  readonly exit?: ((code: number) => void) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface CliInstance {
  readonly name: string;
  serve(
    arguments_?: readonly string[],
    options?: CliServeOptions,
  ): Promise<void>;
}
