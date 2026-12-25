export interface GhidraVerifierTimeouts {
  readonly clientOptions: {
    readonly startupTimeoutMs: number;
  };
  readonly requestOptions: {
    readonly timeout: number;
  };
}

export function resolveGhidraVerifierTimeouts(
  environment: Readonly<Record<string, string | undefined>>,
): GhidraVerifierTimeouts;
